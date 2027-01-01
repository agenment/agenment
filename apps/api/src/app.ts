import fs from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { ZodError } from 'zod';
import { RuntimeAdapterRegistry } from '@agenment/runtime-adapters';
import { WorkstationProviderRegistry } from '@agenment/workstation-providers';
import { pool } from './db/pool.js';
import { getAuthMode, isValidUuid, resolveContext } from './lib/auth.js';
import { realtimeBus, type LedgerEventRecord } from './lib/events.js';
import { registerCompanyRoutes } from './modules/companies.js';
import { registerOrgRoutes } from './modules/org.js';
import { registerMemoryRoutes } from './modules/memory.js';
import { registerModelGatewayRoutes } from './modules/model-gateway.js';
import { registerWorkOrderRoutes } from './modules/work-orders.js';
import { registerWorkItemRoutes } from './modules/work-items.js';
import { registerWorkflowRoutes } from './modules/workflows.js';
import { registerApprovalRoutes } from './modules/approvals.js';
import { registerEscalationRoutes } from './modules/escalations.js';
import { registerDeliverableRoutes } from './modules/deliverables.js';
import { registerCostRoutes } from './modules/costs.js';
import { registerLockRoutes } from './modules/locks.js';
import { registerSecretRoutes } from './modules/secrets.js';
import { registerLedgerAndBuildingRoutes } from './modules/ledger.js';
import { registerFeishuAndVoiceRoutes } from './modules/feishu.js';
import { registerOpsRoutes } from './modules/ops.js';
import { registerMeetingRoutes } from './modules/meetings.js';
import { registerProjectRoutes } from './modules/projects.js';
import { PgRuntimeTaskStore, registerRuntimeOpsRoutes } from './modules/runtime-reconciler.js';

export interface BuiltApp {
  app: FastifyInstance;
  runtimeRegistry: RuntimeAdapterRegistry;
  workstationRegistry: WorkstationProviderRegistry;
}

function readTokenFile(filePath?: string): string | undefined {
  if (!filePath) return undefined;
  try {
    return fs.readFileSync(filePath, 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function buildApp(): Promise<BuiltApp> {
  const app = Fastify({ logger: false });
  const corsOrigins = process.env.CORS_ORIGINS?.split(',').map((s) => s.trim()).filter(Boolean);
  await app.register(cors, {
    origin: corsOrigins && corsOrigins.length > 0
      ? corsOrigins
      : ['http://127.0.0.1:5179', 'http://localhost:5179', 'http://127.0.0.1:3100', 'http://localhost:3100']
  });
  await app.register(websocket);

  const openMausBotToken =
    process.env.OPENMAUSBOT_TOKEN?.trim() || readTokenFile(process.env.OPENMAUSBOT_TOKEN_FILE);

  const runtimeRegistry = new RuntimeAdapterRegistry({
    openMausBotUrl: process.env.OPENMAUSBOT_URL,
    openMausBotToken,
    openMAUrl: process.env.OPENMA_URL,
    taskStore: new PgRuntimeTaskStore()
  });
  const workstationRegistry = new WorkstationProviderRegistry({
    pveUrl: process.env.PVE_URL,
    pveToken: process.env.PVE_TOKEN,
    pveNode: process.env.PVE_NODE
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) {
      const firstIssues = err.issues.slice(0, 3).map((i) => {
        const field = i.path.join('.') || '参数';
        return `${field}: ${i.message}`;
      });
      return reply.code(400).send({
        error: 'validation_error',
        message: firstIssues.length > 0 ? `请求参数校验失败（${firstIssues.join('；')}）` : '请求参数校验失败',
        issues: err.issues
      });
    }
    const typedErr = err as { statusCode?: number; code?: string };
    const statusCode = typedErr.statusCode || 500;
    const errorCode =
      statusCode < 500 && typedErr.code
        ? typedErr.code
        : statusCode >= 500
          ? 'internal_error'
          : 'request_error';
    const message = statusCode >= 500 ? '服务内部错误，请稍后重试' : (err instanceof Error ? err.message : '请求失败');
    return reply.code(statusCode).send({ error: errorCode, message });
  });

  app.get('/healthz', async () => ({
    ok: true,
    service: 'agenment-api',
    authMode: getAuthMode(),
    telemetryEnabled: process.env.TELEMETRY_ENABLED === 'true',
    timestamp: new Date().toISOString()
  }));

  app.get('/api/auth/context', async (req) => {
    const authMode = getAuthMode();
    const actor = await resolveContext(req);
    return {
      authMode,
      allowPerspectiveSwitch: authMode === 'demo',
      actor
    };
  });

  // Realtime WebSocket feed scoped strictly to the subscribed companyId (never broadcasts cross-tenant events!)
  app.get('/ws/events', { websocket: true }, async (socket, req) => {
    const queryCompanyId = ((req.query as Record<string, string | undefined>)?.companyId || '').trim();
    const headerCompanyId = ((req.headers['x-company-id'] as string | undefined) || '').trim();
    const requested = queryCompanyId || headerCompanyId;

    let subscribedCompanyId: string | null = null;
    if (requested) {
      if (!isValidUuid(requested)) {
        socket.send(JSON.stringify({ type: 'error', error: 'invalid_company_id', message: '公司标识无效' }));
        socket.close(1008, 'invalid_company_id');
        return;
      }
      const cRes = await pool.query(`SELECT id FROM companies WHERE id = $1 LIMIT 1`, [requested]).catch(() => null);
      if (!cRes?.rowCount) {
        socket.send(JSON.stringify({ type: 'error', error: 'company_not_found', message: '所选公司不存在' }));
        socket.close(1008, 'company_not_found');
        return;
      }
      subscribedCompanyId = requested;
    } else {
      const first = await pool.query(
        `SELECT c.id FROM companies c
         ORDER BY (SELECT count(*) FROM employees e WHERE e.company_id = c.id AND e.active = TRUE) DESC, c.created_at ASC
         LIMIT 1`
      ).catch(() => null);
      subscribedCompanyId = (first?.rows[0]?.id as string | undefined) || null;
    }

    if (!subscribedCompanyId) {
      socket.close(1008, 'no_company');
      return;
    }

    const handler = (ev: LedgerEventRecord) => {
      if (socket.readyState === 1 && ev.company_id === subscribedCompanyId) {
        socket.send(JSON.stringify({ type: 'ledger.event', event: ev }));
      }
    };
    realtimeBus.on('ledger.event', handler);
    socket.send(JSON.stringify({
      type: 'connected',
      companyId: subscribedCompanyId,
      message: 'Agenment 事件账本实时通道已连接（已按当前公司隔离订阅）'
    }));
    socket.on('close', () => {
      realtimeBus.off('ledger.event', handler);
    });
  });

  await registerCompanyRoutes(app);
  await registerOrgRoutes(app);
  await registerMemoryRoutes(app);
  await registerModelGatewayRoutes(app);
  await registerWorkOrderRoutes(app, { runtimeRegistry, workstationRegistry });
  await registerWorkItemRoutes(app);
  await registerWorkflowRoutes(app, { runtimeRegistry });
  await registerApprovalRoutes(app);
  await registerEscalationRoutes(app);
  await registerDeliverableRoutes(app);
  await registerCostRoutes(app);
  await registerLockRoutes(app);
  await registerSecretRoutes(app);
  await registerLedgerAndBuildingRoutes(app);
  await registerFeishuAndVoiceRoutes(app);
  await registerOpsRoutes(app, { runtimeRegistry, workstationRegistry });
  await registerRuntimeOpsRoutes(app, runtimeRegistry);
  await registerMeetingRoutes(app);
  await registerProjectRoutes(app);

  app.addHook('onClose', async () => {
    await runtimeRegistry.closeAll();
  });

  return { app, runtimeRegistry, workstationRegistry };
}
