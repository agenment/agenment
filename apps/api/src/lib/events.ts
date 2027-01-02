import type pg from 'pg';
import { EventEmitter } from 'node:events';
import { enqueueOutboxEvent } from '@agenment/service-kit';
import { pool } from '../db/pool.js';

export interface LedgerEventInput {
  companyId: string;
  eventType: string;
  actorId?: string | null;
  entityType: string;
  entityId: string;
  payload?: Record<string, unknown>;
  idempotencyKey?: string | null;
}

export interface LedgerEventRecord {
  seq: number;
  id: string;
  company_id: string;
  event_type: string;
  actor_id: string | null;
  entity_type: string;
  entity_id: string;
  payload_json: Record<string, unknown>;
  idempotency_key: string | null;
  created_at: string;
}

class RealtimeBus extends EventEmitter {}

export const realtimeBus = new RealtimeBus();

export async function appendLedgerEvent(
  input: LedgerEventInput,
  client?: pg.PoolClient
): Promise<LedgerEventRecord> {
  const db = client ?? pool;
  const res = await db.query(
    `INSERT INTO event_ledger (company_id, event_type, actor_id, entity_type, entity_id, payload_json, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
     RETURNING seq::int, id, company_id, event_type, actor_id, entity_type, entity_id, payload_json, idempotency_key, created_at`,
    [
      input.companyId,
      input.eventType,
      input.actorId ?? null,
      input.entityType,
      input.entityId,
      JSON.stringify(input.payload ?? {}),
      input.idempotencyKey ?? null
    ]
  );
  const record = res.rows[0] as LedgerEventRecord;

  // Transactional Outbox write (runs inside caller's DB transaction when client is supplied)
  await enqueueOutboxEvent(db, {
    companyId: input.companyId,
    topic: `agenment.${input.companyId}.${input.entityType}`,
    eventType: input.eventType,
    payload: {
      seq: record.seq,
      id: record.id,
      actorId: record.actor_id,
      entityType: record.entity_type,
      entityId: record.entity_id,
      ...(input.payload ?? {})
    }
  }).catch(() => undefined);

  realtimeBus.emit('ledger.event', record);
  return record;
}

export async function createInboxNotification(
  input: {
    companyId: string;
    recipientEmployeeId: string;
    category: 'approval' | 'review' | 'assigned' | 'escalation' | 'mention' | 'delegated';
    entityType: string;
    entityId: string;
    title: string;
    summary?: string;
    priority?: 'low' | 'normal' | 'high' | 'urgent';
    metadata?: Record<string, unknown>;
  },
  client?: pg.PoolClient
): Promise<void> {
  const db = client ?? pool;
  // Respect global muted preference unless urgent escalation/approval
  const prefRes = await db.query(
    `SELECT mode FROM notification_preferences
     WHERE company_id = $1 AND employee_id = $2 AND scope_type = 'global' AND scope_id = 'all'
     LIMIT 1`,
    [input.companyId, input.recipientEmployeeId]
  ).catch(() => null);
  const mode = prefRes?.rows[0]?.mode as string | undefined;
  if (mode === 'muted' && input.priority !== 'urgent' && input.category !== 'approval') {
    return;
  }
  await db.query(
    `INSERT INTO inbox_items (company_id, recipient_employee_id, category, entity_type, entity_id, title, summary, priority, metadata_json)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
    [
      input.companyId,
      input.recipientEmployeeId,
      input.category,
      input.entityType,
      input.entityId,
      input.title,
      input.summary ?? '',
      input.priority ?? 'normal',
      JSON.stringify(input.metadata ?? {})
    ]
  ).catch(() => undefined);
}
