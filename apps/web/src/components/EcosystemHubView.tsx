import React, { useEffect, useState } from 'react';
import {
  Brain,
  Cpu,
  Eye,
  Hand,
  Layers,
  Mic,
  Monitor,
  OctagonAlert,
  Search,
  ShieldAlert,
  Sparkles,
  Wrench
} from 'lucide-react';
import { apiFetch, type ApiContext } from '../lib/api';

interface MemoryNodeRow {
  id: string;
  layer: string;
  category: string;
  title: string;
  content: string;
  status: string;
  importance: number;
  semanticScore?: number;
}

interface SkillRow {
  id: string;
  slug: string;
  name: string;
  version: string;
  source_type: string;
  description: string;
}

interface DesktopRow {
  id: string;
  provider: string;
  desktop_type: string;
  vnc_url: string;
  current_url: string;
  control_owner: 'agent' | 'human';
  status: string;
  employee_name: string | null;
}

interface CompanionFeed {
  pendingApprovals: Array<{ id: string; action_type: string; summary: string; deepLink: string }>;
  pendingHandoffs: Array<{ id: string; title: string; reason_type: string; deepLink: string }>;
  recentCodeDiffs: Array<{ id: string; title: string; current_version: number; deepLink: string }>;
  activeSessions: Array<{ id: string; workspace_key: string; employee_name: string; status: string }>;
}

const LAYER_ZH: Record<string, string> = {
  company_handbook: '公司手册层',
  project_context: '项目上下文层',
  role_shared_skill: '岗位共享层',
  personal_private: '个人私有层'
};

export const EcosystemHubView: React.FC<{
  ctx: ApiContext;
  employees: Array<{ id: string; code: string; name: string; title: string; is_human?: boolean }>;
  onToast: (msg: string, isError?: boolean) => void;
}> = ({ ctx, employees, onToast }) => {
  const [subTab, setSubTab] = useState<'memory' | 'guardrails' | 'desktop'>('memory');

  // Graph memory & Demo-to-Skill state
  const [nodes, setNodes] = useState<MemoryNodeRow[]>([]);
  const [skills, setSkills] = useState<SkillRow[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<MemoryNodeRow[] | null>(null);
  const [nodeTitle, setNodeTitle] = useState('');
  const [nodeContent, setNodeContent] = useState('');
  const [nodeLayer, setNodeLayer] = useState<'company_handbook' | 'project_context' | 'role_shared_skill' | 'personal_private'>('project_context');
  const [demoName, setDemoName] = useState('');
  const [demoStepText, setDemoStepText] = useState('打开 CI 面板 -> 核对失败日志 -> 修复并重跑单测');

  // Guardrails: 5-level budget, secondary audit, DLP
  const [quotas, setQuotas] = useState<Array<{ id: string; scope_level: string; quota_pool: string; monthly_limit_usd: number; warn_threshold_pct: number; economy_model: string }>>([]);
  const [dlpInput, setDlpInput] = useState('客户手机号 13812345678，临时测试正常外发文案');
  const [dlpResult, setDlpResult] = useState<{ clean: boolean; actionTaken: string; sanitizedText: string; hits: Array<{ ruleName: string; severity: string }> } | null>(null);
  const [screenActionText, setScreenActionText] = useState('deploy_staging: 发布新镜像并执行冒烟检查');
  const [screenResult, setScreenResult] = useState<{ verdict: string; riskTier: string; reviewerModel: string; rationale: string } | null>(null);

  // Persistent desktops, 6 adapters & Companion multi-device
  const [desktops, setDesktops] = useState<DesktopRow[]>([]);
  const [adapters, setAdapters] = useState<Array<{ adapter: string; healthy: boolean; endpoint: string; mode: string; details?: string }>>([]);
  const [feed, setFeed] = useState<CompanionFeed | null>(null);
  const [voiceSessionId, setVoiceSessionId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const loadAll = async () => {
    const [mRes, sRes, qRes, dRes, rRes, fRes] = await Promise.all([
      apiFetch<{ nodes: MemoryNodeRow[] }>('/api/memory/graph', ctx),
      apiFetch<{ skills: SkillRow[] }>('/api/skills', ctx),
      apiFetch<{ quotas: typeof quotas }>('/api/gateway-policy/budgets', ctx),
      apiFetch<{ desktops: DesktopRow[] }>('/api/runtime/desktops', ctx),
      apiFetch<{ adapters: typeof adapters }>('/api/runtime/health', ctx),
      apiFetch<CompanionFeed>('/api/companion/feed', ctx)
    ]);
    setNodes(mRes.nodes);
    setSkills(sRes.skills);
    setQuotas(qRes.quotas);
    setDesktops(dRes.desktops);
    setAdapters(rRes.adapters);
    setFeed(fRes);
  };

  useEffect(() => {
    loadAll().catch(() => undefined);
  }, [ctx.companyId]);

  return (
    <div className="space-y-5">
      <div className="bg-white rounded-2xl border border-[#e6e3dc] p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
            <Layers className="w-4 h-4 text-zinc-700" /> 图谱记忆、模型风控护栏与多端生态中枢
          </h2>
          <p className="text-xs text-stone-500 mt-0.5">
            四层隔离图谱记忆与 Demo-to-Skill、五级预算降级与二次审核/DLP、持久化可接管虚拟桌面、六大 CLI/ACP 生态适配器及全双工语音伴侣。
          </p>
        </div>
        <div className="flex gap-1.5">
          {[
            { id: 'memory', label: `图谱记忆与技能 (${nodes.length})` },
            { id: 'guardrails', label: '五级预算、二审与 DLP' },
            { id: 'desktop', label: `虚拟桌面与多端伴侣 (${desktops.length})` }
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id as typeof subTab)}
              className={`px-3 py-1.5 rounded-xl text-xs cursor-pointer transition ${
                subTab === t.id ? 'bg-zinc-900 text-white font-medium' : 'bg-stone-100 text-stone-700 hover:bg-stone-200'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {subTab === 'memory' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-7 bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                <Brain className="w-4 h-4 text-zinc-700" /> 四层隔离图谱记忆与混合语义检索
              </div>
              <button
                type="button"
                disabled={busy === 'compact'}
                onClick={async () => {
                  setBusy('compact');
                  try {
                    const r = await apiFetch<{ archivedExpiredCount: number; compactedCount: number }>('/api/memory/graph/compact', ctx, { method: 'POST', body: {} });
                    onToast(`记忆治理完成：归档过期 ${r.archivedExpiredCount} 条，摘要压缩 ${r.compactedCount} 条`);
                    await loadAll();
                  } finally {
                    setBusy(null);
                  }
                }}
                className="px-2.5 py-1 rounded-lg border border-stone-300 bg-white text-[11px] cursor-pointer"
              >
                过期归档与压缩
              </button>
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!searchQuery.trim()) {
                  setSearchResults(null);
                  return;
                }
                const r = await apiFetch<{ results: MemoryNodeRow[] }>('/api/memory/graph/search', ctx, {
                  method: 'POST',
                  body: { query: searchQuery.trim() }
                });
                setSearchResults(r.results);
              }}
              className="flex gap-2"
            >
              <input value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder="混合语义检索图谱记忆…" className="flex-1 px-3 py-1.5 text-xs rounded-xl border border-stone-200" />
              <button type="submit" className="px-3 py-1.5 rounded-xl bg-zinc-900 text-white text-xs inline-flex items-center gap-1 cursor-pointer">
                <Search className="w-3.5 h-3.5" /> 检索
              </button>
            </form>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!nodeTitle.trim() || !nodeContent.trim()) return;
                setBusy('add-node');
                try {
                  await apiFetch('/api/memory/graph/nodes', ctx, {
                    method: 'POST',
                    body: { layer: nodeLayer, category: 'decision', title: nodeTitle.trim(), content: nodeContent.trim() }
                  });
                  setNodeTitle('');
                  setNodeContent('');
                  onToast('已写入图谱记忆节点');
                  await loadAll();
                } catch (err) {
                  onToast(err instanceof Error ? err.message : '写入失败', true);
                } finally {
                  setBusy(null);
                }
              }}
              className="grid grid-cols-1 sm:grid-cols-12 gap-2 p-3 rounded-xl bg-stone-50 border border-stone-200 text-xs"
            >
              <select value={nodeLayer} onChange={(e) => setNodeLayer(e.target.value as typeof nodeLayer)} className="sm:col-span-3 px-2 py-1.5 rounded-lg border border-stone-200 bg-white">
                <option value="personal_private">个人私有层</option>
                <option value="role_shared_skill">岗位共享层</option>
                <option value="project_context">项目上下文层</option>
                <option value="company_handbook">公司手册层</option>
              </select>
              <input value={nodeTitle} onChange={(e) => setNodeTitle(e.target.value)} placeholder="记忆标题" className="sm:col-span-3 px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white" />
              <input value={nodeContent} onChange={(e) => setNodeContent(e.target.value)} placeholder="事实 / 决策 / 踩坑内容" className="sm:col-span-4 px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white" />
              <button type="submit" disabled={busy === 'add-node'} className="sm:col-span-2 px-3 py-1.5 rounded-lg bg-zinc-900 text-white cursor-pointer">入图谱</button>
            </form>

            <div className="space-y-2 max-h-72 overflow-y-auto">
              {(searchResults ?? nodes).map((n) => (
                <div key={n.id} className="p-3 rounded-xl border border-stone-200 bg-stone-50/40 text-xs flex items-start justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="px-1.5 py-0.5 rounded bg-zinc-900 text-white text-[10px]">{LAYER_ZH[n.layer] || n.layer}</span>
                      <span className="font-semibold text-zinc-900">{n.title}</span>
                      {n.semanticScore !== undefined && <span className="text-[10px] font-mono text-emerald-700">sim={n.semanticScore}</span>}
                    </div>
                    <p className="text-stone-600">{n.content}</p>
                  </div>
                  {n.layer !== 'company_handbook' && n.status === 'active' && (
                    <button
                      type="button"
                      onClick={async () => {
                        await apiFetch(`/api/memory/graph/nodes/${n.id}/promote`, ctx, { method: 'POST', body: { targetLayer: 'company_handbook' } });
                        onToast('已晋升至公司手册层');
                        await loadAll();
                      }}
                      className="px-2 py-1 rounded-lg border border-stone-300 bg-white text-[10px] shrink-0 cursor-pointer"
                    >
                      晋升手册
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div className="lg:col-span-5 bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
            <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
              <Wrench className="w-4 h-4 text-zinc-700" /> 自建 Skill 与 Demo-to-Skill（教一遍存为技能）
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!demoName.trim()) return;
                setBusy('demo-skill');
                try {
                  const steps = demoStepText.split('->').map((s) => s.trim()).filter(Boolean).map((a) => ({ action: a }));
                  await apiFetch('/api/skills/from-demo', ctx, {
                    method: 'POST',
                    body: {
                      slug: `demo-${Date.now().toString(36)}`,
                      name: demoName.trim(),
                      steps: steps.length > 0 ? steps : [{ action: demoStepText }]
                    }
                  });
                  setDemoName('');
                  onToast('操作示范已固化为版本化 Skill 技能包');
                  await loadAll();
                } catch (err) {
                  onToast(err instanceof Error ? err.message : '固化失败', true);
                } finally {
                  setBusy(null);
                }
              }}
              className="p-3 rounded-xl bg-stone-50 border border-stone-200 space-y-2 text-xs"
            >
              <input value={demoName} onChange={(e) => setDemoName(e.target.value)} placeholder="新技能名称（如：发布前冒烟与回滚 SOP）" className="w-full px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white" />
              <textarea rows={2} value={demoStepText} onChange={(e) => setDemoStepText(e.target.value)} placeholder="用 -> 分隔操作步骤" className="w-full px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white resize-none" />
              <button type="submit" disabled={busy === 'demo-skill'} className="w-full py-1.5 rounded-lg bg-zinc-900 text-white font-medium inline-flex items-center justify-center gap-1 cursor-pointer">
                <Sparkles className="w-3.5 h-3.5" /> 教一遍存为版本化技能
              </button>
            </form>
            <div className="space-y-2 max-h-60 overflow-y-auto">
              {skills.map((s) => (
                <div key={s.id} className="p-2.5 rounded-xl border border-stone-200 bg-white text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-zinc-900">{s.name}</span>
                    <span className="px-1.5 py-0.5 rounded bg-stone-100 font-mono text-[10px]">v{s.version} · {s.source_type}</span>
                  </div>
                  <div className="text-[11px] text-stone-500 mt-0.5">{s.description}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {subTab === 'guardrails' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
            <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
              <ShieldAlert className="w-4 h-4 text-rose-600" /> 外发 DLP 敏感信息防泄密扫描
            </div>
            <textarea rows={3} value={dlpInput} onChange={(e) => setDlpInput(e.target.value)} className="w-full px-3 py-2 text-xs font-mono rounded-xl border border-stone-200" />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={async () => {
                  const r = await apiFetch<NonNullable<typeof dlpResult>>('/api/gateway-policy/dlp/scan', ctx, {
                    method: 'POST',
                    body: { content: dlpInput, mode: 'enforce' }
                  });
                  setDlpResult(r);
                  onToast(r.clean ? 'DLP 扫描通过，无敏感信息' : `DLP 命中 ${r.hits.length} 条规则（处置：${r.actionTaken}）`, !r.clean);
                }}
                className="px-3 py-1.5 rounded-xl bg-zinc-900 text-white text-xs cursor-pointer"
              >
                执行实时 DLP 扫描
              </button>
            </div>
            {dlpResult && (
              <div className={`p-3 rounded-xl border text-xs space-y-1 ${dlpResult.clean ? 'bg-emerald-50 border-emerald-200' : 'bg-rose-50 border-rose-200'}`}>
                <div className="font-semibold">结果：{dlpResult.clean ? '安全放行' : `${dlpResult.actionTaken}（命中 ${dlpResult.hits.map((h) => h.ruleName).join('、')}）`}</div>
                <div className="font-mono text-[11px] break-all">脱敏文本：{dlpResult.sanitizedText}</div>
              </div>
            )}
          </div>

          <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
            <div className="text-xs font-semibold text-zinc-900">二次审核模型初筛 & 五级预算配额（{quotas.length} 条）</div>
            <div className="flex gap-2">
              <input value={screenActionText} onChange={(e) => setScreenActionText(e.target.value)} className="flex-1 px-3 py-1.5 text-xs rounded-xl border border-stone-200" />
              <button
                type="button"
                onClick={async () => {
                  const r = await apiFetch<NonNullable<typeof screenResult>>('/api/gateway-policy/screen-action', ctx, {
                    method: 'POST',
                    body: { actionType: 'shell_exec', payloadText: screenActionText }
                  });
                  setScreenResult(r);
                  onToast(`二次审核结论：${r.verdict}`, r.verdict !== 'allow');
                }}
                className="px-3 py-1.5 rounded-xl bg-zinc-900 text-white text-xs cursor-pointer"
              >
                二次模型初筛
              </button>
            </div>
            {screenResult && (
              <div className="p-3 rounded-xl bg-stone-50 border border-stone-200 text-xs space-y-1">
                <div className="font-semibold">结论：{screenResult.verdict} · 复核模型：{screenResult.reviewerModel}</div>
                <div className="text-stone-600">{screenResult.rationale}</div>
              </div>
            )}
            <div className="space-y-1.5">
              {quotas.map((q) => (
                <div key={q.id} className="px-3 py-2 rounded-xl bg-stone-50 border border-stone-200 text-[11px] flex justify-between">
                  <span>{q.scope_level} · {q.quota_pool}</span>
                  <span className="font-mono">${Number(q.monthly_limit_usd).toFixed(2)}（预警 {q.warn_threshold_pct}% → {q.economy_model}）</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {subTab === 'desktop' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-7 bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                <Monitor className="w-4 h-4 text-zinc-700" /> 持久化可观察、可随时接管虚拟桌面与浏览器沙箱
              </div>
              <button
                type="button"
                disabled={busy === 'new-desk'}
                onClick={async () => {
                  setBusy('new-desk');
                  try {
                    await apiFetch('/api/runtime/desktops', ctx, { method: 'POST', body: { desktopType: 'browser_and_desktop' } });
                    onToast('已供应持久化虚拟桌面与浏览器沙箱实例');
                    await loadAll();
                  } finally {
                    setBusy(null);
                  }
                }}
                className="px-2.5 py-1 rounded-lg bg-zinc-900 text-white text-[11px] cursor-pointer"
              >
                新建虚拟桌面沙箱
              </button>
            </div>
            <div className="space-y-2">
              {desktops.length === 0 ? (
                <div className="py-6 text-center text-xs text-stone-400 border border-dashed border-stone-200 rounded-xl">暂无运行中的持久化虚拟桌面</div>
              ) : (
                desktops.map((d) => (
                  <div key={d.id} className="p-3 rounded-xl border border-stone-200 bg-stone-50/50 text-xs flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-semibold text-zinc-900 flex items-center gap-1.5">
                        <span className="uppercase font-mono text-[10px] px-1.5 py-0.5 rounded bg-stone-200">{d.provider}</span>
                        <span>{d.desktop_type}</span>
                        <span className={`px-1.5 py-0.5 rounded text-[10px] ${d.control_owner === 'human' ? 'bg-amber-200 text-amber-900' : 'bg-emerald-100 text-emerald-800'}`}>
                          控制权：{d.control_owner === 'human' ? '真人接管中' : '数字员工运行中'}
                        </span>
                      </div>
                      <div className="text-[11px] text-stone-500 font-mono truncate mt-0.5">{d.vnc_url}</div>
                    </div>
                    <div className="flex gap-1.5">
                      {d.control_owner === 'agent' ? (
                        <button
                          type="button"
                          onClick={async () => {
                            await apiFetch(`/api/runtime/desktops/${d.id}/takeover`, ctx, { method: 'POST', body: {} });
                            onToast('已切换为真人接管虚拟桌面，AI 键鼠输入暂停');
                            await loadAll();
                          }}
                          className="px-2.5 py-1 rounded-lg bg-amber-600 text-white text-[11px] inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Hand className="w-3 h-3" /> 真人接管
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={async () => {
                            await apiFetch(`/api/runtime/desktops/${d.id}/handback`, ctx, { method: 'POST', body: {} });
                            onToast('已交回数字员工继续执行，登录态持久化保留');
                            await loadAll();
                          }}
                          className="px-2.5 py-1 rounded-lg bg-emerald-700 text-white text-[11px] inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Eye className="w-3 h-3" /> 交回数字员工
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="pt-2 border-t border-stone-200 space-y-2">
              <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                <Cpu className="w-4 h-4 text-zinc-700" /> 六大 CLI 与 ACP 执行底座生态适配器
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {adapters.map((a) => (
                  <div key={a.adapter} className="p-2.5 rounded-xl bg-stone-50 border border-stone-200 text-[11px]">
                    <div className="font-mono font-semibold text-zinc-900">{a.adapter}</div>
                    <div className={a.healthy ? 'text-emerald-700' : 'text-rose-700'}>{a.healthy ? '● 就绪' : '异常'} · {a.mode}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div className="lg:col-span-5 bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
            <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
              <Mic className="w-4 h-4 text-zinc-700" /> macOS 全双工语音急停 & 移动端伴侣协同
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={async () => {
                  const r = await apiFetch<{ voiceSession: { id: string } }>('/api/companion/voice/start', ctx, {
                    method: 'POST',
                    body: { deviceType: 'macos_desktop', duplexMode: 'full_duplex' }
                  });
                  setVoiceSessionId(r.voiceSession.id);
                  onToast('全双工语音通道已建立，支持随时语音插话与毫秒急停');
                }}
                className="px-3 py-1.5 rounded-xl bg-zinc-900 text-white text-xs inline-flex items-center gap-1 cursor-pointer"
              >
                <Mic className="w-3.5 h-3.5" /> 启动全双工语音
              </button>
              {voiceSessionId && (
                <button
                  type="button"
                  onClick={async () => {
                    const r = await apiFetch<{ haltedSessionsCount: number; estopLatencyMs: number }>(
                      `/api/companion/voice/${voiceSessionId}/barge-in-estop`,
                      ctx,
                      { method: 'POST', body: { utterance: '立刻停下，全体急停' } }
                    );
                    setVoiceSessionId(null);
                    onToast(`语音插话急停已生效（${r.estopLatencyMs}ms），中断 ${r.haltedSessionsCount} 个运行会话`);
                    await loadAll();
                  }}
                  className="px-3 py-1.5 rounded-xl bg-rose-600 text-white text-xs inline-flex items-center gap-1 cursor-pointer"
                >
                  <OctagonAlert className="w-3.5 h-3.5" /> 语音插话毫秒急停
                </button>
              )}
            </div>
            {feed && (
              <div className="space-y-2 text-xs">
                <div className="grid grid-cols-3 gap-2 text-center tabular-nums">
                  <div className="p-2.5 rounded-xl bg-stone-50 border border-stone-200">
                    <div className="text-[10px] text-stone-500">待审批</div>
                    <div className="text-base font-bold text-zinc-900">{feed.pendingApprovals.length}</div>
                  </div>
                  <div className="p-2.5 rounded-xl bg-stone-50 border border-stone-200">
                    <div className="text-[10px] text-stone-500">待人机交接</div>
                    <div className="text-base font-bold text-amber-700">{feed.pendingHandoffs.length}</div>
                  </div>
                  <div className="p-2.5 rounded-xl bg-stone-50 border border-stone-200">
                    <div className="text-[10px] text-stone-500">待看 Diff</div>
                    <div className="text-base font-bold text-sky-700">{feed.recentCodeDiffs.length}</div>
                  </div>
                </div>
                <div className="text-[11px] text-stone-500">
                  支持深度链接 <span className="font-mono">agenment://approvals/:id</span> 与 <span className="font-mono">agenment://artifacts/:id</span>，离桌手机端可直接看 Diff、回追问与一键急停。
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
