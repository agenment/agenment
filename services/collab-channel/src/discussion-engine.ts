import type pg from 'pg';

export interface ReadOnlyToolCall {
  tool: string;
  args: Record<string, unknown>;
  resultSummary: string;
  citations: string[];
}

export const DISCUSSION_STAGES = ['clarify', 'evidence', 'challenge', 'draft_consensus', 'finalized'] as const;
export type DiscussionStage = (typeof DISCUSSION_STAGES)[number] | 'escalated_human';

function trigrams(text: string): Set<string> {
  const clean = text.replace(/\s+/g, '').toLowerCase();
  const out = new Set<string>();
  if (clean.length < 3) {
    if (clean) out.add(clean);
    return out;
  }
  for (let i = 0; i <= clean.length - 3; i++) {
    out.add(clean.slice(i, i + 3));
  }
  return out;
}

/**
 * Computes 3-gram Jaccard similarity between two texts in [0, 1] to detect spinning/repetitive debate loops.
 */
export function computeRepetitionScore(prevText: string, nextText: string): number {
  const a = trigrams(prevText);
  const b = trigrams(nextText);
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const g of a) {
    if (b.has(g)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : Number((inter / union).toFixed(4));
}

/**
 * Executes real read-only evidence-gathering tools on behalf of an independent digital employee speaker.
 * Enforces strict company_id isolation on every query.
 */
export async function runReadOnlyEvidenceTools(
  pool: pg.Pool,
  opts: {
    companyId: string;
    employeeId: string;
    departmentCode: string;
    roleTitle: string;
    workOrderId?: string | null;
    projectId?: string | null;
  }
): Promise<ReadOnlyToolCall[]> {
  const calls: ReadOnlyToolCall[] = [];

  // 1. Read relevant work orders & blockers
  const woRes = await pool.query(
    `SELECT code, title, status, reject_count
     FROM work_orders
     WHERE company_id = $1
       AND ($2::uuid IS NULL OR id = $2::uuid OR project_id = $3::uuid)
     ORDER BY updated_at DESC LIMIT 5`,
    [opts.companyId, opts.workOrderId ?? null, opts.projectId ?? null]
  );
  calls.push({
    tool: 'read_work_orders',
    args: { workOrderId: opts.workOrderId ?? null, projectId: opts.projectId ?? null },
    resultSummary:
      woRes.rows.length > 0
        ? `查得 ${woRes.rows.length} 条相关工单：${woRes.rows.map((w) => `${w.code}(${w.status})`).join('、')}`
        : '当前范围暂无历史工单记录',
    citations: woRes.rows.map((w) => `work_order:${w.code}`)
  });

  // 2. Role-specific read-only tool
  if (/研发|工程|架构|前端|后端|运维|测试|审计|安全/.test(opts.roleTitle) || ['tech', 'qa'].includes(opts.departmentCode)) {
    const wtRes = await pool.query(
      `SELECT ws.branch_name, ws.status, ws.conflict_summary, rb.repo_full_name
       FROM worktree_sessions ws
       JOIN repo_bindings rb ON rb.id = ws.repo_binding_id
       WHERE ws.company_id = $1 AND ws.status <> 'cleaned'
       ORDER BY ws.created_at DESC LIMIT 4`,
      [opts.companyId]
    ).catch(() => ({ rows: [] }));
    const grRes = await pool.query(
      `SELECT gate_profile, gate_key, status, exit_code FROM gate_runs WHERE company_id = $1 ORDER BY created_at DESC LIMIT 4`,
      [opts.companyId]
    ).catch(() => ({ rows: [] }));
    calls.push({
      tool: 'read_codebase_and_gates',
      args: { scope: 'active_worktrees_and_gates' },
      resultSummary: `活跃工作树 ${wtRes.rows.length} 个${wtRes.rows[0] ? `（如 ${wtRes.rows[0].repo_full_name}@${wtRes.rows[0].branch_name}:${wtRes.rows[0].status}）` : ''}；最近沙箱质量闸门记录 ${grRes.rows.length} 条`,
      citations: [
        ...wtRes.rows.map((w) => `worktree:${w.branch_name}`),
        ...grRes.rows.map((g) => `gate:${g.gate_profile}:${g.gate_key}=${g.status}`)
      ]
    });
  } else if (/财务|运营|数据|分析/.test(opts.roleTitle) || opts.departmentCode === 'operations') {
    const costRes = await pool.query(
      `SELECT count(*)::int AS calls, COALESCE(SUM(cost_usd), 0)::float AS total_usd
       FROM cost_records WHERE company_id = $1 AND created_at >= date_trunc('month', NOW())`,
      [opts.companyId]
    );
    calls.push({
      tool: 'read_cost_metrics',
      args: { period: 'current_month' },
      resultSummary: `本月累计模型调用 ${costRes.rows[0]?.calls || 0} 次，账本实花 $${Number(costRes.rows[0]?.total_usd || 0).toFixed(4)}`,
      citations: ['metrics:cost_records:month']
    });
  } else {
    const hbRes = await pool.query(
      `SELECT id, title, scope_tag FROM company_handbooks WHERE company_id = $1 AND active = TRUE ORDER BY updated_at DESC LIMIT 4`,
      [opts.companyId]
    );
    calls.push({
      tool: 'read_company_handbooks',
      args: { departmentCode: opts.departmentCode },
      resultSummary:
        hbRes.rows.length > 0
          ? `核查 ${hbRes.rows.length} 条公司手册规范：${hbRes.rows.map((h) => `《${h.title}》`).join('、')}`
          : '公司手册暂无历史冲突条款',
      citations: hbRes.rows.map((h) => `handbook:${h.id}`)
    });
  }

  // 3. Employee private memory lookup (isolated to THIS speaker only!)
  const memRes = await pool.query(
    `SELECT id, memory_type, summary FROM employee_memories WHERE company_id = $1 AND employee_id = $2 ORDER BY created_at DESC LIMIT 3`,
    [opts.companyId, opts.employeeId]
  );
  if (memRes.rows.length > 0) {
    calls.push({
      tool: 'read_private_memory',
      args: { employeeId: opts.employeeId },
      resultSummary: `召回个人私有经验 ${memRes.rows.length} 条（最近：${String(memRes.rows[0].summary).slice(0, 48)}）`,
      citations: memRes.rows.map((m) => `memory:${m.id}`)
    });
  }

  return calls;
}

export function buildGroundedTurnContent(opts: {
  stage: DiscussionStage;
  roundNo: number;
  topic: string;
  speakerName: string;
  speakerTitle: string;
  isHost: boolean;
  toolCalls: ReadOnlyToolCall[];
  humanConstraints: string[];
}): string {
  const evidenceBrief = opts.toolCalls.map((c) => c.resultSummary).join('；');
  const constraintNote =
    opts.humanConstraints.length > 0
      ? `已吸收真人最新约束（${opts.humanConstraints[opts.humanConstraints.length - 1]}）。`
      : '';

  switch (opts.stage) {
    case 'clarify':
      return opts.isHost
        ? `【第 ${opts.roundNo} 轮·议题澄清】围绕「${opts.topic}」，先对齐目标边界与验收口径。${constraintNote}实查基线：${evidenceBrief}。请各岗位带证据陈述影响面与前置依赖。`
        : `【第 ${opts.roundNo} 轮·澄清补充】${opts.speakerTitle} ${opts.speakerName} 核对现状：${evidenceBrief}。${constraintNote}建议先锁定接口与验收标准再拆单实施。`;
    case 'evidence':
      return `【第 ${opts.roundNo} 轮·举证发言】${opts.speakerTitle} ${opts.speakerName} 基于只读工具一手核查给出判断：${evidenceBrief}。${constraintNote}从本岗位视角，核心风险需通过沙箱质量闸门与异岗复核闭环。`;
    case 'challenge':
      return `【第 ${opts.roundNo} 轮·异议质询】${opts.speakerTitle} ${opts.speakerName} 针对上轮方案提出校验点：需明确跨岗位交接契约、回滚路径及测试实证边界（依据：${evidenceBrief}）。${constraintNote}`;
    case 'draft_consensus':
      return opts.isHost
        ? `【第 ${opts.roundNo} 轮·共识草案】汇总各方举证与质询意见，形成可执行共识：1) 按岗位拆分子工单并绑定前置依赖；2) 所有产出经沙箱质量闸门验证；3) 完成后由独立审查岗验收关闭。${constraintNote}`
        : `【第 ${opts.roundNo} 轮·共识确认】${opts.speakerTitle} ${opts.speakerName} 确认共识草案与本岗位约束一致，可立即认领对应子任务（依据：${evidenceBrief}）。${constraintNote}`;
    default:
      return `【第 ${opts.roundNo} 轮·定稿收口】${opts.speakerTitle} ${opts.speakerName} 确认议题「${opts.topic}」定稿归档，行动项可推送至待办池执行。`;
  }
}

export function nextDiscussionStage(current: DiscussionStage): DiscussionStage {
  const idx = DISCUSSION_STAGES.indexOf(current as (typeof DISCUSSION_STAGES)[number]);
  if (idx < 0 || idx >= DISCUSSION_STAGES.length - 1) return 'finalized';
  return DISCUSSION_STAGES[idx + 1];
}
