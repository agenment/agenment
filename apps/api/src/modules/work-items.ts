import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { formatWorkOrderStatus } from '@agenment/shared';
import { pool, withTx } from '../db/pool.js';
import { hasFullCompanyVisibility, resolveContext } from '../lib/auth.js';
import { appendLedgerEvent } from '../lib/events.js';
import {
  assertDepartmentInCompany,
  assertEmployeeInCompany,
  assertProjectInCompany,
  assertUuidParam,
  assertWorkOrderInCompany
} from '../lib/tenant.js';
import { transitionWorkOrder, verifyReadyForReview } from '../lib/work-order-state.js';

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
      assertUuidParam(q.ownerId, '负责人 ID');
      params.push(q.ownerId);
      sql += ` AND wi.owner_id = $${params.length}`;
    }
    if (q.projectId) {
      assertUuidParam(q.projectId, '项目 ID');
      params.push(q.projectId);
      sql += ` AND COALESCE(wi.project_id, w.project_id) = $${params.length}`;
    }
    if (q.search && q.search.trim()) {
      params.push(`%${q.search.trim()}%`);
      sql += ` AND (wi.title ILIKE $${params.length} OR wi.description ILIKE $${params.length})`;
    }
    if (!hasFullCompanyVisibility(actor) && actor.employeeId) {
      params.push(actor.employeeId);
      const empIdx = params.length;
      params.push(actor.departmentId);
      const deptIdx = params.length;
      sql += ` AND (
        wi.owner_id = $${empIdx}
        OR wi.department_id = $${deptIdx}
        OR w.assignee_id = $${empIdx}
        OR w.reviewer_id = $${empIdx}
        OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = COALESCE(wi.project_id, w.project_id) AND pm.employee_id = $${empIdx})
      )`;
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

    if (body.ownerId) await assertEmployeeInCompany(actor.companyId, body.ownerId, { label: '负责人' });
    if (body.departmentId) await assertDepartmentInCompany(actor.companyId, body.departmentId);
    if (body.workOrderId) await assertWorkOrderInCompany(actor.companyId, body.workOrderId);
    if (body.projectId) await assertProjectInCompany(actor.companyId, body.projectId);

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

  // Update non-work-order work items (task / event / goal) directly from Kanban drawer
  app.patch('/api/work-items/:id', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '工作事项 ID');
    const body = z.object({
      title: z.string().min(2).optional(),
      description: z.string().optional(),
      priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
      status: z.enum(['backlog', 'in_progress', 'in_review', 'blocked', 'done']).optional(),
      ownerId: z.string().uuid().nullable().optional(),
      projectId: z.string().uuid().nullable().optional()
    }).parse(req.body);

    const existingRes = await pool.query(
      `SELECT * FROM work_items WHERE id = $1 AND company_id = $2`,
      [id, actor.companyId]
    );
    if (!existingRes.rowCount) {
      return reply.code(404).send({ error: 'work_item_not_found', message: '事项不存在或不属于当前公司' });
    }
    const existing = existingRes.rows[0];
    if (existing.work_order_id && body.status && body.status !== existing.status) {
      return reply.code(400).send({
        error: 'use_work_order_lifecycle',
        message: '工单类卡片状态须通过工单流程或拖拽流转接口变更'
      });
    }
    if (body.ownerId) await assertEmployeeInCompany(actor.companyId, body.ownerId, { label: '负责人' });
    if (body.projectId) await assertProjectInCompany(actor.companyId, body.projectId);

    const updated = await pool.query(
      `UPDATE work_items
       SET title = COALESCE($3, title),
           description = COALESCE($4, description),
           priority = COALESCE($5, priority),
           status = COALESCE($6, status),
           owner_id = CASE WHEN $7::boolean THEN $8::uuid ELSE owner_id END,
           project_id = CASE WHEN $9::boolean THEN $10::uuid ELSE project_id END,
           updated_at = NOW()
       WHERE id = $1 AND company_id = $2
       RETURNING *`,
      [
        id,
        actor.companyId,
        body.title ?? null,
        body.description ?? null,
        body.priority ?? null,
        body.status ?? null,
        body.ownerId !== undefined,
        body.ownerId ?? null,
        body.projectId !== undefined,
        body.projectId ?? null
      ]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'work_item.updated',
      actorId: actor.employeeId || null,
      entityType: 'work_item',
      entityId: id,
      payload: body
    });
    return { item: updated.rows[0] };
  });

  // Drag-and-drop move on Kanban board, strictly enforcing work-order state machine & 4-gate invariants!
  app.patch('/api/work-items/:id/move', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '工作事项 ID');
    const body = z.object({
      status: z.enum(['backlog', 'in_progress', 'in_review', 'blocked', 'done']),
      position: z.number().int().optional()
    }).parse(req.body);

    const outcome = await withTx(async (client) => {
      const existing = await client.query(
        `SELECT * FROM work_items WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, actor.companyId]
      );
      if (!existing.rowCount) {
        return { error: { status: 404, code: 'work_item_not_found', message: '事项不存在或不属于当前公司' } };
      }
      const item = existing.rows[0];

      if (item.work_order_id) {
        const woRes = await client.query(
          `SELECT * FROM work_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`,
          [item.work_order_id, actor.companyId]
        );
        if (!woRes.rowCount) {
          return { error: { status: 404, code: 'work_order_not_found', message: '关联工单不存在' } };
        }
        const wo = woRes.rows[0];

        if (wo.status === 'delivered') {
          return {
            error: {
              status: 400,
              code: 'terminal_state_locked',
              message: '已交付工单为终态，禁止拖拽倒退回其他状态列'
            }
          };
        }

        if (body.status === 'in_review') {
          const check = await verifyReadyForReview(actor.companyId, wo, client);
          if (!check.ok) {
            return { error: { status: 400, code: check.code, message: check.message, gate: check.gate } };
          }
          await transitionWorkOrder(client, {
            companyId: actor.companyId,
            workOrderId: wo.id,
            toStatus: 'in_review',
            ownerId: wo.reviewer_id
          });
        } else if (body.status === 'done') {
          const rev = await client.query(
            `SELECT count(*)::int AS c FROM work_order_reviews
             WHERE work_order_id = $1 AND company_id = $2 AND decision = 'approved'`,
            [wo.id, actor.companyId]
          );
          if ((rev.rows[0].c as number) < 1) {
            return {
              error: {
                status: 400,
                code: 'review_approval_required',
                message: '关联工单必须先由异岗检查官验收通过，不能直接拖到「已交付」'
              }
            };
          }
          await transitionWorkOrder(client, {
            companyId: actor.companyId,
            workOrderId: wo.id,
            toStatus: 'delivered',
            ownerId: wo.assignee_id
          });
        } else if (body.status === 'in_progress') {
          if (wo.status === 'need_clarify' || wo.status === 'intake') {
            return {
              error: {
                status: 400,
                code: 'dispatch_required',
                message: `工单当前为「${formatWorkOrderStatus(wo.status)}」，请先完成澄清并指定施工者与异岗检查员派单`
              }
            };
          }
          if (wo.status === 'waiting_approval' || wo.status === 'escalated') {
            return {
              error: {
                status: 400,
                code: 'blocker_active',
                message: `工单当前处于「${formatWorkOrderStatus(wo.status)}」，请先完成审批或解除告警后再恢复施工`
              }
            };
          }
          await transitionWorkOrder(client, {
            companyId: actor.companyId,
            workOrderId: wo.id,
            toStatus: 'in_progress',
            ownerId: wo.assignee_id,
            allowSameState: true
          });
        } else if (body.status === 'backlog') {
          if (!['intake', 'need_clarify', 'dispatched'].includes(wo.status)) {
            return {
              error: {
                status: 400,
                code: 'invalid_transition',
                message: `工单已进入「${formatWorkOrderStatus(wo.status)}」，不能直接拖回待办列`
              }
            };
          }
        } else if (body.status === 'blocked') {
          if (!['waiting_approval', 'escalated', 'rejected'].includes(wo.status)) {
            return {
              error: {
                status: 400,
                code: 'invalid_transition',
                message: '请通过触发审批线或卡住告警将工单置为阻塞状态'
              }
            };
          }
        }
      }

      const updated = await client.query(
        `UPDATE work_items
         SET status = $2, position = COALESCE($3, position), updated_at = NOW()
         WHERE id = $1 AND company_id = $4 RETURNING *`,
        [id, body.status, body.position ?? null, actor.companyId]
      );
      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'work_item.moved',
        actorId: actor.employeeId || null,
        entityType: 'work_item',
        entityId: id,
        payload: { from: item.status, to: body.status, linkedWorkOrderId: item.work_order_id }
      }, client);
      return { item: updated.rows[0] };
    });

    if ('error' in outcome && outcome.error) {
      return reply.code(outcome.error.status).send({
        error: outcome.error.code,
        message: outcome.error.message,
        ...(outcome.error.gate ? { gate: outcome.error.gate } : {})
      });
    }
    return { item: outcome.item };
  });
}
