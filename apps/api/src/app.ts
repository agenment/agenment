import fs from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { ZodError } from 'zod';
import { registerArtifactVaultRoutes } from '@agenment/artifact-vault';
import { registerCollabChannelRoutes } from '@agenment/collab-channel';
import { registerIdentityAuthRoutes } from '@agenment/identity-auth';
import { registerIntegrationBridgeRoutes } from '@agenment/integration-bridge';
import { registerKnowledgeMemoryRoutes } from '@agenment/knowledge-memory';
import { registerLedgerRealtimeRoutes } from '@agenment/ledger-realtime';
import { registerModelGatewayPolicyRoutes } from '@agenment/model-gateway';
import { registerOrchestrationRoutes } from '@agenment/orchestration';
import { registerOrgDirectoryRoutes } from '@agenment/org-directory';
import { RuntimeAdapterRegistry } from '@agenment/runtime-adapters';
import { registerRuntimeExecRoutes } from '@agenment/runtime-exec';
import {
  createObjectStore,
  createPlatformEventBus,
  createProjectionCache,
  registerServiceProbes,
  startOutboxRelay
} from '@agenment/service-kit';
import type { WorkflowGraph } from '@agenment/shared';
import { WorkstationProviderRegistry } from '@agenment/workstation-providers';
import { pool } from './db/pool.js';
import { getAuthMode, resolveContext } from './lib/auth.js';
import { realtimeBus, type LedgerEventRecord } from './lib/events.js';
import { registerCompanyRoutes } from './modules/companies.js';
import { registerOrgRoutes } from './modules/org.js';
import { registerMemoryRoutes } from './modules/memory.js';
import { registerModelGatewayRoutes } from './modules/model-gateway.js';
import { registerWorkOrderRoutes } from './modules/work-orders.js';
import { registerWorkItemRoutes } from './modules/work-items.js';
import { executeWorkflowGraph, registerWorkflowRoutes } from './modules/workflows.js';
import { registerApprovalRoutes } from './modules/approvals.js';
import { registerEscalationRoutes } from './modules/escalations.js';
import { registerDeliverableRoutes } from './modules/deliverables.js';
import { registerCostRoutes } from './modules/costs.js';
import { registerLockRoutes } from './modules/locks.js';
import { registerSecretRoutes } from './modules/secrets.js';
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
  const app = Fastify({ logger: false, bodyLimit: 24 * 1024 * 1024 });
  const corsOrigins = process.env.CORS_ORIGINS?.split(',').map((s) => s.trim()).filter(Boolean);
  await app.register(cors, {
    origin: corsOrigins && corsOrigins.length > 0
      ? corsOrigins
      : ['http://127.0.0.1:5179', 'http://localhost:5179', 'http://127.0.0.1:3100', 'http://localhost:3100'],
    credentials: true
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

  const embeddedMode = process.env.DISABLE_EMBEDDED_GATEWAY_ROUTES !== 'true';
  const bus = embeddedMode
    ? await createPlatformEventBus({ serviceName: 'agenment-api-embedded' })
    : null;
  const cache = embeddedMode ? await createProjectionCache() : null;
  const objectStore = embeddedMode ? await createObjectStore() : null;
  const outboxRelay =
    embeddedMode && bus && process.env.NODE_ENV !== 'test'
      ? startOutboxRelay({ pool, bus, intervalMs: 400 })
      : null;

  const localBridge = (ev: LedgerEventRecord) => {
    if (cache) cache.del(`agenment:proj:snapshot:${ev.company_id}`).catch(() => undefined);
    if (bus) {
      bus
        .publish({
          topic: `agenment.${ev.company_id}.${ev.entity_type}`,
          companyId: ev.company_id,
          eventType: ev.event_type,
          payload: { seq: ev.seq, id: ev.id, ...(ev.payload_json || {}) },
          publishedAt: ev.created_at
        })
        .catch(() => undefined);
    }
  };
  realtimeBus.on('ledger.event', localBridge);

  registerServiceProbes(app, {
    serviceName: 'agenment-api',
    extraHealth: () => ({
      authMode: getAuthMode(),
      embeddedGatewayRoutes: embeddedMode,
      eventBusDriver: bus?.driver ?? 'external',
      cacheDriver: cache?.driver ?? 'external',
      objectStoreDriver: objectStore?.driver ?? 'external'
    }),
    checks: [
      {
        name: 'postgres',
        check: async () => (await pool.query('SELECT 1')).rowCount === 1
      }
    ]
  });

  app.get('/api/auth/context', async (req) => {
    const authMode = getAuthMode();
    const actor = await resolveContext(req);
    return {
      authMode,
      allowPerspectiveSwitch: authMode === 'demo' && !actor.authenticated,
      actor
    };
  });

  if (embeddedMode && bus && cache && objectStore) {
    await registerIdentityAuthRoutes(app, { pool });
    await registerLedgerRealtimeRoutes(app, { pool, bus, cache });
    await registerArtifactVaultRoutes(app, { pool, store: objectStore });
    await registerCollabChannelRoutes(app, { pool });
    await registerOrchestrationRoutes(app, { pool });
    await registerKnowledgeMemoryRoutes(app, { pool });
    await registerModelGatewayPolicyRoutes(app, { pool });
    await registerIntegrationBridgeRoutes(app, { pool });
    await registerRuntimeExecRoutes(app, { pool });
    await registerOrgDirectoryRoutes(app, {
      pool,
      onTriggerWorkflow: async ({ companyId, workflowId, scheduleId, scheduleTitle, scheduledFor }) => {
        const wfRes = await pool.query(
          `SELECT w.id, v.id AS pub_ver_id, v.graph_json
           FROM workflows w
           JOIN workflow_versions v ON v.id = w.published_version_id
           WHERE w.id = $1 AND w.company_id = $2 AND w.status = 'published' LIMIT 1`,
          [workflowId, companyId]
        );
        if (!wfRes.rowCount) return null;
        const exec = await executeWorkflowGraph({
          companyId,
          workflowId,
          versionId: wfRes.rows[0].pub_ver_id,
          graph: wfRes.rows[0].graph_json as WorkflowGraph,
          mode: 'production',
          triggerSource: 'schedule',
          triggerPayload: { scheduleId, scheduleTitle, scheduledFor },
          actorId: null,
          runtimeRegistry
        });
        return { runId: exec.runId, status: exec.status };
      }
    });
  }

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
  await registerFeishuAndVoiceRoutes(app);
  await registerOpsRoutes(app, { runtimeRegistry, workstationRegistry });
  await registerRuntimeOpsRoutes(app, runtimeRegistry);
  await registerMeetingRoutes(app);
  await registerProjectRoutes(app);

  app.addHook('onClose', async () => {
    realtimeBus.off('ledger.event', localBridge);
    outboxRelay?.stop();
    if (bus) await bus.close();
    if (cache) await cache.close();
    await runtimeRegistry.closeAll();
  });

  return { app, runtimeRegistry, workstationRegistry };
}
