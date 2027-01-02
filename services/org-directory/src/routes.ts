import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import {
  appendServiceLedgerEvent,
  assertUuid,
  getNextCronDate,
  parseCronExpression,
  requireServiceRoles,
  resolveServiceActor
} from '@agenment/service-kit';
import {
  executeScheduleSlot,
  runDistributedCronTick,
  type CronSchedulerOptions
} from './cron-scheduler.js';

export interface OrgDirectoryDeps {
  pool: pg.Pool;
  coreApiUrl?: string;
  onTriggerWorkflow?: CronSchedulerOptions['onTriggerWorkflow'];
}

function detectScheduleConflicts(
  rows: Array<{ id: string; employee_id: string; employee_name?: string; title: string; day_of_week: number; start_minute: number; end_minute: number }>
) {
  const conflicts: Array<{
    employeeId: string;
    employeeName: string;
    dayOfWeek: number;
    scheduleA: { id: string; title: string; startMinute: number; endMinute: number };
    scheduleB: { id: string; title: string; startMinute: number; endMinute: number };
  }> = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i];
      const b = rows[j];
      if (a.employee_id !== b.employee_id) continue;
      const dayOverlap = a.day_of_week === 0 || b.day_of_week === 0 || a.day_of_week === b.day_of_week;
      const timeOverlap = a.start_minute < b.end_minute && b.start_minute < a.end_minute;
      if (dayOverlap && timeOverlap) {
        conflicts.push({
          employeeId: a.employee_id,
          employeeName: a.employee_name || '员工',
          dayOfWeek: a.day_of_week || b.day_of_week,
          scheduleA: { id: a.id, title: a.title, startMinute: a.start_minute, endMinute: a.end_minute },
          scheduleB: { id: b.id, title: b.title, startMinute: b.start_minute, endMinute: b.end_minute }
        });
      }
    }
  }
  return conflicts;
}

export async function registerOrgDirectoryRoutes(app: FastifyInstance, deps: OrgDirectoryDeps): Promise<void> {
  const { pool } = deps;
  const cronOpts: CronSchedulerOptions = {
    pool,
    coreApiUrl: deps.coreApiUrl || process.env.CORE_API_URL,
    onTriggerWorkflow: deps.onTriggerWorkflow
  };

  // 1. Schedules with nextRunAt computation, conflict detection & recent run history
  app.get('/api/schedules', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const [res, runsRes] = await Promise.all([
      pool.query(
        `SELECT s.*, e.name AS employee_name, e.code AS employee_code, e.title AS employee_title,
                d.name AS department_name, w.name AS workflow_name
         FROM schedules s
         JOIN employees e ON e.id = s.employee_id AND e.active = TRUE
         JOIN departments d ON d.id = e.department_id
         LEFT JOIN workflows w ON w.id = s.workflow_id
         WHERE s.company_id = $1 AND s.enabled = TRUE
         ORDER BY s.day_of_week ASC, s.start_minute ASC`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT sr.*, s.title AS schedule_title, s.cron_expr
         FROM schedule_runs sr
         JOIN schedules s ON s.id = sr.schedule_id
         WHERE sr.company_id = $1
         ORDER BY sr.started_at DESC
         LIMIT 30`,
        [actor.companyId]
      )
    ]);

    const schedules = res.rows.map((row) => {
      let computedNext: string | null = row.next_run_at ? String(row.next_run_at) : null;
      if (!computedNext && row.cron_expr) {
        try {
          computedNext = getNextCronDate(String(row.cron_expr))?.toISOString() ?? null;
        } catch {
          computedNext = null;
        }
      }
      return { ...row, next_run_at: computedNext };
    });

    const conflicts = detectScheduleConflicts(res.rows);
    return { schedules, conflicts, recentRuns: runsRes.rows };
  });

  app.post('/api/schedules', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      employeeId: z.string().uuid(),
      title: z.string().min(2),
      cronExpr: z.string().min(5),
      dayOfWeek: z.number().int().min(0).max(7),
      startMinute: z.number().int().min(0).max(1439),
      endMinute: z.number().int().min(1).max(1440),
      workflowId: z.string().uuid().nullable().optional(),
      timezone: z.string().min(2).max(60).optional().default('Asia/Shanghai')
    }).parse(req.body);

    if (body.endMinute <= body.startMinute) {
      return reply.code(400).send({ error: 'invalid_time_range', message: '结束时间必须晚于开始时间' });
    }
    try {
      parseCronExpression(body.cronExpr);
    } catch (err) {
      return reply.code(400).send({
        error: 'invalid_cron_expr',
        message: `Cron 表达式格式无效（需为 5 段标准格式）：${err instanceof Error ? err.message : ''}`
      });
    }

    const empCheck = await pool.query(`SELECT id FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE`, [body.employeeId, actor.companyId]);
    if (!empCheck.rowCount) return reply.code(404).send({ error: 'employee_not_found', message: '排班员工不存在或不属于当前公司' });
    if (body.workflowId) {
      const wfCheck = await pool.query(`SELECT id FROM workflows WHERE id = $1 AND company_id = $2`, [body.workflowId, actor.companyId]);
      if (!wfCheck.rowCount) return reply.code(404).send({ error: 'workflow_not_found', message: '关联工作流不属于当前公司' });
    }

    const nextRun = getNextCronDate(body.cronExpr);
    const created = await pool.query(
      `INSERT INTO schedules (company_id, employee_id, title, cron_expr, day_of_week, start_minute, end_minute, workflow_id, next_run_at, timezone)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [
        actor.companyId,
        body.employeeId,
        body.title,
        body.cronExpr.trim(),
        body.dayOfWeek,
        body.startMinute,
        body.endMinute,
        body.workflowId ?? null,
        nextRun ? nextRun.toISOString() : null,
        body.timezone
      ]
    );
    const all = await pool.query(
      `SELECT s.*, e.name AS employee_name
       FROM schedules s JOIN employees e ON e.id = s.employee_id AND e.active = TRUE
       WHERE s.company_id = $1 AND s.enabled = TRUE`,
      [actor.companyId]
    );
    const conflicts = detectScheduleConflicts(all.rows).filter(
      (c) => c.scheduleA.id === created.rows[0].id || c.scheduleB.id === created.rows[0].id
    );
    return reply.code(201).send({ schedule: created.rows[0], conflicts });
  });

  app.patch('/api/schedules/:id', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuid((req.params as { id: string }).id, '排班 ID');
    const body = z.object({
      employeeId: z.string().uuid().optional(),
      title: z.string().min(2).optional(),
      cronExpr: z.string().min(5).optional(),
      dayOfWeek: z.number().int().min(0).max(7).optional(),
      startMinute: z.number().int().min(0).max(1439).optional(),
      endMinute: z.number().int().min(1).max(1440).optional(),
      enabled: z.boolean().optional()
    }).parse(req.body);

    const existing = await pool.query(`SELECT * FROM schedules WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!existing.rowCount) return reply.code(404).send({ error: 'schedule_not_found', message: '排班不存在或不属于当前公司' });
    const cur = existing.rows[0];
    const nextStart = body.startMinute ?? Number(cur.start_minute);
    const nextEnd = body.endMinute ?? Number(cur.end_minute);
    if (nextEnd <= nextStart) {
      return reply.code(400).send({ error: 'invalid_time_range', message: '结束时间必须晚于开始时间' });
    }
    let nextRunIso: string | null = cur.next_run_at ? String(cur.next_run_at) : null;
    if (body.cronExpr) {
      try {
        parseCronExpression(body.cronExpr);
        nextRunIso = getNextCronDate(body.cronExpr)?.toISOString() ?? null;
      } catch (err) {
        return reply.code(400).send({ error: 'invalid_cron_expr', message: err instanceof Error ? err.message : 'Cron 格式无效' });
      }
    }
    if (body.employeeId) {
      const empCheck = await pool.query(`SELECT id FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE`, [body.employeeId, actor.companyId]);
      if (!empCheck.rowCount) return reply.code(404).send({ error: 'employee_not_found' });
    }

    const updated = await pool.query(
      `UPDATE schedules
       SET employee_id = COALESCE($3, employee_id),
           title = COALESCE($4, title),
           cron_expr = COALESCE($5, cron_expr),
           day_of_week = COALESCE($6, day_of_week),
           start_minute = $7,
           end_minute = $8,
           enabled = COALESCE($9, enabled),
           next_run_at = $10
       WHERE id = $1 AND company_id = $2
       RETURNING *`,
      [id, actor.companyId, body.employeeId ?? null, body.title ?? null, body.cronExpr ?? null, body.dayOfWeek ?? null, nextStart, nextEnd, body.enabled ?? null, nextRunIso]
    );
    const all = await pool.query(
      `SELECT s.*, e.name AS employee_name
       FROM schedules s JOIN employees e ON e.id = s.employee_id AND e.active = TRUE
       WHERE s.company_id = $1 AND s.enabled = TRUE`,
      [actor.companyId]
    );
    return { schedule: updated.rows[0], conflicts: detectScheduleConflicts(all.rows) };
  });

  app.delete('/api/schedules/:id', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuid((req.params as { id: string }).id, '排班 ID');
    const del = await pool.query(`DELETE FROM schedules WHERE id = $1 AND company_id = $2 RETURNING id`, [id, actor.companyId]);
    if (!del.rowCount) return reply.code(404).send({ error: 'schedule_not_found' });
    return { ok: true };
  });

  // 2. Distributed Cron Tick (idempotent per minute slot across replicas) & Manual Trigger
  app.post('/api/schedules/tick', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      atIso: z.string().datetime().optional()
    }).parse(req.body ?? {});

    const outcome = await runDistributedCronTick(cronOpts, {
      companyId: actor.companyId,
      at: body.atIso ? new Date(body.atIso) : new Date()
    });
    return outcome;
  });

  app.post('/api/schedules/:id/trigger', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuid((req.params as { id: string }).id, '排班 ID');
    const sRes = await pool.query(
      `SELECT id, company_id, employee_id, title, cron_expr, workflow_id
       FROM schedules WHERE id = $1 AND company_id = $2 LIMIT 1`,
      [id, actor.companyId]
    );
    if (!sRes.rowCount) return reply.code(404).send({ error: 'schedule_not_found' });
    const s = sRes.rows[0];

    const slotIso = new Date().toISOString();
    const res = await executeScheduleSlot(
      cronOpts,
      {
        id: String(s.id),
        company_id: String(s.company_id),
        employee_id: String(s.employee_id),
        title: String(s.title),
        cron_expr: String(s.cron_expr),
        workflow_id: s.workflow_id ? String(s.workflow_id) : null
      },
      { scheduledForIso: slotIso, triggerMode: 'manual' }
    );
    return reply.code(201).send(res);
  });

  app.get('/api/schedules/:id/runs', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '排班 ID');
    const sCheck = await pool.query(`SELECT id FROM schedules WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!sCheck.rowCount) return reply.code(404).send({ error: 'schedule_not_found' });
    const runs = await pool.query(
      `SELECT * FROM schedule_runs WHERE schedule_id = $1 AND company_id = $2 ORDER BY started_at DESC LIMIT 50`,
      [id, actor.companyId]
    );
    return { runs: runs.rows };
  });

  // 3. Cross-department Virtual Teams
  app.get('/api/virtual-teams', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const res = await pool.query(
      `SELECT vt.*,
              le.name AS lead_name, le.title AS lead_title,
              p.code AS project_code, p.name AS project_name,
              COALESCE((
                SELECT json_agg(
                  json_build_object(
                    'employeeId', e.id, 'code', e.code, 'name', e.name, 'title', e.title,
                    'departmentName', d.name, 'floorNo', d.floor_no, 'teamRole', vtm.team_role
                  ) ORDER BY d.floor_no DESC, e.code ASC
                )
                FROM virtual_team_members vtm
                JOIN employees e ON e.id = vtm.employee_id AND e.active = TRUE
                JOIN departments d ON d.id = e.department_id
                WHERE vtm.team_id = vt.id
              ), '[]'::json) AS members
       FROM virtual_teams vt
       LEFT JOIN employees le ON le.id = vt.lead_employee_id
       LEFT JOIN projects p ON p.id = vt.project_id
       WHERE vt.company_id = $1
       ORDER BY vt.created_at DESC`,
      [actor.companyId]
    );
    return { virtualTeams: res.rows };
  });

  app.post('/api/virtual-teams', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      code: z.string().min(2).max(32).regex(/^[a-z0-9-]+$/),
      name: z.string().min(2).max(80),
      purpose: z.string().max(400).optional().default(''),
      projectId: z.string().uuid().nullable().optional(),
      leadEmployeeId: z.string().uuid().nullable().optional(),
      memberIds: z.array(z.string().uuid()).optional().default([])
    }).parse(req.body);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (body.projectId) {
        const pCheck = await client.query(`SELECT id FROM projects WHERE id = $1 AND company_id = $2 LIMIT 1`, [body.projectId, actor.companyId]);
        if (!pCheck.rowCount) {
          await client.query('ROLLBACK');
          return reply.code(404).send({ error: 'project_not_found', message: '关联项目不属于当前公司' });
        }
      }
      if (body.leadEmployeeId) {
        const lCheck = await client.query(`SELECT id FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE`, [body.leadEmployeeId, actor.companyId]);
        if (!lCheck.rowCount) {
          await client.query('ROLLBACK');
          return reply.code(404).send({ error: 'employee_not_found', message: '虚拟组负责人不属于当前公司' });
        }
      }
      const created = await client.query(
        `INSERT INTO virtual_teams (company_id, code, name, purpose, project_id, lead_employee_id)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [actor.companyId, body.code, body.name.trim(), body.purpose.trim(), body.projectId ?? null, body.leadEmployeeId ?? actor.employeeId]
      );
      const t = created.rows[0];
      const allMembers = new Set<string>(body.memberIds);
      if (t.lead_employee_id) allMembers.add(String(t.lead_employee_id));
      for (const empId of allMembers) {
        await client.query(
          `INSERT INTO virtual_team_members (team_id, employee_id, team_role)
           SELECT $1, id, $3 FROM employees WHERE id = $2 AND company_id = $4 AND active = TRUE
           ON CONFLICT (team_id, employee_id) DO NOTHING`,
          [t.id, empId, empId === t.lead_employee_id ? 'lead' : 'member', actor.companyId]
        );
      }
      await appendServiceLedgerEvent(client, {
        companyId: actor.companyId,
        eventType: 'virtual_team.created',
        actorId: actor.employeeId,
        entityType: 'virtual_team',
        entityId: t.id,
        payload: { code: t.code, name: t.name, memberCount: allMembers.size }
      });
      await client.query('COMMIT');
      return reply.code(201).send({ virtualTeam: t });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  app.post('/api/virtual-teams/:id/members', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuid((req.params as { id: string }).id, '虚拟组 ID');
    const body = z.object({
      employeeId: z.string().uuid(),
      teamRole: z.enum(['lead', 'member', 'reviewer']).optional().default('member')
    }).parse(req.body);
    const check = await pool.query(`SELECT id FROM virtual_teams WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!check.rowCount) return reply.code(404).send({ error: 'virtual_team_not_found' });
    const empCheck = await pool.query(`SELECT id FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE`, [body.employeeId, actor.companyId]);
    if (!empCheck.rowCount) return reply.code(404).send({ error: 'employee_not_found' });
    await pool.query(
      `INSERT INTO virtual_team_members (team_id, employee_id, team_role)
       VALUES ($1,$2,$3)
       ON CONFLICT (team_id, employee_id) DO UPDATE SET team_role = EXCLUDED.team_role`,
      [id, body.employeeId, body.teamRole]
    );
    return reply.code(201).send({ ok: true });
  });

  app.delete('/api/virtual-teams/:id/members/:employeeId', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuid((req.params as { id: string }).id, '虚拟组 ID');
    const empId = assertUuid((req.params as { employeeId: string }).employeeId, '员工 ID');
    await pool.query(
      `DELETE FROM virtual_team_members vtm USING virtual_teams vt
       WHERE vtm.team_id = vt.id AND vt.company_id = $1 AND vtm.team_id = $2 AND vtm.employee_id = $3`,
      [actor.companyId, id, empId]
    );
    return { ok: true };
  });

  // 4. Org Directory Overview
  app.get('/api/org/summary', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const [depts, emps, teams, scheds] = await Promise.all([
      pool.query(`SELECT id, code, name, floor_no FROM departments WHERE company_id = $1 ORDER BY floor_no DESC`, [actor.companyId]),
      pool.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE is_human)::int AS human_count FROM employees WHERE company_id = $1 AND active = TRUE`, [actor.companyId]),
      pool.query(`SELECT count(*)::int AS total FROM virtual_teams WHERE company_id = $1`, [actor.companyId]),
      pool.query(`SELECT count(*)::int AS total FROM schedules WHERE company_id = $1 AND enabled = TRUE`, [actor.companyId])
    ]);
    return {
      companyId: actor.companyId,
      departments: depts.rows,
      employeeTotal: Number(emps.rows[0]?.total || 0),
      humanTotal: Number(emps.rows[0]?.human_count || 0),
      virtualTeamTotal: Number(teams.rows[0]?.total || 0),
      activeScheduleTotal: Number(scheds.rows[0]?.total || 0)
    };
  });
}
