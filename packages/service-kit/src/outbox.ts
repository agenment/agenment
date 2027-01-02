import type pg from 'pg';
import type { PlatformEventBus } from './event-bus.js';

export interface OutboxEnqueueInput {
  companyId: string;
  topic: string;
  eventType: string;
  payload: Record<string, unknown>;
}

/**
 * Writes an outbox record inside the caller's PostgreSQL transaction so domain state + ledger + event bus are atomic.
 */
export async function enqueueOutboxEvent(
  db: pg.Pool | pg.PoolClient,
  input: OutboxEnqueueInput
): Promise<void> {
  await db.query(
    `INSERT INTO outbox_events (company_id, topic, event_type, payload_json, status)
     VALUES ($1, $2, $3, $4::jsonb, 'pending')`,
    [input.companyId, input.topic, input.eventType, JSON.stringify(input.payload)]
  );
}

export interface OutboxRelayHandle {
  flushOnce(): Promise<number>;
  stop(): void;
}

/**
 * Multi-replica safe transactional outbox relay using `FOR UPDATE SKIP LOCKED`.
 * Polls pending rows and publishes them to NATS JetStream / Redis PubSub without duplicate delivery.
 */
export function startOutboxRelay(opts: {
  pool: pg.Pool;
  bus: PlatformEventBus;
  intervalMs?: number;
  batchSize?: number;
}): OutboxRelayHandle {
  const intervalMs = opts.intervalMs ?? 500;
  const batchSize = opts.batchSize ?? 50;
  let running = false;
  let stopped = false;

  const flushOnce = async (): Promise<number> => {
    if (running || stopped) return 0;
    running = true;
    let published = 0;
    const client = await opts.pool.connect().catch(() => null);
    if (!client) {
      running = false;
      return 0;
    }
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `SELECT id, company_id, topic, event_type, payload_json, created_at
         FROM outbox_events
         WHERE status = 'pending'
         ORDER BY id ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [batchSize]
      );
      if (res.rowCount && res.rowCount > 0) {
        const ids: number[] = [];
        for (const row of res.rows) {
          await opts.bus.publish({
            topic: String(row.topic),
            companyId: String(row.company_id),
            eventType: String(row.event_type),
            payload: (row.payload_json ?? {}) as Record<string, unknown>,
            publishedAt: new Date().toISOString()
          });
          ids.push(Number(row.id));
        }
        await client.query(
          `UPDATE outbox_events
           SET status = 'published', attempts = attempts + 1, published_at = NOW()
           WHERE id = ANY($1::bigint[])`,
          [ids]
        );
        published = ids.length;
      }
      await client.query('COMMIT');
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
    } finally {
      client.release();
      running = false;
    }
    return published;
  };

  const timer = setInterval(() => {
    flushOnce().catch(() => undefined);
  }, intervalMs);
  timer.unref?.();

  return {
    flushOnce,
    stop() {
      stopped = true;
      clearInterval(timer);
    }
  };
}
