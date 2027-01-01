import fs from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { ZodError } from 'zod';
import { RuntimeAdapterRegistry } from '@agenment/runtime-adapters';
import { WorkstationProviderRegistry } from '@agenment/workstation-providers';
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
      return reply.code(400).send({
        error: 'validation_error',
        message: '请求参数校验失败',
        issues: err.issues
      });
    }
    const statusCode = (err as { statusCode?: number }).statusCode || 500;
    const message = err instanceof Error ? err.message : 'Internal server error';
    return reply.code(statusCode).send({ error: statusCode >= 500 ? 'internal_error' : 'request_error', message });
  });

  app.get('/healthz', async () => ({
    ok: true,
    service: 'agenment-api',
    telemetryEnabled: process.env.TELEMETRY_ENABLED === 'true',
    timestamp: new Date().toISOString()
  }));

  // Realtime WebSocket feed for 3D building & live ledger updates
  app.get('/ws/events', { websocket: true }, (socket) => {
    const handler = (ev: LedgerEventRecord) => {
      if (socket.readyState === 1) {
        socket.send(JSON.stringify({ type: 'ledger.event', event: ev }));
      }
    };
    realtimeBus.on('ledger.event', handler);
    socket.send(JSON.stringify({ type: 'connected', message: 'Agenment 事件账本实时通道已连接' }));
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
