import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import pg from 'pg';
import { ZodError } from 'zod';
import { createObjectStore, registerServiceProbes, type ObjectStoreClient } from '@agenment/service-kit';
import { registerArtifactVaultRoutes } from './routes.js';

export interface BuiltArtifactVaultApp {
  app: FastifyInstance;
  pool: pg.Pool;
  store: ObjectStoreClient;
}

export async function buildArtifactVaultApp(opts?: {
  databaseUrl?: string;
  pool?: pg.Pool;
  store?: ObjectStoreClient;
}): Promise<BuiltArtifactVaultApp> {
  const pool =
    opts?.pool ??
    new pg.Pool({
      connectionString:
        opts?.databaseUrl ||
        process.env.DATABASE_URL ||
        'postgresql://agenment:agenment_dev_pass@127.0.0.1:5439/agenment',
      max: Number(process.env.PG_POOL_MAX || 16)
    });

  const store = opts?.store ?? (await createObjectStore());
  const app = Fastify({ logger: false, bodyLimit: 24 * 1024 * 1024 });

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
      message: status >= 500 ? '资产仓库服务内部错误' : (err instanceof Error ? err.message : '请求失败')
    });
  });

  registerServiceProbes(app, {
    serviceName: 'artifact-vault-svc',
    extraHealth: () => ({
      storageDriver: store.driver,
      bucket: store.bucket,
      storageEndpoint: store.endpoint
    }),
    checks: [
      {
        name: 'postgres',
        check: async () => (await pool.query('SELECT 1')).rowCount === 1
      },
      {
        name: 'object-store',
        check: () => store.healthCheck()
      }
    ]
  });

  await registerArtifactVaultRoutes(app, { pool, store });
  return { app, pool, store };
}

export { registerArtifactVaultRoutes } from './routes.js';
