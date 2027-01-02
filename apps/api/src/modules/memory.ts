import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { hasFullCompanyVisibility, resolveContext } from '../lib/auth.js';
import { appendLedgerEvent } from '../lib/events.js';
import { assertEmployeeInCompany } from '../lib/tenant.js';

export async function assembleDispatchContext(
  companyId: string,
  employeeId: string,
  scopeTag?: string
): Promise<{
  handbookEntries: Array<{ id: string; title: string; content: string; auto_captured: boolean; scope_tag: string }>;
  employeeMemories: Array<{ id: string; memory_type: string; summary: string; lesson: string }>;
}> {
  const empDept = await pool.query(
    `SELECT d.code AS dept_code FROM employees e JOIN departments d ON d.id = e.department_id WHERE e.id = $1`,
    [employeeId]
  );
  const deptCode = scopeTag || empDept.rows[0]?.dept_code || 'global';
  const [hb, mem] = await Promise.all([
    pool.query(
      `SELECT id, title, content, auto_captured, scope_tag
       FROM company_handbooks
       WHERE company_id = $1 AND active = TRUE
         AND (scope_tag = 'global' OR scope_tag = $2)
       ORDER BY CASE scope_tag WHEN $2 THEN 0 ELSE 1 END, auto_captured DESC, updated_at DESC
       LIMIT 12`,
      [companyId, deptCode]
    ),
    pool.query(
      `SELECT id, memory_type, summary, lesson
       FROM employee_memories
       WHERE company_id = $1 AND employee_id = $2
       ORDER BY CASE memory_type WHEN 'rejection_lesson' THEN 0 ELSE 1 END, created_at DESC
       LIMIT 10`,
      [companyId, employeeId]
    )
  ]);
  return {
    handbookEntries: hb.rows,
    employeeMemories: mem.rows
  };
}

export async function registerMemoryRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/handbooks', async (req) => {
    const actor = await resolveContext(req);
    if (hasFullCompanyVisibility(actor)) {
      const res = await pool.query(
        `SELECT h.*, w.code AS source_work_order_code
         FROM company_handbooks h
         LEFT JOIN work_orders w ON w.id = h.source_work_order_id
         WHERE h.company_id = $1 AND h.active = TRUE
         ORDER BY h.auto_captured DESC, h.updated_at DESC`,
        [actor.companyId]
      );
      return { handbooks: res.rows };
    }
    const deptCodeRes = actor.departmentId
      ? await pool.query(`SELECT code FROM departments WHERE id = $1`, [actor.departmentId])
      : null;
    const allowedScopes = Array.from(
      new Set([
        'global',
        ...(actor.allowedDocScopes || []),
        ...(deptCodeRes?.rows[0]?.code ? [String(deptCodeRes.rows[0].code)] : [])
      ])
    );
    const res = await pool.query(
      `SELECT h.*, w.code AS source_work_order_code
       FROM company_handbooks h
       LEFT JOIN work_orders w ON w.id = h.source_work_order_id
       WHERE h.company_id = $1 AND h.active = TRUE
         AND h.scope_tag = ANY($2::text[])
       ORDER BY h.auto_captured DESC, h.updated_at DESC`,
      [actor.companyId, allowedScopes]
    );
    return { handbooks: res.rows };
  });

  app.post('/api/handbooks', async (req, reply) => {
    const actor = await resolveContext(req);
    const body = z.object({
      category: z.string().min(1).default('标准规范'),
      scopeTag: z.string().min(1).max(64).default('global'),
      title: z.string().min(2),
      content: z.string().min(2)
    }).parse(req.body);
    const res = await pool.query(
      `INSERT INTO company_handbooks (company_id, category, scope_tag, title, content, auto_captured)
       VALUES ($1,$2,$3,$4,$5,FALSE) RETURNING *`,
      [actor.companyId, body.category, body.scopeTag, body.title, body.content]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'handbook.entry_created',
      actorId: actor.employeeId || null,
      entityType: 'company_handbook',
      entityId: res.rows[0].id,
      payload: { title: body.title, category: body.category, scopeTag: body.scopeTag }
    });
    return reply.code(201).send({ handbook: res.rows[0] });
  });

  app.get('/api/employees/:id/memories', async (req) => {
    const actor = await resolveContext(req);
    const { id } = req.params as { id: string };
    await assertEmployeeInCompany(actor.companyId, id, { requireActive: false, label: '员工' });
    const res = await pool.query(
      `SELECT m.*, w.code AS work_order_code
       FROM employee_memories m
       LEFT JOIN work_orders w ON w.id = m.work_order_id
       WHERE m.company_id = $1 AND m.employee_id = $2
       ORDER BY m.created_at DESC`,
      [actor.companyId, id]
    );
    return { memories: res.rows };
  });

  app.get('/api/memory/dispatch-context/:employeeId', async (req) => {
    const actor = await resolveContext(req);
    const { employeeId } = req.params as { employeeId: string };
    await assertEmployeeInCompany(actor.companyId, employeeId, { requireActive: false, label: '员工' });
    return assembleDispatchContext(actor.companyId, employeeId);
  });
}
