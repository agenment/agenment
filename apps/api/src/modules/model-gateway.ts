import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { resolveContext } from '../lib/auth.js';
import { auditedFetch } from '../lib/egress.js';
import { appendLedgerEvent } from '../lib/events.js';

export interface GatewayInvokeInput {
  companyId: string;
  employeeId: string;
  departmentId?: string | null;
  workOrderId?: string | null;
  workflowId?: string | null;
  prompt: string;
  modelProfile: string;
  fallbackModels: string[];
  simulatePrimaryFailure?: boolean;
}

export interface GatewayInvokeResult {
  modelRequested: string;
  modelActual: string;
  fallbackUsed: boolean;
  attempts: Array<{ model: string; status: 'ok' | 'failed'; reason?: string }>;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  latencyMs: number;
  outputText: string;
  mode: 'magpie-live' | 'openrouter-live' | 'local-deterministic';
}

const MODEL_PRICE_PER_1K: Record<string, { in: number; out: number }> = {
  'anthropic/claude-3.7-sonnet': { in: 0.003, out: 0.015 },
  'openai/gpt-4.1': { in: 0.002, out: 0.008 },
  'openai/gpt-4.1-mini': { in: 0.0004, out: 0.0016 },
  'openai/o3-mini': { in: 0.0011, out: 0.0044 },
  'google/gemini-2.5-pro': { in: 0.00125, out: 0.01 },
  'google/gemini-2.5-flash': { in: 0.00015, out: 0.0006 },
  'deepseek/deepseek-r1': { in: 0.00055, out: 0.00219 },
  'deepseek/deepseek-chat': { in: 0.00027, out: 0.0011 },
  'anthropic/claude-3.5-haiku': { in: 0.0008, out: 0.004 },
  'group/moa': { in: 0.0005, out: 0.002 },
  'group/subagent': { in: 0.0008, out: 0.003 },
  'group/subfree': { in: 0.0001, out: 0.0004 },
  'codex/gpt-6.3-astra': { in: 0.0025, out: 0.01 },
  'codex/gpt-6.2-sol': { in: 0.0015, out: 0.006 },
  'codex/gpt-6.1-terra': { in: 0.0012, out: 0.005 },
  'codex/gpt-6-luna': { in: 0.001, out: 0.004 },
  'minimax-cn/DeepSeek-Flash': { in: 0.0003, out: 0.0012 },
  'zhipu/glm-5.4': { in: 0.0006, out: 0.0024 }
};

function mapToMagpieModel(model: string): string {
  if (
    model.startsWith('group/') ||
    model.startsWith('codex/') ||
    model.startsWith('minimax-cn/') ||
    model.startsWith('zhipu/')
  ) {
    return model;
  }
  if (model.includes('r1') || model.includes('o3')) return 'group/subagent';
  if (model.includes('gpt-4.1') && !model.includes('mini')) return 'codex/gpt-6-luna';
  return 'group/moa';
}

export async function checkEmployeeBudget(companyId: string, employeeId: string): Promise<{
  allowed: boolean;
  spentUsd: number;
  budgetUsd: number;
}> {
  const emp = await pool.query(
    `SELECT monthly_budget_usd FROM employees WHERE id = $1 AND company_id = $2`,
    [employeeId, companyId]
  );
  if (!emp.rowCount) {
    return { allowed: false, spentUsd: 0, budgetUsd: 0 };
  }
  const budgetUsd = Number(emp.rows[0].monthly_budget_usd);
  const spent = await pool.query(
    `SELECT COALESCE(SUM(cost_usd), 0)::float AS total
     FROM cost_records
     WHERE company_id = $1 AND employee_id = $2
       AND created_at >= date_trunc('month', NOW())`,
    [companyId, employeeId]
  );
  const spentUsd = Number(spent.rows[0].total || 0);
  return { allowed: spentUsd < budgetUsd, spentUsd, budgetUsd };
}

export async function invokeModelGateway(input: GatewayInvokeInput): Promise<GatewayInvokeResult> {
  // Never invoke AI model gateway or charge AI cost for a human position!
  const empCheck = await pool.query(
    `SELECT is_human, model_profile FROM employees WHERE id = $1 AND company_id = $2`,
    [input.employeeId, input.companyId]
  );
  if (empCheck.rowCount && (empCheck.rows[0].is_human || empCheck.rows[0].model_profile === 'human/director' || input.modelProfile === 'human/director')) {
    throw Object.assign(new Error('真人岗位不触发 AI 模型网关调用与计费'), {
      statusCode: 400,
      code: 'human_employee_no_ai_gateway'
    });
  }

  const budget = await checkEmployeeBudget(input.companyId, input.employeeId);
  if (!budget.allowed) {
    await pool.query(
      `INSERT INTO escalations (company_id, employee_id, work_order_id, reason_type, severity, message, notified_channels)
       VALUES ($1, $2, $3, 'model_error', 'critical', $4, '["feishu_alert","web_realtime"]'::jsonb)`,
      [
        input.companyId,
        input.employeeId,
        input.workOrderId ?? null,
        `员工月度模型预算已超限（已花 $${budget.spentUsd.toFixed(4)} / 上限 $${budget.budgetUsd.toFixed(2)}），模型网关已自动停派并告警。`
      ]
    );
    await appendLedgerEvent({
      companyId: input.companyId,
      eventType: 'budget.exceeded_halted',
      actorId: input.employeeId,
      entityType: 'employee',
      entityId: input.employeeId,
      payload: budget
    });
    throw Object.assign(new Error(`预算超限已停派：已消费 $${budget.spentUsd.toFixed(4)}，月度上限 $${budget.budgetUsd.toFixed(2)}`), {
      statusCode: 402
    });
  }

  const chain = [input.modelProfile, ...input.fallbackModels.filter((m) => m !== input.modelProfile)];
  const attempts: GatewayInvokeResult['attempts'] = [];
  const magpieUrl = process.env.MAGPIE_GATEWAY_URL?.trim()?.replace(/\/$/, '');
  const openRouterKey = process.env.OPENROUTER_API_KEY?.trim();

  for (let i = 0; i < chain.length; i++) {
    const candidate = chain[i];
    const t0 = performance.now();

    if (i === 0 && input.simulatePrimaryFailure) {
      attempts.push({ model: candidate, status: 'failed', reason: 'primary_model_outage_or_quota_exhausted' });
      continue;
    }

    // 1. Prefer Local Magpie Model Gateway when configured
    if (magpieUrl) {
      const magpieModel = mapToMagpieModel(candidate);
      const res = await auditedFetch({
        companyId: input.companyId,
        url: `${magpieUrl}/chat/completions`,
        method: 'POST',
        purpose: `magpie_gateway:${magpieModel}`,
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.MAGPIE_GATEWAY_KEY ? { Authorization: `Bearer ${process.env.MAGPIE_GATEWAY_KEY}` } : {})
        },
        body: JSON.stringify({
          model: magpieModel,
          messages: [{ role: 'user', content: input.prompt }],
          max_tokens: 512
        }),
        timeoutMs: 25000
      });

      const latencyMs = Math.round(performance.now() - t0);
      if (res.allowed && res.statusCode && res.statusCode >= 200 && res.statusCode < 300 && res.bodyText) {
        const parsed = JSON.parse(res.bodyText) as {
          model?: string;
          choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const content =
          parsed.choices?.[0]?.message?.content?.trim() ||
          parsed.choices?.[0]?.message?.reasoning_content?.trim() ||
          'Magpie 模型网关调用完成';
        const promptTokens = parsed.usage?.prompt_tokens ?? Math.max(80, Math.ceil(input.prompt.length / 2));
        const completionTokens = parsed.usage?.completion_tokens ?? Math.max(40, Math.ceil(content.length / 2));
        const pricing = MODEL_PRICE_PER_1K[magpieModel] ?? { in: 0.0005, out: 0.002 };
        const costUsd = Number(((promptTokens / 1000) * pricing.in + (completionTokens / 1000) * pricing.out).toFixed(6));
        attempts.push({ model: magpieModel, status: 'ok' });
        return await recordAndReturn(input, 'magpie', {
          modelRequested: input.modelProfile,
          modelActual: parsed.model || magpieModel,
          fallbackUsed: i > 0,
          attempts,
          promptTokens,
          completionTokens,
          costUsd,
          latencyMs,
          outputText: content,
          mode: 'magpie-live'
        });
      }

      attempts.push({
        model: magpieModel,
        status: 'failed',
        reason: res.blockedReason || `Magpie HTTP ${res.statusCode ?? 0}`
      });
      continue;
    }

    // 2. OpenRouter Enterprise API when configured
    if (openRouterKey) {
      const res = await auditedFetch({
        companyId: input.companyId,
        url: 'https://openrouter.ai/api/v1/chat/completions',
        method: 'POST',
        purpose: `model_gateway:${candidate}`,
        headers: {
          Authorization: `Bearer ${openRouterKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://agenment.internal',
          'X-Title': 'Agenment Virtual Company OS'
        },
        body: JSON.stringify({
          model: candidate,
          messages: [{ role: 'user', content: input.prompt }],
          max_tokens: 512
        })
      });

      const latencyMs = Math.round(performance.now() - t0);
      if (res.allowed && res.statusCode && res.statusCode >= 200 && res.statusCode < 300 && res.bodyText) {
        const parsed = JSON.parse(res.bodyText) as {
          choices?: Array<{ message?: { content?: string } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const promptTokens = parsed.usage?.prompt_tokens ?? Math.max(120, Math.ceil(input.prompt.length / 2));
        const completionTokens = parsed.usage?.completion_tokens ?? 180;
        const pricing = MODEL_PRICE_PER_1K[candidate] ?? { in: 0.002, out: 0.008 };
        const costUsd = Number(((promptTokens / 1000) * pricing.in + (completionTokens / 1000) * pricing.out).toFixed(6));
        attempts.push({ model: candidate, status: 'ok' });
        return await recordAndReturn(input, 'openrouter', {
          modelRequested: input.modelProfile,
          modelActual: candidate,
          fallbackUsed: i > 0,
          attempts,
          promptTokens,
          completionTokens,
          costUsd,
          latencyMs,
          outputText: parsed.choices?.[0]?.message?.content ?? '模型调用完成',
          mode: 'openrouter-live'
        });
      }

      attempts.push({
        model: candidate,
        status: 'failed',
        reason: res.blockedReason || `HTTP ${res.statusCode ?? 0}`
      });
      continue;
    }

    // 3. Local deterministic offline fallback for unit tests / air-gapped dev
    const latencyMs = Math.max(12, Math.round(performance.now() - t0) + 18);
    const promptTokens = Math.max(160, Math.ceil(input.prompt.length * 1.3));
    const completionTokens = 240;
    const pricing = MODEL_PRICE_PER_1K[candidate] ?? { in: 0.0015, out: 0.006 };
    const costUsd = Number(((promptTokens / 1000) * pricing.in + (completionTokens / 1000) * pricing.out).toFixed(6));
    attempts.push({ model: candidate, status: 'ok' });
    return await recordAndReturn(input, 'openrouter', {
      modelRequested: input.modelProfile,
      modelActual: candidate,
      fallbackUsed: i > 0,
      attempts,
      promptTokens,
      completionTokens,
      costUsd,
      latencyMs,
      outputText: `[模型网关离线模式 · ${candidate}] 已完成响应并计入成本账。`,
      mode: 'local-deterministic'
    });
  }

  await pool.query(
    `INSERT INTO escalations (company_id, employee_id, work_order_id, reason_type, severity, message, notified_channels)
     VALUES ($1, $2, $3, 'model_error', 'critical', $4, '["feishu_alert","web_realtime"]'::jsonb)`,
    [input.companyId, input.employeeId, input.workOrderId ?? null, `模型主备回退链全部失败：${chain.join(' -> ')}`]
  );
  throw Object.assign(new Error(`模型回退链全部不可用：${chain.join(' -> ')}`), { statusCode: 503 });
}

async function recordAndReturn(
  input: GatewayInvokeInput,
  providerName: string,
  result: GatewayInvokeResult
): Promise<GatewayInvokeResult> {
  await pool.query(
    `INSERT INTO cost_records (
       company_id, employee_id, department_id, work_order_id, workflow_id,
       provider, model_requested, model_actual, fallback_used,
       prompt_tokens, completion_tokens, cost_usd, latency_ms
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      input.companyId,
      input.employeeId,
      input.departmentId ?? null,
      input.workOrderId ?? null,
      input.workflowId ?? null,
      providerName,
      result.modelRequested,
      result.modelActual,
      result.fallbackUsed,
      result.promptTokens,
      result.completionTokens,
      result.costUsd,
      result.latencyMs
    ]
  );

  if (input.workOrderId) {
    await pool.query(
      `UPDATE work_orders SET cost_usd = cost_usd + $2, updated_at = NOW() WHERE id = $1 AND company_id = $3`,
      [input.workOrderId, result.costUsd, input.companyId]
    );
  }

  if (result.fallbackUsed) {
    await appendLedgerEvent({
      companyId: input.companyId,
      eventType: 'model.fallback_switched',
      actorId: input.employeeId,
      entityType: input.workOrderId ? 'work_order' : 'employee',
      entityId: input.workOrderId ?? input.employeeId,
      payload: {
        provider: providerName,
        requested: result.modelRequested,
        actual: result.modelActual,
        attempts: result.attempts,
        costUsd: result.costUsd
      }
    });
  }
  return result;
}

export async function registerModelGatewayRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/model-gateway/invoke', async (req, reply) => {
    const actor = await resolveContext(req);
    const schema = z.object({
      employeeId: z.string().uuid().optional(),
      workOrderId: z.string().uuid().optional(),
      prompt: z.string().min(1),
      simulatePrimaryFailure: z.boolean().optional()
    });
    const body = schema.parse(req.body);
    const targetEmpId = body.employeeId || actor.employeeId;
    const empRes = await pool.query(
      `SELECT id, department_id, is_human, model_profile, fallback_models
       FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE`,
      [targetEmpId, actor.companyId]
    );
    if (!empRes.rowCount) {
      return reply.code(404).send({ error: 'employee_not_found' });
    }
    const emp = empRes.rows[0];
    if (emp.is_human || emp.model_profile === 'human/director') {
      return reply.code(400).send({
        error: 'human_employee_no_ai_gateway',
        message: '真人岗位不触发 AI 模型网关调用，请选择 AI 员工进行模型调用或回退测试'
      });
    }
    if (body.workOrderId) {
      const woCheck = await pool.query(
        `SELECT id FROM work_orders WHERE id = $1 AND company_id = $2 LIMIT 1`,
        [body.workOrderId, actor.companyId]
      );
      if (!woCheck.rowCount) {
        return reply.code(404).send({ error: 'work_order_not_found', message: '关联工单不属于当前公司或不存在' });
      }
    }
    const result = await invokeModelGateway({
      companyId: actor.companyId,
      employeeId: emp.id,
      departmentId: emp.department_id,
      workOrderId: body.workOrderId,
      prompt: body.prompt,
      modelProfile: emp.model_profile,
      fallbackModels: Array.isArray(emp.fallback_models) ? emp.fallback_models : [],
      simulatePrimaryFailure: body.simulatePrimaryFailure
    });
    return result;
  });

  // Live Magpie App Integration Catalog: Model Gateway + Local Skills + Unified MCP Hub (metadata only, zero secrets)
  app.get('/api/magpie/catalog', async () => {
    const magpieUrl = process.env.MAGPIE_GATEWAY_URL?.trim()?.replace(/\/$/, '') || null;
    const magpieMcpUrl = process.env.MAGPIE_MCP_URL?.trim() || null;
    const skillsDir = process.env.MAGPIE_SKILLS_DIR || path.join(process.env.HOME || '', '.config/magpie/library/skills');
    const mcpHubFile = process.env.MAGPIE_MCP_HUB_FILE || path.join(process.env.HOME || '', '.config/magpie/mcp-hub-servers.json');

    let models: Array<{ id: string; name?: string; ownedBy?: string }> = [];
    let gatewayOnline = false;
    if (magpieUrl) {
      try {
        const res = await fetch(`${magpieUrl}/models`, { signal: AbortSignal.timeout(4000) });
        if (res.ok) {
          gatewayOnline = true;
          const json = (await res.json()) as { data?: Array<{ id: string; name?: string; owned_by?: string }> };
          models = (json.data || []).map((m) => ({ id: m.id, name: m.name, ownedBy: m.owned_by }));
        }
      } catch {
        gatewayOnline = false;
      }
    }

    let skills: string[] = [];
    try {
      const entries = await fs.readdir(skillsDir, { withFileTypes: true });
      skills = entries.filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => e.name).sort();
    } catch {
      skills = [];
    }

    let mcpServers: Array<{ name: string; transport: string }> = [];
    try {
      const raw = JSON.parse(await fs.readFile(mcpHubFile, 'utf8')) as unknown;
      const list = Array.isArray(raw)
        ? raw
        : Object.entries((raw as Record<string, unknown>) || {}).map(([name, val]) => ({
            name,
            ...(typeof val === 'object' && val ? (val as Record<string, unknown>) : {})
          }));
      mcpServers = list.map((item) => {
        const rec = item as Record<string, unknown>;
        return {
          name: String(rec.name || rec.id || 'unknown'),
          transport: rec.url ? 'http' : String(rec.type || rec.transport || 'stdio')
        };
      });
    } catch {
      mcpServers = [];
    }

    return {
      gatewayConfigured: Boolean(magpieUrl),
      gatewayOnline,
      gatewayUrl: magpieUrl,
      mcpHubUrl: magpieMcpUrl,
      modelsCount: models.length,
      models,
      skillsCount: skills.length,
      skills,
      mcpServersCount: mcpServers.length,
      mcpServers
    };
  });
}
