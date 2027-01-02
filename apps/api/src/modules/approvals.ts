import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { formatApprovalStatus, formatRoleLabel } from '@agenment/shared';
import { pool, withTx } from '../db/pool.js';
import { requireRoles, resolveContext, type RequestActor } from '../lib/auth.js';
import { auditedFetch } from '../lib/egress.js';
import { appendLedgerEvent, createInboxNotification } from '../lib/events.js';
import { assertUuidParam, assertWorkOrderInCompany } from '../lib/tenant.js';
import { reconcileWorkOrderBlockers, transitionWorkOrder } from '../lib/work-order-state.js';
import { resumeWorkflowRunAfterApproval } from './workflows.js';

interface ApprovalChainStepDef {
  stepOrder: number;
  label: string;
  approverType: 'project_lead' | 'dept_manager' | 'security_auditor' | 'boss' | 'employee';
  employeeId?: string;
}

export async function pushFeishuCard(
  companyId: string,
  title: string,
  body: string,
  payload: Record<string, unknown>
): Promise<boolean> {
  const webhook = process.env.FEISHU_WEBHOOK_URL?.trim();
  let delivered = true;
  if (webhook) {
    const res = await auditedFetch({
      companyId,
      url: webhook,
      method: 'POST',
      purpose: 'feishu_card_push',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        msg_type: 'interactive',
        card: {
          header: { title: { tag: 'plain_text', content: title } },
          elements: [{ tag: 'markdown', content: body }]
        }
      })
    });
    delivered = res.allowed && (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300;
  }
  await pool.query(
    `INSERT INTO feishu_dispatches (company_id, direction, message_type, title, body, payload_json, delivered)
     VALUES ($1,'outbound','interactive_card',$2,$3,$4::jsonb,$5)`,
    [companyId, title, body, JSON.stringify(payload), delivered]
  );
  return delivered;
}

async function resolveStepApproverId(
  client: pg.PoolClient,
  opts: {
    companyId: string;
    approverType: ApprovalChainStepDef['approverType'];
    employeeId?: string;
    requesterId: string | null;
    projectId: string | null;
  }
): Promise<string | null> {
  if (opts.approverType === 'employee' && opts.employeeId) {
    const r = await client.query(
      `SELECT id FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE LIMIT 1`,
      [opts.employeeId, opts.companyId]
    );
    if (r.rowCount) return r.rows[0].id;
  }

  if (opts.approverType === 'project_lead' && opts.projectId) {
    const r = await client.query(
      `SELECT lead_employee_id FROM projects WHERE id = $1 AND company_id = $2 AND lead_employee_id IS NOT NULL LIMIT 1`,
      [opts.projectId, opts.companyId]
    );
    if (r.rowCount) return r.rows[0].lead_employee_id;
  }

  if (opts.approverType === 'dept_manager' && opts.requesterId) {
    const r = await client.query(
      `SELECT COALESCE(
         e.manager_id,
         (SELECT m.id FROM employees m WHERE m.company_id = e.company_id AND m.department_id = e.department_id AND m.role_type = 'manager' AND m.active = TRUE AND m.id <> e.id LIMIT 1)
       ) AS mgr_id
       FROM employees e WHERE e.id = $1 AND e.company_id = $2`,
      [opts.requesterId, opts.companyId]
    );
    if (r.rows[0]?.mgr_id) return r.rows[0].mgr_id;
  }

  if (opts.approverType === 'security_auditor') {
    const r = await client.query(
      `SELECT id FROM employees
       WHERE company_id = $1 AND active = TRUE AND role_type = 'reviewer'
       ORDER BY CASE WHEN title LIKE '%安全%' OR title LIKE '%审计%' THEN 0 ELSE 1 END, created_at ASC
       LIMIT 1`,
      [opts.companyId]
    );
    if (r.rowCount) return r.rows[0].id;
  }

  const boss = await client.query(
    `SELECT id FROM employees WHERE company_id = $1 AND role_type = 'boss' AND active = TRUE ORDER BY created_at ASC LIMIT 1`,
    [opts.companyId]
  );
  return boss.rows[0]?.id ?? null;
}

async function notifyApproverAndDelegates(
  client: pg.PoolClient,
  opts: {
    companyId: string;
    approverId: string | null;
    approvalId: string;
    title: string;
    summary: string;
  }
): Promise<void> {
  if (!opts.approverId) return;
  await createInboxNotification(
    {
      companyId: opts.companyId,
      recipientEmployeeId: opts.approverId,
      category: 'approval',
      entityType: 'approval_request',
      entityId: opts.approvalId,
      title: opts.title,
      summary: opts.summary,
      priority: 'high'
    },
    client
  );

  const delegs = await client.query(
    `SELECT delegate_employee_id FROM approval_delegations
     WHERE company_id = $1 AND delegator_employee_id = $2 AND active = TRUE AND starts_at <= NOW() AND ends_at >= NOW()`,
    [opts.companyId, opts.approverId]
  );
  for (const d of delegs.rows) {
    await createInboxNotification(
      {
        companyId: opts.companyId,
        recipientEmployeeId: String(d.delegate_employee_id),
        category: 'delegated',
        entityType: 'approval_request',
        entityId: opts.approvalId,
        title: `代理审批：${opts.title}`,
        summary: opts.summary,
        priority: 'high',
        metadata: { delegatedFrom: opts.approverId }
      },
      client
    );
  }
}

/**
 * Scans pending approval requests past their policy's `auto_reject_after_min` deadline,
 * expires them atomically, updates linked work orders/items & workflow runs, and logs to ledger.
 */
export async function expireStaleApprovals(companyId?: string): Promise<Array<{ id: string; company_id: string }>> {
  const params: unknown[] = [];
  const companyFilter = companyId ? `AND ar.company_id = $1` : '';
  if (companyId) params.push(companyId);

  const staleRes = await pool.query(
    `SELECT ar.id, ar.company_id, ar.work_order_id, ar.workflow_run_id, ar.action_type,
            COALESCE(p.auto_reject_after_min, 1440) AS auto_reject_after_min
     FROM approval_requests ar
     LEFT JOIN approval_policies p ON p.id = ar.policy_id
     WHERE ar.status = 'pending'
       ${companyFilter}
       AND ar.created_at + (COALESCE(p.auto_reject_after_min, 1440) || ' minutes')::interval < NOW()`,
    params
  );

  const expired: Array<{ id: string; company_id: string }> = [];
  for (const row of staleRes.rows) {
    const done = await withTx(async (client) => {
      const upd = await client.query(
        `UPDATE approval_requests
         SET status = 'expired',
             decision_note = '超过审批超时阈值，系统自动过期失效',
             decided_at = NOW()
         WHERE id = $1 AND company_id = $2 AND status = 'pending'
         RETURNING id, company_id, work_order_id, workflow_run_id`,
        [row.id, row.company_id]
      );
      if (!upd.rowCount) return null;
      await client.query(
        `UPDATE approval_request_steps SET status = 'skipped' WHERE approval_request_id = $1 AND status IN ('pending', 'waiting')`,
        [row.id]
      );
      const ar = upd.rows[0];
      if (ar.work_order_id) {
        const woCheck = await client.query(
          `SELECT status FROM work_orders WHERE id = $1 AND company_id = $2`,
          [ar.work_order_id, ar.company_id]
        );
        if (woCheck.rowCount && woCheck.rows[0].status !== 'delivered') {
          await transitionWorkOrder(client, {
            companyId: ar.company_id,
            workOrderId: ar.work_order_id,
            toStatus: 'rejected',
            allowSameState: true
          }).catch(() => undefined);
        }
      }
      if (ar.workflow_run_id) {
        await client.query(
          `UPDATE workflow_node_runs
           SET status = 'rejected',
               output_json = jsonb_set(COALESCE(output_json, '{}'::jsonb), '{decisionNote}', '"审批超时自动失效"'::jsonb),
               finished_at = NOW()
           WHERE workflow_run_id = $1 AND approval_request_id = $2 AND status = 'waiting_approval'`,
          [ar.workflow_run_id, ar.id]
        );
        await client.query(
          `UPDATE workflow_runs SET status = 'cancelled', finished_at = NOW()
           WHERE id = $1 AND company_id = $2 AND status = 'waiting_approval'`,
          [ar.workflow_run_id, ar.company_id]
        );
      }
      await appendLedgerEvent({
        companyId: ar.company_id,
        eventType: 'approval.expired',
        actorId: null,
        entityType: 'approval_request',
        entityId: ar.id,
        payload: { actionType: row.action_type, autoRejectAfterMin: row.auto_reject_after_min }
      }, client);
      return { id: ar.id as string, company_id: ar.company_id as string };
    });
    if (done) expired.push(done);
  }
  return expired;
}

/**
 * Shared atomic multi-level approval decision handler used by Web `/api/approvals/:id/decide`,
 * Personal Inbox inline actions, and Feishu `/api/feishu/card-action`.
 * Supports multi-step chains, active out-of-office delegations, and boss fast-track override.
 */
export async function decideApprovalRequest(opts: {
  actor: RequestActor;
  approvalId: string;
  decision: 'approved' | 'rejected';
  note: string;
  eventPrefix?: 'approval' | 'feishu.approval';
}): Promise<{
  approval: Record<string, unknown>;
  stepAdvanced?: boolean;
  steps?: Array<Record<string, unknown>>;
  delegatedFromId?: string | null;
  workOrderState?: { status: string; remainingApprovals: number; remainingEscalations: number } | null;
  workflowResumed?: { status: string; stepsCount: number } | null;
}> {
  const approvalId = assertUuidParam(opts.approvalId, '审批请求 ID');

  const txResult = await withTx(async (client) => {
    const existing = await client.query(
      `SELECT * FROM approval_requests WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [approvalId, opts.actor.companyId]
    );
    if (!existing.rowCount) {
      throw Object.assign(new Error('审批记录不存在或不属于当前公司'), { statusCode: 404, code: 'approval_not_found' });
    }
    const ar = existing.rows[0];
    if (ar.status !== 'pending') {
      throw Object.assign(
        new Error(`该批准请求已处理（当前状态：${formatApprovalStatus(ar.status)}），禁止重复修改`),
        { statusCode: 400, code: 'already_decided' }
      );
    }

    const stepsRes = await client.query(
      `SELECT * FROM approval_request_steps WHERE approval_request_id = $1 ORDER BY step_order ASC FOR UPDATE`,
      [approvalId]
    );
    const steps = stepsRes.rows;
    const currentStep = steps.find((s) => s.status === 'pending') || null;
    const isBoss = opts.actor.roleType === 'boss' || opts.actor.orgRole === 'owner' || opts.actor.orgRole === 'admin';

    // Verify caller authorization for the current step (assigned approver, active delegate, or boss override)
    let delegatedFromId: string | null = null;
    if (currentStep) {
      const assignedId = currentStep.assigned_approver_id as string | null;
      const isDirectApprover = Boolean(assignedId && opts.actor.employeeId && assignedId === opts.actor.employeeId);
      if (!isDirectApprover && !isBoss) {
        if (assignedId && opts.actor.employeeId) {
          const delCheck = await client.query(
            `SELECT delegator_employee_id FROM approval_delegations
             WHERE company_id = $1 AND delegator_employee_id = $2 AND delegate_employee_id = $3
               AND active = TRUE AND starts_at <= NOW() AND ends_at >= NOW()
             LIMIT 1`,
            [opts.actor.companyId, assignedId, opts.actor.employeeId]
          );
          if (delCheck.rowCount) {
            delegatedFromId = String(delCheck.rows[0].delegator_employee_id);
          }
        }
        if (!delegatedFromId) {
          throw Object.assign(
            new Error(`当前岗位角色「${formatRoleLabel(opts.actor.roleType)}」不是本节点指定审批人或代理人，无权审批`),
            { statusCode: 403, code: 'forbidden_role' }
          );
        }
      }
    } else if (!isBoss) {
      // Legacy approval request without multi-step rows: check assigned_approver_id / delegation / boss
      const assignedId = ar.assigned_approver_id as string | null;
      if (assignedId && opts.actor.employeeId) {
        const delCheck = await client.query(
          `SELECT delegator_employee_id FROM approval_delegations
           WHERE company_id = $1 AND delegator_employee_id = $2 AND delegate_employee_id = $3
             AND active = TRUE AND starts_at <= NOW() AND ends_at >= NOW()
           LIMIT 1`,
          [opts.actor.companyId, assignedId, opts.actor.employeeId]
        );
        if (delCheck.rowCount) delegatedFromId = String(delCheck.rows[0].delegator_employee_id);
      }
      if (!delegatedFromId && (!assignedId || assignedId !== opts.actor.employeeId)) {
        throw Object.assign(
          new Error(`当前岗位角色「${formatRoleLabel(opts.actor.roleType)}」无权执行审批操作，仅允许指定审批人或总经理`),
          { statusCode: 403, code: 'forbidden_role' }
        );
      }
    }

    // Multi-step progression when approved
    if (opts.decision === 'approved' && currentStep) {
      await client.query(
        `UPDATE approval_request_steps
         SET status = 'approved', decided_by_id = $2, delegated_from_id = $3, decision_note = $4, decided_at = NOW()
         WHERE id = $1`,
        [currentStep.id, opts.actor.employeeId || null, delegatedFromId, opts.note]
      );

      const remainingWaiting = steps.filter((s) => s.step_order > currentStep.step_order && s.status === 'waiting');
      const onlyBossRemaining = remainingWaiting.length > 0 && remainingWaiting.every((s) => s.approver_type === 'boss');

      if (remainingWaiting.length > 0 && !(isBoss && onlyBossRemaining)) {
        const nextStep = remainingWaiting[0];
        await client.query(`UPDATE approval_request_steps SET status = 'pending' WHERE id = $1`, [nextStep.id]);
        const updatedReq = await client.query(
          `UPDATE approval_requests
           SET current_step_order = $2, assigned_approver_id = $3
           WHERE id = $1 RETURNING *`,
          [approvalId, nextStep.step_order, nextStep.assigned_approver_id]
        );
        await notifyApproverAndDelegates(client, {
          companyId: opts.actor.companyId,
          approverId: nextStep.assigned_approver_id,
          approvalId,
          title: `多级审批待办（第 ${nextStep.step_order}/${steps.length} 级）：${nextStep.label}`,
          summary: String(ar.summary || '')
        });
        await appendLedgerEvent({
          companyId: opts.actor.companyId,
          eventType: 'approval.step_approved',
          actorId: opts.actor.employeeId || null,
          entityType: 'approval_request',
          entityId: approvalId,
          payload: {
            completedStep: currentStep.step_order,
            nextStep: nextStep.step_order,
            nextApproverId: nextStep.assigned_approver_id,
            delegatedFromId,
            note: opts.note
          }
        }, client);
        const refreshedSteps = (await client.query(`SELECT * FROM approval_request_steps WHERE approval_request_id = $1 ORDER BY step_order ASC`, [approvalId])).rows;
        return {
          approval: updatedReq.rows[0],
          stepAdvanced: true,
          steps: refreshedSteps,
          delegatedFromId,
          workOrderState: ar.work_order_id ? { status: 'waiting_approval', remainingApprovals: 1, remainingEscalations: 0 } : null,
          workflowRunId: null
        };
      }

      // Boss fast-track approves remaining boss-only steps in one click
      if (remainingWaiting.length > 0 && isBoss && onlyBossRemaining) {
        await client.query(
          `UPDATE approval_request_steps
           SET status = 'approved', decided_by_id = $2, decision_note = $3, decided_at = NOW()
           WHERE approval_request_id = $1 AND status = 'waiting'`,
          [approvalId, opts.actor.employeeId || null, opts.note || '总经理终审通过']
        );
      }
    } else if (opts.decision === 'rejected' && currentStep) {
      await client.query(
        `UPDATE approval_request_steps
         SET status = 'rejected', decided_by_id = $2, delegated_from_id = $3, decision_note = $4, decided_at = NOW()
         WHERE id = $1`,
        [currentStep.id, opts.actor.employeeId || null, delegatedFromId, opts.note]
      );
      await client.query(
        `UPDATE approval_request_steps SET status = 'skipped' WHERE approval_request_id = $1 AND status = 'waiting'`,
        [approvalId]
      );
    }

    const updated = await client.query(
      `UPDATE approval_requests
       SET status = $2, decided_by = $3, delegated_from_id = COALESCE($6, delegated_from_id), decision_note = $4, decided_at = NOW()
       WHERE id = $1 AND company_id = $5 RETURNING *`,
      [approvalId, opts.decision, opts.actor.employeeId || null, opts.note, opts.actor.companyId, delegatedFromId]
    );

    let workOrderState: { status: string; remainingApprovals: number; remainingEscalations: number } | null = null;
    if (ar.work_order_id) {
      if (opts.decision === 'approved') {
        workOrderState = await reconcileWorkOrderBlockers(client, opts.actor.companyId, ar.work_order_id);
      } else {
        const woCheck = await client.query(
          `SELECT status FROM work_orders WHERE id = $1 AND company_id = $2`,
          [ar.work_order_id, opts.actor.companyId]
        );
        if (woCheck.rowCount && woCheck.rows[0].status !== 'delivered') {
          await transitionWorkOrder(client, {
            companyId: opts.actor.companyId,
            workOrderId: ar.work_order_id,
            toStatus: 'rejected',
            allowSameState: true
          });
          workOrderState = { status: 'rejected', remainingApprovals: 0, remainingEscalations: 0 };
        }
      }
    }

    const evType =
      opts.eventPrefix === 'feishu.approval'
        ? `feishu.approval_${opts.decision}`
        : `approval.${opts.decision}`;
    await appendLedgerEvent({
      companyId: opts.actor.companyId,
      eventType: evType,
      actorId: opts.actor.employeeId || null,
      entityType: 'approval_request',
      entityId: approvalId,
      payload: {
        actionType: ar.action_type,
        decision: opts.decision,
        note: opts.note,
        delegatedFromId,
        workOrderId: ar.work_order_id,
        workflowRunId: ar.workflow_run_id
      }
    }, client);

    const refreshedSteps = (await client.query(`SELECT * FROM approval_request_steps WHERE approval_request_id = $1 ORDER BY step_order ASC`, [approvalId])).rows;
    return {
      approval: updated.rows[0],
      stepAdvanced: false,
      steps: refreshedSteps,
      delegatedFromId,
      workOrderState,
      workflowRunId: ar.workflow_run_id as string | null
    };
  });

  let workflowResumed: { status: string; stepsCount: number } | null = null;
  if (!txResult.stepAdvanced && txResult.workflowRunId) {
    workflowResumed = await resumeWorkflowRunAfterApproval({
      companyId: opts.actor.companyId,
      workflowRunId: txResult.workflowRunId,
      approvalRequestId: approvalId,
      decision: opts.decision,
      note: opts.note,
      actorId: opts.actor.employeeId || null
    });
  }

  return {
    approval: txResult.approval,
    stepAdvanced: txResult.stepAdvanced,
    steps: txResult.steps,
    delegatedFromId: txResult.delegatedFromId,
    workOrderState: txResult.workOrderState,
    workflowResumed
  };
}

export async function registerApprovalRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/approvals/policies', async (req) => {
    const actor = await resolveContext(req);
    const res = await pool.query(
      `SELECT * FROM approval_policies WHERE company_id = $1 ORDER BY created_at ASC`,
      [actor.companyId]
    );
    return { policies: res.rows };
  });

  app.post('/api/approvals/policies', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss'], reply)) return;
    const body = z.object({
      actionType: z.string().min(2),
      displayName: z.string().min(2),
      description: z.string().optional().default(''),
      requireBossApproval: z.boolean().optional().default(true),
      autoRejectAfterMin: z.number().int().positive().optional().default(1440)
    }).parse(req.body);
    const res = await pool.query(
      `INSERT INTO approval_policies (company_id, action_type, display_name, description, require_boss_approval, auto_reject_after_min)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (company_id, action_type) DO UPDATE
       SET display_name = EXCLUDED.display_name, description = EXCLUDED.description,
           require_boss_approval = EXCLUDED.require_boss_approval, auto_reject_after_min = EXCLUDED.auto_reject_after_min
       RETURNING *`,
      [actor.companyId, body.actionType, body.displayName, body.description, body.requireBossApproval, body.autoRejectAfterMin]
    );
    return reply.code(201).send({ policy: res.rows[0] });
  });

  app.get('/api/approvals', async (req) => {
    const actor = await resolveContext(req);
    await expireStaleApprovals(actor.companyId).catch(() => undefined);

    const { status } = (req.query as { status?: string }) || {};
    const params: unknown[] = [actor.companyId];
    let filter = '';
    if (status) {
      params.push(status);
      filter = ` AND ar.status = $${params.length}`;
    }
    const res = await pool.query(
      `SELECT ar.*,
              p.display_name AS policy_name,
              p.auto_reject_after_min,
              req_e.name AS requester_name, req_e.title AS requester_title,
              dec_e.name AS decider_name,
              ass_e.name AS assigned_approver_name, ass_e.title AS assigned_approver_title,
              w.code AS work_order_code,
              COALESCE((
                SELECT json_agg(
                  json_build_object(
                    'stepOrder', st.step_order,
                    'label', st.label,
                    'approverType', st.approver_type,
                    'assignedApproverId', st.assigned_approver_id,
                    'assignedApproverName', se.name,
                    'status', st.status,
                    'decidedAt', st.decided_at,
                    'delegatedFromId', st.delegated_from_id
                  ) ORDER BY st.step_order ASC
                )
                FROM approval_request_steps st
                LEFT JOIN employees se ON se.id = st.assigned_approver_id
                WHERE st.approval_request_id = ar.id
              ), '[]'::json) AS steps
       FROM approval_requests ar
       LEFT JOIN approval_policies p ON p.id = ar.policy_id
       LEFT JOIN employees req_e ON req_e.id = ar.requester_id
       LEFT JOIN employees dec_e ON dec_e.id = ar.decided_by
       LEFT JOIN employees ass_e ON ass_e.id = ar.assigned_approver_id
       LEFT JOIN work_orders w ON w.id = ar.work_order_id
       WHERE ar.company_id = $1 ${filter}
       ORDER BY CASE ar.status WHEN 'pending' THEN 0 ELSE 1 END, ar.created_at DESC`,
      params
    );
    return { approvals: res.rows };
  });

  app.post('/api/approvals/scan-expired', async (req) => {
    const actor = await resolveContext(req);
    const expired = await expireStaleApprovals(actor.companyId);
    return { expiredCount: expired.length, expired };
  });

  // Action interceptor: resolves multi-level approval chain by actionType, amount, project & department
  app.post('/api/approvals/request', async (req, reply) => {
    const actor = await resolveContext(req);
    const body = z.object({
      actionType: z.string().min(2),
      workOrderId: z.string().uuid().nullable().optional(),
      projectId: z.string().uuid().nullable().optional(),
      amountUsd: z.number().min(0).optional().default(0),
      summary: z.string().min(2),
      payload: z.record(z.unknown()).optional().default({})
    }).parse(req.body);

    let resolvedProjectId = body.projectId ?? null;
    if (body.workOrderId) {
      const wo = await assertWorkOrderInCompany(actor.companyId, body.workOrderId);
      if (wo.status === 'delivered') {
        return reply.code(400).send({
          error: 'terminal_state_locked',
          message: '已交付工单为终态，禁止重新挂起待批准'
        });
      }
      if (!resolvedProjectId && wo.project_id) resolvedProjectId = wo.project_id;
    }

    const policyRes = await pool.query(
      `SELECT * FROM approval_policies WHERE company_id = $1 AND action_type = $2 AND enabled = TRUE`,
      [actor.companyId, body.actionType]
    );
    const policy = policyRes.rows[0];
    if (!policy || !policy.require_boss_approval) {
      return { gated: false, status: 'auto_allowed', message: '该动作未设批准红线，可直接执行' };
    }

    const { approval, steps } = await withTx(async (client) => {
      if (body.workOrderId) {
        await transitionWorkOrder(client, {
          companyId: actor.companyId,
          workOrderId: body.workOrderId,
          toStatus: 'waiting_approval',
          allowSameState: true
        });
      }

      // Match highest-priority approval chain for this company, actionType, amount, project & department
      const chainRes = await client.query(
        `SELECT * FROM approval_chains
         WHERE company_id = $1
           AND action_type = $2
           AND enabled = TRUE
           AND min_amount_usd <= $3
           AND (project_id IS NULL OR project_id = $4::uuid)
           AND (department_id IS NULL OR department_id = $5::uuid)
         ORDER BY
           CASE WHEN project_id IS NOT NULL THEN 0 ELSE 1 END,
           CASE WHEN department_id IS NOT NULL THEN 0 ELSE 1 END,
           min_amount_usd DESC,
           priority ASC
         LIMIT 1`,
        [actor.companyId, body.actionType, body.amountUsd, resolvedProjectId, actor.departmentId]
      );

      let stepDefs: ApprovalChainStepDef[] = [];
      if (chainRes.rowCount && Array.isArray(chainRes.rows[0].steps_json) && chainRes.rows[0].steps_json.length > 0) {
        stepDefs = chainRes.rows[0].steps_json as ApprovalChainStepDef[];
      } else {
        stepDefs = [{ stepOrder: 1, label: '总经理终审批准', approverType: 'boss' }];
      }

      const resolvedSteps: Array<ApprovalChainStepDef & { assignedApproverId: string | null }> = [];
      for (let i = 0; i < stepDefs.length; i++) {
        const s = stepDefs[i];
        const approverId = await resolveStepApproverId(client, {
          companyId: actor.companyId,
          approverType: s.approverType,
          employeeId: s.employeeId,
          requesterId: actor.employeeId || null,
          projectId: resolvedProjectId
        });
        resolvedSteps.push({ ...s, stepOrder: i + 1, assignedApproverId: approverId });
      }

      const firstApproverId = resolvedSteps[0]?.assignedApproverId ?? null;
      const created = await client.query(
        `INSERT INTO approval_requests (
           company_id, policy_id, action_type, work_order_id, project_id, amount_usd,
           requester_id, summary, payload_json, status, pushed_channels,
           current_step_order, total_steps, assigned_approver_id
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,'pending','["feishu_card","mobile_push"]'::jsonb,1,$10,$11)
         RETURNING *`,
        [
          actor.companyId,
          policy.id,
          body.actionType,
          body.workOrderId ?? null,
          resolvedProjectId,
          body.amountUsd,
          actor.employeeId || null,
          body.summary,
          JSON.stringify(body.payload),
          resolvedSteps.length,
          firstApproverId
        ]
      );
      const approvalRow = created.rows[0];

      const insertedSteps: Array<Record<string, unknown>> = [];
      for (const rs of resolvedSteps) {
        const stRes = await client.query(
          `INSERT INTO approval_request_steps (
             approval_request_id, company_id, step_order, label, approver_type, assigned_approver_id, status
           ) VALUES ($1,$2,$3,$4,$5,$6,$7)
           RETURNING *`,
          [
            approvalRow.id,
            actor.companyId,
            rs.stepOrder,
            rs.label,
            rs.approverType,
            rs.assignedApproverId,
            rs.stepOrder === 1 ? 'pending' : 'waiting'
          ]
        );
        insertedSteps.push(stRes.rows[0]);
      }

      await notifyApproverAndDelegates(client, {
        companyId: actor.companyId,
        approverId: firstApproverId,
        approvalId: approvalRow.id,
        title: `待批准：${policy.display_name}`,
        summary: `${body.summary}（申请人：${actor.name}）`
      });

      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'approval.requested',
        actorId: actor.employeeId || null,
        entityType: 'approval_request',
        entityId: approvalRow.id,
        payload: {
          actionType: body.actionType,
          summary: body.summary,
          workOrderId: body.workOrderId,
          totalSteps: resolvedSteps.length,
          firstApproverId
        }
      }, client);

      return { approval: approvalRow, steps: insertedSteps };
    });

    await pushFeishuCard(
      actor.companyId,
      `待批准：${policy.display_name}`,
      `${body.summary}\n申请岗位：${actor.name}（${actor.title}）`,
      { approvalId: approval.id, actionType: body.actionType }
    );

    return reply.code(202).send({ gated: true, approval, steps });
  });

  // Multi-level / delegated approve or reject
  app.post('/api/approvals/:id/decide', async (req) => {
    const actor = await resolveContext(req);
    const { id } = req.params as { id: string };
    const body = z.object({
      decision: z.enum(['approved', 'rejected']),
      note: z.string().optional().default('')
    }).parse(req.body);

    return decideApprovalRequest({
      actor,
      approvalId: id,
      decision: body.decision,
      note: body.note,
      eventPrefix: 'approval'
    });
  });
}
