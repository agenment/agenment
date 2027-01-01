import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { requireRoles, resolveContext } from '../lib/auth.js';
import { auditedFetch } from '../lib/egress.js';
import { appendLedgerEvent } from '../lib/events.js';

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

  // Action interceptor: enforces boss approval line before any external action executes
  app.post('/api/approvals/request', async (req, reply) => {
    const actor = await resolveContext(req);
    const body = z.object({
      actionType: z.string().min(2),
      workOrderId: z.string().uuid().nullable().optional(),
      summary: z.string().min(2),
      payload: z.record(z.unknown()).optional().default({})
    }).parse(req.body);

    const policyRes = await pool.query(
      `SELECT * FROM approval_policies WHERE company_id = $1 AND action_type = $2 AND enabled = TRUE`,
      [actor.companyId, body.actionType]
    );
    const policy = policyRes.rows[0];
    if (!policy || !policy.require_boss_approval) {
      return { gated: false, status: 'auto_allowed', message: '该动作未设批准红线，可直接执行' };
    }

    const created = await pool.query(
      `INSERT INTO approval_requests (company_id, policy_id, action_type, work_order_id, requester_id, summary, payload_json, status, pushed_channels)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'pending','["feishu_card","mobile_push"]'::jsonb)
       RETURNING *`,
      [actor.companyId, policy.id, body.actionType, body.workOrderId ?? null, actor.employeeId || null, body.summary, JSON.stringify(body.payload)]
    );

    if (body.workOrderId) {
      await pool.query(
        `UPDATE work_orders SET status = 'waiting_approval', last_heartbeat_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [body.workOrderId]
      );
      await pool.query(
        `UPDATE work_items SET status = 'blocked', updated_at = NOW() WHERE work_order_id = $1`,
        [body.workOrderId]
      );
    }

    await pushFeishuCard(
      actor.companyId,
      `待批准：${policy.display_name}`,
      `${body.summary}\n申请岗位：${actor.name}（${actor.title}）`,
      { approvalId: created.rows[0].id, actionType: body.actionType }
    );

    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'approval.requested',
      actorId: actor.employeeId || null,
      entityType: 'approval_request',
      entityId: created.rows[0].id,
      payload: { actionType: body.actionType, summary: body.summary, workOrderId: body.workOrderId }
    });

    return reply.code(202).send({ gated: true, approval: created.rows[0] });
  });

  // One-click approve / reject by Boss (from Web, Feishu card, or Mobile)
  app.post('/api/approvals/:id/decide', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss'], reply)) return;
    const { id } = req.params as { id: string };
    const body = z.object({
      decision: z.enum(['approved', 'rejected']),
      note: z.string().optional().default('')
    }).parse(req.body);

    const existing = await pool.query(
      `SELECT * FROM approval_requests WHERE id = $1 AND company_id = $2`,
      [id, actor.companyId]
    );
    if (!existing.rowCount) return reply.code(404).send({ error: 'approval_not_found' });
    const ar = existing.rows[0];
    if (ar.status !== 'pending') {
      return reply.code(400).send({ error: 'already_decided', message: `该批准请求已处理：${ar.status}` });
    }

    const updated = await pool.query(
      `UPDATE approval_requests
       SET status = $2, decided_by = $3, decision_note = $4, decided_at = NOW()
       WHERE id = $1 RETURNING *`,
      [id, body.decision, actor.employeeId || null, body.note]
    );

    if (ar.work_order_id) {
      const nextStatus = body.decision === 'approved' ? 'in_progress' : 'rejected';
      await pool.query(
        `UPDATE work_orders SET status = $2, last_heartbeat_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [ar.work_order_id, nextStatus]
      );
      await pool.query(
        `UPDATE work_items SET status = $2, updated_at = NOW() WHERE work_order_id = $1`,
        [ar.work_order_id, body.decision === 'approved' ? 'in_progress' : 'blocked']
      );
    }

    if (ar.workflow_run_id) {
      await pool.query(
        `UPDATE workflow_runs
         SET status = $2, finished_at = NOW()
         WHERE id = $1`,
        [ar.workflow_run_id, body.decision === 'approved' ? 'completed' : 'cancelled']
      );
    }

    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: `approval.${body.decision}`,
      actorId: actor.employeeId || null,
      entityType: 'approval_request',
      entityId: id,
      payload: { actionType: ar.action_type, decision: body.decision, note: body.note }
    });

    return { approval: updated.rows[0] };
  });
}
