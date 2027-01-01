import React, { useEffect, useState } from 'react';
import { BookOpen, Archive, BarChart3, CheckCircle2, Sparkles } from 'lucide-react';
import { apiFetch, type ApiContext } from '../lib/api';

interface HandbookRow {
  id: string;
  category: string;
  title: string;
  content: string;
  auto_captured: boolean;
  source_work_order_code: string | null;
  updated_at: string;
}

interface DeliverableRow {
  id: string;
  title: string;
  artifact_type: string;
  version: number;
  storage_uri: string;
  content_preview: string;
  reviewed: boolean;
  producer_name: string | null;
  reviewer_name: string | null;
  work_order_code: string | null;
  created_at: string;
}

interface PerfData {
  byEmployee: Array<{
    code: string;
    name: string;
    title: string;
    model_profile: string;
    total_orders: number;
    delivered_orders: number;
    first_pass_rate: number | null;
    total_rejections: number;
    avg_duration_sec: number;
    total_cost_usd: number;
  }>;
  byModel: Array<{
    model: string;
    invocations: number;
    fallback_count: number;
    total_tokens: number;
    total_cost_usd: number;
    avg_latency_ms: number;
  }>;
}

export const KnowledgeDeliverablesView: React.FC<{
  ctx: ApiContext;
  employees: Array<{ id: string; code: string; name: string; title: string }>;
  onToast: (msg: string, isError?: boolean) => void;
}> = ({ ctx, employees, onToast }) => {
  const [handbooks, setHandbooks] = useState<HandbookRow[]>([]);
  const [deliverables, setDeliverables] = useState<DeliverableRow[]>([]);
  const [perf, setPerf] = useState<PerfData | null>(null);
  const [selectedEmpId, setSelectedEmpId] = useState<string>('');
  const [empMemories, setEmpMemories] = useState<Array<{ id: string; memory_type: string; summary: string; lesson: string }>>([]);
  const [hbTitle, setHbTitle] = useState('');
  const [hbContent, setHbContent] = useState('');

  const load = async () => {
    const [hb, dl, pf] = await Promise.all([
      apiFetch<{ handbooks: HandbookRow[] }>('/api/handbooks', ctx),
      apiFetch<{ deliverables: DeliverableRow[] }>('/api/deliverables', ctx),
      apiFetch<PerfData>('/api/analytics/performance', ctx)
    ]);
    setHandbooks(hb.handbooks);
    setDeliverables(dl.deliverables);
    setPerf(pf);
  };

  useEffect(() => {
    load().catch(() => undefined);
  }, [ctx.companyId]);

  useEffect(() => {
    const valid = employees.some((e) => e.id === selectedEmpId);
    const target = valid
      ? selectedEmpId
      : (employees.find((e) => e.code === 'EMP-008')?.id || employees[0]?.id || '');
    if (!target) {
      setSelectedEmpId('');
      setEmpMemories([]);
      return;
    }
    if (target !== selectedEmpId) setSelectedEmpId(target);
    apiFetch<{ memories: typeof empMemories }>(`/api/employees/${target}/memories`, ctx)
      .then((r) => setEmpMemories(r.memories))
      .catch(() => undefined);
  }, [selectedEmpId, employees, ctx.companyId]);

  const handleAddHandbook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hbTitle.trim() || !hbContent.trim()) return;
    try {
      await apiFetch('/api/handbooks', ctx, {
        method: 'POST',
        body: { category: '公司规范', title: hbTitle.trim(), content: hbContent.trim() }
      });
      setHbTitle('');
      setHbContent('');
      onToast('已写入公司手册，下次派活自动带上');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '写入失败', true);
    }
  };

  return (
    <div className="space-y-5">
      {/* Two-Layer Memory */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-7 bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
              <BookOpen className="w-4 h-4 text-stone-500" /> 公司手册（全员共享 · 打回原因自动沉淀）
            </h2>
            <span className="text-xs text-stone-500 tabular-nums">共 {handbooks.length} 条</span>
          </div>
          <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
            {handbooks.map((h) => (
              <div key={h.id} className="p-3.5 rounded-xl border border-stone-200 bg-stone-50/50 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-zinc-900">{h.title}</div>
                  {h.auto_captured ? (
                    <span className="px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200 text-[10px] flex items-center gap-1 shrink-0">
                      <Sparkles className="w-3 h-3" /> 打回自动沉淀 {h.source_work_order_code || ''}
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 rounded-full bg-stone-100 text-stone-600 text-[10px] shrink-0">{h.category}</span>
                  )}
                </div>
                <p className="text-xs text-stone-600 leading-relaxed">{h.content}</p>
              </div>
            ))}
          </div>

          <form onSubmit={handleAddHandbook} className="pt-3 border-t border-stone-200 grid grid-cols-1 sm:grid-cols-12 gap-2">
            <input
              value={hbTitle}
              onChange={(e) => setHbTitle(e.target.value)}
              placeholder="新增手册条款标题"
              className="sm:col-span-4 px-3 py-1.5 text-xs rounded-xl border border-stone-200"
            />
            <input
              value={hbContent}
              onChange={(e) => setHbContent(e.target.value)}
              placeholder="规矩、口径或常用资料正文…"
              className="sm:col-span-6 px-3 py-1.5 text-xs rounded-xl border border-stone-200"
            />
            <button type="submit" className="sm:col-span-2 py-1.5 rounded-xl bg-zinc-900 text-white text-xs cursor-pointer">写入手册</button>
          </form>
        </div>

        <div className="lg:col-span-5 bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-zinc-900">员工个人记忆</h2>
            <select
              value={selectedEmpId}
              onChange={(e) => setSelectedEmpId(e.target.value)}
              className="px-2.5 py-1 text-xs rounded-lg border border-stone-200 bg-white"
            >
              {employees.map((e) => (
                <option key={e.id} value={e.id}>{e.name} · {e.title}</option>
              ))}
            </select>
          </div>
          <div className="space-y-2.5 max-h-96 overflow-y-auto">
            {empMemories.length === 0 ? (
              <p className="text-xs text-stone-500 py-8 text-center">该员工暂无历史个人记忆，派活时将自动带上最新公司手册。</p>
            ) : (
              empMemories.map((m) => (
                <div key={m.id} className="p-3 rounded-xl border border-stone-200 text-xs space-y-1">
                  <span className={`px-2 py-0.5 rounded text-[10px] font-medium ${m.memory_type === 'rejection_lesson' ? 'bg-rose-50 text-rose-700' : 'bg-emerald-50 text-emerald-700'}`}>
                    {m.memory_type === 'rejection_lesson' ? '被打回教训' : '完工记录'}
                  </span>
                  <div className="font-medium text-zinc-900">{m.summary}</div>
                  {m.lesson && <div className="text-stone-600 text-[11px]">沉淀要点：{m.lesson}</div>}
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Deliverables Vault */}
      <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
        <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
          <Archive className="w-4 h-4 text-stone-500" /> 交付物库（版本 · 来源 · 过检状态）
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {deliverables.map((d) => (
            <div key={d.id} className="p-4 rounded-xl border border-stone-200 bg-stone-50/40 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="text-xs font-semibold text-zinc-900">{d.title}</div>
                <span className="px-2 py-0.5 rounded-full text-[10px] bg-stone-200 text-zinc-800 font-mono">v{d.version}</span>
              </div>
              <p className="text-[11px] text-stone-600 line-clamp-2">{d.content_preview}</p>
              <div className="text-[11px] text-stone-500 font-mono truncate">{d.storage_uri}</div>
              <div className="flex items-center justify-between pt-2 border-t border-stone-200 text-[11px]">
                <span className="text-stone-600">产出：{d.producer_name || '系统'} · {d.work_order_code || '独立入库'}</span>
                {d.reviewed ? (
                  <span className="text-emerald-700 font-medium flex items-center gap-0.5">
                    <CheckCircle2 className="w-3.5 h-3.5" /> {d.reviewer_name || '检查官'}已过检
                  </span>
                ) : (
                  <span className="text-amber-700">未检查</span>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Performance Analytics */}
      {perf && (
        <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
            <BarChart3 className="w-4 h-4 text-stone-500" /> 员工与模型考核数据（换模型、改流程用数据说话）
          </h2>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="overflow-x-auto border border-stone-200 rounded-xl">
              <table className="w-full text-xs text-left">
                <thead className="bg-stone-50 text-stone-500 border-b border-stone-200">
                  <tr>
                    <th className="py-2 px-3">员工</th>
                    <th className="py-2 px-2">交付</th>
                    <th className="py-2 px-2">一次通过率</th>
                    <th className="py-2 px-2">打回</th>
                    <th className="py-2 px-2">平均耗时</th>
                    <th className="py-2 px-2">花费</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100 tabular-nums">
                  {perf.byEmployee.filter((r) => r.total_orders > 0).map((r) => (
                    <tr key={r.code}>
                      <td className="py-2 px-3 font-medium text-zinc-900">{r.name} · {r.title}</td>
                      <td className="py-2 px-2">{r.delivered_orders}/{r.total_orders}</td>
                      <td className="py-2 px-2">{r.first_pass_rate !== null ? `${r.first_pass_rate}%` : '—'}</td>
                      <td className="py-2 px-2 text-rose-600">{r.total_rejections}</td>
                      <td className="py-2 px-2">{r.avg_duration_sec}s</td>
                      <td className="py-2 px-2">${r.total_cost_usd.toFixed(4)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="overflow-x-auto border border-stone-200 rounded-xl">
              <table className="w-full text-xs text-left">
                <thead className="bg-stone-50 text-stone-500 border-b border-stone-200">
                  <tr>
                    <th className="py-2 px-3">模型</th>
                    <th className="py-2 px-2">调用</th>
                    <th className="py-2 px-2">回退切入</th>
                    <th className="py-2 px-2">平均延迟</th>
                    <th className="py-2 px-2">总花费</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100 tabular-nums">
                  {perf.byModel.map((m) => (
                    <tr key={m.model}>
                      <td className="py-2 px-3 font-mono text-[11px] text-zinc-900">{m.model}</td>
                      <td className="py-2 px-2">{m.invocations}</td>
                      <td className="py-2 px-2 text-amber-700">{m.fallback_count}</td>
                      <td className="py-2 px-2">{m.avg_latency_ms}ms</td>
                      <td className="py-2 px-2">${m.total_cost_usd.toFixed(4)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
