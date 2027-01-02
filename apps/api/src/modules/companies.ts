import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  STARTER_DEPARTMENTS,
  STARTER_POSITIONS,
  formatDepartmentGroupLabel
} from '@agenment/shared';
import { pool, withTx } from '../db/pool.js';
import { requireRoles, resolveContext, resolveOptionalCallerIdentity } from '../lib/auth.js';
import { appendLedgerEvent } from '../lib/events.js';
import { assertUuidParam } from '../lib/tenant.js';

export async function registerCompanyRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/companies', async (req) => {
    const caller = await resolveOptionalCallerIdentity(req);
    if (caller.authenticated && !caller.isPlatformAdmin && Array.isArray(caller.allowedCompanyIds)) {
      if (caller.allowedCompanyIds.length === 0) return { companies: [] };
      const res = await pool.query(
        `SELECT c.*,
                (SELECT count(*)::int FROM employees e WHERE e.company_id = c.id AND e.active = TRUE) AS employee_count,
                (SELECT count(*)::int FROM work_orders w WHERE w.company_id = c.id) AS work_order_count
         FROM companies c
         WHERE c.id = ANY($1::uuid[])
         ORDER BY employee_count DESC, c.created_at ASC`,
        [caller.allowedCompanyIds]
      );
      return { companies: res.rows };
    }
    const res = await pool.query(
      `SELECT c.*,
              (SELECT count(*)::int FROM employees e WHERE e.company_id = c.id AND e.active = TRUE) AS employee_count,
              (SELECT count(*)::int FROM work_orders w WHERE w.company_id = c.id) AS work_order_count
       FROM companies c ORDER BY employee_count DESC, c.created_at ASC`
    );
    return { companies: res.rows };
  });

  app.post('/api/companies', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const schema = z.object({
      slug: z.string().min(2).max(40).regex(/^[a-z0-9-]+$/),
      name: z.string().min(2).max(80),
      description: z.string().optional().default(''),
      runtimeAdapter: z.enum(['openmausbot', 'openma']).optional().default('openmausbot'),
      workstationProvider: z.enum(['pve', 'docker', 'local-sandbox']).optional().default('pve'),
      egressStrictMode: z.boolean().optional().default(false),
      bootstrapStarterOrg: z.boolean().optional(),
      bootstrapPreset19: z.boolean().optional()
    });
    const body = schema.parse(req.body);
    const shouldBootstrapStarterOrg = body.bootstrapStarterOrg ?? body.bootstrapPreset19 ?? false;

    const created = await withTx(async (client) => {
      const cRes = await client.query(
        `INSERT INTO companies (slug, name, description, runtime_adapter, workstation_provider, telemetry_enabled, egress_strict_mode)
         VALUES ($1, $2, $3, $4, $5, FALSE, $6)
         RETURNING *`,
        [body.slug, body.name, body.description, body.runtimeAdapter, body.workstationProvider, body.egressStrictMode]
      );
      const company = cRes.rows[0];

      // Default approval policies for every new company
      await client.query(
        `INSERT INTO approval_policies (company_id, action_type, display_name, description, require_boss_approval)
         VALUES
         ($1, 'external_message', '对外发送邮件与外部消息', '发送外部消息前需总监批准', TRUE),
         ($1, 'code_merge', '合并代码', '合并主干分支前需总监批准', TRUE),
         ($1, 'spend_money', '花钱采购与扩容', '任何付费动作需总监批准', TRUE)`,
        [company.id]
      );

      if (shouldBootstrapStarterOrg) {
        const deptMap = new Map<string, string>();
        const deptMetaByCode = new Map(STARTER_DEPARTMENTS.map((d) => [d.code, d]));
        for (const d of STARTER_DEPARTMENTS) {
          const dr = await client.query(
            `INSERT INTO departments (company_id, code, name, floor_no, sort_order) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
            [company.id, d.code, d.name, d.floorNo, d.sortOrder]
          );
          deptMap.set(d.code, dr.rows[0].id);
        }
        const empMap = new Map<string, string>();
        for (const p of STARTER_POSITIONS) {
          const dMeta = deptMetaByCode.get(p.departmentCode as (typeof STARTER_DEPARTMENTS)[number]['code'])!;
          const er = await client.query(
            `INSERT INTO employees (company_id, department_id, code, name, title, role_type, is_human, model_profile, fallback_models, allowed_tools, allowed_doc_scopes, monthly_budget_usd, sensitive_isolated, desk_slot, system_prompt, omb_group_label)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16) RETURNING id`,
            [
              company.id, deptMap.get(p.departmentCode)!, p.code, p.name, p.title, p.roleType, p.isHuman,
              p.modelProfile, JSON.stringify(p.fallbackModels), JSON.stringify(p.allowedTools),
              JSON.stringify(p.allowedDocScopes), p.monthlyBudgetUsd, p.sensitiveIsolated, p.deskSlot,
              p.systemPrompt, formatDepartmentGroupLabel(dMeta.floorNo, dMeta.name)
            ]
          );
          empMap.set(p.code, er.rows[0].id);
        }
        for (const p of STARTER_POSITIONS) {
          if (p.managerCode) {
            await client.query(`UPDATE employees SET manager_id = $1 WHERE id = $2`, [empMap.get(p.managerCode)!, empMap.get(p.code)!]);
          }
        }
        // Emit initial online heartbeats so newly provisioned starter-org companies start online
        for (const p of STARTER_POSITIONS) {
          const empId = empMap.get(p.code)!;
          await appendLedgerEvent({
            companyId: company.id,
            eventType: 'employee.heartbeat',
            actorId: empId,
            entityType: 'employee',
            entityId: empId,
            payload: { source: 'company_bootstrap', status: 'online' }
          }, client);
        }
      } else {
        await client.query(
          `INSERT INTO departments (company_id, code, name, floor_no, sort_order) VALUES ($1, 'executive', '总经办', 1, 1)`,
          [company.id]
        );
      }

      await appendLedgerEvent({
        companyId: company.id,
        eventType: 'company.created',
        entityType: 'company',
        entityId: company.id,
        payload: { slug: company.slug, name: company.name, bootstrapStarterOrg: shouldBootstrapStarterOrg }
      }, client);

      return company;
    });

    return reply.code(201).send({ company: created });
  });

  app.patch('/api/companies/:id/settings', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuidParam((req.params as { id: string }).id, '公司 ID');
    if (id !== actor.companyId) {
      return reply.code(403).send({
        error: 'cross_company_forbidden',
        message: '无权修改其他公司的配置，请先切换至目标公司上下文'
      });
    }
    const schema = z.object({
      runtimeAdapter: z.enum(['openmausbot', 'openma', 'acp', 'claude-code', 'codex-cli', 'opencode']).optional(),
      workstationProvider: z.enum(['pve', 'docker', 'local-sandbox']).optional(),
      egressStrictMode: z.boolean().optional(),
      blockedEgressHosts: z.array(z.string()).optional(),
      staleThresholdSec: z.number().int().min(10).max(86400).optional(),
      telemetryEnabled: z.boolean().optional()
    });
    const body = schema.parse(req.body);
    const res = await pool.query(
      `UPDATE companies
       SET runtime_adapter = COALESCE($2, runtime_adapter),
           workstation_provider = COALESCE($3, workstation_provider),
           egress_strict_mode = COALESCE($4, egress_strict_mode),
           blocked_egress_hosts = COALESCE($5::jsonb, blocked_egress_hosts),
           stale_threshold_sec = COALESCE($6, stale_threshold_sec),
           telemetry_enabled = COALESCE($7, telemetry_enabled),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        body.runtimeAdapter ?? null,
        body.workstationProvider ?? null,
        body.egressStrictMode ?? null,
        body.blockedEgressHosts ? JSON.stringify(body.blockedEgressHosts) : null,
        body.staleThresholdSec ?? null,
        body.telemetryEnabled ?? null
      ]
    );
    if (!res.rowCount) return reply.code(404).send({ error: 'company_not_found' });

    await appendLedgerEvent({
      companyId: id,
      eventType: 'company.settings_updated',
      actorId: actor.employeeId || null,
      entityType: 'company',
      entityId: id,
      payload: body
    });
    return { company: res.rows[0] };
  });
}
