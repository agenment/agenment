import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { resolveContext } from '../lib/auth.js';
import { appendLedgerEvent } from '../lib/events.js';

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
              le.name AS lead_name, le.title AS lead_title, ld.floor_no AS lead_floor_no
       FROM projects p
       LEFT JOIN employees le ON le.id = p.lead_employee_id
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
    pool.query(
      `SELECT project_id, count(*)::int AS cnt
       FROM deliverables
       WHERE company_id = $1 AND project_id IS NOT NULL
       GROUP BY project_id`,
      [companyId]
    ),
    pool.query(
      `SELECT project_id, owner_id
       FROM work_items
       WHERE company_id = $1 AND project_id IS NOT NULL AND owner_id IS NOT NULL`,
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
  for (const d of delivRes.rows) delivCountByProj.set(d.project_id, Number(d.cnt));

  return projRes.rows.map((p) => {
    const orders = woRes.rows.filter((w) => w.project_id === p.id);
    const memberSet = new Set<string>();
    if (p.lead_employee_id && empMap.has(p.lead_employee_id)) memberSet.add(p.lead_employee_id);
    for (const w of orders) {
      if (w.assignee_id && empMap.has(w.assignee_id)) memberSet.add(w.assignee_id);
      if (w.reviewer_id && empMap.has(w.reviewer_id)) memberSet.add(w.reviewer_id);
      if (w.dispatcher_id && empMap.has(w.dispatcher_id)) memberSet.add(w.dispatcher_id);
    }
    for (const wi of wiRes.rows) {
      if (wi.project_id === p.id && wi.owner_id && empMap.has(wi.owner_id)) {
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
      lead_employee_id: p.lead_employee_id,
      lead_name: p.lead_name,
      lead_title: p.lead_title,
      lead_floor_no: p.lead_floor_no != null ? Number(p.lead_floor_no) : null,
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
    return { projects };
  });

  app.post('/api/projects', async (req, reply) => {
    const actor = await resolveContext(req);
    const body = z.object({
      name: z.string().min(2).max(120),
      summary: z.string().max(600).optional().default(''),
      status: z.enum(['planning', 'active', 'on_hold', 'completed']).optional().default('active'),
      accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().default('#38bdf8'),
      leadEmployeeId: z.string().uuid().nullable().optional(),
      targetDate: z.string().nullable().optional()
    }).parse(req.body);

    const cntRes = await pool.query(`SELECT count(*)::int AS c FROM projects WHERE company_id = $1`, [actor.companyId]);
    const code = `PRJ-${String((cntRes.rows[0].c as number) + 1).padStart(3, '0')}`;

    const created = await pool.query(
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

    const project = created.rows[0];
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'project.created',
      actorId: actor.employeeId || null,
      entityType: 'project',
      entityId: project.id,
      payload: { code: project.code, name: project.name, status: project.status }
    });

    return reply.code(201).send({ project });
  });

  app.patch('/api/projects/:id', async (req, reply) => {
    const actor = await resolveContext(req);
    const { id } = req.params as { id: string };
    const body = z.object({
      name: z.string().min(2).max(120).optional(),
      summary: z.string().max(600).optional(),
      status: z.enum(['planning', 'active', 'on_hold', 'completed']).optional(),
      accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      leadEmployeeId: z.string().uuid().nullable().optional(),
      targetDate: z.string().nullable().optional()
    }).parse(req.body);

    const updated = await pool.query(
      `UPDATE projects
       SET name = COALESCE($3, name),
           summary = COALESCE($4, summary),
           status = COALESCE($5, status),
           accent_color = COALESCE($6, accent_color),
           lead_employee_id = COALESCE($7, lead_employee_id),
           target_date = COALESCE($8, target_date),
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
        body.leadEmployeeId === undefined ? null : body.leadEmployeeId,
        body.targetDate === undefined ? null : body.targetDate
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
}
