import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool, withTx } from '../db/pool.js';
import { hasFullCompanyVisibility, requireRoles, resolveContext } from '../lib/auth.js';
import { appendLedgerEvent } from '../lib/events.js';
import {
  assertEmployeeInCompany,
  assertUuidParam,
  generateProjectCode
} from '../lib/tenant.js';

export interface ProjectSummaryRow {
  id: string;
  code: string;
  name: string;
  summary: string;
  status: 'planning' | 'active' | 'on_hold' | 'completed';
  accent_color: string;
  lead_employee_id: string | null;
  lead_name: string | null;
  lead_title: string | null;
  lead_floor_no: number | null;
  target_date: string | null;
  total_work_orders: number;
  delivered_work_orders: number;
  in_progress_work_orders: number;
  in_review_work_orders: number;
  blocked_work_orders: number;
  deliverable_count: number;
  total_cost_usd: number;
  progress_pct: number;
  member_ids: string[];
  members: Array<{
    employeeId: string;
    code: string;
    name: string;
    title: string;
    floorNo: number;
    departmentName: string;
  }>;
  work_orders: Array<{
    id: string;
    code: string;
    title: string;
    status: string;
    assignee_name: string | null;
    reviewer_name: string | null;
  }>;
}

export async function fetchCompanyProjects(companyId: string): Promise<ProjectSummaryRow[]> {
  const [projRes, woRes, delivRes, wiRes, empRes] = await Promise.all([
    pool.query(
      `SELECT p.*,
              le.name AS lead_name, le.title AS lead_title, le.active AS lead_active, ld.floor_no AS lead_floor_no
       FROM projects p
       LEFT JOIN employees le ON le.id = p.lead_employee_id AND le.active = TRUE
       LEFT JOIN departments ld ON ld.id = le.department_id
       WHERE p.company_id = $1
       ORDER BY CASE p.status WHEN 'active' THEN 0 WHEN 'planning' THEN 1 WHEN 'on_hold' THEN 2 ELSE 3 END, p.code ASC`,
      [companyId]
    ),
    pool.query(
      `SELECT w.id, w.code, w.title, w.status, w.project_id, w.assignee_id, w.reviewer_id,
              w.dispatcher_id, COALESCE(w.cost_usd, 0)::float AS cost_usd,
              a.name AS assignee_name, r.name AS reviewer_name
       FROM work_orders w
       LEFT JOIN employees a ON a.id = w.assignee_id
       LEFT JOIN employees r ON r.id = w.reviewer_id
       WHERE w.company_id = $1 AND w.project_id IS NOT NULL
       ORDER BY w.updated_at DESC`,
      [companyId]
    ),
    // Unified COALESCE(d.project_id, w.project_id) matching /api/deliverables 100%!
    pool.query(
      `SELECT COALESCE(d.project_id, w.project_id) AS resolved_project_id, count(*)::int AS cnt
       FROM deliverables d
       LEFT JOIN work_orders w ON w.id = d.work_order_id
       WHERE d.company_id = $1 AND COALESCE(d.project_id, w.project_id) IS NOT NULL
       GROUP BY COALESCE(d.project_id, w.project_id)`,
      [companyId]
    ),
    pool.query(
      `SELECT COALESCE(wi.project_id, w.project_id) AS resolved_project_id, wi.owner_id
       FROM work_items wi
       LEFT JOIN work_orders w ON w.id = wi.work_order_id
       WHERE wi.company_id = $1 AND COALESCE(wi.project_id, w.project_id) IS NOT NULL AND wi.owner_id IS NOT NULL`,
      [companyId]
    ),
    pool.query(
      `SELECT e.id, e.code, e.name, e.title, d.floor_no, d.name AS department_name
       FROM employees e
       JOIN departments d ON d.id = e.department_id
       WHERE e.company_id = $1 AND e.active = TRUE`,
      [companyId]
    )
  ]);

  const empMap = new Map<
    string,
    { employeeId: string; code: string; name: string; title: string; floorNo: number; departmentName: string }
  >();
  for (const e of empRes.rows) {
    empMap.set(e.id, {
      employeeId: e.id,
      code: e.code,
      name: e.name,
      title: e.title,
      floorNo: Number(e.floor_no),
      departmentName: e.department_name
    });
  }

  const delivCountByProj = new Map<string, number>();
  for (const d of delivRes.rows) delivCountByProj.set(d.resolved_project_id, Number(d.cnt));

  return projRes.rows.map((p) => {
    const orders = woRes.rows.filter((w) => w.project_id === p.id);
    const memberSet = new Set<string>();
    const activeLeadId = p.lead_employee_id && empMap.has(p.lead_employee_id) ? p.lead_employee_id : null;
    if (activeLeadId) memberSet.add(activeLeadId);
    for (const w of orders) {
      if (w.assignee_id && empMap.has(w.assignee_id)) memberSet.add(w.assignee_id);
      if (w.reviewer_id && empMap.has(w.reviewer_id)) memberSet.add(w.reviewer_id);
      if (w.dispatcher_id && empMap.has(w.dispatcher_id)) memberSet.add(w.dispatcher_id);
    }
    for (const wi of wiRes.rows) {
      if (wi.resolved_project_id === p.id && wi.owner_id && empMap.has(wi.owner_id)) {
        memberSet.add(wi.owner_id);
      }
    }

    const totalOrders = orders.length;
    const deliveredOrders = orders.filter((w) => w.status === 'delivered').length;
    const inProgressOrders = orders.filter((w) => w.status === 'in_progress').length;
    const inReviewOrders = orders.filter((w) => w.status === 'in_review').length;
    const blockedOrders = orders.filter((w) =>
      ['waiting_approval', 'escalated', 'rejected', 'need_clarify'].includes(w.status)
    ).length;

    let progressPct = 0;
    if (p.status === 'completed' || (totalOrders > 0 && deliveredOrders === totalOrders)) {
      progressPct = 100;
    } else if (totalOrders > 0) {
      const score =
        deliveredOrders * 100 +
        inReviewOrders * 78 +
        inProgressOrders * 48 +
        blockedOrders * 25;
      progressPct = Math.min(98, Math.round(score / totalOrders));
    }

    const totalCost = orders.reduce((acc, w) => acc + Number(w.cost_usd || 0), 0);
    const memberIds = Array.from(memberSet);
    const members = memberIds
      .map((id) => empMap.get(id)!)
      .filter(Boolean)
      .sort((a, b) => b.floorNo - a.floorNo || a.code.localeCompare(b.code));

    return {
      id: p.id,
      code: p.code,
      name: p.name,
      summary: p.summary,
      status: p.status,
      accent_color: p.accent_color,
      lead_employee_id: activeLeadId,
      lead_name: activeLeadId ? p.lead_name : null,
      lead_title: activeLeadId ? p.lead_title : null,
      lead_floor_no: activeLeadId && p.lead_floor_no != null ? Number(p.lead_floor_no) : null,
      target_date: p.target_date,
      total_work_orders: totalOrders,
      delivered_work_orders: deliveredOrders,
      in_progress_work_orders: inProgressOrders,
      in_review_work_orders: inReviewOrders,
      blocked_work_orders: blockedOrders,
      deliverable_count: delivCountByProj.get(p.id) || 0,
      total_cost_usd: Number(totalCost.toFixed(4)),
      progress_pct: progressPct,
      member_ids: memberIds,
      members,
      work_orders: orders.slice(0, 8).map((w) => ({
        id: w.id,
        code: w.code,
        title: w.title,
        status: w.status,
        assignee_name: w.assignee_name,
        reviewer_name: w.reviewer_name
      }))
    };
  });
}

export async function registerProjectRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/projects', async (req) => {
    const actor = await resolveContext(req);
    const projects = await fetchCompanyProjects(actor.companyId);
    if (hasFullCompanyVisibility(actor) || !actor.employeeId) {
      return { projects };
    }
    const pmRes = await pool.query(
      `SELECT project_id FROM project_members WHERE employee_id = $1`,
      [actor.employeeId]
    );
    const explicitIds = new Set(pmRes.rows.map((r) => String(r.project_id)));
    const visible = projects.filter(
      (p) =>
        explicitIds.has(p.id) ||
        p.lead_employee_id === actor.employeeId ||
        p.member_ids.includes(actor.employeeId)
    );
    return { projects: visible };
  });

  app.post('/api/projects', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      name: z.string().min(2).max(120),
      summary: z.string().max(600).optional().default(''),
      status: z.enum(['planning', 'active', 'on_hold', 'completed']).optional().default('active'),
      accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().default('#38bdf8'),
      leadEmployeeId: z.string().uuid().nullable().optional(),
      targetDate: z.string().nullable().optional()
    }).parse(req.body);

    if (body.leadEmployeeId) {
      await assertEmployeeInCompany(actor.companyId, body.leadEmployeeId, { label: '项目负责人' });
    }

    const project = await withTx(async (client) => {
      const code = await generateProjectCode(actor.companyId, client);
      const created = await client.query(
        `INSERT INTO projects (company_id, code, name, summary, status, accent_color, lead_employee_id, target_date)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING *`,
        [
          actor.companyId,
          code,
          body.name.trim(),
          body.summary.trim(),
          body.status,
          body.accentColor,
          body.leadEmployeeId ?? (actor.employeeId || null),
          body.targetDate ?? null
        ]
      );
      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'project.created',
        actorId: actor.employeeId || null,
        entityType: 'project',
        entityId: created.rows[0].id,
        payload: { code: created.rows[0].code, name: created.rows[0].name, status: created.rows[0].status }
      }, client);
      return created.rows[0];
    });

    return reply.code(201).send({ project });
  });

  app.patch('/api/projects/:id', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuidParam((req.params as { id: string }).id, '项目 ID');
    const body = z.object({
      name: z.string().min(2).max(120).optional(),
      summary: z.string().max(600).optional(),
      status: z.enum(['planning', 'active', 'on_hold', 'completed']).optional(),
      accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      leadEmployeeId: z.string().uuid().nullable().optional(),
      targetDate: z.string().nullable().optional(),
      expectedVersion: z.number().int().positive().optional()
    }).parse(req.body);

    if (body.leadEmployeeId) {
      await assertEmployeeInCompany(actor.companyId, body.leadEmployeeId, { label: '项目负责人' });
    }

    if (body.expectedVersion !== undefined) {
      const curRes = await pool.query(`SELECT version FROM projects WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
      if (!curRes.rowCount) return reply.code(404).send({ error: 'project_not_found' });
      if (Number(curRes.rows[0].version || 1) !== body.expectedVersion) {
        return reply.code(409).send({
          error: 'version_conflict',
          currentVersion: Number(curRes.rows[0].version || 1),
          message: `项目已被其他成员修改（当前版本 v${curRes.rows[0].version}），请刷新后再提交`
        });
      }
    }

    const updated = await pool.query(
      `UPDATE projects
       SET name = COALESCE($3, name),
           summary = COALESCE($4, summary),
           status = COALESCE($5, status),
           accent_color = COALESCE($6, accent_color),
           lead_employee_id = CASE WHEN $7::boolean THEN $8::uuid ELSE lead_employee_id END,
           target_date = CASE WHEN $9::boolean THEN $10::timestamptz ELSE target_date END,
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1 AND company_id = $2
       RETURNING *`,
      [
        id,
        actor.companyId,
        body.name ?? null,
        body.summary ?? null,
        body.status ?? null,
        body.accentColor ?? null,
        body.leadEmployeeId !== undefined,
        body.leadEmployeeId ?? null,
        body.targetDate !== undefined,
        body.targetDate ?? null
      ]
    );
    if (!updated.rowCount) return reply.code(404).send({ error: 'project_not_found' });

    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'project.updated',
      actorId: actor.employeeId || null,
      entityType: 'project',
      entityId: id,
      payload: { code: updated.rows[0].code, status: updated.rows[0].status }
    });

    return { project: updated.rows[0] };
  });

  app.post('/api/projects/:id/members', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuidParam((req.params as { id: string }).id, '项目 ID');
    const body = z.object({
      employeeId: z.string().uuid(),
      projectRole: z.enum(['lead', 'member', 'reviewer', 'observer']).optional().default('member')
    }).parse(req.body);

    const pCheck = await pool.query(`SELECT id FROM projects WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!pCheck.rowCount) return reply.code(404).send({ error: 'project_not_found' });
    await assertEmployeeInCompany(actor.companyId, body.employeeId, { label: '项目成员' });

    await pool.query(
      `INSERT INTO project_members (project_id, employee_id, project_role)
       VALUES ($1, $2, $3)
       ON CONFLICT (project_id, employee_id) DO UPDATE SET project_role = EXCLUDED.project_role`,
      [id, body.employeeId, body.projectRole]
    );
    return reply.code(201).send({ ok: true, projectId: id, employeeId: body.employeeId, projectRole: body.projectRole });
  });

  app.delete('/api/projects/:id/members/:employeeId', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuidParam((req.params as { id: string }).id, '项目 ID');
    const empId = assertUuidParam((req.params as { employeeId: string }).employeeId, '员工 ID');
    await pool.query(
      `DELETE FROM project_members pm USING projects p
       WHERE pm.project_id = p.id AND p.company_id = $1 AND pm.project_id = $2 AND pm.employee_id = $3`,
      [actor.companyId, id, empId]
    );
    return { ok: true };
  });
}
