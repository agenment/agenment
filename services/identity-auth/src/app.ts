import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import pg from 'pg';
import { ZodError } from 'zod';
import { registerServiceProbes } from '@agenment/service-kit';
import { ensureDefaultIdentityUsers, registerIdentityAuthRoutes } from './routes.js';

export interface BuiltIdentityApp {
  app: FastifyInstance;
  pool: pg.Pool;
}

export async function buildIdentityAuthApp(opts?: {
  databaseUrl?: string;
  pool?: pg.Pool;
}): Promise<BuiltIdentityApp> {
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
      message: status >= 500 ? '身份服务内部错误' : (err instanceof Error ? err.message : '请求失败')
    });
  });

  registerServiceProbes(app, {
    serviceName: 'identity-auth-svc',
    checks: [
      {
        name: 'postgres',
        check: async () => {
          const r = await pool.query('SELECT 1');
          return r.rowCount === 1;
        }
      }
    ]
  });

  await registerIdentityAuthRoutes(app, { pool });
  return { app, pool };
}

export { ensureDefaultIdentityUsers, registerIdentityAuthRoutes, lookupSessionByToken, extractSessionToken } from './routes.js';
