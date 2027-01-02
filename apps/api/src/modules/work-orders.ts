import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  QUALITY_GATE_DEFS,
  canTransitionWorkOrder,
  formatWorkOrderStatus,
  type QualityGateKey,
  type RuntimeAdapterName,
  type WorkOrderStatus,
  type WorkstationProviderName
} from '@agenment/shared';
import {
  isPlaceholderSummary,
  TaskStillRunningError,
  type RuntimeAdapterRegistry
} from '@agenment/runtime-adapters';
import type { WorkstationProviderRegistry } from '@agenment/workstation-providers';
import { pool, withTx } from '../db/pool.js';
import { hasFullCompanyVisibility, requireRoles, resolveContext } from '../lib/auth.js';
import { sha256Hex } from '../lib/crypto.js';
import { appendLedgerEvent, createInboxNotification } from '../lib/events.js';
import {
  assertProjectInCompany,
  assertUuidParam,
  generateWorkOrderCode
} from '../lib/tenant.js';
import {
  ensureWorkOrderGates,
  syncWorkItemForOrder,
  transitionWorkOrder,
  verifyReadyForReview,
  workOrderStatusToItemStatus
} from '../lib/work-order-state.js';
import { assembleDispatchContext } from './memory.js';
import { checkEmployeeBudget, invokeModelGateway } from './model-gateway.js';

export { syncWorkItemForOrder, workOrderStatusToItemStatus };

export interface WorkOrderDeps {
  runtimeRegistry: RuntimeAdapterRegistry;
  workstationRegistry: WorkstationProviderRegistry;
}

export async function registerWorkOrderRoutes(app: FastifyInstance, deps: WorkOrderDeps): Promise<void> {
  app.get('/api/work-orders', async (req) => {
    const actor = await resolveContext(req);
    const { status, projectId } = (req.query as { status?: string; projectId?: string }) || {};
    const params: unknown[] = [actor.companyId];
    let filterSql = '';
    if (status) {
      params.push(status);
      filterSql += ` AND w.status = $${params.length}`;
    }
    if (projectId) {
      assertUuidParam(projectId, '项目 ID');
      params.push(projectId);
      filterSql += ` AND w.project_id = $${params.length}`;
    }
    if (!hasFullCompanyVisibility(actor) && actor.employeeId) {
      params.push(actor.employeeId);
      const empIdx = params.length;
      params.push(actor.departmentId);
      const deptIdx = params.length;
      filterSql += ` AND (
        w.assignee_id = $${empIdx}
        OR w.reviewer_id = $${empIdx}
        OR w.dispatcher_id = $${empIdx}
        OR a.department_id = $${deptIdx}
        OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = w.project_id AND pm.employee_id = $${empIdx})
        OR EXISTS (SELECT 1 FROM projects prj WHERE prj.id = w.project_id AND prj.lead_employee_id = $${empIdx})
      )`;
    }
    const res = await pool.query(
      `SELECT w.*,
              a.name AS assignee_name, a.code AS assignee_code, a.title AS assignee_title, a.is_human AS assignee_is_human,
              r.name AS reviewer_name, r.code AS reviewer_code, r.title AS reviewer_title,
              d.name AS dispatcher_name,
              p.code AS project_code, p.name AS project_name, p.accent_color AS project_color,
              (SELECT count(*)::int FROM work_order_evidences ev WHERE ev.work_order_id = w.id) AS evidence_count,
              (SELECT count(*)::int FROM work_order_gates g WHERE g.work_order_id = w.id AND g.status = 'passed') AS gates_passed,
              (SELECT count(*)::int FROM work_order_gates g WHERE g.work_order_id = w.id AND g.status = 'blocked') AS gates_blocked,
              (SELECT count(*)::int FROM work_order_gates g WHERE g.work_order_id = w.id) AS gates_total
       FROM work_orders w
       LEFT JOIN employees a ON a.id = w.assignee_id
       LEFT JOIN employees r ON r.id = w.reviewer_id
       LEFT JOIN employees d ON d.id = w.dispatcher_id
       LEFT JOIN projects p ON p.id = w.project_id
       WHERE w.company_id = $1 ${filterSql}
       ORDER BY w.updated_at DESC`,
      params
    );
    return { workOrders: res.rows };
  });

  app.get('/api/work-orders/:id', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '工单 ID');
    const [orderRes, evRes, revRes, delivRes, gateRes] = await Promise.all([
      pool.query(
        `SELECT w.*,
                a.name AS assignee_name, a.code AS assignee_code, a.title AS assignee_title, a.is_human AS assignee_is_human,
                r.name AS reviewer_name, r.code AS reviewer_code, r.title AS reviewer_title,
                p.code AS project_code, p.name AS project_name, p.accent_color AS project_color
         FROM work_orders w
         LEFT JOIN employees a ON a.id = w.assignee_id
         LEFT JOIN employees r ON r.id = w.reviewer_id
         LEFT JOIN projects p ON p.id = w.project_id
         WHERE w.id = $1 AND w.company_id = $2`,
        [id, actor.companyId]
      ),
      pool.query(`SELECT * FROM work_order_evidences WHERE work_order_id = $1 AND company_id = $2 ORDER BY created_at ASC`, [id, actor.companyId]),
      pool.query(
        `SELECT rv.*, e.name AS reviewer_name, e.title AS reviewer_title
         FROM work_order_reviews rv
         JOIN employees e ON e.id = rv.reviewer_id
         WHERE rv.work_order_id = $1 AND rv.company_id = $2 ORDER BY rv.created_at DESC`,
        [id, actor.companyId]
      ),
      pool.query(`SELECT * FROM deliverables WHERE work_order_id = $1 AND company_id = $2 ORDER BY version DESC`, [id, actor.companyId]),
      pool.query(`SELECT * FROM work_order_gates WHERE work_order_id = $1 AND company_id = $2 ORDER BY gate_order ASC`, [id, actor.companyId])
    ]);
    if (!orderRes.rowCount) return reply.code(404).send({ error: 'work_order_not_found', message: '工单不存在或不属于当前公司' });
    return {
      workOrder: orderRes.rows[0],
      evidences: evRes.rows,
      reviews: revRes.rows,
      deliverables: delivRes.rows,
      gates: gateRes.rows
    };
  });

  // 1. Intake: converts a vague or clear request into a structured work order; asks clarifying questions if incomplete
  app.post('/api/work-orders/intake', async (req, reply) => {
    const actor = await resolveContext(req);
    const body = z.object({
      title: z.string().min(2),
      rawRequest: z.string().min(2),
      deliverableSpec: z.string().optional().default(''),
      dueAt: z.string().nullable().optional(),
      acceptanceCriteria: z.array(z.string().min(1)).optional().default([]),
      sourceType: z.enum(['ad_hoc', 'workflow', 'feishu', 'voice']).optional().default('ad_hoc'),
      targetResourceUri: z.string().nullable().optional(),
      projectId: z.string().uuid().nullable().optional(),
      idempotencyKey: z.string().optional()
    }).parse(req.body);

    if (body.projectId) {
      await assertProjectInCompany(actor.companyId, body.projectId);
    }

    const idemKey = body.idempotencyKey || `wo_${crypto.randomBytes(8).toString('hex')}`;
    const existing = await pool.query(
      `SELECT * FROM work_orders WHERE company_id = $1 AND idempotency_key = $2`,
      [actor.companyId, idemKey]
    );
    if (existing.rowCount) {
      return reply.code(200).send({ workOrder: existing.rows[0], idempotentReplay: true });
    }

    const questions: string[] = [];
    if (!body.deliverableSpec.trim()) questions.push('请明确要交付什么成果（文档、代码、报告或接口）');
    if (!body.dueAt) questions.push('请明确截止交付时间');
    if (body.acceptanceCriteria.length === 0) questions.push('请明确至少一条可核验的验收标准');

    const status: WorkOrderStatus = questions.length > 0 ? 'need_clarify' : 'intake';

    const wo = await withTx(async (client) => {
      const code = await generateWorkOrderCode(actor.companyId, client);
      const created = await client.query(
        `INSERT INTO work_orders (
           company_id, code, title, raw_request, deliverable_spec, due_at, acceptance_criteria,
           acceptance_locked, clarification_questions, status, source_type, dispatcher_id,
           target_resource_uri, project_id, idempotency_key
         ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb,$10,$11,$12,$13,$14,$15)
         RETURNING *`,
        [
          actor.companyId,
          code,
          body.title,
          body.rawRequest,
          body.deliverableSpec,
          body.dueAt ?? null,
          JSON.stringify(body.acceptanceCriteria),
          status === 'intake',
          JSON.stringify(questions),
          status,
          body.sourceType,
          actor.employeeId || null,
          body.targetResourceUri ?? null,
          body.projectId ?? null,
          idemKey
        ]
      );
      const row = created.rows[0];
      await syncWorkItemForOrder(actor.companyId, row.id, row.title, status, actor.employeeId || null, body.projectId ?? null, client);
      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: status === 'need_clarify' ? 'work_order.clarification_requested' : 'work_order.intake_ready',
        actorId: actor.employeeId || null,
        entityType: 'work_order',
        entityId: row.id,
        payload: { code: row.code, status, questions },
        idempotencyKey: idemKey
      }, client);
      return row;
    });

    return reply.code(201).send({ workOrder: wo, clarificationQuestions: questions, idempotentReplay: false });
  });

  // 2. Clarify: fills in missing deliverable/dueAt/acceptanceCriteria and locks acceptance criteria
  app.post('/api/work-orders/:id/clarify', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '工单 ID');
    const body = z.object({
      deliverableSpec: z.string().min(2),
      dueAt: z.string().min(4),
      acceptanceCriteria: z.array(z.string().min(1)).min(1),
      expectedVersion: z.number().int().positive().optional()
    }).parse(req.body);

    const updated = await withTx(async (client) => {
      const woRes = await client.query(
        `SELECT * FROM work_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, actor.companyId]
      );
      if (!woRes.rowCount) {
        throw Object.assign(new Error('工单不存在或不属于当前公司'), { statusCode: 404, code: 'work_order_not_found' });
      }
      const wo = woRes.rows[0];
      if (body.expectedVersion !== undefined && Number(wo.version || 1) !== body.expectedVersion) {
        throw Object.assign(
          new Error(`工单已被他人更新（当前版本 v${wo.version}，提交版本 v${body.expectedVersion}），请刷新后重试`),
          { statusCode: 409, code: 'version_conflict' }
        );
      }
      if (wo.status === 'delivered') {
        throw Object.assign(new Error('已交付工单为终态，禁止修改'), { statusCode: 400, code: 'terminal_state_locked' });
      }
      if (wo.acceptance_locked) {
        throw Object.assign(new Error('验收标准在接活时已写死锁定，禁止事后篡改'), { statusCode: 403, code: 'acceptance_criteria_locked' });
      }

      const res = await client.query(
        `UPDATE work_orders
         SET deliverable_spec = $2,
             due_at = $3,
             acceptance_criteria = $4::jsonb,
             acceptance_locked = TRUE,
             clarification_questions = '[]'::jsonb,
             status = 'intake',
             version = version + 1,
             updated_at = NOW()
         WHERE id = $1 AND company_id = $5 RETURNING *`,
        [id, body.deliverableSpec, body.dueAt, JSON.stringify(body.acceptanceCriteria), actor.companyId]
      );
      await syncWorkItemForOrder(actor.companyId, id, wo.title, 'intake', wo.assignee_id || actor.employeeId || null, wo.project_id, client);
      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'work_order.clarified_and_locked',
        actorId: actor.employeeId || null,
        entityType: 'work_order',
        entityId: id,
        payload: { code: wo.code, acceptanceCriteria: body.acceptanceCriteria }
      }, client);
      return res.rows[0];
    });
    return { workOrder: updated };
  });

  // Guard against worker trying to mutate locked acceptance criteria
  app.patch('/api/work-orders/:id/acceptance-criteria', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '工单 ID');
    const woRes = await pool.query(`SELECT * FROM work_orders WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!woRes.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    const wo = woRes.rows[0];
    if (wo.acceptance_locked) {
      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'work_order.acceptance_tamper_blocked',
        actorId: actor.employeeId || null,
        entityType: 'work_order',
        entityId: id,
        payload: { code: wo.code, attemptedByRole: actor.roleType }
      });
      return reply.code(403).send({
        error: 'acceptance_criteria_locked',
        message: '验收标准已在接活时写死，施工者及后续环节均不可修改自己的验收标准'
      });
    }
    const body = z.object({ acceptanceCriteria: z.array(z.string().min(1)).min(1) }).parse(req.body);
    const updated = await pool.query(
      `UPDATE work_orders SET acceptance_criteria = $2::jsonb, updated_at = NOW() WHERE id = $1 AND company_id = $3 RETURNING *`,
      [id, JSON.stringify(body.acceptanceCriteria), actor.companyId]
    );
    return { workOrder: updated.rows[0] };
  });

  // 3. Dispatch: locks criteria, cleans prior leases/stale locks on re-dispatch, guards human positions from AI billing
  app.post('/api/work-orders/:id/dispatch', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuidParam((req.params as { id: string }).id, '工单 ID');
    const body = z.object({
      assigneeId: z.string().uuid(),
      reviewerId: z.string().uuid(),
      targetResourceUri: z.string().optional(),
      autoExecute: z.boolean().optional().default(true)
    }).parse(req.body);

    const woRes = await pool.query(`SELECT * FROM work_orders WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!woRes.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    const wo = woRes.rows[0];

    if (wo.status === 'delivered') {
      return reply.code(400).send({ error: 'terminal_state_locked', message: '已交付工单为终态，禁止重新派单' });
    }
    if (wo.status === 'need_clarify') {
      return reply.code(400).send({ error: 'needs_clarification', message: '工单要素不清，请先完成澄清补全交付物、截止时间与验收标准' });
    }
    if (!canTransitionWorkOrder(wo.status as WorkOrderStatus, 'dispatched') && wo.status !== 'dispatched') {
      return reply.code(400).send({ error: 'invalid_transition', message: `当前状态「${formatWorkOrderStatus(wo.status)}」不允许派单` });
    }

    const staffRes = await pool.query(
      `SELECT e.id, e.code, e.name, e.title, e.department_id, d.code AS department_code,
              e.role_type, e.is_human, e.model_profile, e.fallback_models, e.allowed_tools, e.sensitive_isolated
       FROM employees e
       JOIN departments d ON d.id = e.department_id
       WHERE e.company_id = $1 AND e.id IN ($2, $3) AND e.active = TRUE`,
      [actor.companyId, body.assigneeId, body.reviewerId]
    );
    const assignee = staffRes.rows.find((e) => e.id === body.assigneeId);
    const reviewer = staffRes.rows.find((e) => e.id === body.reviewerId);
    if (!assignee || !reviewer) {
      return reply.code(404).send({ error: 'employee_not_found', message: '施工者或检查者不存在、已停用或不属于当前公司' });
    }
    if (assignee.id === reviewer.id) {
      return reply.code(400).send({
        error: 'same_position_review_forbidden',
        message: '施工者与检查者不能为同一人，禁止自己查自己'
      });
    }

    const isHumanAssignee = Boolean(assignee.is_human) || assignee.model_profile === 'human/director';

    // Budget cap check before AI dispatch (human positions do not consume AI model quota)
    if (!isHumanAssignee) {
      const budget = await checkEmployeeBudget(actor.companyId, assignee.id);
      if (!budget.allowed) {
        await pool.query(
          `INSERT INTO escalations (company_id, employee_id, work_order_id, reason_type, severity, message, notified_channels)
           VALUES ($1,$2,$3,'model_error','critical',$4,'["feishu_alert","web_realtime"]'::jsonb)`,
          [actor.companyId, assignee.id, wo.id, `${assignee.name} 本月费用已达 $${budget.spentUsd.toFixed(4)}（上限 $${budget.budgetUsd}），派单已自动拦截`]
        );
        await appendLedgerEvent({
          companyId: actor.companyId,
          eventType: 'dispatch.blocked_budget_exceeded',
          actorId: actor.employeeId || null,
          entityType: 'work_order',
          entityId: wo.id,
          payload: { assigneeCode: assignee.code, ...budget }
        });
        return reply.code(402).send({
          error: 'budget_exceeded',
          message: `员工「${assignee.name}」月度预算超限，已自动停派并告警`,
          budget
        });
      }
    }

    // Reclaim any prior active compute leases for this work order before re-dispatch!
    const priorLeases = await pool.query(
      `UPDATE compute_allocations
       SET status = 'reclaimed', reclaimed_at = NOW()
       WHERE company_id = $1 AND work_order_id = $2 AND status = 'allocated'
       RETURNING lease_id`,
      [actor.companyId, wo.id]
    );
    const companyRes = await pool.query(`SELECT * FROM companies WHERE id = $1`, [actor.companyId]);
    const company = companyRes.rows[0];
    const providerName = company.workstation_provider as WorkstationProviderName;
    const provider = deps.workstationRegistry.get(providerName);
    for (const pl of priorLeases.rows) {
      await provider.reclaimCompute(String(pl.lease_id)).catch(() => undefined);
    }

    // Resource lock handling: release old locks held by this work order on DIFFERENT URIs before acquiring new lock
    const resourceUri = body.targetResourceUri || wo.target_resource_uri;
    if (resourceUri) {
      await pool.query(
        `UPDATE resource_locks
         SET status = 'released', released_at = NOW()
         WHERE company_id = $1 AND work_order_id = $2 AND status = 'active' AND resource_uri <> $3`,
        [actor.companyId, wo.id, resourceUri]
      );
      const existingLock = await pool.query(
        `SELECT l.*, e.name AS holder_name, e.code AS holder_code
         FROM resource_locks l
         JOIN employees e ON e.id = l.holder_employee_id
         WHERE l.company_id = $1 AND l.resource_uri = $2 AND l.status = 'active'`,
        [actor.companyId, resourceUri]
      );
      if (existingLock.rowCount && existingLock.rows[0].work_order_id !== wo.id) {
        const holder = existingLock.rows[0];
        return reply.code(409).send({
          error: 'resource_locked',
          message: `资源「${resourceUri}」正被 ${holder.holder_name}（${holder.holder_code}）锁定，禁止两人同时修改`,
          lock: holder
        });
      }
      if (!existingLock.rowCount) {
        await pool.query(
          `INSERT INTO resource_locks (company_id, resource_uri, work_order_id, holder_employee_id, base_version, status)
           VALUES ($1,$2,$3,$4,'v1','active')`,
          [actor.companyId, resourceUri, wo.id, assignee.id]
        );
      } else if (existingLock.rows[0].holder_employee_id !== assignee.id) {
        await pool.query(
          `UPDATE resource_locks SET holder_employee_id = $2 WHERE id = $1`,
          [existingLock.rows[0].id, assignee.id]
        );
      }
    }

    // Assemble two-layer memory context (Department-scoped Company Handbook + Employee Memories)
    const memoryCtx = await assembleDispatchContext(actor.companyId, assignee.id, assignee.department_code);
    const handbookLines = memoryCtx.handbookEntries.map((h) => `[${h.auto_captured ? '打回沉淀' : '手册'}:${h.scope_tag}] ${h.title}: ${h.content}`);
    const memoryLines = memoryCtx.employeeMemories.map((m) => `[${m.memory_type}] ${m.summary} ${m.lesson}`);

    // Initialize / reset the 4 sequential quality gates for this execution attempt
    await ensureWorkOrderGates(actor.companyId, wo.id, Number(wo.reject_count) > 0);

    // HUMAN ASSIGNEE PATH: never triggers AI runtime adapter, never incurs AI model billing or model_error!
    if (isHumanAssignee) {
      const updatedHuman = await withTx(async (client) => {
        const res = await client.query(
          `UPDATE work_orders
           SET assignee_id = $2,
               reviewer_id = $3,
               dispatcher_id = COALESCE($4, dispatcher_id),
               target_resource_uri = COALESCE($5, target_resource_uri),
               acceptance_locked = TRUE,
               status = 'in_progress',
               runtime_adapter = 'human',
               runtime_task_ref = NULL,
               compute_lease_id = NULL,
               injected_handbook_ids = $6::jsonb,
               started_at = COALESCE(started_at, NOW()),
               last_heartbeat_at = NOW(),
               updated_at = NOW()
           WHERE id = $1 AND company_id = $7
           RETURNING *`,
          [
            wo.id,
            assignee.id,
            reviewer.id,
            actor.employeeId || null,
            resourceUri ?? null,
            JSON.stringify(memoryCtx.handbookEntries.map((h) => h.id)),
            actor.companyId
          ]
        );
        await syncWorkItemForOrder(actor.companyId, wo.id, wo.title, 'in_progress', assignee.id, wo.project_id, client);
        await appendLedgerEvent({
          companyId: actor.companyId,
          eventType: 'work_order.dispatched_human',
          actorId: assignee.id,
          entityType: 'work_order',
          entityId: wo.id,
          payload: {
            code: wo.code,
            assigneeCode: assignee.code,
            reviewerCode: reviewer.code,
            mode: 'human_collaboration'
          }
        }, client);
        return res.rows[0];
      });

      return {
        workOrder: updatedHuman,
        humanAssigned: true,
        dispatchAck: null,
        computeLease: null,
        pendingAsync: false,
        injectedContext: {
          handbookCount: memoryCtx.handbookEntries.length,
          memoryCount: memoryCtx.employeeMemories.length
        },
        runtimeResult: null
      };
    }

    // AI ASSIGNEE PATH: allocate workstation compute & invoke pluggable BotRuntimeAdapter
    const adapterName = company.runtime_adapter as RuntimeAdapterName;

    let wsRes = await pool.query(
      `SELECT * FROM workstation_instances
       WHERE company_id = $1 AND (
         ($2::boolean = TRUE AND dedicated_employee_id = $3)
         OR ($2::boolean = FALSE AND isolation_mode = 'shared_company')
       ) LIMIT 1`,
      [actor.companyId, assignee.sensitive_isolated, assignee.id]
    );
    if (!wsRes.rowCount) {
      const provisioned = assignee.sensitive_isolated
        ? await provider.isolateSensitiveRole(company.id, company.slug, assignee.code)
        : await provider.provisionInstance({ companyId: company.id, companySlug: company.slug, isolationMode: 'shared_company' });
      wsRes = await pool.query(
        `INSERT INTO workstation_instances (company_id, provider, instance_ref, isolation_mode, dedicated_employee_id, status, endpoint_url, metadata_json)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
         ON CONFLICT (company_id, instance_ref) DO UPDATE SET status = EXCLUDED.status
         RETURNING *`,
        [
          company.id,
          provisioned.provider,
          provisioned.instanceRef,
          provisioned.isolationMode,
          assignee.sensitive_isolated ? assignee.id : null,
          provisioned.status,
          provisioned.endpointUrl,
          JSON.stringify(provisioned.metadata)
        ]
      );
    }
    const wsInstance = wsRes.rows[0];

    const lease = await provider.allocateCompute({
      companyId: company.id,
      instanceRef: wsInstance.instance_ref,
      employeeId: assignee.id,
      workOrderId: wo.id,
      cpuCores: 2,
      memoryMb: 2048
    });
    await pool.query(
      `INSERT INTO compute_allocations (company_id, lease_id, instance_id, employee_id, work_order_id, cpu_cores, memory_mb, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'allocated')`,
      [company.id, lease.leaseId, wsInstance.id, assignee.id, wo.id, lease.cpuCores, lease.memoryMb]
    );

    const runtimeAdapter = deps.runtimeRegistry.get(adapterName);
    const dispatchAck = await runtimeAdapter.dispatchTask({
      idempotencyKey: `${wo.idempotency_key}:attempt:${Number(wo.reject_count) + 1}`,
      companyId: actor.companyId,
      workOrderId: wo.id,
      workOrderCode: wo.code,
      employeeId: assignee.id,
      employeeCode: assignee.code,
      employeeName: assignee.name,
      employeeTitle: assignee.title,
      modelProfile: assignee.model_profile,
      fallbackModels: Array.isArray(assignee.fallback_models) ? assignee.fallback_models : [],
      allowedTools: Array.isArray(assignee.allowed_tools) ? assignee.allowed_tools : [],
      deliverableSpec: wo.deliverable_spec,
      acceptanceCriteria: Array.isArray(wo.acceptance_criteria) ? wo.acceptance_criteria : [],
      handbookContext: handbookLines,
      memoryContext: memoryLines,
      workstationRef: wsInstance.instance_ref,
      computeLeaseId: lease.leaseId
    });

    let updated = await pool.query(
      `UPDATE work_orders
       SET assignee_id = $2,
           reviewer_id = $3,
           dispatcher_id = COALESCE($4, dispatcher_id),
           target_resource_uri = COALESCE($5, target_resource_uri),
           acceptance_locked = TRUE,
           status = 'in_progress',
           runtime_adapter = $6,
           runtime_task_ref = $7,
           compute_lease_id = $8,
           injected_handbook_ids = $9::jsonb,
           started_at = COALESCE(started_at, NOW()),
           last_heartbeat_at = NOW(),
           updated_at = NOW()
       WHERE id = $1 AND company_id = $10
       RETURNING *`,
      [
        wo.id,
        assignee.id,
        reviewer.id,
        actor.employeeId || null,
        resourceUri ?? null,
        adapterName,
        dispatchAck.taskRef,
        lease.leaseId,
        JSON.stringify(memoryCtx.handbookEntries.map((h) => h.id)),
        actor.companyId
      ]
    );

    await syncWorkItemForOrder(actor.companyId, wo.id, wo.title, 'in_progress', assignee.id, wo.project_id);
    await createInboxNotification({
      companyId: actor.companyId,
      recipientEmployeeId: assignee.id,
      category: 'assigned',
      entityType: 'work_order',
      entityId: wo.id,
      title: `新派工单：${wo.code} ${wo.title}`,
      summary: `检查员：${reviewer.name}（${reviewer.title}）`,
      priority: 'normal'
    });
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'work_order.dispatched',
      actorId: assignee.id,
      entityType: 'work_order',
      entityId: wo.id,
      payload: {
        code: wo.code,
        assigneeCode: assignee.code,
        reviewerCode: reviewer.code,
        runtimeAdapter: adapterName,
        runtimeTaskRef: dispatchAck.taskRef,
        workstationRef: wsInstance.instance_ref,
        computeLeaseId: lease.leaseId,
        injectedHandbookCount: memoryCtx.handbookEntries.length,
        injectedMemoryCount: memoryCtx.employeeMemories.length
      }
    });

    let runtimeResult = null;
    let pendingAsync = false;
    if (body.autoExecute) {
      try {
        const resultObj = await runtimeAdapter.fetchResult(dispatchAck.taskRef);
        const [statusObj, usageObj] = await Promise.all([
          runtimeAdapter.getTaskStatus(dispatchAck.taskRef),
          runtimeAdapter.getUsage(dispatchAck.taskRef)
        ]);
        runtimeResult = { status: statusObj, result: resultObj, usage: usageObj };

        await pool.query(
          `INSERT INTO cost_records (company_id, employee_id, department_id, work_order_id, provider, model_requested, model_actual, fallback_used, prompt_tokens, completion_tokens, cost_usd, latency_ms)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [
            actor.companyId, assignee.id, assignee.department_id, wo.id, `runtime:${adapterName}`,
            assignee.model_profile, usageObj.modelActual, resultObj.fallbackUsed,
            usageObj.promptTokens, usageObj.completionTokens, usageObj.costUsd, usageObj.latencyMs
          ]
        );
        updated = await pool.query(
          `UPDATE work_orders
           SET cost_usd = cost_usd + $2,
               duration_sec = duration_sec + GREATEST(1, ROUND($3 / 1000.0)::int),
               result_summary = $4,
               process_trace = $5::jsonb,
               last_heartbeat_at = NOW(),
               updated_at = NOW()
           WHERE id = $1 RETURNING *`,
          [wo.id, usageObj.costUsd, usageObj.latencyMs, resultObj.summary, JSON.stringify(resultObj.processTrace)]
        );
        await pool.query(
          `UPDATE runtime_task_handles SET reconciled_at = NOW(), updated_at = NOW() WHERE task_ref = $1`,
          [dispatchAck.taskRef]
        );
      } catch (err) {
        if (err instanceof TaskStillRunningError) {
          pendingAsync = true;
        } else {
          throw err;
        }
      }
    }

    return {
      workOrder: updated.rows[0],
      dispatchAck,
      computeLease: lease,
      pendingAsync,
      injectedContext: {
        handbookCount: memoryCtx.handbookEntries.length,
        memoryCount: memoryCtx.employeeMemories.length
      },
      runtimeResult
    };
  });

  // 4. Submit evidence (required before entering review)
  app.post('/api/work-orders/:id/evidence', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '工单 ID');
    const body = z.object({
      evidenceType: z.enum(['test_output', 'file', 'link', 'data_source']),
      title: z.string().min(2),
      uriOrPath: z.string().min(2),
      contentExcerpt: z.string().min(2)
    }).parse(req.body);

    const woRes = await pool.query(`SELECT * FROM work_orders WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!woRes.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    const wo = woRes.rows[0];
    if (wo.status === 'delivered') {
      return reply.code(400).send({ error: 'terminal_state_locked', message: '已交付工单为终态，禁止追加修改证据' });
    }
    if (actor.employeeId && wo.reviewer_id && actor.employeeId === wo.reviewer_id) {
      return reply.code(403).send({
        error: 'reviewer_read_only',
        message: '检查者只查不改，不能替施工者提交或修改交付证据'
      });
    }

    const checksum = sha256Hex(`${body.uriOrPath}:${body.contentExcerpt}`);
    const ev = await pool.query(
      `INSERT INTO work_order_evidences (company_id, work_order_id, submitted_by, evidence_type, title, uri_or_path, content_excerpt, checksum_sha256)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [actor.companyId, id, actor.employeeId || wo.assignee_id, body.evidenceType, body.title, body.uriOrPath, body.contentExcerpt, checksum]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'work_order.evidence_submitted',
      actorId: actor.employeeId || wo.assignee_id,
      entityType: 'work_order',
      entityId: id,
      payload: { code: wo.code, evidenceType: body.evidenceType, title: body.title, checksum }
    });
    return reply.code(201).send({ evidence: ev.rows[0] });
  });

  // 5. Submit for review (STRICT GATE: >=1 evidence, distinct reviewer, ALL 4 quality gates PASSED, non-terminal)
  app.post('/api/work-orders/:id/submit-review', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '工单 ID');

    const result = await withTx(async (client) => {
      const woRes = await client.query(
        `SELECT * FROM work_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, actor.companyId]
      );
      if (!woRes.rowCount) {
        return { error: { status: 404, code: 'work_order_not_found', message: '工单不存在或不属于当前公司' } };
      }
      const wo = woRes.rows[0];
      const check = await verifyReadyForReview(actor.companyId, wo, client);
      if (!check.ok) {
        await appendLedgerEvent({
          companyId: actor.companyId,
          eventType:
            check.code === 'evidence_required'
              ? 'work_order.review_gate_blocked_no_evidence'
              : 'work_order.review_gate_blocked_quality_gate',
          actorId: actor.employeeId || wo.assignee_id,
          entityType: 'work_order',
          entityId: id,
          payload: { code: wo.code, reason: check.code }
        }, client);
        return { error: { status: 400, code: check.code, message: check.message, gate: check.gate } };
      }

      const updated = await transitionWorkOrder(client, {
        companyId: actor.companyId,
        workOrderId: id,
        toStatus: 'in_review',
        ownerId: wo.reviewer_id
      });
      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'work_order.submitted_for_review',
        actorId: wo.reviewer_id,
        entityType: 'work_order',
        entityId: id,
        payload: { code: wo.code, evidenceCount: check.evidenceCount }
      }, client);
      return { workOrder: updated };
    });

    if ('error' in result && result.error) {
      return reply.code(result.error.status).send({
        error: result.error.code,
        message: result.error.message,
        ...(result.error.gate ? { gate: result.error.gate } : {})
      });
    }
    return { workOrder: result.workOrder };
  });

  // 6. Review decision: strictly requires assigned reviewer OR boss (never ordinary unauthorized worker!)
  app.post('/api/work-orders/:id/review', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '工单 ID');
    const body = z.object({
      decision: z.enum(['approved', 'rejected']),
      comments: z.string().min(2),
      rejectionReason: z.string().optional().default(''),
      handbookScopeTag: z.string().min(1).max(64).optional(),
      deliverableTitle: z.string().optional(),
      deliverableUri: z.string().optional(),
      deliverableType: z.enum(['report', 'code', 'file']).optional().default('report')
    }).parse(req.body);

    const woRes = await pool.query(`SELECT * FROM work_orders WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!woRes.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    const wo = woRes.rows[0];
    if (wo.status !== 'in_review') {
      return reply.code(400).send({
        error: 'not_in_review',
        message: `工单当前状态为「${formatWorkOrderStatus(wo.status)}」，只有处于检查中的工单才可验收`
      });
    }

    const reviewerId = actor.employeeId || wo.reviewer_id;
    if (!reviewerId) {
      return reply.code(403).send({ error: 'unauthorized_reviewer', message: '缺少有效检查员身份' });
    }
    if (reviewerId === wo.assignee_id) {
      return reply.code(403).send({
        error: 'self_review_forbidden',
        message: '施工者不能审批自己的工单，必须由异岗检查者验收'
      });
    }

    // Strict reviewer authorization: must be the designated reviewer, OR boss (distinct from assignee)
    const isDesignatedReviewer = Boolean(wo.reviewer_id && actor.employeeId === wo.reviewer_id);
    const isBossOverride = actor.roleType === 'boss';
    const isUnassignedReviewerRole = !wo.reviewer_id && actor.roleType === 'reviewer';
    if (!isDesignatedReviewer && !isBossOverride && !isUnassignedReviewerRole) {
      return reply.code(403).send({
        error: 'unauthorized_reviewer',
        message: '仅该工单指定的异岗检查员或总监有权验收，其他岗位不得越权签收'
      });
    }

    if (wo.assignee_id) {
      const assigneeRes = await pool.query(`SELECT title FROM employees WHERE id = $1`, [wo.assignee_id]);
      if (assigneeRes.rowCount && assigneeRes.rows[0].title === actor.title && !isBossOverride) {
        return reply.code(403).send({
          error: 'same_position_review_forbidden',
          message: '检查员与施工者岗位头衔相同，违反异岗验收原则'
        });
      }
    }

    if (body.decision === 'rejected' && !body.rejectionReason.trim()) {
      return reply.code(400).send({ error: 'rejection_reason_required', message: '打回工单必须填写明确的打回原因以便沉淀进公司手册' });
    }

    const outcome = await withTx(async (client) => {
      // Lock work order row inside transaction to prevent concurrent double-reviews
      const lockedWoRes = await client.query(
        `SELECT * FROM work_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, actor.companyId]
      );
      const lockedWo = lockedWoRes.rows[0];
      if (!lockedWo || lockedWo.status !== 'in_review') {
        throw Object.assign(new Error('工单状态已变化，请刷新后重试'), { statusCode: 400, code: 'not_in_review' });
      }

      if (body.decision === 'approved') {
        const rev = await client.query(
          `INSERT INTO work_order_reviews (company_id, work_order_id, reviewer_id, decision, comments)
           VALUES ($1,$2,$3,'approved',$4) RETURNING *`,
          [actor.companyId, wo.id, reviewerId, body.comments]
        );
        const updated = await client.query(
          `UPDATE work_orders
           SET status = 'delivered', completed_at = NOW(), last_heartbeat_at = NOW(), updated_at = NOW()
           WHERE id = $1 AND company_id = $2 RETURNING *`,
          [wo.id, actor.companyId]
        );
        const verRes = await client.query(
          `SELECT COALESCE(MAX(version), 0)::int + 1 AS next_ver FROM deliverables WHERE company_id = $1 AND work_order_id = $2`,
          [actor.companyId, wo.id]
        );
        const storageUri = body.deliverableUri || `deliverables://${actor.companyId}/${wo.code}/v${verRes.rows[0].next_ver}.md`;
        let contentPreview = wo.result_summary || '';
        if (isPlaceholderSummary(contentPreview)) {
          const evLatest = await client.query(
            `SELECT content_excerpt FROM work_order_evidences WHERE work_order_id = $1 ORDER BY created_at DESC LIMIT 1`,
            [wo.id]
          );
          contentPreview = evLatest.rows[0]?.content_excerpt || body.comments;
          await client.query(`UPDATE work_orders SET result_summary = $2 WHERE id = $1`, [wo.id, contentPreview]);
        }
        const deliv = await client.query(
          `INSERT INTO deliverables (company_id, work_order_id, project_id, producer_id, title, artifact_type, version, storage_uri, content_preview, checksum_sha256, reviewed, reviewer_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,TRUE,$11) RETURNING *`,
          [
            actor.companyId,
            wo.id,
            wo.project_id ?? null,
            wo.assignee_id,
            body.deliverableTitle || `${wo.title} 交付成品`,
            body.deliverableType,
            verRes.rows[0].next_ver,
            storageUri,
            contentPreview,
            sha256Hex(`${storageUri}:${contentPreview}`),
            reviewerId
          ]
        );
        if (wo.assignee_id) {
          await client.query(
            `INSERT INTO employee_memories (company_id, employee_id, memory_type, work_order_id, summary, lesson)
             VALUES ($1,$2,'work_done',$3,$4,$5)`,
            [
              actor.companyId,
              wo.assignee_id,
              wo.id,
              `完成工单 ${wo.code}「${wo.title}」，打回次数 ${wo.reject_count}`,
              body.comments
            ]
          );
        }
        await client.query(
          `UPDATE resource_locks SET status = 'released', released_at = NOW() WHERE work_order_id = $1 AND company_id = $2 AND status = 'active'`,
          [wo.id, actor.companyId]
        );
        await client.query(
          `UPDATE compute_allocations SET status = 'reclaimed', reclaimed_at = NOW() WHERE work_order_id = $1 AND company_id = $2 AND status = 'allocated'`,
          [wo.id, actor.companyId]
        );
        await syncWorkItemForOrder(actor.companyId, wo.id, wo.title, 'delivered', wo.assignee_id, wo.project_id, client);
        await appendLedgerEvent({
          companyId: actor.companyId,
          eventType: 'work_order.delivered',
          actorId: reviewerId,
          entityType: 'work_order',
          entityId: wo.id,
          payload: { code: wo.code, deliverableId: deliv.rows[0].id, rejectCount: wo.reject_count }
        }, client);
        return { workOrder: updated.rows[0], review: rev.rows[0], deliverable: deliv.rows[0], handbookEntry: null };
      } else {
        let scopeTag = body.handbookScopeTag || 'global';
        if (!body.handbookScopeTag && wo.assignee_id) {
          const dRes = await client.query(
            `SELECT d.code FROM employees e JOIN departments d ON d.id = e.department_id WHERE e.id = $1`,
            [wo.assignee_id]
          );
          if (dRes.rows[0]?.code) scopeTag = String(dRes.rows[0].code);
        }
        const hb = await client.query(
          `INSERT INTO company_handbooks (company_id, category, scope_tag, title, content, source_work_order_id, auto_captured)
           VALUES ($1, '打回沉淀', $2, $3, $4, $5, TRUE) RETURNING *`,
          [
            actor.companyId,
            scopeTag,
            `打回教训 · ${wo.code} ${wo.title}`,
            `打回原因：${body.rejectionReason}。复核说明：${body.comments}。后续同部门派活自动带上本条规范。`,
            wo.id
          ]
        );
        const rev = await client.query(
          `INSERT INTO work_order_reviews (company_id, work_order_id, reviewer_id, decision, comments, rejection_reason, handbook_entry_id)
           VALUES ($1,$2,$3,'rejected',$4,$5,$6) RETURNING *`,
          [actor.companyId, wo.id, reviewerId, body.comments, body.rejectionReason, hb.rows[0].id]
        );
        await client.query(
          `UPDATE company_handbooks SET source_review_id = $2 WHERE id = $1`,
          [hb.rows[0].id, rev.rows[0].id]
        );
        if (wo.assignee_id) {
          await client.query(
            `INSERT INTO employee_memories (company_id, employee_id, memory_type, work_order_id, summary, lesson)
             VALUES ($1,$2,'rejection_lesson',$3,$4,$5)`,
            [
              actor.companyId,
              wo.assignee_id,
              wo.id,
              `工单 ${wo.code} 被检查官打回`,
              body.rejectionReason
            ]
          );
        }
        const updated = await client.query(
          `UPDATE work_orders
           SET status = 'rejected', reject_count = reject_count + 1, last_heartbeat_at = NOW(), updated_at = NOW()
           WHERE id = $1 AND company_id = $2 RETURNING *`,
          [wo.id, actor.companyId]
        );
        await syncWorkItemForOrder(actor.companyId, wo.id, wo.title, 'rejected', wo.assignee_id, wo.project_id, client);
        await appendLedgerEvent({
          companyId: actor.companyId,
          eventType: 'work_order.rejected_handbook_captured',
          actorId: reviewerId,
          entityType: 'work_order',
          entityId: wo.id,
          payload: {
            code: wo.code,
            rejectionReason: body.rejectionReason,
            handbookEntryId: hb.rows[0].id
          }
        }, client);
        return { workOrder: updated.rows[0], review: rev.rows[0], deliverable: null, handbookEntry: hb.rows[0] };
      }
    });

    if (body.decision === 'approved' && wo.compute_lease_id) {
      const cRes = await pool.query(`SELECT workstation_provider FROM companies WHERE id = $1`, [actor.companyId]);
      const pName = (cRes.rows[0]?.workstation_provider || 'pve') as WorkstationProviderName;
      await deps.workstationRegistry.get(pName).reclaimCompute(wo.compute_lease_id).catch(() => undefined);
    }

    return outcome;
  });

  // 7. Sequential Four Quality Gates (单元测试 -> Lint -> 类型检查 -> Diff审查)
  app.get('/api/work-orders/:id/gates', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '工单 ID');
    const woRes = await pool.query(`SELECT id FROM work_orders WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!woRes.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    await ensureWorkOrderGates(actor.companyId, id, false);
    const res = await pool.query(`SELECT * FROM work_order_gates WHERE work_order_id = $1 AND company_id = $2 ORDER BY gate_order ASC`, [id, actor.companyId]);
    return { gates: res.rows };
  });

  app.patch('/api/work-orders/:id/gates/:gateKey', async (req, reply) => {
    const actor = await resolveContext(req);
    const { id: rawId, gateKey } = req.params as { id: string; gateKey: QualityGateKey };
    const id = assertUuidParam(rawId, '工单 ID');
    const body = z.object({
      status: z.enum(['pending', 'running', 'passed', 'blocked']),
      summary: z.string().optional().default(''),
      outputExcerpt: z.string().optional().default('')
    }).parse(req.body);

    const def = QUALITY_GATE_DEFS.find((g) => g.key === gateKey);
    if (!def) return reply.code(400).send({ error: 'invalid_gate_key', message: '无效的质量闸门标识' });
    const woRes = await pool.query(`SELECT id, code, status, assignee_id FROM work_orders WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!woRes.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    const wo = woRes.rows[0];
    if (wo.status === 'delivered') {
      return reply.code(400).send({ error: 'terminal_state_locked', message: '已交付工单为终态，禁止篡改历史闸门状态' });
    }

    // Forbid worker / assignee from manually marking gates as passed!
    if (body.status === 'passed') {
      const isSelfAssignee = Boolean(actor.employeeId && wo.assignee_id && actor.employeeId === wo.assignee_id);
      if (isSelfAssignee || actor.roleType === 'worker') {
        return reply.code(403).send({
          error: 'worker_gate_override_forbidden',
          message: '施工者无权手工勾过质量闸门，请运行自动闸门检查或由异岗检查官核验'
        });
      }
    }

    const updatedGate = await withTx(async (client) => {
      await ensureWorkOrderGates(actor.companyId, id, false, client);
      if (body.status === 'passed' && def.order > 1) {
        const prev = await client.query(
          `SELECT label, status FROM work_order_gates
           WHERE work_order_id = $1 AND company_id = $2 AND gate_order < $3 AND status <> 'passed'
           ORDER BY gate_order ASC LIMIT 1`,
          [id, actor.companyId, def.order]
        );
        if (prev.rowCount) {
          throw Object.assign(
            new Error(`必须先通过前置闸门「${prev.rows[0].label}」，严禁跳闸放行`),
            { statusCode: 400, code: 'previous_gate_not_passed' }
          );
        }
      }

      const updated = await client.query(
        `UPDATE work_order_gates
         SET status = $3, summary = $4, output_excerpt = $5, checked_by = $6, checked_at = NOW()
         WHERE work_order_id = $1 AND company_id = $7 AND gate_key = $2
         RETURNING *`,
        [id, gateKey, body.status, body.summary, body.outputExcerpt, actor.employeeId || null, actor.companyId]
      );

      // Cascade reset downstream gates whenever an earlier gate is marked blocked or pending!
      if (body.status === 'blocked' || body.status === 'pending') {
        await client.query(
          `UPDATE work_order_gates
           SET status = 'pending',
               summary = '前置闸门变动，需重新核验',
               checked_by = NULL,
               checked_at = NULL
           WHERE work_order_id = $1 AND company_id = $2 AND gate_order > $3`,
          [id, actor.companyId, def.order]
        );
      }

      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: body.status === 'blocked' ? 'work_order.gate_blocked' : 'work_order.gate_updated',
        actorId: actor.employeeId || null,
        entityType: 'work_order',
        entityId: id,
        payload: { code: wo.code, gateKey, label: def.label, status: body.status, summary: body.summary }
      }, client);

      return updated.rows[0];
    });

    const allGates = await pool.query(
      `SELECT * FROM work_order_gates WHERE work_order_id = $1 AND company_id = $2 ORDER BY gate_order ASC`,
      [id, actor.companyId]
    );
    return { gate: updatedGate, gates: allGates.rows };
  });

  app.post('/api/work-orders/:id/gates/run', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '工单 ID');
    const body = z.object({
      overrides: z.record(z.object({
        passed: z.boolean(),
        summary: z.string().optional(),
        outputExcerpt: z.string().optional()
      })).optional().default({}),
      useModelDiffReview: z.boolean().optional().default(false)
    }).parse(req.body ?? {});

    const woRes = await pool.query(`SELECT * FROM work_orders WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!woRes.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    const wo = woRes.rows[0];
    if (wo.status === 'delivered') {
      return reply.code(400).send({ error: 'terminal_state_locked', message: '已交付工单为终态，禁止重跑闸门' });
    }

    const isSelfWorker = actor.roleType === 'worker' || (Boolean(actor.employeeId) && actor.employeeId === wo.assignee_id);
    if (isSelfWorker && Object.values(body.overrides).some((ov) => ov.passed === true)) {
      return reply.code(403).send({
        error: 'worker_gate_override_forbidden',
        message: '施工者无权通过手动覆盖参数强行放行质量闸门'
      });
    }

    await ensureWorkOrderGates(actor.companyId, id, true);

    const evRes = await pool.query(
      `SELECT evidence_type, title, content_excerpt FROM work_order_evidences WHERE work_order_id = $1 AND company_id = $2 ORDER BY created_at DESC`,
      [id, actor.companyId]
    );
    const allEvText = evRes.rows.map((e) => `${e.title}\n${e.content_excerpt}`).join('\n');

    let shortCircuited = false;
    const results: unknown[] = [];

    for (const def of QUALITY_GATE_DEFS) {
      if (shortCircuited) {
        const skipped = await pool.query(
          `UPDATE work_order_gates SET status = 'pending', summary = '前序闸门已阻断，本闸短路跳过', checked_at = NULL WHERE work_order_id = $1 AND company_id = $3 AND gate_key = $2 RETURNING *`,
          [id, def.key, actor.companyId]
        );
        results.push(skipped.rows[0]);
        continue;
      }

      const ov = body.overrides[def.key];
      let passed = false;
      let summary = '';
      let excerpt = '';

      if (ov) {
        passed = ov.passed;
        summary = ov.summary || (passed ? `${def.label}检查通过` : `${def.label}检查未通过`);
        excerpt = ov.outputExcerpt || '';
      } else if (def.key === 'unit_test') {
        passed = evRes.rows.length > 0 && !/FAIL|失败|error:/i.test(allEvText);
        summary = passed ? `已核验 ${evRes.rows.length} 条执行证据，无失败标记` : '缺少证据或证据中存在失败输出';
        excerpt = allEvText.slice(0, 320);
      } else if (def.key === 'lint') {
        passed = evRes.rows.length > 0 && !/eslint.*error|syntax error/i.test(allEvText);
        summary = passed ? '无语法或 Lint 阻断错误' : '检出语法/Lint 错误标记';
      } else if (def.key === 'type_check') {
        passed = evRes.rows.length > 0 && !/TS\d{4}:/i.test(allEvText);
        summary = passed ? '无 TypeScript 类型报错标记' : '检出 TS 类型报错标记';
      } else if (def.key === 'diff_review') {
        if (body.useModelDiffReview && wo.reviewer_id) {
          const revEmp = await pool.query(
            `SELECT id, department_id, is_human, model_profile, fallback_models FROM employees WHERE id = $1 AND company_id = $2`,
            [wo.reviewer_id, actor.companyId]
          );
          const re = revEmp.rows[0];
          if (re && !re.is_human) {
            try {
              const gw = await invokeModelGateway({
                companyId: actor.companyId,
                employeeId: re.id,
                departmentId: re.department_id,
                workOrderId: wo.id,
                prompt: `你是独立代码检查员，仅返回 JSON {"passed":true或false,"summary":"60字内结论"}。核验工单 ${wo.code}「${wo.title}」验收标准：${JSON.stringify(wo.acceptance_criteria)}，交付摘要：${(wo.result_summary || allEvText).slice(0, 600)}`,
                modelProfile: re.model_profile,
                fallbackModels: Array.isArray(re.fallback_models) ? re.fallback_models : ['group/moa']
              });
              const cleaned = gw.outputText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
              const parsed = JSON.parse(cleaned) as { passed?: boolean; summary?: string };
              if (typeof parsed.passed !== 'boolean') {
                passed = false;
                summary = '模型审查响应缺少明确的 passed 布尔结论，已阻断待人工异岗检查官核验';
              } else {
                passed = parsed.passed;
                summary = parsed.summary || (passed ? '独立审查模型通过' : '独立审查模型驳回');
              }
              excerpt = `model=${gw.modelActual}`;
            } catch {
              // Fail-closed: NEVER mark passed when model review fails or returns non-JSON!
              passed = false;
              summary = '模型审查响应解析异常，闸门已阻断，请人工异岗检查官确认或重跑';
            }
          } else {
            passed = false;
            summary = '检查员为真人岗位或不可用，需由人工异岗检查官核验';
          }
        } else {
          passed = Boolean(
            wo.reviewer_id &&
            wo.reviewer_id !== wo.assignee_id &&
            evRes.rows.length > 0 &&
            !isPlaceholderSummary(wo.result_summary || allEvText)
          );
          summary = passed ? '异岗检查员已就绪且交付正文完整（待最终复核签收）' : '缺少异岗检查员或正式交付正文';
        }
      }

      const upd = await pool.query(
        `UPDATE work_order_gates
         SET status = $3, summary = $4, output_excerpt = $5, checked_by = $6, checked_at = NOW()
         WHERE work_order_id = $1 AND company_id = $7 AND gate_key = $2
         RETURNING *`,
        [id, def.key, passed ? 'passed' : 'blocked', summary, excerpt, wo.reviewer_id || actor.employeeId || null, actor.companyId]
      );
      results.push(upd.rows[0]);
      if (!passed) shortCircuited = true;
    }

    const allPassed = !shortCircuited;
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: allPassed ? 'work_order.gates_all_passed' : 'work_order.gate_blocked',
      actorId: actor.employeeId || null,
      entityType: 'work_order',
      entityId: id,
      payload: { code: wo.code, allPassed, shortCircuited }
    });
    return { allPassed, shortCircuited, gates: results };
  });
}
