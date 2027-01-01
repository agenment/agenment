import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { formatApprovalStatus } from '@agenment/shared';
import { pool, withTx } from '../db/pool.js';
import { requireRoles, resolveContext, type RequestActor } from '../lib/auth.js';
import { auditedFetch } from '../lib/egress.js';
import { appendLedgerEvent } from '../lib/events.js';
import { assertUuidParam, assertWorkOrderInCompany } from '../lib/tenant.js';
import { reconcileWorkOrderBlockers, transitionWorkOrder } from '../lib/work-order-state.js';
import { resumeWorkflowRunAfterApproval } from './workflows.js';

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
 * Shared atomic decision handler used by BOTH Web `/api/approvals/:id/decide` AND Feishu `/api/feishu/card-action`.
 * Enforces `status === 'pending'`, multi-approval gating, synchronized `work_items`, and downstream workflow resumption.
 */
export async function decideApprovalRequest(opts: {
  actor: RequestActor;
  approvalId: string;
  decision: 'approved' | 'rejected';
  note: string;
  eventPrefix?: 'approval' | 'feishu.approval';
}): Promise<{
  approval: Record<string, unknown>;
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

    const updated = await client.query(
      `UPDATE approval_requests
       SET status = $2, decided_by = $3, decision_note = $4, decided_at = NOW()
       WHERE id = $1 AND company_id = $5 RETURNING *`,
      [approvalId, opts.decision, opts.actor.employeeId || null, opts.note, opts.actor.companyId]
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
        workOrderId: ar.work_order_id,
        workflowRunId: ar.workflow_run_id
      }
    }, client);

    return { approval: updated.rows[0], workOrderState, workflowRunId: ar.workflow_run_id as string | null };
  });

  // Resume or cancel linked workflow run cleanly (updates boss_approval node_run AND executes downstream nodes!)
  let workflowResumed: { status: string; stepsCount: number } | null = null;
  if (txResult.workflowRunId) {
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
    // Lazily expire any overdue approvals for this company before returning the list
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
              w.code AS work_order_code
       FROM approval_requests ar
       LEFT JOIN approval_policies p ON p.id = ar.policy_id
       LEFT JOIN employees req_e ON req_e.id = ar.requester_id
       LEFT JOIN employees dec_e ON dec_e.id = ar.decided_by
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

  // Action interceptor: enforces boss approval line before any external action executes
  app.post('/api/approvals/request', async (req, reply) => {
    const actor = await resolveContext(req);
    const body = z.object({
      actionType: z.string().min(2),
      workOrderId: z.string().uuid().nullable().optional(),
      summary: z.string().min(2),
      payload: z.record(z.unknown()).optional().default({})
    }).parse(req.body);

    if (body.workOrderId) {
      const wo = await assertWorkOrderInCompany(actor.companyId, body.workOrderId);
      if (wo.status === 'delivered') {
        return reply.code(400).send({
          error: 'terminal_state_locked',
          message: '已交付工单为终态，禁止重新挂起待批准'
        });
      }
    }

    const policyRes = await pool.query(
      `SELECT * FROM approval_policies WHERE company_id = $1 AND action_type = $2 AND enabled = TRUE`,
      [actor.companyId, body.actionType]
    );
    const policy = policyRes.rows[0];
    if (!policy || !policy.require_boss_approval) {
      return { gated: false, status: 'auto_allowed', message: '该动作未设批准红线，可直接执行' };
    }

    const approval = await withTx(async (client) => {
      if (body.workOrderId) {
        await transitionWorkOrder(client, {
          companyId: actor.companyId,
          workOrderId: body.workOrderId,
          toStatus: 'waiting_approval',
          allowSameState: true
        });
      }
      const created = await client.query(
        `INSERT INTO approval_requests (company_id, policy_id, action_type, work_order_id, requester_id, summary, payload_json, status, pushed_channels)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'pending','["feishu_card","mobile_push"]'::jsonb)
         RETURNING *`,
        [actor.companyId, policy.id, body.actionType, body.workOrderId ?? null, actor.employeeId || null, body.summary, JSON.stringify(body.payload)]
      );
      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'approval.requested',
        actorId: actor.employeeId || null,
        entityType: 'approval_request',
        entityId: created.rows[0].id,
        payload: { actionType: body.actionType, summary: body.summary, workOrderId: body.workOrderId }
      }, client);
      return created.rows[0];
    });

    await pushFeishuCard(
      actor.companyId,
      `待批准：${policy.display_name}`,
      `${body.summary}\n申请岗位：${actor.name}（${actor.title}）`,
      { approvalId: approval.id, actionType: body.actionType }
    );

    return reply.code(202).send({ gated: true, approval });
  });

  // One-click approve / reject by Boss
  app.post('/api/approvals/:id/decide', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss'], reply)) return;
    const { id } = req.params as { id: string };
    const body = z.object({
      decision: z.enum(['approved', 'rejected']),
      note: z.string().optional().default('')
    }).parse(req.body);

    const outcome = await decideApprovalRequest({
      actor,
      approvalId: id,
      decision: body.decision,
      note: body.note,
      eventPrefix: 'approval'
    });
    return outcome;
  });
}
