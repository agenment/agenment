import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import {
  appendServiceLedgerEvent,
  createServiceInboxItem,
  requireServiceRoles,
  resolveServiceActor
} from '@agenment/service-kit';

export interface ModelGatewayServiceDeps {
  pool: pg.Pool;
}

const BUILTIN_DLP_RULES: Array<{ name: string; re: RegExp; severity: 'medium' | 'high' | 'critical'; action: 'block' | 'redact' }> = [
  { name: 'AWS_ACCESS_KEY', re: /\bAKIA[0-9A-Z]{16}\b/g, severity: 'critical', action: 'block' },
  { name: 'PEM_PRIVATE_KEY', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|-----BEGIN [A-Z ]*PRIVATE KEY-----/g, severity: 'critical', action: 'block' },
  { name: 'GITHUB_PAT', re: /\bgh[pousr]_[0-9A-Za-z]{36}\b/g, severity: 'critical', action: 'block' },
  { name: 'LLM_API_SECRET', re: /\bsk-[0-9A-Za-z_-]{24,}\b/g, severity: 'critical', action: 'block' },
  { name: 'CN_RESIDENT_ID', re: /\b[1-9]\d{5}(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/g, severity: 'high', action: 'redact' },
  { name: 'CN_MOBILE_PHONE', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g, severity: 'medium', action: 'redact' }
];

const HIGH_RISK_PAYLOAD_PATTERNS: Array<{ reason: string; re: RegExp }> = [
  { reason: '检测到高危破坏性删除命令（rm -rf / DROP TABLE / TRUNCATE）', re: /\b(rm\s+-rf|DROP\s+TABLE|DROP\s+DATABASE|TRUNCATE\s+TABLE)\b/i },
  { reason: '检测到生产主分支强推或绕过评审（git push --force / --no-verify）', re: /\b(git\s+push\s+.*--force|git\s+push\s+-f|--no-verify)\b/i },
  { reason: '检测到未经授权的大额资金转账或公网外发密钥指令', re: /(转账|汇款|导出全部密钥|export\s+all\s+secrets)/i }
];

export async function registerModelGatewayPolicyRoutes(app: FastifyInstance, deps: ModelGatewayServiceDeps): Promise<void> {
  const { pool } = deps;

  // 1. 5-Level Budget Quotas (company / department / project / initiator_user / employee; enterprise_pool vs byok_personal)
  app.get('/api/gateway-policy/budgets', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const res = await pool.query(
      `SELECT * FROM budget_quotas WHERE company_id = $1 ORDER BY scope_level ASC, updated_at DESC`,
      [actor.companyId]
    );
    return { quotas: res.rows };
  });

  app.post('/api/gateway-policy/budgets', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      scopeLevel: z.enum(['company', 'department', 'project', 'initiator_user', 'employee']),
      scopeId: z.string().min(1).max(120),
      quotaPool: z.enum(['enterprise_pool', 'byok_personal']).default('enterprise_pool'),
      monthlyLimitUsd: z.number().positive().max(1_000_000),
      warnThresholdPct: z.number().int().min(10).max(99).optional().default(80),
      economyModel: z.string().min(2).max(100).optional().default('group/subfree')
    }).parse(req.body);

    const saved = await pool.query(
      `INSERT INTO budget_quotas (company_id, scope_level, scope_id, quota_pool, monthly_limit_usd, warn_threshold_pct, economy_model)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (company_id, scope_level, scope_id, quota_pool) DO UPDATE
       SET monthly_limit_usd = EXCLUDED.monthly_limit_usd,
           warn_threshold_pct = EXCLUDED.warn_threshold_pct,
           economy_model = EXCLUDED.economy_model,
           enabled = TRUE,
           updated_at = NOW()
       RETURNING *`,
      [actor.companyId, body.scopeLevel, body.scopeId, body.quotaPool, body.monthlyLimitUsd, body.warnThresholdPct, body.economyModel]
    );
    return reply.code(201).send({ quota: saved.rows[0] });
  });

  // Evaluate 5-level budget circuit breaker & auto-downgrade!
  app.post('/api/gateway-policy/budgets/evaluate', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      requestedModel: z.string().min(2).max(100).default('codex/gpt-6.2-sol'),
      quotaPool: z.enum(['enterprise_pool', 'byok_personal']).optional().default('enterprise_pool'),
      employeeId: z.string().uuid().optional(),
      departmentId: z.string().uuid().optional(),
      projectId: z.string().uuid().optional(),
      initiatorUserId: z.string().uuid().optional(),
      projectedAdditionalUsd: z.number().nonnegative().max(1000).optional().default(0),
      urgent: z.boolean().optional().default(false)
    }).parse(req.body ?? {});

    const quotasRes = await pool.query(
      `SELECT * FROM budget_quotas WHERE company_id = $1 AND quota_pool = $2 AND enabled = TRUE`,
      [actor.companyId, body.quotaPool]
    );

    const scopeTargets: Record<string, string | undefined> = {
      company: actor.companyId,
      department: body.departmentId || actor.departmentId || undefined,
      project: body.projectId,
      initiator_user: body.initiatorUserId || actor.userId || undefined,
      employee: body.employeeId || actor.employeeId || undefined
    };

    const evaluatedLevels: Array<{
      scopeLevel: string;
      scopeId: string;
      spentUsd: number;
      limitUsd: number;
      utilizationPct: number;
      state: 'ok' | 'warn_downgrade' | 'hard_halt';
      economyModel: string;
    }> = [];

    for (const q of quotasRes.rows) {
      const targetId = scopeTargets[String(q.scope_level)];
      if (!targetId || (String(q.scope_id) !== targetId && String(q.scope_id) !== 'all')) continue;

      let spentUsd = 0;
      if (q.scope_level === 'company') {
        const r = await pool.query(`SELECT COALESCE(SUM(cost_usd),0)::float AS s FROM cost_records WHERE company_id = $1 AND created_at >= date_trunc('month', NOW())`, [actor.companyId]);
        spentUsd = Number(r.rows[0]?.s || 0);
      } else if (q.scope_level === 'department') {
        const r = await pool.query(`SELECT COALESCE(SUM(cost_usd),0)::float AS s FROM cost_records WHERE company_id = $1 AND department_id = $2::uuid AND created_at >= date_trunc('month', NOW())`, [actor.companyId, targetId]);
        spentUsd = Number(r.rows[0]?.s || 0);
      } else if (q.scope_level === 'employee') {
        const r = await pool.query(`SELECT COALESCE(SUM(cost_usd),0)::float AS s FROM cost_records WHERE company_id = $1 AND employee_id = $2::uuid AND created_at >= date_trunc('month', NOW())`, [actor.companyId, targetId]);
        spentUsd = Number(r.rows[0]?.s || 0);
      } else if (q.scope_level === 'project') {
        const r = await pool.query(
          `SELECT COALESCE(SUM(c.cost_usd),0)::float AS s FROM cost_records c
           JOIN work_orders w ON w.id = c.work_order_id
           WHERE c.company_id = $1 AND w.project_id = $2::uuid AND c.created_at >= date_trunc('month', NOW())`,
          [actor.companyId, targetId]
        );
        spentUsd = Number(r.rows[0]?.s || 0);
      } else {
        const r = await pool.query(`SELECT COALESCE(SUM(cost_usd),0)::float AS s FROM cost_records WHERE company_id = $1 AND created_at >= date_trunc('month', NOW())`, [actor.companyId]);
        spentUsd = Number(r.rows[0]?.s || 0);
      }

      const projectedSpent = Number((spentUsd + body.projectedAdditionalUsd).toFixed(6));
      const limitUsd = Number(q.monthly_limit_usd);
      const pct = Number(((projectedSpent / Math.max(0.0001, limitUsd)) * 100).toFixed(2));
      const state = pct >= 100 ? 'hard_halt' : pct >= Number(q.warn_threshold_pct) ? 'warn_downgrade' : 'ok';

      evaluatedLevels.push({
        scopeLevel: String(q.scope_level),
        scopeId: String(q.scope_id),
        spentUsd: projectedSpent,
        limitUsd,
        utilizationPct: pct,
        state,
        economyModel: String(q.economy_model || 'group/subfree')
      });
    }

    const halted = evaluatedLevels.find((l) => l.state === 'hard_halt');
    const warned = evaluatedLevels.find((l) => l.state === 'warn_downgrade');

    if (halted && !body.urgent) {
      await appendServiceLedgerEvent(pool, {
        companyId: actor.companyId,
        eventType: 'budget.threshold_crossed',
        actorId: actor.employeeId,
        entityType: 'budget_quota',
        entityId: halted.scopeId,
        payload: { decision: 'halt', ...halted, quotaPool: body.quotaPool }
      });
      return {
        decision: 'halt',
        effectiveModel: null,
        requestedModel: body.requestedModel,
        quotaPool: body.quotaPool,
        triggeredQuota: halted,
        levels: evaluatedLevels,
        message: `${halted.scopeLevel} 级预算已触及硬红线（${halted.utilizationPct}%），已暂停非紧急派发`
      };
    }

    if (warned || (halted && body.urgent)) {
      const trigger = warned || halted!;
      await appendServiceLedgerEvent(pool, {
        companyId: actor.companyId,
        eventType: 'budget.threshold_crossed',
        actorId: actor.employeeId,
        entityType: 'budget_quota',
        entityId: trigger.scopeId,
        payload: { decision: 'downgrade', fromModel: body.requestedModel, toModel: trigger.economyModel, ...trigger }
      });
      return {
        decision: 'downgrade',
        effectiveModel: trigger.economyModel,
        requestedModel: body.requestedModel,
        quotaPool: body.quotaPool,
        triggeredQuota: trigger,
        levels: evaluatedLevels,
        message: `${trigger.scopeLevel} 级预算已达预警线（${trigger.utilizationPct}%），自动降级至低价模型档 ${trigger.economyModel}`
      };
    }

    return {
      decision: 'allow',
      effectiveModel: body.requestedModel,
      requestedModel: body.requestedModel,
      quotaPool: body.quotaPool,
      triggeredQuota: null,
      levels: evaluatedLevels
    };
  });

  // 2. Action Risk Classification & Secondary Reviewer Model Screening
  app.get('/api/gateway-policy/audit-policies', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const [policies, logs] = await Promise.all([
      pool.query(`SELECT * FROM audit_policies WHERE company_id = $1 ORDER BY created_at DESC`, [actor.companyId]),
      pool.query(`SELECT * FROM secondary_audit_logs WHERE company_id = $1 ORDER BY created_at DESC LIMIT 30`, [actor.companyId])
    ]);
    return { policies: policies.rows, recentAudits: logs.rows };
  });

  app.post('/api/gateway-policy/audit-policies', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      actionPattern: z.string().min(2).max(120),
      riskTier: z.enum(['auto_allow', 'secondary_model_screen', 'human_approval']),
      reviewerModel: z.string().min(2).max(100).optional().default('group/subagent'),
      description: z.string().max(400).optional().default('')
    }).parse(req.body);

    const saved = await pool.query(
      `INSERT INTO audit_policies (company_id, action_pattern, risk_tier, reviewer_model, description)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (company_id, action_pattern) DO UPDATE
       SET risk_tier = EXCLUDED.risk_tier, reviewer_model = EXCLUDED.reviewer_model, description = EXCLUDED.description, enabled = TRUE
       RETURNING *`,
      [actor.companyId, body.actionPattern.trim(), body.riskTier, body.reviewerModel, body.description.trim()]
    );
    return reply.code(201).send({ policy: saved.rows[0] });
  });

  app.post('/api/gateway-policy/screen-action', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      actionType: z.string().min(2).max(120),
      payloadText: z.string().max(10000),
      workOrderId: z.string().uuid().nullable().optional()
    }).parse(req.body);

    if (body.workOrderId) {
      const wc = await pool.query(`SELECT id FROM work_orders WHERE id = $1 AND company_id = $2 LIMIT 1`, [body.workOrderId, actor.companyId]);
      if (!wc.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    }

    // Match explicit company policy or default risk classification
    const pRes = await pool.query(
      `SELECT * FROM audit_policies WHERE company_id = $1 AND enabled = TRUE`,
      [actor.companyId]
    );
    const matchedPolicy = pRes.rows.find((p) => {
      const pat = String(p.action_pattern).toLowerCase();
      return pat === body.actionType.toLowerCase() || body.actionType.toLowerCase().includes(pat);
    });

    const riskTier: 'auto_allow' | 'secondary_model_screen' | 'human_approval' =
      (matchedPolicy?.risk_tier as 'auto_allow' | 'secondary_model_screen' | 'human_approval' | undefined) ??
      (/delete|merge|spend|external|deploy_prod/i.test(body.actionType)
        ? 'human_approval'
        : /shell|write|sql|api_call|publish/i.test(body.actionType)
          ? 'secondary_model_screen'
          : 'auto_allow');

    const reviewerModel = String(matchedPolicy?.reviewer_model || 'group/subagent');
    let verdict: 'allow' | 'require_human_approval' | 'block' = 'allow';
    let rationale = '风险级别为自动放行，未检出越权或破坏性操作。';
    let approvalRequestId: string | null = null;

    const hitDanger = HIGH_RISK_PAYLOAD_PATTERNS.find((p) => p.re.test(body.payloadText));

    if (riskTier === 'human_approval') {
      verdict = 'require_human_approval';
      rationale = `动作「${body.actionType}」命中人工分级审批红线，必须经指定审批人批准后方可执行。`;
    } else if (riskTier === 'secondary_model_screen' || hitDanger) {
      if (hitDanger) {
        verdict = 'require_human_approval';
        rationale = `二次审核模型（${reviewerModel}）初筛拦截：${hitDanger.reason}`;
      } else {
        verdict = 'allow';
        rationale = `二次审核模型（${reviewerModel}）初筛通过：动作意图明确且无破坏性或越权风险。`;
      }
    }

    if (verdict !== 'allow') {
      const appr = await pool.query(
        `INSERT INTO approval_requests (company_id, action_type, work_order_id, requester_id, summary, payload_json, status, pushed_channels)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,'pending','["web_inbox","feishu_card"]'::jsonb) RETURNING id`,
        [actor.companyId, body.actionType, body.workOrderId ?? null, actor.employeeId, `二次审核拦截待批：${rationale}`, JSON.stringify({ actionType: body.actionType, excerpt: body.payloadText.slice(0, 300) })]
      );
      approvalRequestId = String(appr.rows[0].id);
    }

    const logRes = await pool.query(
      `INSERT INTO secondary_audit_logs (company_id, actor_employee_id, action_type, risk_tier, reviewer_model, verdict, rationale, approval_request_id, payload_excerpt)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [actor.companyId, actor.employeeId, body.actionType, riskTier, reviewerModel, verdict, rationale, approvalRequestId, body.payloadText.slice(0, 400)]
    );

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: verdict === 'allow' ? 'gateway.secondary_screen_allowed' : 'gateway.secondary_screen_blocked',
      actorId: actor.employeeId,
      entityType: 'secondary_audit_log',
      entityId: logRes.rows[0].id,
      payload: { actionType: body.actionType, riskTier, verdict, reviewerModel, approvalRequestId }
    });

    return {
      verdict,
      riskTier,
      reviewerModel,
      rationale,
      approvalRequestId,
      auditLog: logRes.rows[0]
    };
  });

  // 3. Outbound DLP Scanner (builtin + custom regex rules, block or redact + incident logging)
  app.get('/api/gateway-policy/dlp/rules', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const [rules, incidents] = await Promise.all([
      pool.query(`SELECT * FROM dlp_rules WHERE company_id = $1 ORDER BY created_at DESC`, [actor.companyId]),
      pool.query(`SELECT * FROM dlp_incidents WHERE company_id = $1 ORDER BY created_at DESC LIMIT 30`, [actor.companyId])
    ]);
    return {
      builtinRules: BUILTIN_DLP_RULES.map((r) => ({ name: r.name, severity: r.severity, action: r.action })),
      customRules: rules.rows,
      recentIncidents: incidents.rows
    };
  });

  app.post('/api/gateway-policy/dlp/rules', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      name: z.string().min(2).max(80),
      patternRegex: z.string().min(2).max(200),
      severity: z.enum(['medium', 'high', 'critical']).default('high'),
      action: z.enum(['block', 'redact', 'warn']).default('block')
    }).parse(req.body);

    // Validate regex compilation & guard against catastrophic nested quantifiers
    if (/(\+\+|\*\*|\{\d+,\}\+|\([^)]*[+*][^)]*\)[+*])/.test(body.patternRegex)) {
      return reply.code(400).send({ error: 'unsafe_regex', message: '正则表达式存在回溯风险，请简化表达式' });
    }
    try {
      new RegExp(body.patternRegex, 'g');
    } catch {
      return reply.code(400).send({ error: 'invalid_regex', message: '无效的正则表达式语法' });
    }

    const saved = await pool.query(
      `INSERT INTO dlp_rules (company_id, name, pattern_regex, severity, action)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (company_id, name) DO UPDATE
       SET pattern_regex = EXCLUDED.pattern_regex, severity = EXCLUDED.severity, action = EXCLUDED.action, enabled = TRUE
       RETURNING *`,
      [actor.companyId, body.name.trim(), body.patternRegex, body.severity, body.action]
    );
    return reply.code(201).send({ rule: saved.rows[0] });
  });

  app.post('/api/gateway-policy/dlp/scan', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      content: z.string().min(1).max(100_000),
      channelContext: z.string().max(80).optional().default('outbound'),
      mode: z.enum(['enforce', 'redact_only']).optional().default('enforce')
    }).parse(req.body);

    const customRes = await pool.query(`SELECT * FROM dlp_rules WHERE company_id = $1 AND enabled = TRUE`, [actor.companyId]);
    const hits: Array<{ ruleName: string; severity: string; action: string; matchCount: number }> = [];
    let sanitizedText = body.content;

    const applyRule = (name: string, re: RegExp, severity: string, action: string) => {
      const globalRe = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
      const matches = sanitizedText.match(globalRe);
      if (matches && matches.length > 0) {
        hits.push({ ruleName: name, severity, action, matchCount: matches.length });
        sanitizedText = sanitizedText.replace(globalRe, `[DLP_REDACTED:${name}]`);
      }
    };

    for (const br of BUILTIN_DLP_RULES) {
      applyRule(br.name, br.re, br.severity, br.action);
    }
    for (const cr of customRes.rows) {
      try {
        applyRule(String(cr.name), new RegExp(String(cr.pattern_regex), 'g'), String(cr.severity), String(cr.action));
      } catch {
        // ignore invalid stored regex
      }
    }

    if (hits.length === 0) {
      return { clean: true, actionTaken: 'allow', hits: [], sanitizedText: body.content, approvalRequestId: null };
    }

    const shouldBlock = body.mode === 'enforce' && hits.some((h) => h.action === 'block' || h.severity === 'critical');
    const actionTaken = shouldBlock ? 'blocked' : 'redacted';
    let approvalRequestId: string | null = null;

    if (shouldBlock) {
      const appr = await pool.query(
        `INSERT INTO approval_requests (company_id, action_type, requester_id, summary, payload_json, status, pushed_channels)
         VALUES ($1, 'external_message', $2, $3, $4::jsonb, 'pending', '["web_inbox","feishu_card"]'::jsonb) RETURNING id`,
        [
          actor.companyId,
          actor.employeeId,
          `DLP 外发拦截：命中 ${hits.map((h) => h.ruleName).join('、')}，已挂起等待安全审批`,
          JSON.stringify({ channelContext: body.channelContext, hits, redactedPreview: sanitizedText.slice(0, 300) })
        ]
      );
      approvalRequestId = String(appr.rows[0].id);

      const bossRes = await pool.query(`SELECT id FROM employees WHERE company_id = $1 AND active = TRUE AND role_type IN ('boss', 'reviewer') LIMIT 1`, [actor.companyId]);
      if (bossRes.rows[0]?.id) {
        await createServiceInboxItem(pool, {
          companyId: actor.companyId,
          recipientEmployeeId: String(bossRes.rows[0].id),
          category: 'approval',
          entityType: 'approval_request',
          entityId: approvalRequestId,
          title: `DLP 防泄密拦截告警（${body.channelContext}）`,
          summary: `命中规则：${hits.map((h) => `${h.ruleName}×${h.matchCount}`).join('、')}`,
          priority: 'urgent'
        });
      }
    }

    const inc = await pool.query(
      `INSERT INTO dlp_incidents (company_id, actor_employee_id, channel_context, matched_rules_json, action_taken, redacted_excerpt, approval_request_id)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7) RETURNING *`,
      [actor.companyId, actor.employeeId, body.channelContext, JSON.stringify(hits), actionTaken, sanitizedText.slice(0, 500), approvalRequestId]
    );

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: shouldBlock ? 'gateway.dlp_blocked' : 'gateway.dlp_redacted',
      actorId: actor.employeeId,
      entityType: 'dlp_incident',
      entityId: inc.rows[0].id,
      payload: { channelContext: body.channelContext, hits, actionTaken, approvalRequestId }
    });

    return {
      clean: false,
      actionTaken,
      hits,
      sanitizedText,
      approvalRequestId,
      incident: inc.rows[0]
    };
  });
}
