import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { formatEscalationReason } from '@agenment/shared';
import { pool, withTx } from '../db/pool.js';
import { resolveContext } from '../lib/auth.js';
import { appendLedgerEvent } from '../lib/events.js';
import {
  assertEmployeeInCompany,
  assertUuidParam,
  assertWorkOrderInCompany
} from '../lib/tenant.js';
import { reconcileWorkOrderBlockers, transitionWorkOrder } from '../lib/work-order-state.js';
import { pushFeishuCard } from './approvals.js';

export async function registerEscalationRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/escalations', async (req) => {
    const actor = await resolveContext(req);
    const res = await pool.query(
      `SELECT es.*, e.name AS employee_name, e.code AS employee_code, e.title AS employee_title,
              w.code AS work_order_code, w.title AS work_order_title
       FROM escalations es
       LEFT JOIN employees e ON e.id = es.employee_id
       LEFT JOIN work_orders w ON w.id = es.work_order_id
       WHERE es.company_id = $1
       ORDER BY CASE es.status WHEN 'open' THEN 0 WHEN 'acknowledged' THEN 1 ELSE 2 END, es.created_at DESC`,
      [actor.companyId]
    );
    return { escalations: res.rows };
  });

  app.post('/api/escalations', async (req, reply) => {
    const actor = await resolveContext(req);
    const body = z.object({
      employeeId: z.string().uuid().optional(),
      workOrderId: z.string().uuid().nullable().optional(),
      reasonType: z.enum(['question', 'permission_request', 'model_error', 'timeout']),
      severity: z.enum(['medium', 'high', 'critical']).optional().default('high'),
      message: z.string().min(2)
    }).parse(req.body);

    const empId = body.employeeId || actor.employeeId || null;
    if (empId) {
      const targetEmp = await assertEmployeeInCompany(actor.companyId, empId, { label: '告警关联员工' });
      if (targetEmp.is_human && body.reasonType === 'model_error') {
        return reply.code(400).send({
          error: 'human_employee_no_model_error',
          message: '真人岗位不调用 AI 模型网关，不能产生模型报错类告警'
        });
      }
    }
    if (body.workOrderId) {
      const wo = await assertWorkOrderInCompany(actor.companyId, body.workOrderId);
      if (wo.status === 'delivered') {
        return reply.code(400).send({
          error: 'terminal_state_locked',
          message: '已交付工单为终态，不能挂起卡住告警'
        });
      }
    }

    const escalation = await withTx(async (client) => {
      if (body.workOrderId) {
        await transitionWorkOrder(client, {
          companyId: actor.companyId,
          workOrderId: body.workOrderId,
          toStatus: 'escalated',
          allowSameState: true
        });
      }
      const res = await client.query(
        `INSERT INTO escalations (company_id, employee_id, work_order_id, reason_type, severity, message, notified_channels)
         VALUES ($1,$2,$3,$4,$5,$6,'["feishu_alert","web_realtime"]'::jsonb) RETURNING *`,
        [actor.companyId, empId, body.workOrderId ?? null, body.reasonType, body.severity, body.message]
      );
      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'escalation.raised',
        actorId: empId,
        entityType: 'escalation',
        entityId: res.rows[0].id,
        payload: { reasonType: body.reasonType, severity: body.severity, message: body.message, workOrderId: body.workOrderId ?? null }
      }, client);
      return res.rows[0];
    });

    await pushFeishuCard(
      actor.companyId,
      `员工卡住喊人 · ${formatEscalationReason(body.reasonType)}`,
      body.message,
      { escalationId: escalation.id, workOrderId: body.workOrderId }
    );

    return reply.code(201).send({ escalation });
  });

  app.post('/api/escalations/:id/resolve', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '告警 ID');
    const body = z.object({ note: z.string().min(1) }).parse(req.body);

    const outcome = await withTx(async (client) => {
      const res = await client.query(
        `UPDATE escalations
         SET status = 'resolved', resolved_by = $2, resolution_note = $3, resolved_at = NOW()
         WHERE id = $1 AND company_id = $4 AND status IN ('open', 'acknowledged') RETURNING *`,
        [id, actor.employeeId || null, body.note, actor.companyId]
      );
      if (!res.rowCount) return null;
      const esc = res.rows[0];
      let workOrderState = null;
      if (esc.work_order_id) {
        workOrderState = await reconcileWorkOrderBlockers(client, actor.companyId, esc.work_order_id);
      }
      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'escalation.resolved',
        actorId: actor.employeeId || null,
        entityType: 'escalation',
        entityId: id,
        payload: { note: body.note, workOrderId: esc.work_order_id, workOrderState }
      }, client);
      return { escalation: esc, workOrderState };
    });

    if (!outcome) return reply.code(404).send({ error: 'escalation_not_found', message: '告警不存在、已处置或不属于当前公司' });
    return outcome;
  });

  // Active timeout scanner: detects stalled in_progress work orders, updates work_order + work_item, and pushes Feishu alert!
  app.post('/api/escalations/scan-timeouts', async (req) => {
    const actor = await resolveContext(req);
    const body = z.object({ timeoutMinutes: z.number().positive().optional().default(30) }).parse(req.body ?? {});
    const stalled = await pool.query(
      `SELECT w.id, w.code, w.title, w.assignee_id
       FROM work_orders w
       WHERE w.company_id = $1
         AND w.status = 'in_progress'
         AND w.last_heartbeat_at < NOW() - ($2 || ' minutes')::interval
         AND NOT EXISTS (
           SELECT 1 FROM escalations es
           WHERE es.work_order_id = w.id AND es.reason_type = 'timeout' AND es.status = 'open'
         )`,
      [actor.companyId, body.timeoutMinutes]
    );
    const raised = [];
    for (const row of stalled.rows) {
      const msg = `工单 ${row.code}「${row.title}」超过 ${body.timeoutMinutes} 分钟无动静，系统主动喊人介入。`;
      const esc = await withTx(async (client) => {
        await transitionWorkOrder(client, {
          companyId: actor.companyId,
          workOrderId: row.id,
          toStatus: 'escalated',
          allowSameState: true
        });
        const created = await client.query(
          `INSERT INTO escalations (company_id, employee_id, work_order_id, reason_type, severity, message, notified_channels)
           VALUES ($1,$2,$3,'timeout','high',$4,'["feishu_alert","web_realtime"]'::jsonb) RETURNING *`,
          [actor.companyId, row.assignee_id, row.id, msg]
        );
        await appendLedgerEvent({
          companyId: actor.companyId,
          eventType: 'escalation.timeout_detected',
          actorId: row.assignee_id,
          entityType: 'work_order',
          entityId: row.id,
          payload: { code: row.code, timeoutMinutes: body.timeoutMinutes, escalationId: created.rows[0].id }
        }, client);
        return created.rows[0];
      });
      raised.push(esc);
      await pushFeishuCard(
        actor.companyId,
        `工单超时预警 · ${row.code}`,
        msg,
        { escalationId: esc.id, workOrderId: row.id }
      );
    }
    return { scanned: stalled.rowCount ?? 0, raised };
  });
}
