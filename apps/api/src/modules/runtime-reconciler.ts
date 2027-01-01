import type { FastifyInstance } from 'fastify';
import type { RuntimeTaskHandleRecord, RuntimeTaskStore } from '@agenment/shared';
import type { RuntimeAdapterRegistry } from '@agenment/runtime-adapters';
import { isPlaceholderSummary } from '@agenment/runtime-adapters';
import { pool } from '../db/pool.js';
import { requireRoles, resolveContext } from '../lib/auth.js';
import { sha256Hex } from '../lib/crypto.js';
import { appendLedgerEvent } from '../lib/events.js';
import { expireStaleApprovals } from './approvals.js';

export class PgRuntimeTaskStore implements RuntimeTaskStore {
  async getByIdempotencyKey(key: string): Promise<RuntimeTaskHandleRecord | null> {
    const res = await pool.query(`SELECT * FROM runtime_task_handles WHERE idempotency_key = $1`, [key]);
    if (!res.rowCount) return null;
    return mapRowToRecord(res.rows[0]);
  }

  async getByTaskRef(taskRef: string): Promise<RuntimeTaskHandleRecord | null> {
    const res = await pool.query(
      `SELECT * FROM runtime_task_handles WHERE task_ref = $1 ORDER BY updated_at DESC LIMIT 1`,
      [taskRef]
    );
    if (!res.rowCount) return null;
    return mapRowToRecord(res.rows[0]);
  }

  async upsert(record: RuntimeTaskHandleRecord): Promise<void> {
    await pool.query(
      `INSERT INTO runtime_task_handles (
         idempotency_key, company_id, work_order_id, workflow_run_id, employee_id, adapter, task_ref,
         bot_id, thread_id, request_message_id, model_requested, state,
         output_text, prompt_tokens, completion_tokens, cached_tokens, cost_usd,
         latency_ms, error_message, started_at, completed_at, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
         COALESCE(to_timestamp($20 / 1000.0), NOW()),
         CASE WHEN $12 IN ('completed','failed','cancelled') THEN NOW() ELSE NULL END,
         NOW()
       )
       ON CONFLICT (idempotency_key) DO UPDATE SET
         workflow_run_id = COALESCE(EXCLUDED.workflow_run_id, runtime_task_handles.workflow_run_id),
         task_ref = EXCLUDED.task_ref,
         bot_id = COALESCE(EXCLUDED.bot_id, runtime_task_handles.bot_id),
         thread_id = COALESCE(EXCLUDED.thread_id, runtime_task_handles.thread_id),
         request_message_id = COALESCE(EXCLUDED.request_message_id, runtime_task_handles.request_message_id),
         model_requested = EXCLUDED.model_requested,
         state = EXCLUDED.state,
         output_text = COALESCE(EXCLUDED.output_text, runtime_task_handles.output_text),
         prompt_tokens = COALESCE(EXCLUDED.prompt_tokens, runtime_task_handles.prompt_tokens),
         completion_tokens = COALESCE(EXCLUDED.completion_tokens, runtime_task_handles.completion_tokens),
         cached_tokens = COALESCE(EXCLUDED.cached_tokens, runtime_task_handles.cached_tokens),
         cost_usd = COALESCE(EXCLUDED.cost_usd, runtime_task_handles.cost_usd),
         latency_ms = COALESCE(EXCLUDED.latency_ms, runtime_task_handles.latency_ms),
         error_message = COALESCE(EXCLUDED.error_message, runtime_task_handles.error_message),
         completed_at = COALESCE(runtime_task_handles.completed_at, EXCLUDED.completed_at),
         updated_at = NOW()`,
      [
        record.idempotencyKey,
        record.companyId,
        record.workOrderId ?? null,
        record.workflowRunId ?? null,
        record.employeeId ?? null,
        record.adapter,
        record.taskRef,
        record.botId ?? null,
        record.threadId ?? null,
        record.requestMessageId ?? null,
        record.modelRequested,
        record.state,
        record.outputText ?? null,
        record.promptTokens ?? null,
        record.completionTokens ?? null,
        record.cachedTokens ?? null,
        record.costUsd ?? null,
        record.latencyMs ?? null,
        record.errorMessage ?? null,
        record.startedAtMs ?? Date.now()
      ]
    );
  }
}

function mapRowToRecord(r: Record<string, unknown>): RuntimeTaskHandleRecord {
  return {
    idempotencyKey: String(r.idempotency_key),
    companyId: String(r.company_id),
    workOrderId: (r.work_order_id as string) ?? null,
    workflowRunId: (r.workflow_run_id as string) ?? null,
    employeeId: (r.employee_id as string) ?? null,
    adapter: r.adapter as 'openmausbot' | 'openma',
    taskRef: String(r.task_ref),
    botId: (r.bot_id as string) ?? null,
    threadId: (r.thread_id as string) ?? null,
    requestMessageId: (r.request_message_id as string) ?? null,
    modelRequested: String(r.model_requested || 'group/moa'),
    state: r.state as RuntimeTaskHandleRecord['state'],
    outputText: (r.output_text as string) ?? null,
    promptTokens: r.prompt_tokens != null ? Number(r.prompt_tokens) : null,
    completionTokens: r.completion_tokens != null ? Number(r.completion_tokens) : null,
    cachedTokens: r.cached_tokens != null ? Number(r.cached_tokens) : null,
    costUsd: r.cost_usd != null ? Number(r.cost_usd) : null,
    latencyMs: r.latency_ms != null ? Number(r.latency_ms) : null,
    errorMessage: (r.error_message as string) ?? null,
    startedAtMs: r.started_at ? new Date(String(r.started_at)).getTime() : undefined
  };
}

let reconciling = false;
let probingHeartbeats = false;

/**
 * Verifies genuinely online OpenMausBot bots (plus active human director) and records real
 * `employee.heartbeat` ledger events only when their last ledger event is nearing expiry (> 12 min).
 * Offline / unregistered bots are NEVER refreshed, preserving strict unknown_stale detection.
 */
export async function probeLiveEmployeeHeartbeats(
  runtimeRegistry: RuntimeAdapterRegistry,
  force = false
): Promise<{ checked: number; refreshed: number; liveBots: number }> {
  if (probingHeartbeats) return { checked: 0, refreshed: 0, liveBots: 0 };
  probingHeartbeats = true;
  let checked = 0;
  let refreshed = 0;
  let liveBots = 0;

  try {
    const omb = runtimeRegistry.getOpenMausBot();
    const openma = runtimeRegistry.get('openma');
    const [liveBotIds, openmaHealth] = await Promise.all([
      omb.getMode() === 'remote' ? omb.listLiveBotIds().catch(() => new Set<string>()) : Promise.resolve(new Set<string>()),
      openma.healthCheck().catch(() => ({ healthy: false }))
    ]);
    liveBots = liveBotIds.size;

    const empsRes = await pool.query(
      `SELECT e.id, e.company_id, e.code, e.is_human, e.omb_bot_id,
              c.runtime_adapter, c.stale_threshold_sec,
              (SELECT l.created_at FROM event_ledger l WHERE l.company_id = e.company_id AND l.actor_id = e.id ORDER BY l.seq DESC LIMIT 1) AS last_event_at,
              (SELECT l.payload_json->>'status' FROM event_ledger l WHERE l.company_id = e.company_id AND l.actor_id = e.id ORDER BY l.seq DESC LIMIT 1) AS last_status
       FROM employees e
       JOIN companies c ON c.id = e.company_id
       WHERE e.active = TRUE`
    );

    const nowMs = Date.now();
    for (const row of empsRes.rows) {
      checked += 1;
      // Preserve intentional stale demo records so real stale-detection behavior remains verifiable
      if (row.last_status === 'stale_demo') continue;

      const adapter = String(row.runtime_adapter || 'openmausbot');
      let isOnline = false;
      let probeSource = 'runtime_liveness_probe';
      if (row.is_human) {
        isOnline = true;
        probeSource = 'director_session_active';
      } else if (adapter === 'openmausbot') {
        isOnline = omb.getMode() === 'remote' && Boolean(row.omb_bot_id) && liveBotIds.has(String(row.omb_bot_id));
        probeSource = 'openmausbot_liveness_probe';
      } else if (adapter === 'openma') {
        isOnline = Boolean(openmaHealth.healthy);
        probeSource = 'openma_liveness_probe';
      }
      if (!isOnline) continue;

      const thresholdSec = Number(row.stale_threshold_sec || 1800);
      const refreshAfterMs = Math.max(300, Math.floor(thresholdSec * 0.45)) * 1000;
      const lastMs = row.last_event_at ? new Date(String(row.last_event_at)).getTime() : 0;
      if (!force && lastMs > 0 && nowMs - lastMs < refreshAfterMs) continue;

      await appendLedgerEvent({
        companyId: String(row.company_id),
        eventType: 'employee.heartbeat',
        actorId: String(row.id),
        entityType: 'employee',
        entityId: String(row.id),
        payload: {
          source: probeSource,
          adapter,
          botId: row.omb_bot_id ?? null,
          verifiedOnline: true
        }
      });
      refreshed += 1;
    }
  } finally {
    probingHeartbeats = false;
  }

  return { checked, refreshed, liveBots };
}

export async function reconcilePendingRuntimeTasks(
  runtimeRegistry: RuntimeAdapterRegistry
): Promise<{ checked: number; completed: number; failed: number }> {
  if (reconciling) return { checked: 0, completed: 0, failed: 0 };
  reconciling = true;
  let checked = 0;
  let completed = 0;
  let failed = 0;

  try {
    const omb = runtimeRegistry.getOpenMausBot();
    if (omb.getMode() !== 'remote') return { checked: 0, completed: 0, failed: 0 };

    const pendingRes = await pool.query(
      `SELECT * FROM runtime_task_handles
       WHERE adapter = 'openmausbot' AND state IN ('queued', 'running') AND reconciled_at IS NULL
       ORDER BY updated_at ASC
       LIMIT 15`
    );

    for (const row of pendingRes.rows) {
      checked += 1;
      const taskRef = String(row.task_ref);
      const outcome = await omb.inspectCompletedResult(taskRef).catch(() => null);
      if (!outcome) continue;

      if (outcome.state === 'failed') {
        failed += 1;
        await pool.query(
          `UPDATE runtime_task_handles SET state = 'failed', reconciled_at = NOW(), error_message = 'OpenMausBot task failed', updated_at = NOW()
           WHERE idempotency_key = $1`,
          [row.idempotency_key]
        );
        if (row.work_order_id) {
          await appendLedgerEvent({
            companyId: String(row.company_id),
            eventType: 'work_order.runtime_failed',
            actorId: (row.employee_id as string) ?? null,
            entityType: 'work_order',
            entityId: String(row.work_order_id),
            payload: { taskRef }
          });
        }
        continue;
      }

      if (outcome.state !== 'completed' || !outcome.result || !outcome.usage) continue;
      completed += 1;

      const { result, usage } = outcome;
      await pool.query(
        `UPDATE runtime_task_handles
         SET state = 'completed',
             output_text = $2,
             prompt_tokens = $3,
             completion_tokens = $4,
             cached_tokens = $5,
             cost_usd = $6,
             latency_ms = $7,
             completed_at = COALESCE(completed_at, NOW()),
             reconciled_at = NOW(),
             updated_at = NOW()
         WHERE idempotency_key = $1`,
        [
          row.idempotency_key,
          result.summary,
          usage.promptTokens,
          usage.completionTokens,
          usage.cachedTokens ?? 0,
          usage.costUsd,
          usage.latencyMs
        ]
      );

      if (row.work_order_id) {
        const woRes = await pool.query(
          `SELECT id, code, assignee_id, result_summary, status FROM work_orders WHERE id = $1`,
          [row.work_order_id]
        );
        const wo = woRes.rows[0];
        if (wo && !isPlaceholderSummary(result.summary)) {
          await pool.query(
            `UPDATE work_orders
             SET result_summary = $2,
                 process_trace = $3::jsonb,
                 cost_usd = cost_usd + $4,
                 duration_sec = duration_sec + GREATEST(1, ROUND($5 / 1000.0)::int),
                 last_heartbeat_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1`,
            [
              wo.id,
              result.summary,
              JSON.stringify(result.processTrace),
              usage.costUsd,
              usage.latencyMs
            ]
          );

          const empRes = row.employee_id
            ? await pool.query(`SELECT department_id, model_profile FROM employees WHERE id = $1`, [row.employee_id])
            : { rows: [] as Array<{ department_id: string | null; model_profile: string }> };
          const emp = empRes.rows[0];

          await pool.query(
            `INSERT INTO cost_records (
               company_id, employee_id, department_id, work_order_id, provider,
               model_requested, model_actual, fallback_used, prompt_tokens, completion_tokens, cost_usd, latency_ms
             ) VALUES ($1,$2,$3,$4,'runtime:openmausbot',$5,$6,FALSE,$7,$8,$9,$10)`,
            [
              row.company_id,
              row.employee_id ?? wo.assignee_id,
              emp?.department_id ?? null,
              wo.id,
              emp?.model_profile || row.model_requested,
              usage.modelActual,
              usage.promptTokens,
              usage.completionTokens,
              usage.costUsd,
              usage.latencyMs
            ]
          );

          // Auto-record runtime execution receipt evidence if not yet attached for this thread
          const evUri = result.evidences[0]?.uriOrPath || `openmausbot://${taskRef}`;
          const existsEv = await pool.query(
            `SELECT 1 FROM work_order_evidences WHERE work_order_id = $1 AND uri_or_path = $2 LIMIT 1`,
            [wo.id, evUri]
          );
          if (!existsEv.rowCount && result.evidences[0]) {
            const ev = result.evidences[0];
            await pool.query(
              `INSERT INTO work_order_evidences (company_id, work_order_id, submitted_by, evidence_type, title, uri_or_path, content_excerpt, checksum_sha256)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
              [
                row.company_id,
                wo.id,
                row.employee_id ?? wo.assignee_id,
                ev.evidenceType,
                ev.title,
                ev.uriOrPath,
                ev.contentExcerpt,
                sha256Hex(`${ev.uriOrPath}:${ev.contentExcerpt}`)
              ]
            );
          }

          await appendLedgerEvent({
            companyId: String(row.company_id),
            eventType: 'work_order.runtime_completed',
            actorId: (row.employee_id as string) ?? wo.assignee_id,
            entityType: 'work_order',
            entityId: wo.id,
            payload: {
              code: wo.code,
              taskRef,
              modelActual: usage.modelActual,
              promptTokens: usage.promptTokens,
              completionTokens: usage.completionTokens,
              cachedTokens: usage.cachedTokens ?? 0,
              costUsd: usage.costUsd,
              costEstimated: usage.costEstimated ?? true
            }
          });
        }
      }
    }
  } finally {
    reconciling = false;
  }

  return { checked, completed, failed };
}

export async function registerRuntimeOpsRoutes(
  app: FastifyInstance,
  runtimeRegistry: RuntimeAdapterRegistry
): Promise<void> {
  // List persisted runtime task handles (observability)
  app.get('/api/runtime/tasks', async (req) => {
    const actor = await resolveContext(req);
    const res = await pool.query(
      `SELECT h.*, w.code AS work_order_code, e.name AS employee_name, e.code AS employee_code
       FROM runtime_task_handles h
       LEFT JOIN work_orders w ON w.id = h.work_order_id
       LEFT JOIN employees e ON e.id = h.employee_id
       WHERE h.company_id = $1
       ORDER BY h.updated_at DESC
       LIMIT 40`,
      [actor.companyId]
    );
    return { tasks: res.rows };
  });

  // Trigger async reconciliation immediately
  app.post('/api/runtime/reconcile', async () => {
    const result = await reconcilePendingRuntimeTasks(runtimeRegistry);
    return { ok: true, ...result };
  });

  // Probe live OpenMausBot bots and emit genuine heartbeat ledger events for verified online employees
  app.post('/api/runtime/probe-heartbeats', async () => {
    const result = await probeLiveEmployeeHeartbeats(runtimeRegistry, true);
    return { ok: true, ...result };
  });

  // Sync all active AI employees (excluding human director!) into OpenMausBot grouped by floor & department
  app.post('/api/runtime/sync-bots', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;

    const empsRes = await pool.query(
      `SELECT e.id, e.code, e.name, e.title, e.model_profile, e.system_prompt,
              d.floor_no, d.name AS department_name
       FROM employees e
       JOIN departments d ON d.id = e.department_id
       WHERE e.company_id = $1 AND e.active = TRUE AND e.is_human = FALSE
         AND e.code NOT LIKE 'EMP-CLONE-%'
       ORDER BY d.floor_no DESC, e.code ASC`,
      [actor.companyId]
    );

    const payload = empsRes.rows.map((e) => ({
      employeeId: e.id as string,
      employeeCode: e.code as string,
      employeeName: e.name as string,
      employeeTitle: e.title as string,
      floorNo: Number(e.floor_no),
      departmentName: e.department_name as string,
      groupLabel: `${e.floor_no}F-${e.department_name}`,
      modelProfile: e.model_profile as string,
      systemPrompt: e.system_prompt as string
    }));

    const omb = runtimeRegistry.getOpenMausBot();
    const synced = await omb.syncBots(payload);

    for (const s of synced) {
      await pool.query(
        `UPDATE employees SET omb_bot_id = $2, omb_group_label = $3, updated_at = NOW() WHERE id = $1`,
        [s.employeeId, s.botId, s.groupLabel]
      );
    }

    const byFloor: Record<string, number> = {};
    for (const s of synced) {
      byFloor[s.groupLabel] = (byFloor[s.groupLabel] || 0) + 1;
    }

    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'runtime.bots_synced',
      actorId: actor.employeeId || null,
      entityType: 'company',
      entityId: actor.companyId,
      payload: {
        mode: omb.getMode(),
        totalSynced: synced.length,
        created: synced.filter((s) => s.action === 'created').length,
        updated: synced.filter((s) => s.action === 'updated').length,
        existing: synced.filter((s) => s.action === 'existing').length,
        byFloor
      }
    });

    return {
      ok: true,
      mode: omb.getMode(),
      totalSynced: synced.length,
      created: synced.filter((s) => s.action === 'created').length,
      updated: synced.filter((s) => s.action === 'updated').length,
      existing: synced.filter((s) => s.action === 'existing').length,
      byFloor,
      bots: synced
    };
  });

  // Start lightweight background reconciliation + genuine liveness probe only outside isolated unit tests
  if (process.env.NODE_ENV !== 'test' && process.env.DISABLE_RUNTIME_RECONCILER !== 'true') {
    const timer = setInterval(() => {
      reconcilePendingRuntimeTasks(runtimeRegistry).catch(() => undefined);
    }, 6000);
    timer.unref?.();

    const startupProbe = setTimeout(() => {
      probeLiveEmployeeHeartbeats(runtimeRegistry, false).catch(() => undefined);
    }, 2500);
    startupProbe.unref?.();

    const heartbeatTimer = setInterval(() => {
      probeLiveEmployeeHeartbeats(runtimeRegistry, false).catch(() => undefined);
      expireStaleApprovals().catch(() => undefined);
    }, 5 * 60 * 1000);
    heartbeatTimer.unref?.();

    app.addHook('onClose', async () => {
      clearInterval(timer);
      clearTimeout(startupProbe);
      clearInterval(heartbeatTimer);
    });
  }
}
