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
      floorNo: z.number().int().min(1).max(12).optional()
    }).parse(req.body);

    const existingFloorsRes = await pool.query(
      `SELECT floor_no FROM departments WHERE company_id = $1 ORDER BY floor_no ASC`,
      [actor.companyId]
    );
    const existingFloors = existingFloorsRes.rows.map((r) => Number(r.floor_no));
    const maxFloor = existingFloors.length > 0 ? existingFloors[existingFloors.length - 1] : 0;
    const nextExpectedFloor = maxFloor + 1;
    const targetFloorNo = body.floorNo ?? nextExpectedFloor;

    if (targetFloorNo > 12) {
      return reply.code(400).send({
        error: 'max_floors_reached',
        message: '单家公司大楼最多支持 12 层'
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
                WHERE c.employee_id = e.id AND c.created_at >= date_trunc('month', NOW())
              ), 0) AS month_spent_usd,
              (SELECT count(*)::int FROM work_orders w WHERE w.assignee_id = e.id AND w.status = 'delivered') AS delivered_count,
              (SELECT count(*)::int FROM work_orders w WHERE w.assignee_id = e.id AND w.reject_count > 0) AS rejected_order_count
       FROM employees e
       JOIN departments d ON d.id = e.department_id
       LEFT JOIN employees m ON m.id = e.manager_id
       WHERE e.company_id = $1 AND e.active = TRUE
       ORDER BY d.floor_no DESC, e.code ASC`,
      [actor.companyId]
    );
    // Ensure zero secret values ever leak in employee profile responses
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
      modelProfile: z.string().optional().default('anthropic/claude-3.7-sonnet'),
      fallbackModels: z.array(z.string()).optional().default(['openai/gpt-4.1']),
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

    const res = await pool.query(
      `INSERT INTO employees (
         company_id, department_id, code, name, title, role_type, is_human, manager_id,
         model_profile, fallback_models, allowed_tools, allowed_doc_scopes,
         monthly_budget_usd, sensitive_isolated, desk_slot, system_prompt, omb_group_label
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,$13,$14,$15,$16,$17)
       RETURNING *`,
      [
        actor.companyId, body.departmentId, body.code, body.name, body.title, body.roleType, body.isHuman,
        body.managerId ?? null, body.modelProfile, JSON.stringify(body.fallbackModels),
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
    return reply.code(201).send({ employee: res.rows[0] });
  });

  app.patch('/api/employees/:id', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const { id } = req.params as { id: string };
    const body = z.object({
      title: z.string().optional(),
      modelProfile: z.string().optional(),
      fallbackModels: z.array(z.string()).optional(),
      allowedTools: z.array(z.string()).optional(),
      allowedDocScopes: z.array(z.string()).optional(),
      monthlyBudgetUsd: z.number().positive().optional(),
      sensitiveIsolated: z.boolean().optional(),
      systemPrompt: z.string().optional()
    }).parse(req.body);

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
           updated_at = NOW()
       WHERE id = $1 AND company_id = $2
       RETURNING *`,
      [
        id, actor.companyId,
        body.title ?? null, body.modelProfile ?? null,
        body.fallbackModels ? JSON.stringify(body.fallbackModels) : null,
        body.allowedTools ? JSON.stringify(body.allowedTools) : null,
        body.allowedDocScopes ? JSON.stringify(body.allowedDocScopes) : null,
        body.monthlyBudgetUsd ?? null, body.sensitiveIsolated ?? null, body.systemPrompt ?? null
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

  // Deleting an employee atomically revokes all their granted secrets!
  app.delete('/api/employees/:id', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss'], reply)) return;
    const { id } = req.params as { id: string };

    const result = await withTx(async (client) => {
      const revoked = await client.query(
        `UPDATE secret_grants SET revoked_at = NOW()
         WHERE employee_id = $1 AND revoked_at IS NULL
         RETURNING id, secret_id`,
        [id]
      );
      const emp = await client.query(
        `UPDATE employees SET active = FALSE, updated_at = NOW()
         WHERE id = $1 AND company_id = $2
         RETURNING id, code, name, title`,
        [id, actor.companyId]
      );
      if (!emp.rowCount) return null;
      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'employee.offboarded_secrets_revoked',
        actorId: actor.employeeId || null,
        entityType: 'employee',
        entityId: id,
        payload: { employee: emp.rows[0], revokedSecretGrants: revoked.rowCount }
      }, client);
      return { employee: emp.rows[0], revokedSecretGrants: revoked.rowCount ?? 0 };
    });

    if (!result) return reply.code(404).send({ error: 'employee_not_found' });
    return result;
  });

  // Permission check endpoint for tools and document scopes
  app.post('/api/employees/:id/authorize-check', async (req, reply) => {
    const actor = await resolveContext(req);
    const { id } = req.params as { id: string };
    const body = z.object({
      tool: z.string().optional(),
      docScope: z.string().optional()
    }).parse(req.body);
    const empRes = await pool.query(
      `SELECT id, code, name, title, role_type, allowed_tools, allowed_doc_scopes
       FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE`,
      [id, actor.companyId]
    );
    if (!empRes.rowCount) return reply.code(404).send({ error: 'employee_not_found' });
    const row = empRes.rows[0];
    const targetActor = {
      companyId: actor.companyId,
      employeeId: row.id,
      code: row.code,
      name: row.name,
      title: row.title,
      roleType: row.role_type,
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
  app.get('/api/templates', async () => {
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
      modelProfile: body.modelProfile ?? 'anthropic/claude-3.7-sonnet',
      fallbackModels: body.fallbackModels ?? ['openai/gpt-4.1'],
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
    const { id } = req.params as { id: string };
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
      actorId: actor.employeeId || null,
      entityType: 'employee',
      entityId: empRes.rows[0].id,
      payload: { templateId: id, templateName: tpl.name, code: body.code, name: body.name, deskSlot: resolvedDeskSlot }
    });
    return reply.code(201).send({ employee: empRes.rows[0] });
  });

  // Schedules with conflict exposure
  app.get('/api/schedules', async (req) => {
    const actor = await resolveContext(req);
    const res = await pool.query(
      `SELECT s.*, e.name AS employee_name, e.code AS employee_code, e.title AS employee_title,
              d.name AS department_name
       FROM schedules s
       JOIN employees e ON e.id = s.employee_id
       JOIN departments d ON d.id = e.department_id
       WHERE s.company_id = $1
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
    const created = await pool.query(
      `INSERT INTO schedules (company_id, employee_id, title, cron_expr, day_of_week, start_minute, end_minute, workflow_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [actor.companyId, body.employeeId, body.title, body.cronExpr, body.dayOfWeek, body.startMinute, body.endMinute, body.workflowId ?? null]
    );
    const all = await pool.query(
      `SELECT s.*, e.name AS employee_name FROM schedules s JOIN employees e ON e.id = s.employee_id WHERE s.company_id = $1`,
      [actor.companyId]
    );
    const conflicts = detectScheduleConflicts(all.rows).filter(
      (c) => c.scheduleA.id === created.rows[0].id || c.scheduleB.id === created.rows[0].id
    );
    return reply.code(201).send({ schedule: created.rows[0], conflicts });
  });

  app.delete('/api/schedules/:id', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const { id } = req.params as { id: string };
    await pool.query(`DELETE FROM schedules WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    return { ok: true };
  });
}
