import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { hasFullCompanyVisibility, resolveContext } from '../lib/auth.js';
import { sha256Hex } from '../lib/crypto.js';
import { appendLedgerEvent } from '../lib/events.js';
import {
  assertProjectInCompany,
  assertUuidParam,
  assertWorkOrderInCompany
} from '../lib/tenant.js';

export async function registerDeliverableRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/deliverables', async (req) => {
    const actor = await resolveContext(req);
    const params: unknown[] = [actor.companyId];
    let scopeSql = '';
    if (!hasFullCompanyVisibility(actor) && actor.employeeId) {
      params.push(actor.employeeId);
      const empIdx = params.length;
      params.push(actor.departmentId);
      const deptIdx = params.length;
      scopeSql = ` AND (
        d.producer_id = $${empIdx}
        OR d.reviewer_id = $${empIdx}
        OR p.department_id = $${deptIdx}
        OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = COALESCE(d.project_id, w.project_id) AND pm.employee_id = $${empIdx})
      )`;
    }
    const res = await pool.query(
      `SELECT d.*,
              p.name AS producer_name, p.code AS producer_code, p.title AS producer_title,
              r.name AS reviewer_name, r.title AS reviewer_title,
              w.code AS work_order_code, w.title AS work_order_title,
              prj.code AS project_code, prj.name AS project_name, prj.accent_color AS project_color
       FROM deliverables d
       LEFT JOIN employees p ON p.id = d.producer_id
       LEFT JOIN employees r ON r.id = d.reviewer_id
       LEFT JOIN work_orders w ON w.id = d.work_order_id
       LEFT JOIN projects prj ON prj.id = COALESCE(d.project_id, w.project_id)
       WHERE d.company_id = $1 ${scopeSql}
       ORDER BY d.created_at DESC`,
      params
    );
    return { deliverables: res.rows };
  });

  app.get('/api/deliverables/:id', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '交付物 ID');
    const res = await pool.query(
      `SELECT d.*,
              p.name AS producer_name, p.code AS producer_code, p.title AS producer_title,
              r.name AS reviewer_name, r.title AS reviewer_title,
              w.code AS work_order_code, w.title AS work_order_title, w.result_summary AS work_order_summary,
              prj.code AS project_code, prj.name AS project_name, prj.accent_color AS project_color
       FROM deliverables d
       LEFT JOIN employees p ON p.id = d.producer_id
       LEFT JOIN employees r ON r.id = d.reviewer_id
       LEFT JOIN work_orders w ON w.id = d.work_order_id
       LEFT JOIN projects prj ON prj.id = COALESCE(d.project_id, w.project_id)
       WHERE d.id = $1 AND d.company_id = $2`,
      [id, actor.companyId]
    );
    if (!res.rowCount) return reply.code(404).send({ error: 'deliverable_not_found', message: '交付物不存在或不属于当前公司' });
    return { deliverable: res.rows[0] };
  });

  app.post('/api/deliverables', async (req, reply) => {
    const actor = await resolveContext(req);
    const body = z.object({
      workOrderId: z.string().uuid().nullable().optional(),
      projectId: z.string().uuid().nullable().optional(),
      title: z.string().min(2),
      artifactType: z.enum(['report', 'code', 'file']),
      storageUri: z.string().min(2),
      contentPreview: z.string().optional().default('')
    }).parse(req.body);

    let resolvedProjectId = body.projectId ?? null;
    if (body.workOrderId) {
      const wo = await assertWorkOrderInCompany(actor.companyId, body.workOrderId);
      if (!resolvedProjectId && wo.project_id) {
        resolvedProjectId = wo.project_id;
      }
    }
    if (resolvedProjectId) {
      await assertProjectInCompany(actor.companyId, resolvedProjectId);
    }

    const verRes = await pool.query(
      `SELECT COALESCE(MAX(version), 0)::int + 1 AS next_ver
       FROM deliverables
       WHERE company_id = $1 AND title = $2`,
      [actor.companyId, body.title]
    );
    const created = await pool.query(
      `INSERT INTO deliverables (company_id, work_order_id, project_id, producer_id, title, artifact_type, version, storage_uri, content_preview, checksum_sha256, reviewed)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,FALSE) RETURNING *`,
      [
        actor.companyId, body.workOrderId ?? null, resolvedProjectId, actor.employeeId || null,
        body.title, body.artifactType, verRes.rows[0].next_ver, body.storageUri,
        body.contentPreview, sha256Hex(`${body.storageUri}:${body.contentPreview}`)
      ]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'deliverable.stored',
      actorId: actor.employeeId || null,
      entityType: 'deliverable',
      entityId: created.rows[0].id,
      payload: { title: body.title, version: verRes.rows[0].next_ver, reviewed: false, projectId: resolvedProjectId }
    });
    return reply.code(201).send({ deliverable: created.rows[0] });
  });

  // Performance analytics: BOTH byEmployee and byModel use cost_records as the single financial source of truth!
  app.get('/api/analytics/performance', async (req) => {
    const actor = await resolveContext(req);
    const [byEmployee, byModel, byWorkflow] = await Promise.all([
      pool.query(
        `SELECT e.id, e.code, e.name, e.title, e.model_profile, d.name AS department_name,
                COALESCE(wo_agg.total_orders, 0)::int AS total_orders,
                COALESCE(wo_agg.delivered_orders, 0)::int AS delivered_orders,
                COALESCE(wo_agg.first_pass_orders, 0)::int AS first_pass_orders,
                COALESCE(wo_agg.total_rejections, 0)::int AS total_rejections,
                COALESCE(wo_agg.avg_duration_sec, 0)::int AS avg_duration_sec,
                COALESCE(cost_agg.total_cost_usd, 0)::float AS total_cost_usd,
                COALESCE(cost_agg.invocations, 0)::int AS invocations
         FROM employees e
         JOIN departments d ON d.id = e.department_id
         LEFT JOIN (
           SELECT assignee_id,
                  count(*)::int AS total_orders,
                  count(*) FILTER (WHERE status = 'delivered')::int AS delivered_orders,
                  count(*) FILTER (WHERE status = 'delivered' AND reject_count = 0)::int AS first_pass_orders,
                  COALESCE(SUM(reject_count), 0)::int AS total_rejections,
                  COALESCE(ROUND(AVG(duration_sec))::int, 0) AS avg_duration_sec
           FROM work_orders
           WHERE company_id = $1 AND assignee_id IS NOT NULL
           GROUP BY assignee_id
         ) wo_agg ON wo_agg.assignee_id = e.id
         LEFT JOIN (
           SELECT employee_id,
                  COALESCE(SUM(cost_usd)::float, 0) AS total_cost_usd,
                  count(*)::int AS invocations
           FROM cost_records
           WHERE company_id = $1 AND employee_id IS NOT NULL
           GROUP BY employee_id
         ) cost_agg ON cost_agg.employee_id = e.id
         WHERE e.company_id = $1 AND e.active = TRUE
         ORDER BY total_cost_usd DESC, total_orders DESC, e.code ASC`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT model_actual AS model,
                count(*)::int AS invocations,
                count(*) FILTER (WHERE fallback_used)::int AS fallback_count,
                COALESCE(SUM(prompt_tokens + completion_tokens), 0)::int AS total_tokens,
                COALESCE(SUM(cost_usd)::float, 0) AS total_cost_usd,
                COALESCE(ROUND(AVG(latency_ms))::int, 0) AS avg_latency_ms
         FROM cost_records
         WHERE company_id = $1
         GROUP BY model_actual
         ORDER BY total_cost_usd DESC`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT wf.id, wf.name, wf.status,
                count(r.id)::int AS total_runs,
                count(r.id) FILTER (WHERE r.status = 'completed')::int AS completed_runs,
                COALESCE((SELECT SUM(c.cost_usd)::float FROM cost_records c WHERE c.workflow_id = wf.id AND c.company_id = wf.company_id), 0) AS total_cost_usd
         FROM workflows wf
         LEFT JOIN workflow_runs r ON r.workflow_id = wf.id AND r.mode = 'production'
         WHERE wf.company_id = $1
         GROUP BY wf.id
         ORDER BY wf.updated_at DESC`,
        [actor.companyId]
      )
    ]);

    return {
      byEmployee: byEmployee.rows.map((r) => ({
        ...r,
        first_pass_rate: r.delivered_orders > 0 ? Number(((r.first_pass_orders / r.delivered_orders) * 100).toFixed(1)) : null
      })),
      byModel: byModel.rows,
      byWorkflow: byWorkflow.rows
    };
  });
}
