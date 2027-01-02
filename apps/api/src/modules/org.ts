import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  alignDeskSlotToFloor,
  formatDepartmentGroupLabel,
  formatDeskSlot,
  parseDeskSlotFloor,
  resolveFloorSpaceRole
} from '@agenment/shared';
import { pool, withTx } from '../db/pool.js';
import { hasScopeAccess, hasToolAccess, requireRoles, resolveContext } from '../lib/auth.js';
import { appendLedgerEvent } from '../lib/events.js';
import {
  assertEmployeeInCompany,
  assertUuidParam,
  assertWorkflowInCompany
} from '../lib/tenant.js';

export interface ScheduleConflict {
  employeeId: string;
  employeeName: string;
  scheduleA: { id: string; title: string; dayOfWeek: number; startMinute: number; endMinute: number };
  scheduleB: { id: string; title: string; dayOfWeek: number; startMinute: number; endMinute: number };
  reason: string;
}

export function detectScheduleConflicts(
  rows: Array<{
    id: string;
    employee_id: string;
    employee_name: string;
    title: string;
    day_of_week: number;
    start_minute: number;
    end_minute: number;
    enabled: boolean;
  }>
): ScheduleConflict[] {
  const conflicts: ScheduleConflict[] = [];
  const active = rows.filter((r) => r.enabled);
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i];
      const b = active[j];
      if (a.employee_id !== b.employee_id) continue;
      const sameDay = a.day_of_week === b.day_of_week || a.day_of_week === 0 || b.day_of_week === 0;
      if (!sameDay) continue;
      const overlap = a.start_minute < b.end_minute && b.start_minute < a.end_minute;
      if (overlap) {
        conflicts.push({
          employeeId: a.employee_id,
          employeeName: a.employee_name,
          scheduleA: { id: a.id, title: a.title, dayOfWeek: a.day_of_week, startMinute: a.start_minute, endMinute: a.end_minute },
          scheduleB: { id: b.id, title: b.title, dayOfWeek: b.day_of_week, startMinute: b.start_minute, endMinute: b.end_minute },
          reason: `${a.employee_name} 在同一时段存在两项重叠排班：「${a.title}」与「${b.title}」`
        });
      }
    }
  }
  return conflicts;
}

export async function registerOrgRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/departments', async (req) => {
    const actor = await resolveContext(req);
    const res = await pool.query(
      `SELECT d.*,
              (SELECT count(*)::int FROM employees e WHERE e.department_id = d.id AND e.active = TRUE) AS headcount
       FROM departments d
       WHERE d.company_id = $1
       ORDER BY d.floor_no DESC, d.sort_order ASC`,
      [actor.companyId]
    );
    return {
      departments: res.rows.map((d) => ({
        ...d,
        space_role: resolveFloorSpaceRole(String(d.code), String(d.name))
      }))
    };
  });

  app.post('/api/departments', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      code: z.string().min(2).max(32),
      name: z.string().min(1).max(60),
      floorNo: z.number().int().min(1).max(64).optional()
    }).parse(req.body);

    const existingFloorsRes = await pool.query(
      `SELECT floor_no FROM departments WHERE company_id = $1 ORDER BY floor_no ASC`,
      [actor.companyId]
    );
    const existingFloors = existingFloorsRes.rows.map((r) => Number(r.floor_no));
    const maxFloor = existingFloors.length > 0 ? existingFloors[existingFloors.length - 1] : 0;
    const nextExpectedFloor = maxFloor + 1;
    const targetFloorNo = body.floorNo ?? nextExpectedFloor;

    if (targetFloorNo > 64) {
      return reply.code(400).send({
        error: 'max_floors_reached',
        message: '单家公司大楼最多支持 64 层，跨部门协作建议创建虚拟项目组'
      });
    }
    if (existingFloors.includes(targetFloorNo)) {
      return reply.code(409).send({
        error: 'floor_already_occupied',
        message: `${targetFloorNo}F 已有部门占用，请分配下一连续楼层 ${nextExpectedFloor}F`
      });
    }
    if (targetFloorNo > nextExpectedFloor) {
      return reply.code(400).send({
        error: 'floor_out_of_sequence',
        message: `当前公司共 ${maxFloor} 层，新增部门楼层不得跳过 ${nextExpectedFloor}F 直接设为 ${targetFloorNo}F`
      });
    }

    const res = await pool.query(
      `INSERT INTO departments (company_id, code, name, floor_no, sort_order) VALUES ($1,$2,$3,$4,$4) RETURNING *`,
      [actor.companyId, body.code, body.name, targetFloorNo]
    );
    const department = {
      ...res.rows[0],
      space_role: resolveFloorSpaceRole(String(res.rows[0].code), String(res.rows[0].name))
    };
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'department.created',
      actorId: actor.employeeId || null,
      entityType: 'department',
      entityId: department.id,
      payload: { code: body.code, name: body.name, floorNo: targetFloorNo }
    });
    return reply.code(201).send({ department });
  });

  app.get('/api/employees', async (req) => {
    const actor = await resolveContext(req);
    const res = await pool.query(
      `SELECT e.*,
              d.name AS department_name,
              d.code AS department_code,
              d.floor_no,
              m.name AS manager_name,
              m.title AS manager_title,
              COALESCE((
                SELECT SUM(c.cost_usd)::float FROM cost_records c
                WHERE c.employee_id = e.id AND c.company_id = e.company_id
                  AND c.created_at >= date_trunc('month', NOW())
              ), 0) AS month_spent_usd,
              COALESCE((
                SELECT SUM(c.cost_usd)::float FROM cost_records c
                WHERE c.employee_id = e.id AND c.company_id = e.company_id
              ), 0) AS total_spent_usd,
              (SELECT count(*)::int FROM work_orders w WHERE w.assignee_id = e.id AND w.status = 'delivered') AS delivered_count,
              (SELECT count(*)::int FROM work_orders w WHERE w.assignee_id = e.id AND w.reject_count > 0) AS rejected_order_count
       FROM employees e
       JOIN departments d ON d.id = e.department_id
       LEFT JOIN employees m ON m.id = e.manager_id
       WHERE e.company_id = $1 AND e.active = TRUE
       ORDER BY d.floor_no DESC, e.code ASC`,
      [actor.companyId]
    );
    return { employees: res.rows };
  });

  app.post('/api/employees', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      departmentId: z.string().uuid(),
      code: z.string().min(2).max(32),
      name: z.string().min(1).max(60),
      title: z.string().min(1).max(80),
      roleType: z.enum(['boss', 'manager', 'worker', 'reviewer']),
      isHuman: z.boolean().optional().default(false),
      managerId: z.string().uuid().nullable().optional(),
      modelProfile: z.string().optional().default('group/moa'),
      fallbackModels: z.array(z.string()).optional().default(['codex/gpt-6.2-sol', 'zhipu/glm-5.4']),
      allowedTools: z.array(z.string()).optional().default(['deliverable_upload']),
      allowedDocScopes: z.array(z.string()).optional().default(['company_handbook']),
      monthlyBudgetUsd: z.number().positive().optional().default(200),
      sensitiveIsolated: z.boolean().optional().default(false),
      deskSlot: z.string().trim().min(1).max(24).optional(),
      systemPrompt: z.string().optional().default('')
    }).parse(req.body);

    const deptRes = await pool.query(
      `SELECT id, name, floor_no,
              (SELECT count(*)::int FROM employees e WHERE e.department_id = d.id AND e.active = TRUE) AS headcount
       FROM departments d
       WHERE d.id = $1 AND d.company_id = $2`,
      [body.departmentId, actor.companyId]
    );
    if (!deptRes.rowCount) {
      return reply.code(404).send({ error: 'department_not_found', message: '所选部门不属于当前公司或不存在' });
    }
    if (body.managerId) {
      await assertEmployeeInCompany(actor.companyId, body.managerId, { label: '汇报主管' });
    }
    const dept = deptRes.rows[0];
    const deptFloorNo = Number(dept.floor_no);

    let resolvedDeskSlot: string;
    if (body.deskSlot) {
      const explicitFloor = parseDeskSlotFloor(body.deskSlot);
      if (explicitFloor !== null && explicitFloor !== deptFloorNo) {
        return reply.code(400).send({
          error: 'desk_slot_floor_mismatch',
          message: `工位号「${body.deskSlot}」与所属部门楼层 ${deptFloorNo}F 不一致`
        });
      }
      resolvedDeskSlot = alignDeskSlotToFloor(body.deskSlot, deptFloorNo);
    } else {
      resolvedDeskSlot = formatDeskSlot(deptFloorNo, Number(dept.headcount || 0));
    }
    const groupLabel = formatDepartmentGroupLabel(deptFloorNo, String(dept.name));
    const resolvedModelProfile = body.isHuman ? 'human/director' : body.modelProfile;
    const resolvedFallbacks = body.isHuman ? [] : body.fallbackModels;

    const res = await pool.query(
      `INSERT INTO employees (
         company_id, department_id, code, name, title, role_type, is_human, manager_id,
         model_profile, fallback_models, allowed_tools, allowed_doc_scopes,
         monthly_budget_usd, sensitive_isolated, desk_slot, system_prompt, omb_group_label
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,$13,$14,$15,$16,$17)
       RETURNING *`,
      [
        actor.companyId, body.departmentId, body.code, body.name, body.title, body.roleType, body.isHuman,
        body.managerId ?? null, resolvedModelProfile, JSON.stringify(resolvedFallbacks),
        JSON.stringify(body.allowedTools), JSON.stringify(body.allowedDocScopes),
        body.monthlyBudgetUsd, body.sensitiveIsolated, resolvedDeskSlot, body.systemPrompt, groupLabel
      ]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'employee.hired',
      actorId: actor.employeeId || null,
      entityType: 'employee',
      entityId: res.rows[0].id,
      payload: { code: body.code, name: body.name, title: body.title, isHuman: body.isHuman, deskSlot: resolvedDeskSlot }
    });
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'employee.heartbeat',
      actorId: res.rows[0].id,
      entityType: 'employee',
      entityId: res.rows[0].id,
      payload: { source: 'employee_onboarded', status: 'online' }
    });
    return reply.code(201).send({ employee: res.rows[0] });
  });

  app.patch('/api/employees/:id', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuidParam((req.params as { id: string }).id, '员工 ID');
    const body = z.object({
      title: z.string().min(1).max(80).optional(),
      modelProfile: z.string().min(1).optional(),
      fallbackModels: z.array(z.string()).optional(),
      allowedTools: z.array(z.string()).optional(),
      allowedDocScopes: z.array(z.string()).optional(),
      monthlyBudgetUsd: z.number().positive().optional(),
      sensitiveIsolated: z.boolean().optional(),
      systemPrompt: z.string().optional(),
      managerId: z.string().uuid().nullable().optional()
    }).parse(req.body);

    if (body.managerId) {
      if (body.managerId === id) {
        return reply.code(400).send({ error: 'invalid_manager', message: '员工不能将自己设为汇报主管' });
      }
      await assertEmployeeInCompany(actor.companyId, body.managerId, { label: '汇报主管' });
    }

    const res = await pool.query(
      `UPDATE employees
       SET title = COALESCE($3, title),
           model_profile = COALESCE($4, model_profile),
           fallback_models = COALESCE($5::jsonb, fallback_models),
           allowed_tools = COALESCE($6::jsonb, allowed_tools),
           allowed_doc_scopes = COALESCE($7::jsonb, allowed_doc_scopes),
           monthly_budget_usd = COALESCE($8, monthly_budget_usd),
           sensitive_isolated = COALESCE($9, sensitive_isolated),
           system_prompt = COALESCE($10, system_prompt),
           manager_id = CASE WHEN $11::boolean THEN $12::uuid ELSE manager_id END,
           updated_at = NOW()
       WHERE id = $1 AND company_id = $2 AND active = TRUE
       RETURNING *`,
      [
        id, actor.companyId,
        body.title ?? null, body.modelProfile ?? null,
        body.fallbackModels ? JSON.stringify(body.fallbackModels) : null,
        body.allowedTools ? JSON.stringify(body.allowedTools) : null,
        body.allowedDocScopes ? JSON.stringify(body.allowedDocScopes) : null,
        body.monthlyBudgetUsd ?? null, body.sensitiveIsolated ?? null, body.systemPrompt ?? null,
        body.managerId !== undefined,
        body.managerId ?? null
      ]
    );
    if (!res.rowCount) return reply.code(404).send({ error: 'employee_not_found' });
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'employee.profile_updated',
      actorId: actor.employeeId || null,
      entityType: 'employee',
      entityId: id,
      payload: body
    });
    return { employee: res.rows[0] };
  });

  // Offboarding an employee verifies tenant ownership FIRST, then atomically reclaims ALL resources:
  // secret grants, active resource locks, schedules, compute allocations, and project lead assignments!
  app.delete('/api/employees/:id', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss'], reply)) return;
    const id = assertUuidParam((req.params as { id: string }).id, '员工 ID');

    const result = await withTx(async (client) => {
      // 1. Verify employee belongs to actor.companyId and deactivate FIRST before touching any child resource!
      const emp = await client.query(
        `UPDATE employees SET active = FALSE, updated_at = NOW()
         WHERE id = $1 AND company_id = $2 AND active = TRUE
         RETURNING id, code, name, title`,
        [id, actor.companyId]
      );
      if (!emp.rowCount) return null;

      // 2. Revoke secret grants scoped strictly to this company's secrets
      const revoked = await client.query(
        `UPDATE secret_grants g
         SET revoked_at = NOW()
         FROM secrets s
         WHERE g.secret_id = s.id
           AND s.company_id = $2
           AND g.employee_id = $1
           AND g.revoked_at IS NULL
         RETURNING g.id, g.secret_id`,
        [id, actor.companyId]
      );

      // 3. Release active resource locks held by this employee
      const releasedLocks = await client.query(
        `UPDATE resource_locks
         SET status = 'released', released_at = NOW()
         WHERE company_id = $2 AND holder_employee_id = $1 AND status = 'active'
         RETURNING id, resource_uri`,
        [id, actor.companyId]
      );

      // 4. Disable all enabled schedules for this employee
      const disabledSchedules = await client.query(
        `UPDATE schedules
         SET enabled = FALSE
         WHERE company_id = $2 AND employee_id = $1 AND enabled = TRUE
         RETURNING id`,
        [id, actor.companyId]
      );

      // 5. Reclaim active compute allocations held by this employee
      const reclaimedCompute = await client.query(
        `UPDATE compute_allocations
         SET status = 'reclaimed', reclaimed_at = NOW()
         WHERE company_id = $2 AND employee_id = $1 AND status = 'allocated'
         RETURNING id, lease_id`,
        [id, actor.companyId]
      );

      // 6. Clear project lead_employee_id so offboarded staff never remain as ghost project leads
      const clearedProjects = await client.query(
        `UPDATE projects
         SET lead_employee_id = NULL, updated_at = NOW()
         WHERE company_id = $2 AND lead_employee_id = $1
         RETURNING id, code, name`,
        [id, actor.companyId]
      );

      // 7. Clear reporting line references pointing to this offboarded manager
      await client.query(
        `UPDATE employees SET manager_id = NULL, updated_at = NOW()
         WHERE company_id = $2 AND manager_id = $1`,
        [id, actor.companyId]
      );

      const summary = {
        employee: emp.rows[0],
        revokedSecretGrants: revoked.rowCount ?? 0,
        releasedLocks: releasedLocks.rowCount ?? 0,
        disabledSchedules: disabledSchedules.rowCount ?? 0,
        reclaimedCompute: reclaimedCompute.rowCount ?? 0,
        handoverProjects: clearedProjects.rows
      };

      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'employee.offboarded_secrets_revoked',
        actorId: actor.employeeId || null,
        entityType: 'employee',
        entityId: id,
        payload: summary
      }, client);

      return summary;
    });

    if (!result) return reply.code(404).send({ error: 'employee_not_found', message: '员工不存在、已停用或不属于当前公司' });
    return result;
  });

  // Permission check endpoint for tools and document scopes
  app.post('/api/employees/:id/authorize-check', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '员工 ID');
    const body = z.object({
      tool: z.string().optional(),
      docScope: z.string().optional()
    }).parse(req.body);
    const empRes = await pool.query(
      `SELECT id, code, name, title, role_type, is_human, allowed_tools, allowed_doc_scopes
       FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE`,
      [id, actor.companyId]
    );
    if (!empRes.rowCount) return reply.code(404).send({ error: 'employee_not_found' });
    const row = empRes.rows[0];
    const targetActor = {
      companyId: actor.companyId,
      companySlug: actor.companySlug,
      employeeId: row.id,
      departmentId: null,
      code: row.code,
      name: row.name,
      title: row.title,
      roleType: row.role_type,
      orgRole: 'member',
      userId: null,
      isHuman: Boolean(row.is_human),
      isSuperAdmin: false,
      isPlatformAdmin: false,
      isBootstrapActor: false,
      authenticated: false,
      allowedTools: Array.isArray(row.allowed_tools) ? row.allowed_tools : [],
      allowedDocScopes: Array.isArray(row.allowed_doc_scopes) ? row.allowed_doc_scopes : []
    };
    const toolAllowed = body.tool ? hasToolAccess(targetActor, body.tool) : true;
    const scopeAllowed = body.docScope ? hasScopeAccess(targetActor, body.docScope) : true;
    const allowed = toolAllowed && scopeAllowed;
    if (!allowed) {
      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'permission.denied',
        actorId: row.id,
        entityType: 'employee',
        entityId: row.id,
        payload: { tool: body.tool, docScope: body.docScope, toolAllowed, scopeAllowed }
      });
    }
    return { allowed, toolAllowed, scopeAllowed };
  });

  // Employee Templates & 1-click clone
  app.get('/api/templates', async (req) => {
    await resolveContext(req);
    const res = await pool.query(`SELECT * FROM employee_templates ORDER BY created_at DESC`);
    return { templates: res.rows };
  });

  app.post('/api/templates', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      fromEmployeeId: z.string().uuid().optional(),
      name: z.string().min(2),
      title: z.string().optional(),
      roleType: z.enum(['boss', 'manager', 'worker', 'reviewer']).optional(),
      systemPrompt: z.string().optional(),
      modelProfile: z.string().optional(),
      fallbackModels: z.array(z.string()).optional(),
      skills: z.array(z.string()).optional(),
      allowedTools: z.array(z.string()).optional(),
      allowedDocScopes: z.array(z.string()).optional(),
      defaultBudgetUsd: z.number().positive().optional()
    }).parse(req.body);

    let tplData = {
      title: body.title ?? '专员',
      roleType: body.roleType ?? 'worker',
      systemPrompt: body.systemPrompt ?? '',
      modelProfile: body.modelProfile ?? 'group/moa',
      fallbackModels: body.fallbackModels ?? ['codex/gpt-6.2-sol'],
      skills: body.skills ?? [],
      allowedTools: body.allowedTools ?? ['deliverable_upload'],
      allowedDocScopes: body.allowedDocScopes ?? ['company_handbook'],
      defaultBudgetUsd: body.defaultBudgetUsd ?? 200
    };

    if (body.fromEmployeeId) {
      const emp = await pool.query(
        `SELECT * FROM employees WHERE id = $1 AND company_id = $2`,
        [body.fromEmployeeId, actor.companyId]
      );
      if (!emp.rowCount) return reply.code(404).send({ error: 'employee_not_found' });
      const r = emp.rows[0];
      tplData = {
        title: r.title,
        roleType: r.role_type,
        systemPrompt: r.system_prompt,
        modelProfile: r.model_profile,
        fallbackModels: r.fallback_models,
        skills: body.skills ?? [],
        allowedTools: r.allowed_tools,
        allowedDocScopes: r.allowed_doc_scopes,
        defaultBudgetUsd: Number(r.monthly_budget_usd)
      };
    }

    const res = await pool.query(
      `INSERT INTO employee_templates (source_company_id, name, title, role_type, system_prompt, model_profile, fallback_models, skills, allowed_tools, allowed_doc_scopes, default_budget_usd)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11) RETURNING *`,
      [
        actor.companyId, body.name, tplData.title, tplData.roleType, tplData.systemPrompt,
        tplData.modelProfile, JSON.stringify(tplData.fallbackModels), JSON.stringify(tplData.skills),
        JSON.stringify(tplData.allowedTools), JSON.stringify(tplData.allowedDocScopes), tplData.defaultBudgetUsd
      ]
    );
    return reply.code(201).send({ template: res.rows[0] });
  });

  app.post('/api/templates/:id/clone', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuidParam((req.params as { id: string }).id, '模板 ID');
    const body = z.object({
      targetCompanyId: z.string().uuid().optional(),
      targetDepartmentId: z.string().uuid(),
      code: z.string().min(2),
      name: z.string().min(1),
      deskSlot: z.string().trim().min(1).max(24).optional()
    }).parse(req.body);

    const tplRes = await pool.query(`SELECT * FROM employee_templates WHERE id = $1`, [id]);
    if (!tplRes.rowCount) return reply.code(404).send({ error: 'template_not_found' });
    const tpl = tplRes.rows[0];
    const targetCompanyId = body.targetCompanyId ?? actor.companyId;

    // Cross-company clone requires headquarters super-admin permission
    if (targetCompanyId !== actor.companyId && !actor.isSuperAdmin) {
      return reply.code(403).send({
        error: 'cross_company_forbidden',
        message: '无权跨公司克隆员工到其他虚拟公司，仅总部超级管理员可执行跨公司复制'
      });
    }

    const deptRes = await pool.query(
      `SELECT id, name, floor_no,
              (SELECT count(*)::int FROM employees e WHERE e.department_id = d.id AND e.active = TRUE) AS headcount
       FROM departments d
       WHERE d.id = $1 AND d.company_id = $2`,
      [body.targetDepartmentId, targetCompanyId]
    );
    if (!deptRes.rowCount) {
      return reply.code(404).send({
        error: 'department_not_found',
        message: '目标部门不属于所选目标公司或不存在'
      });
    }
    const dept = deptRes.rows[0];
    const deptFloorNo = Number(dept.floor_no);

    let resolvedDeskSlot: string;
    if (body.deskSlot) {
      const explicitFloor = parseDeskSlotFloor(body.deskSlot);
      if (explicitFloor !== null && explicitFloor !== deptFloorNo) {
        return reply.code(400).send({
          error: 'desk_slot_floor_mismatch',
          message: `工位号「${body.deskSlot}」与目标部门楼层 ${deptFloorNo}F 不一致`
        });
      }
      resolvedDeskSlot = alignDeskSlotToFloor(body.deskSlot, deptFloorNo);
    } else {
      resolvedDeskSlot = formatDeskSlot(deptFloorNo, Number(dept.headcount || 0));
    }
    const groupLabel = formatDepartmentGroupLabel(deptFloorNo, String(dept.name));

    const empRes = await pool.query(
      `INSERT INTO employees (
         company_id, department_id, code, name, title, role_type, is_human,
         model_profile, fallback_models, allowed_tools, allowed_doc_scopes,
         monthly_budget_usd, desk_slot, system_prompt, omb_group_label
       ) VALUES ($1,$2,$3,$4,$5,$6,FALSE,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11,$12,$13,$14)
       RETURNING *`,
      [
        targetCompanyId, body.targetDepartmentId, body.code, body.name, tpl.title, tpl.role_type,
        tpl.model_profile, JSON.stringify(tpl.fallback_models), JSON.stringify(tpl.allowed_tools),
        JSON.stringify(tpl.allowed_doc_scopes), tpl.default_budget_usd, resolvedDeskSlot, tpl.system_prompt,
        groupLabel
      ]
    );
    await appendLedgerEvent({
      companyId: targetCompanyId,
      eventType: 'employee.cloned_from_template',
      actorId: targetCompanyId === actor.companyId ? (actor.employeeId || null) : null,
      entityType: 'employee',
      entityId: empRes.rows[0].id,
      payload: { templateId: id, templateName: tpl.name, code: body.code, name: body.name, deskSlot: resolvedDeskSlot }
    });
    await appendLedgerEvent({
      companyId: targetCompanyId,
      eventType: 'employee.heartbeat',
      actorId: empRes.rows[0].id,
      entityType: 'employee',
      entityId: empRes.rows[0].id,
      payload: { source: 'template_cloned', status: 'online' }
    });
    return reply.code(201).send({ employee: empRes.rows[0] });
  });

  // Schedules with conflict exposure (only active employees & enabled schedules counted for conflicts)
  app.get('/api/schedules', async (req) => {
    const actor = await resolveContext(req);
    const res = await pool.query(
      `SELECT s.*, e.name AS employee_name, e.code AS employee_code, e.title AS employee_title,
              d.name AS department_name
       FROM schedules s
       JOIN employees e ON e.id = s.employee_id AND e.active = TRUE
       JOIN departments d ON d.id = e.department_id
       WHERE s.company_id = $1 AND s.enabled = TRUE
       ORDER BY s.day_of_week ASC, s.start_minute ASC`,
      [actor.companyId]
    );
    const conflicts = detectScheduleConflicts(res.rows);
    return { schedules: res.rows, conflicts };
  });

  app.post('/api/schedules', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      employeeId: z.string().uuid(),
      title: z.string().min(2),
      cronExpr: z.string().min(5),
      dayOfWeek: z.number().int().min(0).max(7),
      startMinute: z.number().int().min(0).max(1439),
      endMinute: z.number().int().min(1).max(1440),
      workflowId: z.string().uuid().nullable().optional()
    }).parse(req.body);
    if (body.endMinute <= body.startMinute) {
      return reply.code(400).send({ error: 'invalid_time_range', message: '结束时间必须晚于开始时间' });
    }
    await assertEmployeeInCompany(actor.companyId, body.employeeId, { label: '排班员工' });
    if (body.workflowId) {
      await assertWorkflowInCompany(actor.companyId, body.workflowId);
    }

    const created = await pool.query(
      `INSERT INTO schedules (company_id, employee_id, title, cron_expr, day_of_week, start_minute, end_minute, workflow_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [actor.companyId, body.employeeId, body.title, body.cronExpr, body.dayOfWeek, body.startMinute, body.endMinute, body.workflowId ?? null]
    );
    const all = await pool.query(
      `SELECT s.*, e.name AS employee_name
       FROM schedules s
       JOIN employees e ON e.id = s.employee_id AND e.active = TRUE
       WHERE s.company_id = $1 AND s.enabled = TRUE`,
      [actor.companyId]
    );
    const conflicts = detectScheduleConflicts(all.rows).filter(
      (c) => c.scheduleA.id === created.rows[0].id || c.scheduleB.id === created.rows[0].id
    );
    return reply.code(201).send({ schedule: created.rows[0], conflicts });
  });

  app.patch('/api/schedules/:id', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuidParam((req.params as { id: string }).id, '排班 ID');
    const body = z.object({
      employeeId: z.string().uuid().optional(),
      title: z.string().min(2).optional(),
      cronExpr: z.string().min(5).optional(),
      dayOfWeek: z.number().int().min(0).max(7).optional(),
      startMinute: z.number().int().min(0).max(1439).optional(),
      endMinute: z.number().int().min(1).max(1440).optional(),
      enabled: z.boolean().optional()
    }).parse(req.body);

    const existing = await pool.query(
      `SELECT * FROM schedules WHERE id = $1 AND company_id = $2`,
      [id, actor.companyId]
    );
    if (!existing.rowCount) return reply.code(404).send({ error: 'schedule_not_found', message: '排班不存在或不属于当前公司' });
    const cur = existing.rows[0];
    const nextStart = body.startMinute ?? Number(cur.start_minute);
    const nextEnd = body.endMinute ?? Number(cur.end_minute);
    if (nextEnd <= nextStart) {
      return reply.code(400).send({ error: 'invalid_time_range', message: '结束时间必须晚于开始时间' });
    }
    if (body.employeeId) {
      await assertEmployeeInCompany(actor.companyId, body.employeeId, { label: '排班员工' });
    }

    const updated = await pool.query(
      `UPDATE schedules
       SET employee_id = COALESCE($3, employee_id),
           title = COALESCE($4, title),
           cron_expr = COALESCE($5, cron_expr),
           day_of_week = COALESCE($6, day_of_week),
           start_minute = $7,
           end_minute = $8,
           enabled = COALESCE($9, enabled)
       WHERE id = $1 AND company_id = $2
       RETURNING *`,
      [
        id, actor.companyId,
        body.employeeId ?? null,
        body.title ?? null,
        body.cronExpr ?? null,
        body.dayOfWeek ?? null,
        nextStart,
        nextEnd,
        body.enabled ?? null
      ]
    );
    const all = await pool.query(
      `SELECT s.*, e.name AS employee_name
       FROM schedules s
       JOIN employees e ON e.id = s.employee_id AND e.active = TRUE
       WHERE s.company_id = $1 AND s.enabled = TRUE`,
      [actor.companyId]
    );
    return { schedule: updated.rows[0], conflicts: detectScheduleConflicts(all.rows) };
  });

  app.delete('/api/schedules/:id', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuidParam((req.params as { id: string }).id, '排班 ID');
    const del = await pool.query(`DELETE FROM schedules WHERE id = $1 AND company_id = $2 RETURNING id`, [id, actor.companyId]);
    if (!del.rowCount) return reply.code(404).send({ error: 'schedule_not_found', message: '排班不存在或不属于当前公司' });
    return { ok: true };
  });

  // Cross-department Virtual Teams (breaks rigid 1-floor-1-department org limit)
  app.get('/api/virtual-teams', async (req) => {
    const actor = await resolveContext(req);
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
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      code: z.string().min(2).max(32).regex(/^[a-z0-9-]+$/),
      name: z.string().min(2).max(80),
      purpose: z.string().max(400).optional().default(''),
      projectId: z.string().uuid().nullable().optional(),
      leadEmployeeId: z.string().uuid().nullable().optional(),
      memberIds: z.array(z.string().uuid()).optional().default([])
    }).parse(req.body);

    if (body.leadEmployeeId) {
      await assertEmployeeInCompany(actor.companyId, body.leadEmployeeId, { label: '虚拟组负责人' });
    }
    const team = await withTx(async (client) => {
      const created = await client.query(
        `INSERT INTO virtual_teams (company_id, code, name, purpose, project_id, lead_employee_id)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [actor.companyId, body.code, body.name.trim(), body.purpose.trim(), body.projectId ?? null, body.leadEmployeeId ?? (actor.employeeId || null)]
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
      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'virtual_team.created',
        actorId: actor.employeeId || null,
        entityType: 'virtual_team',
        entityId: t.id,
        payload: { code: t.code, name: t.name, memberCount: allMembers.size }
      }, client);
      return t;
    });
    return reply.code(201).send({ virtualTeam: team });
  });

  app.post('/api/virtual-teams/:id/members', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuidParam((req.params as { id: string }).id, '虚拟组 ID');
    const body = z.object({
      employeeId: z.string().uuid(),
      teamRole: z.enum(['lead', 'member', 'reviewer']).optional().default('member')
    }).parse(req.body);
    const check = await pool.query(`SELECT id FROM virtual_teams WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!check.rowCount) return reply.code(404).send({ error: 'virtual_team_not_found' });
    await assertEmployeeInCompany(actor.companyId, body.employeeId, { label: '成员' });
    await pool.query(
      `INSERT INTO virtual_team_members (team_id, employee_id, team_role)
       VALUES ($1,$2,$3)
       ON CONFLICT (team_id, employee_id) DO UPDATE SET team_role = EXCLUDED.team_role`,
      [id, body.employeeId, body.teamRole]
    );
    return reply.code(201).send({ ok: true });
  });

  app.delete('/api/virtual-teams/:id/members/:employeeId', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuidParam((req.params as { id: string }).id, '虚拟组 ID');
    const empId = assertUuidParam((req.params as { employeeId: string }).employeeId, '员工 ID');
    await pool.query(
      `DELETE FROM virtual_team_members vtm USING virtual_teams vt
       WHERE vtm.team_id = vt.id AND vt.company_id = $1 AND vtm.team_id = $2 AND vtm.employee_id = $3`,
      [actor.companyId, id, empId]
    );
    return { ok: true };
  });
}
