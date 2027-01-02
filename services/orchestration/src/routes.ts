import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import {
  appendServiceLedgerEvent,
  assertUuid,
  createServiceInboxItem,
  requireServiceRoles,
  resolveServiceActor
} from '@agenment/service-kit';

export interface OrchestrationDeps {
  pool: pg.Pool;
}

export interface CandidateMatchScore {
  employeeId: string;
  code: string;
  name: string;
  title: string;
  departmentCode: string;
  score: number;
  breakdown: {
    roleSkillMatch: number;
    loadAvailability: number;
    budgetHeadroom: number;
    firstPassRateScore: number;
  };
  activeOrders: number;
  budgetRemainingUsd: number;
}

async function allocateWorkOrderCode(client: pg.PoolClient, companyId: string): Promise<string> {
  const year = new Date().getFullYear();
  const scope = `work_order:${year}`;
  const existing = await client.query(
    `SELECT last_value FROM company_code_counters WHERE company_id = $1 AND scope = $2`,
    [companyId, scope]
  );
  if (!existing.rowCount) {
    const base = await client.query(
      `SELECT COALESCE(MAX(NULLIF(substring(code FROM '(\\d+)$'), '')::int), 0) AS max_val
       FROM work_orders WHERE company_id = $1 AND code LIKE $2`,
      [companyId, `WO-${year}-%`]
    );
    await client.query(
      `INSERT INTO company_code_counters (company_id, scope, last_value)
       VALUES ($1, $2, $3)
       ON CONFLICT (company_id, scope) DO UPDATE
       SET last_value = GREATEST(company_code_counters.last_value, EXCLUDED.last_value)`,
      [companyId, scope, Number(base.rows[0]?.max_val || 0)]
    );
  }
  const res = await client.query(
    `INSERT INTO company_code_counters (company_id, scope, last_value)
     VALUES ($1, $2, 1)
     ON CONFLICT (company_id, scope) DO UPDATE
     SET last_value = company_code_counters.last_value + 1, updated_at = NOW()
     RETURNING last_value::int`,
    [companyId, scope]
  );
  return `WO-${year}-${String(Number(res.rows[0].last_value)).padStart(3, '0')}`;
}

/**
 * Capability, skill, load, budget & historical first-pass rate router for autonomous claiming.
 */
export async function rankCandidateEmployees(
  pool: pg.Pool,
  opts: { companyId: string; title: string; summary: string; requiredTags: string[] }
): Promise<CandidateMatchScore[]> {
  const res = await pool.query(
    `SELECT e.id, e.code, e.name, e.title, e.role_type, e.is_human, e.allowed_tools, e.monthly_budget_usd,
            d.code AS dept_code, d.name AS dept_name,
            COALESCE((
              SELECT count(*)::int FROM work_orders w
              WHERE w.company_id = e.company_id AND w.assignee_id = e.id AND w.status IN ('dispatched', 'in_progress', 'in_review')
            ), 0) AS active_orders,
            COALESCE((
              SELECT count(*)::int FROM work_orders w
              WHERE w.company_id = e.company_id AND w.assignee_id = e.id AND w.status = 'delivered'
            ), 0) AS delivered_orders,
            COALESCE((
              SELECT count(*)::int FROM work_orders w
              WHERE w.company_id = e.company_id AND w.assignee_id = e.id AND w.status = 'delivered' AND w.reject_count = 0
            ), 0) AS first_pass_orders,
            COALESCE((
              SELECT SUM(c.cost_usd)::float FROM cost_records c
              WHERE c.company_id = e.company_id AND c.employee_id = e.id AND c.created_at >= date_trunc('month', NOW())
            ), 0) AS spent_month_usd
     FROM employees e
     JOIN departments d ON d.id = e.department_id
     WHERE e.company_id = $1 AND e.active = TRUE AND e.is_human = FALSE AND e.role_type IN ('worker', 'manager')`,
    [opts.companyId]
  );

  const haystack = `${opts.title} ${opts.summary} ${opts.requiredTags.join(' ')}`.toLowerCase();
  const scores: CandidateMatchScore[] = [];

  for (const row of res.rows) {
    const titleLower = String(row.title || '').toLowerCase();
    const deptLower = String(row.dept_code || '').toLowerCase();
    const tools = Array.isArray(row.allowed_tools) ? (row.allowed_tools as string[]).map((t) => t.toLowerCase()) : [];

    // 1. Role & skill match (0..45)
    let roleSkillMatch = 15;
    if (/前端|页面|ui|react|组件|frontend/.test(haystack) && /前端|ui|设计/.test(titleLower)) roleSkillMatch += 28;
    else if (/后端|接口|数据库|微服务|api|backend|sql/.test(haystack) && /后端|研发|架构/.test(titleLower)) roleSkillMatch += 28;
    else if (/运维|容器|k8s|docker|部署|监控|ops|devops/.test(haystack) && /运维/.test(titleLower)) roleSkillMatch += 28;
    else if (/产品|prd|需求|原型|product/.test(haystack) && /产品/.test(titleLower)) roleSkillMatch += 28;
    else if (/设计|视觉|交互|design/.test(haystack) && /设计/.test(titleLower)) roleSkillMatch += 28;
    else if (/数据|报表|分析|metrics|analytics/.test(haystack) && /数据|分析/.test(titleLower)) roleSkillMatch += 28;
    else if (/运营|财务|成本|客户|渠道|finance|operations/.test(haystack) && /运营|财务|渠道/.test(titleLower)) roleSkillMatch += 28;
    else if (opts.requiredTags.some((t) => deptLower.includes(t.toLowerCase()) || titleLower.includes(t.toLowerCase()) || tools.some((tl) => tl.includes(t.toLowerCase())))) {
      roleSkillMatch += 20;
    }

    // 2. Load availability (0..25)
    const activeOrders = Number(row.active_orders || 0);
    const loadAvailability = Math.max(0, 25 - activeOrders * 6);

    // 3. Budget headroom (0..15)
    const budgetUsd = Math.max(1, Number(row.monthly_budget_usd || 100));
    const spentUsd = Number(row.spent_month_usd || 0);
    const budgetRemainingUsd = Math.max(0, budgetUsd - spentUsd);
    const budgetHeadroom = Math.round(Math.min(1, budgetRemainingUsd / budgetUsd) * 15);

    // 4. Historical first-pass rate (0..15)
    const delivered = Number(row.delivered_orders || 0);
    const firstPass = Number(row.first_pass_orders || 0);
    const firstPassRateScore = delivered > 0 ? Math.round((firstPass / delivered) * 15) : 11;

    const total = roleSkillMatch + loadAvailability + budgetHeadroom + firstPassRateScore;
    scores.push({
      employeeId: String(row.id),
      code: String(row.code),
      name: String(row.name),
      title: String(row.title),
      departmentCode: String(row.dept_code),
      score: total,
      breakdown: { roleSkillMatch, loadAvailability, budgetHeadroom, firstPassRateScore },
      activeOrders,
      budgetRemainingUsd: Number(budgetRemainingUsd.toFixed(4))
    });
  }

  return scores.sort((a, b) => b.score - a.score);
}

async function detectDependencyCycle(
  pool: pg.Pool,
  companyId: string,
  workOrderId: string,
  dependsOnId: string
): Promise<boolean> {
  // Check if dependsOnId transitively depends on workOrderId
  const visited = new Set<string>();
  const stack = [dependsOnId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === workOrderId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const next = await pool.query(
      `SELECT depends_on_work_order_id FROM work_order_dependencies WHERE company_id = $1 AND work_order_id = $2`,
      [companyId, cur]
    );
    for (const r of next.rows) stack.push(String(r.depends_on_work_order_id));
  }
  return false;
}

export async function registerOrchestrationRoutes(app: FastifyInstance, deps: OrchestrationDeps): Promise<void> {
  const { pool } = deps;

  // 1. Four Task Signal Sources ingestion & listing
  app.get('/api/orchestration/signals', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const status = (req.query as { status?: string })?.status;
    const params: unknown[] = [actor.companyId];
    let filterSql = '';
    if (status) {
      params.push(status);
      filterSql = ` AND ts.status = $2`;
    }
    const res = await pool.query(
      `SELECT ts.*, e.name AS matched_employee_name, e.title AS matched_employee_title,
              w.code AS work_order_code, w.status AS work_order_status
       FROM task_signals ts
       LEFT JOIN employees e ON e.id = ts.matched_employee_id
       LEFT JOIN work_orders w ON w.id = ts.created_work_order_id
       WHERE ts.company_id = $1 ${filterSql}
       ORDER BY CASE ts.status WHEN 'open' THEN 0 WHEN 'triaging' THEN 1 ELSE 2 END, ts.created_at DESC
       LIMIT 60`,
      [...params]
    );
    return { signals: res.rows };
  });

  app.post('/api/orchestration/signals', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      signalSource: z.enum(['channel_action_item', 'backlog_pool', 'external_event', 'upstream_handoff']),
      externalRef: z.string().max(160).optional().default(''),
      title: z.string().min(2).max(160),
      summary: z.string().max(2000).optional().default(''),
      requiredTags: z.array(z.string().min(1).max(40)).optional().default([]),
      projectId: z.string().uuid().nullable().optional(),
      sourceWorkOrderId: z.string().uuid().nullable().optional(),
      payload: z.record(z.unknown()).optional().default({})
    }).parse(req.body);

    if (body.projectId) {
      const pc = await pool.query(`SELECT id FROM projects WHERE id = $1 AND company_id = $2`, [body.projectId, actor.companyId]);
      if (!pc.rowCount) return reply.code(404).send({ error: 'project_not_found' });
    }
    if (body.sourceWorkOrderId) {
      const wc = await pool.query(`SELECT id FROM work_orders WHERE id = $1 AND company_id = $2`, [body.sourceWorkOrderId, actor.companyId]);
      if (!wc.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    }

    const candidates = await rankCandidateEmployees(pool, {
      companyId: actor.companyId,
      title: body.title,
      summary: body.summary,
      requiredTags: body.requiredTags
    });

    const created = await pool.query(
      `INSERT INTO task_signals (company_id, signal_source, external_ref, title, summary, required_tags_json, project_id, source_work_order_id, matched_employee_id, payload_json)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10::jsonb)
       RETURNING *`,
      [
        actor.companyId,
        body.signalSource,
        body.externalRef,
        body.title.trim(),
        body.summary.trim(),
        JSON.stringify(body.requiredTags),
        body.projectId ?? null,
        body.sourceWorkOrderId ?? null,
        candidates[0]?.employeeId ?? null,
        JSON.stringify(body.payload)
      ]
    );

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'work.backlog_published',
      actorId: actor.employeeId,
      entityType: 'task_signal',
      entityId: created.rows[0].id,
      payload: { signalSource: body.signalSource, title: body.title, topCandidate: candidates[0]?.code || null }
    });

    return reply.code(201).send({ signal: created.rows[0], candidates: candidates.slice(0, 5) });
  });

  // 2. Auto-Triage: high-confidence -> create work order & auto-claim; ambiguous/cross-dept -> mini-discussion + sub-order decomposition + multiple-choice questions!
  app.post('/api/orchestration/signals/:id/auto-triage', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '任务信号 ID');
    const body = z.object({
      subTasks: z.array(z.object({
        title: z.string().min(2).max(160),
        requiredTags: z.array(z.string()).optional().default([]),
        acceptanceCriteria: z.array(z.string()).optional().default(['通过岗位沙箱质量闸门'])
      })).optional()
    }).parse(req.body ?? {});

    const sRes = await pool.query(`SELECT * FROM task_signals WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!sRes.rowCount) return reply.code(404).send({ error: 'signal_not_found' });
    const sig = sRes.rows[0];
    const tags = Array.isArray(sig.required_tags_json) ? (sig.required_tags_json as string[]) : [];
    const candidates = await rankCandidateEmployees(pool, {
      companyId: actor.companyId,
      title: String(sig.title),
      summary: String(sig.summary || ''),
      requiredTags: tags
    });

    const isAmbiguous =
      (body.subTasks && body.subTasks.length > 1) ||
      String(sig.summary || '').trim().length < 10 ||
      tags.length > 2;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      if (!isAmbiguous && candidates[0] && candidates[0].score >= 55) {
        const winner = candidates[0];
        const code = await allocateWorkOrderCode(client, actor.companyId);
        // Find a distinct qualified reviewer (QA reviewer or peer engineer!)
        const revRes = await client.query(
          `SELECT id FROM employees
           WHERE company_id = $1 AND active = TRUE AND id <> $2
           ORDER BY CASE role_type WHEN 'reviewer' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END, code ASC
           LIMIT 1`,
          [actor.companyId, winner.employeeId]
        );
        const woRes = await client.query(
          `INSERT INTO work_orders (
             company_id, code, title, raw_request, deliverable_spec, due_at, acceptance_criteria,
             acceptance_locked, status, source_type, assignee_id, reviewer_id, project_id, required_tags_json, claimed_at, idempotency_key
           ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,TRUE,'in_progress','ad_hoc',$8,$9,$10,$11::jsonb,NOW(),$12)
           RETURNING *`,
          [
            actor.companyId,
            code,
            sig.title,
            sig.summary || sig.title,
            `自动认领并交付「${sig.title}」`,
            new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
            JSON.stringify(['通过岗位沙箱质量闸门并附可核验证据']),
            winner.employeeId,
            revRes.rows[0]?.id ?? null,
            sig.project_id ?? null,
            JSON.stringify(tags),
            `sig_${sig.id}`
          ]
        );
        await client.query(
          `UPDATE task_signals SET status = 'claimed', matched_employee_id = $2, created_work_order_id = $3, processed_at = NOW() WHERE id = $1`,
          [sig.id, winner.employeeId, woRes.rows[0].id]
        );
        await createServiceInboxItem(client, {
          companyId: actor.companyId,
          recipientEmployeeId: winner.employeeId,
          category: 'assigned',
          entityType: 'work_order',
          entityId: woRes.rows[0].id,
          title: `已自主认领：${code} ${sig.title}`,
          summary: `匹配分 ${winner.score}/100（能力 ${winner.breakdown.roleSkillMatch} · 负载 ${winner.breakdown.loadAvailability}）`,
          priority: 'normal'
        });
        await appendServiceLedgerEvent(client, {
          companyId: actor.companyId,
          eventType: 'work.order_claimed',
          actorId: winner.employeeId,
          entityType: 'work_order',
          entityId: woRes.rows[0].id,
          payload: { code, signalId: sig.id, score: winner.score, autoClaimed: true }
        });
        await client.query('COMMIT');
        return { mode: 'auto_claimed', workOrder: woRes.rows[0], winner, candidates: candidates.slice(0, 5) };
      }

      // Ambiguous or cross-department -> create parent work order + decompose into sub-orders + launch mini-discussion + converge business choices!
      const parentCode = await allocateWorkOrderCode(client, actor.companyId);
      const parentRes = await client.query(
        `INSERT INTO work_orders (
           company_id, code, title, raw_request, deliverable_spec, due_at, acceptance_criteria,
           acceptance_locked, status, source_type, project_id, required_tags_json, idempotency_key
         ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,TRUE,'in_progress','ad_hoc',$8,$9::jsonb,$10)
         RETURNING *`,
        [
          actor.companyId,
          parentCode,
          sig.title,
          sig.summary || sig.title,
          `跨部门拆解父工单：${sig.title}`,
          new Date(Date.now() + 72 * 3600 * 1000).toISOString(),
          JSON.stringify(['全部拆分子工单验收通过']),
          sig.project_id ?? null,
          JSON.stringify(tags),
          `sig_parent_${sig.id}`
        ]
      );
      const parentWo = parentRes.rows[0];

      const specs = body.subTasks && body.subTasks.length > 0
        ? body.subTasks
        : [
            { title: `[方案拆解] ${sig.title} - 需求与验收口径确认`, requiredTags: ['product'], acceptanceCriteria: ['输出结构化验收标准'] },
            { title: `[工程实现] ${sig.title} - 核心开发与沙箱验证`, requiredTags: ['backend', 'engineering'], acceptanceCriteria: ['单测与沙箱闸门全绿'] }
          ];

      const childOrders: Array<Record<string, unknown>> = [];
      let prevChildId: string | null = null;
      for (let i = 0; i < specs.length; i++) {
        const sp = specs[i];
        const cCode = await allocateWorkOrderCode(client, actor.companyId);
        const childRes = await client.query(
          `INSERT INTO work_orders (
             company_id, code, title, raw_request, deliverable_spec, due_at, acceptance_criteria,
             acceptance_locked, status, source_type, parent_work_order_id, project_id, required_tags_json, idempotency_key
           ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,TRUE,'intake','ad_hoc',$8,$9,$10::jsonb,$11)
           RETURNING *`,
          [
            actor.companyId,
            cCode,
            sp.title,
            sig.summary || sig.title,
            sp.title,
            new Date(Date.now() + (36 + i * 12) * 3600 * 1000).toISOString(),
            JSON.stringify(sp.acceptanceCriteria),
            parentWo.id,
            sig.project_id ?? null,
            JSON.stringify(sp.requiredTags),
            `sig_child_${sig.id}_${i}`
          ]
        );
        const child = childRes.rows[0];
        childOrders.push(child);
        if (prevChildId) {
          await client.query(
            `INSERT INTO work_order_dependencies (company_id, work_order_id, depends_on_work_order_id, dependency_type)
             VALUES ($1,$2,$3,'blocks') ON CONFLICT DO NOTHING`,
            [actor.companyId, child.id, prevChildId]
          );
        }
        prevChildId = String(child.id);
      }

      // Open mini-discussion with top candidates & human decision choices
      const pIds = candidates.slice(0, 3).map((c) => c.employeeId);
      const choices = [
        { option: 'A', label: '优先交付最小可用版本，后续迭代增强' },
        { option: 'B', label: '一步到位按完整生产规格交付' }
      ];
      let discussionId: string | null = null;
      if (pIds.length >= 2) {
        const dRes = await client.query(
          `INSERT INTO discussion_sessions (company_id, work_order_id, project_id, trigger_source, topic, host_employee_id, participant_ids_json, current_stage, max_rounds, decision_choices_json, status)
           VALUES ($1,$2,$3,'ambiguous_requirement',$4,$5,$6::jsonb,'clarify',3,$7::jsonb,'active')
           RETURNING id`,
          [actor.companyId, parentWo.id, sig.project_id ?? null, `需求拆解澄清：${sig.title}`, pIds[0], JSON.stringify(pIds), JSON.stringify(choices)]
        );
        discussionId = String(dRes.rows[0].id);
      }

      await client.query(
        `UPDATE task_signals SET status = 'decomposed', created_work_order_id = $2, processed_at = NOW() WHERE id = $1`,
        [sig.id, parentWo.id]
      );
      await client.query('COMMIT');
      return {
        mode: 'decomposed_with_discussion',
        parentWorkOrder: parentWo,
        childWorkOrders: childOrders,
        discussionId,
        humanDecisionChoices: choices
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // 3. Capability Matching & Distributed Optimistic Lock Autonomous Claim
  app.get('/api/orchestration/work-orders/:id/match', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '工单 ID');
    const woRes = await pool.query(`SELECT id, code, title, raw_request, required_tags_json FROM work_orders WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!woRes.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    const wo = woRes.rows[0];
    const candidates = await rankCandidateEmployees(pool, {
      companyId: actor.companyId,
      title: String(wo.title),
      summary: String(wo.raw_request || ''),
      requiredTags: Array.isArray(wo.required_tags_json) ? (wo.required_tags_json as string[]) : []
    });
    return { workOrderId: id, code: wo.code, candidates };
  });

  app.post('/api/orchestration/work-orders/:id/claim', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '工单 ID');
    const body = z.object({
      employeeId: z.string().uuid().optional(),
      expectedVersion: z.number().int().positive().optional()
    }).parse(req.body ?? {});

    const claimantId = body.employeeId || actor.employeeId;
    if (!claimantId) return reply.code(400).send({ error: 'employee_required', message: '必须指定认领员工' });
    const empCheck = await pool.query(
      `SELECT id, code, name, title FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE LIMIT 1`,
      [claimantId, actor.companyId]
    );
    if (!empCheck.rowCount) return reply.code(404).send({ error: 'employee_not_found' });

    // Check blocking upstream dependencies BEFORE allowing claim to enter in_progress!
    const blockers = await pool.query(
      `SELECT u.id, u.code, u.title, u.status
       FROM work_order_dependencies d
       JOIN work_orders u ON u.id = d.depends_on_work_order_id
       WHERE d.company_id = $1 AND d.work_order_id = $2 AND d.dependency_type = 'blocks' AND u.status <> 'delivered'`,
      [actor.companyId, id]
    );
    if (blockers.rowCount) {
      return reply.code(409).send({
        error: 'blocked_by_dependencies',
        message: `存在 ${blockers.rowCount} 个未交付的前置阻塞工单（${blockers.rows.map((b) => b.code).join('、')}），暂不可认领开工`,
        blockers: blockers.rows
      });
    }

    // Atomic distributed optimistic lock claim: ONLY ONE concurrent claimant can win!
    const revRes = await pool.query(
      `SELECT id FROM employees WHERE company_id = $1 AND active = TRUE AND id <> $2
       ORDER BY CASE role_type WHEN 'reviewer' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END, code ASC LIMIT 1`,
      [actor.companyId, claimantId]
    );
    const params: unknown[] = [id, actor.companyId, claimantId, revRes.rows[0]?.id ?? null];
    let versionGuard = '';
    if (body.expectedVersion !== undefined) {
      params.push(body.expectedVersion);
      versionGuard = ` AND version = $5`;
    }

    const claimed = await pool.query(
      `UPDATE work_orders
       SET assignee_id = $3,
           reviewer_id = COALESCE(reviewer_id, $4),
           status = 'in_progress',
           claimed_at = NOW(),
           started_at = COALESCE(started_at, NOW()),
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1
         AND company_id = $2
         AND assignee_id IS NULL
         AND status IN ('intake', 'dispatched')
         ${versionGuard}
       RETURNING *`,
      params
    );

    if (!claimed.rowCount) {
      return reply.code(409).send({
        error: 'already_claimed',
        message: '该工单已被其他数字员工抢先认领或状态已变更（分布式乐观锁防重入）'
      });
    }

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'work.order_claimed',
      actorId: claimantId,
      entityType: 'work_order',
      entityId: id,
      payload: { code: claimed.rows[0].code, claimantCode: empCheck.rows[0].code, newVersion: claimed.rows[0].version }
    });
    return { workOrder: claimed.rows[0], claimant: empCheck.rows[0] };
  });

  // 4. Blocking Dependencies with DFS Cycle Detection
  app.get('/api/orchestration/work-orders/:id/dependencies', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '工单 ID');
    const [upstream, downstream] = await Promise.all([
      pool.query(
        `SELECT d.*, u.code, u.title, u.status FROM work_order_dependencies d
         JOIN work_orders u ON u.id = d.depends_on_work_order_id
         WHERE d.company_id = $1 AND d.work_order_id = $2`,
        [actor.companyId, id]
      ),
      pool.query(
        `SELECT d.*, w.code, w.title, w.status FROM work_order_dependencies d
         JOIN work_orders w ON w.id = d.work_order_id
         WHERE d.company_id = $1 AND d.depends_on_work_order_id = $2`,
        [actor.companyId, id]
      )
    ]);
    return { upstream: upstream.rows, downstream: downstream.rows };
  });

  app.post('/api/orchestration/work-orders/:id/dependencies', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '工单 ID');
    const body = z.object({
      dependsOnWorkOrderId: z.string().uuid(),
      dependencyType: z.enum(['blocks', 'informs']).optional().default('blocks')
    }).parse(req.body);

    if (id === body.dependsOnWorkOrderId) {
      return reply.code(400).send({ error: 'self_dependency', message: '工单不能依赖自身' });
    }
    const check = await pool.query(
      `SELECT id FROM work_orders WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [actor.companyId, [id, body.dependsOnWorkOrderId]]
    );
    if ((check.rowCount ?? 0) < 2) {
      return reply.code(404).send({ error: 'work_order_not_found', message: '前后置工单必须同属当前公司' });
    }
    const hasCycle = await detectDependencyCycle(pool, actor.companyId, id, body.dependsOnWorkOrderId);
    if (hasCycle) {
      return reply.code(400).send({ error: 'circular_dependency', message: '检测到循环依赖环，已拒绝建立依赖' });
    }

    const created = await pool.query(
      `INSERT INTO work_order_dependencies (company_id, work_order_id, depends_on_work_order_id, dependency_type)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (work_order_id, depends_on_work_order_id) DO UPDATE SET dependency_type = EXCLUDED.dependency_type
       RETURNING *`,
      [actor.companyId, id, body.dependsOnWorkOrderId, body.dependencyType]
    );
    return reply.code(201).send({ dependency: created.rows[0] });
  });

  // 5. Hold / Resume / Cancel with mandatory reason
  app.post('/api/orchestration/work-orders/:id/hold', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '工单 ID');
    const body = z.object({ reason: z.string().min(2).max(500) }).parse(req.body);
    const upd = await pool.query(
      `UPDATE work_orders
       SET status = 'on_hold', hold_reason = $3, version = version + 1, updated_at = NOW()
       WHERE id = $1 AND company_id = $2 AND status NOT IN ('delivered', 'cancelled')
       RETURNING *`,
      [id, actor.companyId, body.reason.trim()]
    );
    if (!upd.rowCount) return reply.code(400).send({ error: 'cannot_hold', message: '工单不存在或已处于终态' });
    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'work_order.held',
      actorId: actor.employeeId,
      entityType: 'work_order',
      entityId: id,
      payload: { code: upd.rows[0].code, reason: body.reason.trim() }
    });
    return { workOrder: upd.rows[0] };
  });

  app.post('/api/orchestration/work-orders/:id/resume', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '工单 ID');
    const upd = await pool.query(
      `UPDATE work_orders
       SET status = CASE WHEN assignee_id IS NOT NULL THEN 'in_progress' ELSE 'intake' END,
           hold_reason = '',
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1 AND company_id = $2 AND status = 'on_hold'
       RETURNING *`,
      [id, actor.companyId]
    );
    if (!upd.rowCount) return reply.code(400).send({ error: 'not_on_hold', message: '只有处于暂缓状态的工单可以恢复' });
    return { workOrder: upd.rows[0] };
  });

  app.post('/api/orchestration/work-orders/:id/cancel', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuid((req.params as { id: string }).id, '工单 ID');
    const body = z.object({ cancelReason: z.string().min(3).max(500) }).parse(req.body);
    const upd = await pool.query(
      `UPDATE work_orders
       SET status = 'cancelled', cancel_reason = $3, version = version + 1, updated_at = NOW()
       WHERE id = $1 AND company_id = $2 AND status NOT IN ('delivered', 'cancelled')
       RETURNING *`,
      [id, actor.companyId, body.cancelReason.trim()]
    );
    if (!upd.rowCount) return reply.code(400).send({ error: 'cannot_cancel', message: '已交付或已取消的终态工单不可重复取消' });
    await pool.query(`UPDATE resource_locks SET status = 'released', released_at = NOW() WHERE work_order_id = $1 AND company_id = $2 AND status = 'active'`, [id, actor.companyId]);
    await pool.query(`UPDATE compute_allocations SET status = 'reclaimed', reclaimed_at = NOW() WHERE work_order_id = $1 AND company_id = $2 AND status = 'allocated'`, [id, actor.companyId]);
    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'work_order.cancelled',
      actorId: actor.employeeId,
      entityType: 'work_order',
      entityId: id,
      payload: { code: upd.rows[0].code, cancelReason: body.cancelReason.trim() }
    });
    return { workOrder: upd.rows[0] };
  });

  // 6. Versioned Approval-Gated Acceptance Criteria Revisions
  app.get('/api/orchestration/work-orders/:id/criteria-revisions', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '工单 ID');
    const res = await pool.query(
      `SELECT r.*, p.name AS proposed_by_name, d.name AS decided_by_name
       FROM acceptance_criteria_revisions r
       LEFT JOIN employees p ON p.id = r.proposed_by
       LEFT JOIN employees d ON d.id = r.decided_by
       WHERE r.company_id = $1 AND r.work_order_id = $2
       ORDER BY r.version_no DESC`,
      [actor.companyId, id]
    );
    return { revisions: res.rows };
  });

  app.post('/api/orchestration/work-orders/:id/criteria-revisions', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '工单 ID');
    const body = z.object({
      proposedCriteria: z.array(z.string().min(2).max(300)).min(1),
      reason: z.string().min(3).max(500)
    }).parse(req.body);

    const woRes = await pool.query(`SELECT * FROM work_orders WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!woRes.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    const wo = woRes.rows[0];
    if (wo.status === 'delivered' || wo.status === 'cancelled') {
      return reply.code(400).send({ error: 'terminal_state_locked', message: '终态工单禁止变更验收标准' });
    }

    const nextVer = Number(wo.acceptance_version || 1) + 1;
    const apprRes = await pool.query(
      `INSERT INTO approval_requests (company_id, action_type, work_order_id, requester_id, summary, payload_json, status, pushed_channels)
       VALUES ($1, 'criteria_revision', $2, $3, $4, $5::jsonb, 'pending', '["web_inbox","feishu_card"]'::jsonb)
       RETURNING id`,
      [actor.companyId, id, actor.employeeId, `修订工单 ${wo.code} 验收标准至 v${nextVer}：${body.reason.trim()}`, JSON.stringify({ workOrderId: id, nextVersion: nextVer, proposedCriteria: body.proposedCriteria })]
    );
    const revRes = await pool.query(
      `INSERT INTO acceptance_criteria_revisions (company_id, work_order_id, version_no, previous_criteria_json, proposed_criteria_json, reason, proposed_by, approval_request_id)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8)
       RETURNING *`,
      [actor.companyId, id, nextVer, JSON.stringify(wo.acceptance_criteria || []), JSON.stringify(body.proposedCriteria), body.reason.trim(), actor.employeeId, apprRes.rows[0].id]
    );
    return reply.code(201).send({ revision: revRes.rows[0], approvalRequestId: apprRes.rows[0].id });
  });

  app.post('/api/orchestration/criteria-revisions/:revId/decide', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager'], reply)) return;
    const revId = assertUuid((req.params as { revId: string }).revId, '修订 ID');
    const body = z.object({
      decision: z.enum(['approved', 'rejected']),
      note: z.string().max(400).optional().default('')
    }).parse(req.body);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const rRes = await client.query(
        `SELECT * FROM acceptance_criteria_revisions WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [revId, actor.companyId]
      );
      if (!rRes.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'revision_not_found' });
      }
      const rev = rRes.rows[0];
      if (rev.status !== 'pending_approval') {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'already_decided' });
      }

      const updRev = await client.query(
        `UPDATE acceptance_criteria_revisions SET status = $2, decided_by = $3, decision_note = $4, decided_at = NOW() WHERE id = $1 RETURNING *`,
        [revId, body.decision, actor.employeeId, body.note.trim()]
      );
      if (rev.approval_request_id) {
        await client.query(
          `UPDATE approval_requests SET status = $2, decided_by = $3, decision_note = $4, decided_at = NOW() WHERE id = $1`,
          [rev.approval_request_id, body.decision, actor.employeeId, body.note.trim()]
        );
      }

      let updatedWorkOrder = null;
      if (body.decision === 'approved') {
        const woUpd = await client.query(
          `UPDATE work_orders
           SET acceptance_criteria = $2::jsonb, acceptance_version = $3, version = version + 1, updated_at = NOW()
           WHERE id = $1 AND company_id = $4 RETURNING *`,
          [rev.work_order_id, JSON.stringify(rev.proposed_criteria_json), rev.version_no, actor.companyId]
        );
        updatedWorkOrder = woUpd.rows[0];
      }

      await appendServiceLedgerEvent(client, {
        companyId: actor.companyId,
        eventType: body.decision === 'approved' ? 'work_order.criteria_revised' : 'work_order.criteria_revision_rejected',
        actorId: actor.employeeId,
        entityType: 'work_order',
        entityId: String(rev.work_order_id),
        payload: { revisionId: revId, versionNo: rev.version_no, decision: body.decision }
      });
      await client.query('COMMIT');
      return { revision: updRev.rows[0], workOrder: updatedWorkOrder };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // 7. Peer-to-Peer Cross-Role Collaboration (without human relay)
  app.get('/api/orchestration/collab-requests', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const res = await pool.query(
      `SELECT cr.*, req_e.name AS requester_name, req_e.title AS requester_title,
              tgt_e.name AS target_name, tgt_e.title AS target_title,
              cw.code AS child_work_order_code, cw.status AS child_work_order_status
       FROM collab_requests cr
       JOIN employees req_e ON req_e.id = cr.requester_employee_id
       JOIN employees tgt_e ON tgt_e.id = cr.target_employee_id
       LEFT JOIN work_orders cw ON cw.id = cr.child_work_order_id
       WHERE cr.company_id = $1
       ORDER BY cr.created_at DESC LIMIT 50`,
      [actor.companyId]
    );
    return { collabRequests: res.rows };
  });

  app.post('/api/orchestration/collab-requests', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      requesterEmployeeId: z.string().uuid().optional(),
      targetEmployeeId: z.string().uuid(),
      parentWorkOrderId: z.string().uuid().nullable().optional(),
      title: z.string().min(2).max(160),
      detail: z.string().min(2).max(2000)
    }).parse(req.body);

    const reqEmpId = body.requesterEmployeeId || actor.employeeId;
    if (!reqEmpId || reqEmpId === body.targetEmployeeId) {
      return reply.code(400).send({ error: 'invalid_collab_pair', message: '协作发起人与目标同事不能为同一人' });
    }
    const emps = await pool.query(
      `SELECT id, name, title FROM employees WHERE company_id = $1 AND active = TRUE AND id = ANY($2::uuid[])`,
      [actor.companyId, [reqEmpId, body.targetEmployeeId]]
    );
    if ((emps.rowCount ?? 0) < 2) return reply.code(404).send({ error: 'employee_not_found' });
    if (body.parentWorkOrderId) {
      const pwc = await pool.query(`SELECT id FROM work_orders WHERE id = $1 AND company_id = $2`, [body.parentWorkOrderId, actor.companyId]);
      if (!pwc.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const code = await allocateWorkOrderCode(client, actor.companyId);
      const childWo = await client.query(
        `INSERT INTO work_orders (
           company_id, code, title, raw_request, deliverable_spec, due_at, acceptance_criteria,
           acceptance_locked, status, source_type, parent_work_order_id, dispatcher_id, assignee_id, reviewer_id, idempotency_key
         ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,TRUE,'dispatched','ad_hoc',$8,$9,$10,$9,$11)
         RETURNING *`,
        [
          actor.companyId,
          code,
          `[协作] ${body.title.trim()}`,
          body.detail.trim(),
          body.title.trim(),
          new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
          JSON.stringify(['按协作说明交付结果并回传发起同事']),
          body.parentWorkOrderId ?? null,
          reqEmpId,
          body.targetEmployeeId,
          `collab_${crypto.randomBytes(6).toString('hex')}`
        ]
      );
      const cr = await client.query(
        `INSERT INTO collab_requests (company_id, parent_work_order_id, child_work_order_id, requester_employee_id, target_employee_id, title, detail)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [actor.companyId, body.parentWorkOrderId ?? null, childWo.rows[0].id, reqEmpId, body.targetEmployeeId, body.title.trim(), body.detail.trim()]
      );
      const reqEmp = emps.rows.find((e) => e.id === reqEmpId);
      await createServiceInboxItem(client, {
        companyId: actor.companyId,
        recipientEmployeeId: body.targetEmployeeId,
        category: 'assigned',
        entityType: 'collab_request',
        entityId: cr.rows[0].id,
        title: `跨岗位协作单：${body.title.trim()}`,
        summary: `${reqEmp?.name || '同事'} 发起点对点协作（子工单 ${code}）`,
        priority: 'normal'
      });
      await appendServiceLedgerEvent(client, {
        companyId: actor.companyId,
        eventType: 'collab.peer_request_created',
        actorId: reqEmpId,
        entityType: 'collab_request',
        entityId: cr.rows[0].id,
        payload: { childWorkOrderCode: code, targetEmployeeId: body.targetEmployeeId }
      });
      await client.query('COMMIT');
      return reply.code(201).send({ collabRequest: cr.rows[0], childWorkOrder: childWo.rows[0] });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  app.post('/api/orchestration/collab-requests/:id/complete', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '协作单 ID');
    const body = z.object({ responseSummary: z.string().min(2).max(2000) }).parse(req.body);
    const upd = await pool.query(
      `UPDATE collab_requests SET status = 'completed', response_summary = $3, completed_at = NOW()
       WHERE id = $1 AND company_id = $2 RETURNING *`,
      [id, actor.companyId, body.responseSummary.trim()]
    );
    if (!upd.rowCount) return reply.code(404).send({ error: 'collab_request_not_found' });
    const cr = upd.rows[0];
    if (cr.child_work_order_id) {
      await pool.query(
        `UPDATE work_orders SET status = 'delivered', result_summary = $2, completed_at = NOW(), updated_at = NOW() WHERE id = $1 AND company_id = $3`,
        [cr.child_work_order_id, body.responseSummary.trim(), actor.companyId]
      );
    }
    await createServiceInboxItem(pool, {
      companyId: actor.companyId,
      recipientEmployeeId: String(cr.requester_employee_id),
      category: 'review',
      entityType: 'collab_request',
      entityId: id,
      title: `同事协作已完成：${cr.title}`,
      summary: body.responseSummary.trim().slice(0, 160),
      priority: 'normal'
    });
    return { collabRequest: cr };
  });

  // 8. Parent Goal Watchdog (periodic inspection + autonomous closing package)
  app.get('/api/orchestration/goals', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const res = await pool.query(
      `SELECT g.*, p.code AS project_code, p.name AS project_name, e.name AS owner_name
       FROM goal_watchdogs g
       LEFT JOIN projects p ON p.id = g.project_id
       LEFT JOIN employees e ON e.id = g.owner_employee_id
       WHERE g.company_id = $1
       ORDER BY g.created_at DESC`,
      [actor.companyId]
    );
    return { goals: res.rows };
  });

  app.post('/api/orchestration/goals', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      projectId: z.string().uuid(),
      title: z.string().min(2).max(160),
      ownerEmployeeId: z.string().uuid().optional(),
      kpiCriteria: z.array(z.string().min(2).max(200)).min(1)
    }).parse(req.body);

    const pc = await pool.query(`SELECT id FROM projects WHERE id = $1 AND company_id = $2`, [body.projectId, actor.companyId]);
    if (!pc.rowCount) return reply.code(404).send({ error: 'project_not_found' });
    if (body.ownerEmployeeId) {
      const oc = await pool.query(`SELECT id FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE`, [body.ownerEmployeeId, actor.companyId]);
      if (!oc.rowCount) return reply.code(404).send({ error: 'employee_not_found' });
    }

    const created = await pool.query(
      `INSERT INTO goal_watchdogs (company_id, project_id, title, owner_employee_id, kpi_criteria_json)
       VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING *`,
      [actor.companyId, body.projectId, body.title.trim(), body.ownerEmployeeId ?? actor.employeeId, JSON.stringify(body.kpiCriteria)]
    );
    return reply.code(201).send({ goal: created.rows[0] });
  });

  app.post('/api/orchestration/goals/:id/inspect', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '目标 ID');
    const gRes = await pool.query(`SELECT * FROM goal_watchdogs WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!gRes.rowCount) return reply.code(404).send({ error: 'goal_not_found' });
    const goal = gRes.rows[0];

    const [ordersRes, delivRes, artRes] = await Promise.all([
      pool.query(
        `SELECT id, code, title, status, due_at, reject_count FROM work_orders
         WHERE company_id = $1 AND project_id = $2 AND status <> 'cancelled'`,
        [actor.companyId, goal.project_id]
      ),
      pool.query(
        `SELECT id, title, version, reviewed FROM deliverables WHERE company_id = $1 AND project_id = $2`,
        [actor.companyId, goal.project_id]
      ),
      pool.query(
        `SELECT id, title, layer, review_status FROM artifacts WHERE company_id = $1 AND project_id = $2`,
        [actor.companyId, goal.project_id]
      )
    ]);

    const orders = ordersRes.rows;
    const totalOrders = orders.length;
    const deliveredOrders = orders.filter((o) => o.status === 'delivered');
    const blockedOrders = orders.filter((o) => ['escalated', 'waiting_approval', 'rejected', 'on_hold'].includes(String(o.status)));
    const overdueOrders = orders.filter((o) => o.status !== 'delivered' && o.due_at && new Date(o.due_at).getTime() < Date.now());

    const allDelivered = totalOrders > 0 && deliveredOrders.length === totalOrders;
    const nextStatus = allDelivered ? 'ready_to_close' : blockedOrders.length > 0 || overdueOrders.length > 0 ? 'blocked' : 'watching';
    const closingSummary = allDelivered
      ? `父目标「${goal.title}」下全部 ${totalOrders} 项子工单已交付，汇集 ${delivRes.rows.length} 份交付物与 ${artRes.rows.length} 份对象资产，满足提请结项验收条件。`
      : `当前进度 ${deliveredOrders.length}/${totalOrders}，阻塞项 ${blockedOrders.length}，超时项 ${overdueOrders.length}。`;

    const report = {
      inspectedAt: new Date().toISOString(),
      totalOrders,
      deliveredCount: deliveredOrders.length,
      blockedCodes: blockedOrders.map((o) => o.code),
      overdueCodes: overdueOrders.map((o) => o.code),
      deliverableCount: delivRes.rows.length,
      artifactCount: artRes.rows.length,
      readyToClose: allDelivered
    };

    const upd = await pool.query(
      `UPDATE goal_watchdogs
       SET status = $2, last_checked_at = NOW(), check_report_json = $3::jsonb, closing_summary = $4
       WHERE id = $1 RETURNING *`,
      [id, nextStatus, JSON.stringify(report), closingSummary]
    );

    if (allDelivered && goal.owner_employee_id) {
      await createServiceInboxItem(pool, {
        companyId: actor.companyId,
        recipientEmployeeId: String(goal.owner_employee_id),
        category: 'approval',
        entityType: 'goal_watchdog',
        entityId: id,
        title: `目标达标提请结项：${goal.title}`,
        summary: closingSummary,
        priority: 'high'
      });
    }

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: allDelivered ? 'goal.ready_to_close' : 'goal.watchdog_inspected',
      actorId: actor.employeeId,
      entityType: 'goal_watchdog',
      entityId: id,
      payload: report
    });

    return { goal: upd.rows[0], report };
  });
}
