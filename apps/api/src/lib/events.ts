import type pg from 'pg';
import { EventEmitter } from 'node:events';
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
  realtimeBus.emit('ledger.event', record);
  return record;
}
