import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import pg from 'pg';
import { ZodError } from 'zod';
import { registerServiceProbes } from '@agenment/service-kit';
import { registerOrgDirectoryRoutes } from './routes.js';
import { startDistributedCronLoop } from './cron-scheduler.js';

export interface BuiltOrgDirectoryApp {
  app: FastifyInstance;
  pool: pg.Pool;
  stopScheduler: () => void;
}

export async function buildOrgDirectoryApp(opts?: {
  databaseUrl?: string;
  pool?: pg.Pool;
  coreApiUrl?: string;
  enableCronLoop?: boolean;
}): Promise<BuiltOrgDirectoryApp> {
  const pool =
    opts?.pool ??
    new pg.Pool({
      connectionString:
        opts?.databaseUrl ||
        process.env.DATABASE_URL ||
        'postgresql://agenment:agenment_dev_pass@127.0.0.1:5439/agenment',
      max: Number(process.env.PG_POOL_MAX || 16)
    });

  const app = Fastify({ logger: false });
  const corsOrigins = process.env.CORS_ORIGINS?.split(',').map((s) => s.trim()).filter(Boolean);
  await app.register(cors, {
    origin: corsOrigins && corsOrigins.length > 0
      ? corsOrigins
      : ['http://127.0.0.1:5179', 'http://localhost:5179', 'http://127.0.0.1:3100', 'http://localhost:3100'],
    credentials: true
  });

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
      message: status >= 500 ? '组织与调度服务内部错误' : (err instanceof Error ? err.message : '请求失败')
    });
  });

  const cronEnabled = opts?.enableCronLoop ?? (process.env.DISABLE_CRON_SCHEDULER !== 'true' && process.env.NODE_ENV !== 'test');
  const cronLoop = cronEnabled
    ? startDistributedCronLoop({ pool, coreApiUrl: opts?.coreApiUrl || process.env.CORE_API_URL }, 15000)
    : { stop: () => undefined };

  registerServiceProbes(app, {
    serviceName: 'org-directory-svc',
    extraHealth: () => ({ cronSchedulerEnabled: cronEnabled }),
    checks: [
      {
        name: 'postgres',
        check: async () => (await pool.query('SELECT 1')).rowCount === 1
      }
    ]
  });

  await registerOrgDirectoryRoutes(app, { pool, coreApiUrl: opts?.coreApiUrl });
  app.addHook('onClose', async () => {
    cronLoop.stop();
  });
  return { app, pool, stopScheduler: cronLoop.stop };
}

export { registerOrgDirectoryRoutes } from './routes.js';
export { runDistributedCronTick, executeScheduleSlot, startDistributedCronLoop } from './cron-scheduler.js';
