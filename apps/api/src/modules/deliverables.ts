import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { resolveContext } from '../lib/auth.js';
import { sha256Hex } from '../lib/crypto.js';
import { appendLedgerEvent } from '../lib/events.js';

export async function registerDeliverableRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/deliverables', async (req) => {
    const actor = await resolveContext(req);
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
       WHERE d.company_id = $1
       ORDER BY d.created_at DESC`,
      [actor.companyId]
    );
    return { deliverables: res.rows };
  });

  app.post('/api/deliverables', async (req, reply) => {
    const actor = await resolveContext(req);
    const body = z.object({
      workOrderId: z.string().uuid().nullable().optional(),
      title: z.string().min(2),
      artifactType: z.enum(['report', 'code', 'file']),
      storageUri: z.string().min(2),
      contentPreview: z.string().optional().default('')
    }).parse(req.body);

    const verRes = await pool.query(
      `SELECT COALESCE(MAX(version), 0)::int + 1 AS next_ver
       FROM deliverables
       WHERE company_id = $1 AND title = $2`,
      [actor.companyId, body.title]
    );
    const created = await pool.query(
      `INSERT INTO deliverables (company_id, work_order_id, producer_id, title, artifact_type, version, storage_uri, content_preview, checksum_sha256, reviewed)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,FALSE) RETURNING *`,
      [
        actor.companyId, body.workOrderId ?? null, actor.employeeId || null,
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
      payload: { title: body.title, version: verRes.rows[0].next_ver, reviewed: false }
    });
    return reply.code(201).send({ deliverable: created.rows[0] });
  });

  // Performance analytics: first-pass rate, rejections, cost, duration by employee / model / workflow
  app.get('/api/analytics/performance', async (req) => {
    const actor = await resolveContext(req);
    const [byEmployee, byModel, byWorkflow] = await Promise.all([
      pool.query(
        `SELECT e.id, e.code, e.name, e.title, e.model_profile, d.name AS department_name,
                count(w.id)::int AS total_orders,
                count(w.id) FILTER (WHERE w.status = 'delivered')::int AS delivered_orders,
                count(w.id) FILTER (WHERE w.status = 'delivered' AND w.reject_count = 0)::int AS first_pass_orders,
                COALESCE(SUM(w.reject_count), 0)::int AS total_rejections,
                COALESCE(ROUND(AVG(w.duration_sec))::int, 0) AS avg_duration_sec,
                COALESCE(SUM(w.cost_usd)::float, 0) AS total_cost_usd
         FROM employees e
         JOIN departments d ON d.id = e.department_id
         LEFT JOIN work_orders w ON w.assignee_id = e.id AND w.company_id = e.company_id
         WHERE e.company_id = $1 AND e.active = TRUE
         GROUP BY e.id, d.name
         ORDER BY total_orders DESC, e.code ASC`,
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
                COALESCE((SELECT SUM(c.cost_usd)::float FROM cost_records c WHERE c.workflow_id = wf.id), 0) AS total_cost_usd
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
