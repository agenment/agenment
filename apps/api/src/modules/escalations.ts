import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { resolveContext } from '../lib/auth.js';
import { appendLedgerEvent } from '../lib/events.js';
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
    const res = await pool.query(
      `INSERT INTO escalations (company_id, employee_id, work_order_id, reason_type, severity, message, notified_channels)
       VALUES ($1,$2,$3,$4,$5,$6,'["feishu_alert","web_realtime"]'::jsonb) RETURNING *`,
      [actor.companyId, empId, body.workOrderId ?? null, body.reasonType, body.severity, body.message]
    );

    if (body.workOrderId) {
      await pool.query(
        `UPDATE work_orders SET status = 'escalated', last_heartbeat_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [body.workOrderId]
      );
      await pool.query(`UPDATE work_items SET status = 'blocked', updated_at = NOW() WHERE work_order_id = $1`, [body.workOrderId]);
    }

    await pushFeishuCard(
      actor.companyId,
      `员工卡住喊人 · ${body.reasonType}`,
      body.message,
      { escalationId: res.rows[0].id, workOrderId: body.workOrderId }
    );

    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'escalation.raised',
      actorId: empId,
      entityType: 'escalation',
      entityId: res.rows[0].id,
      payload: { reasonType: body.reasonType, severity: body.severity, message: body.message }
    });
    return reply.code(201).send({ escalation: res.rows[0] });
  });

  app.post('/api/escalations/:id/resolve', async (req, reply) => {
    const actor = await resolveContext(req);
    const { id } = req.params as { id: string };
    const body = z.object({ note: z.string().min(1) }).parse(req.body);

    const res = await pool.query(
      `UPDATE escalations
       SET status = 'resolved', resolved_by = $2, resolution_note = $3, resolved_at = NOW()
       WHERE id = $1 AND company_id = $4 RETURNING *`,
      [id, actor.employeeId || null, body.note, actor.companyId]
    );
    if (!res.rowCount) return reply.code(404).send({ error: 'escalation_not_found' });
    const esc = res.rows[0];
    if (esc.work_order_id) {
      await pool.query(
        `UPDATE work_orders SET status = 'in_progress', last_heartbeat_at = NOW(), updated_at = NOW() WHERE id = $1 AND status = 'escalated'`,
        [esc.work_order_id]
      );
    }
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'escalation.resolved',
      actorId: actor.employeeId || null,
      entityType: 'escalation',
      entityId: id,
      payload: { note: body.note }
    });
    return { escalation: esc };
  });

  // Active timeout scanner: detects stalled in_progress work orders and escalates proactively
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
      const created = await pool.query(
        `INSERT INTO escalations (company_id, employee_id, work_order_id, reason_type, severity, message, notified_channels)
         VALUES ($1,$2,$3,'timeout','high',$4,'["feishu_alert","web_realtime"]'::jsonb) RETURNING *`,
        [actor.companyId, row.assignee_id, row.id, `工单 ${row.code}「${row.title}」超过 ${body.timeoutMinutes} 分钟无动静，系统主动喊人介入。`]
      );
      raised.push(created.rows[0]);
      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'escalation.timeout_detected',
        actorId: row.assignee_id,
        entityType: 'work_order',
        entityId: row.id,
        payload: { code: row.code, timeoutMinutes: body.timeoutMinutes }
      });
    }
    return { scanned: stalled.rowCount ?? 0, raised };
  });
}
