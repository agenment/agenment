import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import pg from 'pg';
import { ZodError } from 'zod';
import {
  createPlatformEventBus,
  createProjectionCache,
  registerServiceProbes,
  startOutboxRelay,
  type OutboxRelayHandle,
  type PlatformEventBus,
  type ProjectionCache
} from '@agenment/service-kit';
import { registerLedgerRealtimeRoutes } from './routes.js';

export interface BuiltLedgerRealtimeApp {
  app: FastifyInstance;
  pool: pg.Pool;
  bus: PlatformEventBus;
  cache: ProjectionCache;
  outboxRelay: OutboxRelayHandle;
}

export async function buildLedgerRealtimeApp(opts?: {
  databaseUrl?: string;
  pool?: pg.Pool;
  natsUrl?: string;
  redisUrl?: string;
  bus?: PlatformEventBus;
  cache?: ProjectionCache;
  outboxIntervalMs?: number;
  wsBatchWindowMs?: number;
}): Promise<BuiltLedgerRealtimeApp> {
  const pool =
    opts?.pool ??
    new pg.Pool({
      connectionString:
        opts?.databaseUrl ||
        process.env.DATABASE_URL ||
        'postgresql://agenment:agenment_dev_pass@127.0.0.1:5439/agenment',
      max: Number(process.env.PG_POOL_MAX || 16)
    });

  const bus = opts?.bus ?? (await createPlatformEventBus({ natsUrl: opts?.natsUrl, redisUrl: opts?.redisUrl, serviceName: 'ledger-realtime-svc' }));
  const cache = opts?.cache ?? (await createProjectionCache(opts?.redisUrl));
  const outboxRelay = startOutboxRelay({
    pool,
    bus,
    intervalMs: opts?.outboxIntervalMs ?? Number(process.env.OUTBOX_POLL_MS || 300)
  });

  const app = Fastify({ logger: false });
  const corsOrigins = process.env.CORS_ORIGINS?.split(',').map((s) => s.trim()).filter(Boolean);
  await app.register(cors, {
    origin: corsOrigins && corsOrigins.length > 0
      ? corsOrigins
      : ['http://127.0.0.1:5179', 'http://localhost:5179', 'http://127.0.0.1:3100', 'http://localhost:3100'],
    credentials: true
  });
  await app.register(websocket);

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: 'validation_error',
        message: err.issues.slice(0, 3).map((i) => `${i.path.join('.') || '参数'}: ${i.message}`).join('；'),
        issues: err.issues
      });
    }
    const typed = err as { statusCode?: number; code?: string };
    const status = typed.statusCode || 500;
    return reply.code(status).send({
      error: status < 500 && typed.code ? typed.code : 'internal_error',
      message: status >= 500 ? '实时账本服务内部错误' : (err instanceof Error ? err.message : '请求失败')
    });
  });

  registerServiceProbes(app, {
    serviceName: 'ledger-realtime-svc',
    extraHealth: () => ({ eventBusDriver: bus.driver, cacheDriver: cache.driver }),
    checks: [
      {
        name: 'postgres',
        check: async () => (await pool.query('SELECT 1')).rowCount === 1
      },
      { name: 'eventBus', check: () => bus.isHealthy() },
      { name: 'cache', check: () => cache.isHealthy() }
    ]
  });

  await registerLedgerRealtimeRoutes(app, {
    pool,
    bus,
    cache,
    wsBatchWindowMs: opts?.wsBatchWindowMs
  });

  app.addHook('onClose', async () => {
    outboxRelay.stop();
    if (!opts?.bus) await bus.close();
    if (!opts?.cache) await cache.close();
  });

  return { app, pool, bus, cache, outboxRelay };
}

export { registerLedgerRealtimeRoutes, computeBuildingSnapshot } from './routes.js';
