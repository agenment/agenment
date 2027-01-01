import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { resolveContext } from '../lib/auth.js';
import { appendLedgerEvent } from '../lib/events.js';

export async function registerWorkItemRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/work-items', async (req) => {
    const actor = await resolveContext(req);
    const q = (req.query as { type?: string; status?: string; search?: string; ownerId?: string; projectId?: string }) || {};
    const params: unknown[] = [actor.companyId];
    let sql = `
      SELECT wi.*,
             e.name AS owner_name, e.code AS owner_code, e.title AS owner_title,
             d.name AS department_name,
             w.code AS work_order_code, w.status AS work_order_status,
             w.acceptance_locked, w.reject_count, w.cost_usd,
             COALESCE(wi.project_id, w.project_id) AS resolved_project_id,
             p.code AS project_code, p.name AS project_name, p.accent_color AS project_color
      FROM work_items wi
      LEFT JOIN employees e ON e.id = wi.owner_id
      LEFT JOIN departments d ON d.id = wi.department_id
      LEFT JOIN work_orders w ON w.id = wi.work_order_id
      LEFT JOIN projects p ON p.id = COALESCE(wi.project_id, w.project_id)
      WHERE wi.company_id = $1
    `;
    if (q.type) {
      params.push(q.type);
      sql += ` AND wi.item_type = $${params.length}`;
    }
    if (q.status) {
      params.push(q.status);
      sql += ` AND wi.status = $${params.length}`;
    }
    if (q.ownerId) {
      params.push(q.ownerId);
      sql += ` AND wi.owner_id = $${params.length}`;
    }
    if (q.projectId) {
      params.push(q.projectId);
      sql += ` AND COALESCE(wi.project_id, w.project_id) = $${params.length}`;
    }
    if (q.search && q.search.trim()) {
      params.push(`%${q.search.trim()}%`);
      sql += ` AND (wi.title ILIKE $${params.length} OR wi.description ILIKE $${params.length})`;
    }
    sql += ` ORDER BY wi.position ASC, wi.updated_at DESC`;
    const res = await pool.query(sql, params);
    return { items: res.rows };
  });

  app.post('/api/work-items', async (req, reply) => {
    const actor = await resolveContext(req);
    const body = z.object({
      itemType: z.enum(['task', 'event', 'goal', 'work_order']),
      title: z.string().min(2),
      description: z.string().optional().default(''),
      status: z.enum(['backlog', 'in_progress', 'in_review', 'blocked', 'done']).optional().default('backlog'),
      priority: z.enum(['low', 'medium', 'high', 'urgent']).optional().default('medium'),
      ownerId: z.string().uuid().nullable().optional(),
      departmentId: z.string().uuid().nullable().optional(),
      dueAt: z.string().nullable().optional(),
      workOrderId: z.string().uuid().nullable().optional(),
      projectId: z.string().uuid().nullable().optional()
    }).parse(req.body);

    const res = await pool.query(
      `INSERT INTO work_items (company_id, item_type, title, description, status, priority, owner_id, department_id, work_order_id, project_id, due_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [
        actor.companyId, body.itemType, body.title, body.description, body.status, body.priority,
        body.ownerId ?? (actor.employeeId || null), body.departmentId ?? null, body.workOrderId ?? null, body.projectId ?? null, body.dueAt ?? null
      ]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'work_item.created',
      actorId: actor.employeeId || null,
      entityType: 'work_item',
      entityId: res.rows[0].id,
      payload: { itemType: body.itemType, title: body.title, status: body.status }
    });
    return reply.code(201).send({ item: res.rows[0] });
  });

  // Drag-and-drop move on Kanban board, enforcing work-order state machine guards when linked!
  app.patch('/api/work-items/:id/move', async (req, reply) => {
    const actor = await resolveContext(req);
    const { id } = req.params as { id: string };
    const body = z.object({
      status: z.enum(['backlog', 'in_progress', 'in_review', 'blocked', 'done']),
      position: z.number().int().optional()
    }).parse(req.body);

    const existing = await pool.query(
      `SELECT * FROM work_items WHERE id = $1 AND company_id = $2`,
      [id, actor.companyId]
    );
    if (!existing.rowCount) return reply.code(404).send({ error: 'work_item_not_found' });
    const item = existing.rows[0];

    // If linked to a Work Order, enforce evidence & review invariants!
    if (item.work_order_id) {
      if (body.status === 'in_review') {
        const ev = await pool.query(`SELECT count(*)::int AS c FROM work_order_evidences WHERE work_order_id = $1`, [item.work_order_id]);
        if ((ev.rows[0].c as number) < 1) {
          return reply.code(400).send({
            error: 'evidence_required',
            message: '关联工单尚无完成证据，禁止拖拽至「检查中」'
          });
        }
        await pool.query(`UPDATE work_orders SET status = 'in_review', updated_at = NOW() WHERE id = $1`, [item.work_order_id]);
      } else if (body.status === 'done') {
        const rev = await pool.query(
          `SELECT count(*)::int AS c FROM work_order_reviews WHERE work_order_id = $1 AND decision = 'approved'`,
          [item.work_order_id]
        );
        if ((rev.rows[0].c as number) < 1) {
          return reply.code(400).send({
            error: 'review_approval_required',
            message: '关联工单必须先由异岗检查官验收通过，不能直接拖到「已完成」'
          });
        }
        await pool.query(`UPDATE work_orders SET status = 'delivered', completed_at = COALESCE(completed_at, NOW()), updated_at = NOW() WHERE id = $1`, [item.work_order_id]);
      } else if (body.status === 'in_progress') {
        await pool.query(`UPDATE work_orders SET status = 'in_progress', updated_at = NOW() WHERE id = $1 AND status IN ('intake','dispatched','rejected','escalated')`, [item.work_order_id]);
      }
    }

    const updated = await pool.query(
      `UPDATE work_items
       SET status = $2, position = COALESCE($3, position), updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [id, body.status, body.position ?? null]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'work_item.moved',
      actorId: actor.employeeId || null,
      entityType: 'work_item',
      entityId: id,
      payload: { from: item.status, to: body.status, linkedWorkOrderId: item.work_order_id }
    });
    return { item: updated.rows[0] };
  });
}
