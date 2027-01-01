import type { FastifyInstance } from 'fastify';
import { pool } from '../db/pool.js';
import { resolveContext } from '../lib/auth.js';

export async function registerCostRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/costs/summary', async (req) => {
    const actor = await resolveContext(req);
    const rawPeriod = ((req.query as { period?: string })?.period || 'all').toLowerCase();
    const period: 'all' | 'month' = rawPeriod === 'month' ? 'month' : 'all';
    const monthClause = period === 'month' ? ` AND c.created_at >= date_trunc('month', NOW())` : '';

    const [totals, byEmployee, byDepartment, byWorkflow, recent] = await Promise.all([
      pool.query(
        `SELECT COALESCE(SUM(c.cost_usd)::float, 0) AS total_cost_usd,
                COALESCE(SUM(c.prompt_tokens + c.completion_tokens), 0)::int AS total_tokens,
                count(*)::int AS total_calls,
                count(*) FILTER (WHERE c.fallback_used)::int AS fallback_switches
         FROM cost_records c
         WHERE c.company_id = $1${monthClause}`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT e.id, e.code, e.name, e.title, e.is_human, e.monthly_budget_usd::float,
                COALESCE(SUM(c.cost_usd)::float, 0) AS spent_usd,
                count(c.id)::int AS calls
         FROM employees e
         LEFT JOIN cost_records c
           ON c.employee_id = e.id AND c.company_id = e.company_id${monthClause}
         WHERE e.company_id = $1 AND e.active = TRUE
         GROUP BY e.id
         ORDER BY spent_usd DESC, e.code ASC`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT d.id, d.name, d.floor_no,
                COALESCE(SUM(c.cost_usd)::float, 0) AS spent_usd,
                count(c.id)::int AS calls
         FROM departments d
         LEFT JOIN cost_records c
           ON c.department_id = d.id AND c.company_id = d.company_id${monthClause}
         WHERE d.company_id = $1
         GROUP BY d.id
         ORDER BY spent_usd DESC`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT wf.id, wf.name,
                COALESCE(SUM(c.cost_usd)::float, 0) AS spent_usd,
                count(c.id)::int AS calls
         FROM workflows wf
         LEFT JOIN cost_records c
           ON c.workflow_id = wf.id AND c.company_id = wf.company_id${monthClause}
         WHERE wf.company_id = $1
         GROUP BY wf.id
         ORDER BY spent_usd DESC`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT c.*, e.name AS employee_name, e.code AS employee_code, d.name AS department_name
         FROM cost_records c
         LEFT JOIN employees e ON e.id = c.employee_id
         LEFT JOIN departments d ON d.id = c.department_id
         WHERE c.company_id = $1${monthClause}
         ORDER BY c.created_at DESC LIMIT 50`,
        [actor.companyId]
      )
    ]);

    return {
      period,
      totals: totals.rows[0],
      byEmployee: byEmployee.rows.map((r) => ({
        ...r,
        utilization_pct: r.monthly_budget_usd > 0 ? Number(((r.spent_usd / r.monthly_budget_usd) * 100).toFixed(2)) : 0,
        over_budget: r.spent_usd >= r.monthly_budget_usd
      })),
      byDepartment: byDepartment.rows,
      byWorkflow: byWorkflow.rows,
      recent: recent.rows
    };
  });
}
