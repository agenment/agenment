import crypto from 'node:crypto';
import os from 'node:os';
import type pg from 'pg';
import {
  appendServiceLedgerEvent,
  createServiceInboxItem,
  floorToMinuteIso,
  getNextCronDate,
  matchesCron,
  parseCronExpression,
  signGatewayAssertion
} from '@agenment/service-kit';

export interface CronTickOutcome {
  evaluatedAt: string;
  runnerInstance: string;
  checkedCount: number;
  triggeredCount: number;
  skippedDuplicateCount: number;
  runs: Array<{
    scheduleId: string;
    scheduleTitle: string;
    runId: string;
    status: string;
    detail: string;
    triggeredWorkflowRunId: string | null;
    triggeredWorkOrderId: string | null;
  }>;
}

export interface CronSchedulerOptions {
  pool: pg.Pool;
  coreApiUrl?: string;
  runnerInstance?: string;
  onTriggerWorkflow?: (params: {
    companyId: string;
    workflowId: string;
    scheduleId: string;
    scheduleTitle: string;
    scheduledFor: string;
  }) => Promise<{ runId: string; status: string } | null>;
}

async function allocateScheduledWorkOrderCode(client: pg.PoolClient, companyId: string): Promise<string> {
  const year = new Date().getFullYear();
  const scope = `work_order:${year}`;
  const existing = await client.query(
    `SELECT last_value FROM company_code_counters WHERE company_id = $1 AND scope = $2`,
    [companyId, scope]
  );
  if (!existing.rowCount) {
    const base = await client.query(
      `SELECT COALESCE(MAX(NULLIF(substring(code FROM '(\\d+)$'), '')::int), 0) AS max_val
       FROM work_orders WHERE company_id = $1 AND code LIKE $2`,
      [companyId, `WO-${year}-%`]
    );
    await client.query(
      `INSERT INTO company_code_counters (company_id, scope, last_value)
       VALUES ($1, $2, $3)
       ON CONFLICT (company_id, scope) DO UPDATE
       SET last_value = GREATEST(company_code_counters.last_value, EXCLUDED.last_value)`,
      [companyId, scope, Number(base.rows[0]?.max_val || 0)]
    );
  }
  const res = await client.query(
    `INSERT INTO company_code_counters (company_id, scope, last_value)
     VALUES ($1, $2, 1)
     ON CONFLICT (company_id, scope) DO UPDATE
     SET last_value = company_code_counters.last_value + 1,
         updated_at = NOW()
     RETURNING last_value::int`,
    [companyId, scope]
  );
  const seq = Number(res.rows[0].last_value);
  return `WO-${year}-${String(seq).padStart(3, '0')}`;
}

export async function executeScheduleSlot(
  opts: CronSchedulerOptions,
  schedule: {
    id: string;
    company_id: string;
    employee_id: string;
    title: string;
    cron_expr: string;
    workflow_id: string | null;
  },
  params: {
    scheduledForIso: string;
    triggerMode: 'cron' | 'manual';
  }
): Promise<{
  claimed: boolean;
  run?: {
    scheduleId: string;
    scheduleTitle: string;
    runId: string;
    status: string;
    detail: string;
    triggeredWorkflowRunId: string | null;
    triggeredWorkOrderId: string | null;
  };
}> {
  const runnerInstance = opts.runnerInstance || `${os.hostname()}-${process.pid}`;
  const client = await opts.pool.connect();

  let runId = '';
  try {
    await client.query('BEGIN');
    // Atomic distributed lock across N horizontal replicas: UNIQUE(schedule_id, scheduled_for)
    const claimRes = await client.query(
      `INSERT INTO schedule_runs (company_id, schedule_id, scheduled_for, trigger_mode, status, runner_instance, detail)
       VALUES ($1,$2,$3::timestamptz,$4,'running',$5,'已获取分布式槽位锁，正在执行调度任务')
       ON CONFLICT (schedule_id, scheduled_for) DO NOTHING
       RETURNING id`,
      [schedule.company_id, schedule.id, params.scheduledForIso, params.triggerMode, runnerInstance]
    );
    if (!claimRes.rowCount) {
      await client.query('COMMIT');
      return { claimed: false };
    }
    runId = String(claimRes.rows[0].id);

    const nextRun = (() => {
      try {
        return getNextCronDate(schedule.cron_expr, new Date(params.scheduledForIso));
      } catch {
        return null;
      }
    })();

    await client.query(
      `UPDATE schedules SET last_triggered_at = NOW(), next_run_at = $2 WHERE id = $1`,
      [schedule.id, nextRun ? nextRun.toISOString() : null]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  let triggeredWorkflowRunId: string | null = null;
  let triggeredWorkOrderId: string | null = null;
  let finalStatus: 'completed' | 'failed' = 'completed';
  let detail = '';

  try {
    if (schedule.workflow_id) {
      if (opts.onTriggerWorkflow) {
        const wfOutcome = await opts.onTriggerWorkflow({
          companyId: schedule.company_id,
          workflowId: schedule.workflow_id,
          scheduleId: schedule.id,
          scheduleTitle: schedule.title,
          scheduledFor: params.scheduledForIso
        });
        if (wfOutcome) {
          triggeredWorkflowRunId = wfOutcome.runId;
          detail = `分布式定时调度已触发工作流执行（run=${wfOutcome.runId}，状态=${wfOutcome.status}）`;
        }
      } else if (opts.coreApiUrl) {
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          'x-company-id': schedule.company_id,
          ...signGatewayAssertion({
            companyId: schedule.company_id,
            authSource: 'service_token',
            isPlatformAdmin: true
          })
        };
        const res = await fetch(`${opts.coreApiUrl.replace(/\/$/, '')}/api/workflows/${schedule.workflow_id}/trigger`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            triggerSource: 'schedule',
            payload: { scheduleId: schedule.id, scheduleTitle: schedule.title, scheduledFor: params.scheduledForIso }
          }),
          signal: AbortSignal.timeout(15000)
        });
        if (res.ok) {
          const data = (await res.json()) as { runId?: string; status?: string };
          triggeredWorkflowRunId = data.runId || null;
          detail = `已通过控制面触发工作流（run=${data.runId || 'ok'}，状态=${data.status || 'completed'}）`;
        }
      }
    }

    // If no published workflow ran, materialize an actionable scheduled work order for the assigned employee
    if (!triggeredWorkflowRunId) {
      const woClient = await opts.pool.connect();
      try {
        await woClient.query('BEGIN');
        const code = await allocateScheduledWorkOrderCode(woClient, schedule.company_id);
        const idemKey = `cron_${schedule.id}_${params.scheduledForIso}`;
        const dueAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
        const woRes = await woClient.query(
          `INSERT INTO work_orders (
             company_id, code, title, raw_request, deliverable_spec, due_at, acceptance_criteria,
             acceptance_locked, status, source_type, assignee_id, idempotency_key
           ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,TRUE,'intake','workflow',$8,$9)
           ON CONFLICT (company_id, idempotency_key) DO UPDATE SET updated_at = NOW()
           RETURNING id, code`,
          [
            schedule.company_id,
            code,
            `[定时] ${schedule.title}`,
            `由分布式 Cron 调度器按计划「${schedule.cron_expr}」于 ${params.scheduledForIso} 自动派发`,
            `完成例行任务「${schedule.title}」并提交可核验交付证据`,
            dueAt,
            JSON.stringify(['按时完成例行交付物', '附带可核验运行日志或统计出处']),
            schedule.employee_id,
            idemKey
          ]
        );
        triggeredWorkOrderId = String(woRes.rows[0].id);
        detail = `已自动生成定时工单 ${woRes.rows[0].code} 并投递至责任岗位收件箱`;
        await createServiceInboxItem(woClient, {
          companyId: schedule.company_id,
          recipientEmployeeId: schedule.employee_id,
          category: 'assigned',
          entityType: 'work_order',
          entityId: triggeredWorkOrderId,
          title: `定时排班触发：${schedule.title}`,
          summary: `工单 ${woRes.rows[0].code} 已按 Cron（${schedule.cron_expr}）自动创建`,
          priority: 'normal'
        });
        await woClient.query('COMMIT');
      } catch (err) {
        await woClient.query('ROLLBACK');
        throw err;
      } finally {
        woClient.release();
      }
    }
  } catch (err) {
    finalStatus = 'failed';
    detail = err instanceof Error ? err.message : '定时任务执行失败';
  }

  await opts.pool.query(
    `UPDATE schedule_runs
     SET status = $2, triggered_workflow_run_id = $3, triggered_work_order_id = $4, detail = $5, finished_at = NOW()
     WHERE id = $1`,
    [runId, finalStatus, triggeredWorkflowRunId, triggeredWorkOrderId, detail]
  );

  await appendServiceLedgerEvent(opts.pool, {
    companyId: schedule.company_id,
    eventType: finalStatus === 'completed' ? 'schedule.cron_triggered' : 'schedule.cron_failed',
    actorId: schedule.employee_id,
    entityType: 'schedule',
    entityId: schedule.id,
    payload: {
      runId,
      title: schedule.title,
      cronExpr: schedule.cron_expr,
      scheduledFor: params.scheduledForIso,
      triggerMode: params.triggerMode,
      runnerInstance,
      triggeredWorkflowRunId,
      triggeredWorkOrderId,
      detail
    }
  });

  return {
    claimed: true,
    run: {
      scheduleId: schedule.id,
      scheduleTitle: schedule.title,
      runId,
      status: finalStatus,
      detail,
      triggeredWorkflowRunId,
      triggeredWorkOrderId
    }
  };
}

export async function runDistributedCronTick(
  opts: CronSchedulerOptions,
  params?: { companyId?: string; at?: Date }
): Promise<CronTickOutcome> {
  const now = params?.at ?? new Date();
  const slotIso = floorToMinuteIso(now);
  const runnerInstance = opts.runnerInstance || `${os.hostname()}-${process.pid}-${crypto.randomBytes(2).toString('hex')}`;

  const qParams: unknown[] = [];
  let compFilter = '';
  if (params?.companyId) {
    qParams.push(params.companyId);
    compFilter = ` AND s.company_id = $1`;
  }

  const schedRes = await opts.pool.query(
    `SELECT s.id, s.company_id, s.employee_id, s.title, s.cron_expr, s.workflow_id
     FROM schedules s
     JOIN employees e ON e.id = s.employee_id AND e.active = TRUE
     WHERE s.enabled = TRUE ${compFilter}`,
    qParams
  );

  let triggeredCount = 0;
  let skippedDuplicateCount = 0;
  const runs: CronTickOutcome['runs'] = [];

  for (const s of schedRes.rows) {
    let matches = false;
    try {
      const parsed = parseCronExpression(String(s.cron_expr));
      matches = matchesCron(parsed, now);
    } catch {
      continue;
    }
    if (!matches) continue;

    const res = await executeScheduleSlot(
      { ...opts, runnerInstance },
      {
        id: String(s.id),
        company_id: String(s.company_id),
        employee_id: String(s.employee_id),
        title: String(s.title),
        cron_expr: String(s.cron_expr),
        workflow_id: s.workflow_id ? String(s.workflow_id) : null
      },
      { scheduledForIso: slotIso, triggerMode: 'cron' }
    );
    if (res.claimed && res.run) {
      triggeredCount += 1;
      runs.push(res.run);
    } else {
      skippedDuplicateCount += 1;
    }
  }

  return {
    evaluatedAt: slotIso,
    runnerInstance,
    checkedCount: schedRes.rowCount ?? 0,
    triggeredCount,
    skippedDuplicateCount,
    runs
  };
}

export function startDistributedCronLoop(opts: CronSchedulerOptions, intervalMs = 15000): { stop: () => void } {
  let stopped = false;
  let running = false;
  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      await runDistributedCronTick(opts);
    } catch {
      // retry next tick
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    }
  };
}
