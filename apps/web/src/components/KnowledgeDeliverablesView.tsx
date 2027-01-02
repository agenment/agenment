import React, { useEffect, useState } from 'react';
import { Archive, BarChart3, BookOpen, CheckCircle2, Download, Eye, Sparkles, X } from 'lucide-react';
import {
  apiFetch,
  formatDurationSec,
  formatLatencyMs,
  type ApiContext
} from '../lib/api';
import { useEscapeKey } from '../lib/useEscapeKey';
import { ArtifactVaultPanel } from './ArtifactVaultPanel';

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
  checksum_sha256?: string;
  reviewed: boolean;
  producer_name: string | null;
  reviewer_name: string | null;
  work_order_code: string | null;
  work_order_title?: string | null;
  project_code?: string | null;
  project_name?: string | null;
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
    invocations?: number;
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
  employees: Array<{ id: string; code: string; name: string; title: string; is_human?: boolean }>;
  onToast: (msg: string, isError?: boolean) => void;
}> = ({ ctx, employees, onToast }) => {
  const [handbooks, setHandbooks] = useState<HandbookRow[]>([]);
  const [deliverables, setDeliverables] = useState<DeliverableRow[]>([]);
  const [perf, setPerf] = useState<PerfData | null>(null);
  const [selectedEmpId, setSelectedEmpId] = useState<string>('');
  const [empMemories, setEmpMemories] = useState<Array<{ id: string; memory_type: string; summary: string; lesson: string }>>([]);
  const [hbTitle, setHbTitle] = useState('');
  const [hbContent, setHbContent] = useState('');
  const [previewDeliverable, setPreviewDeliverable] = useState<DeliverableRow | null>(null);

  useEscapeKey(Boolean(previewDeliverable), () => setPreviewDeliverable(null));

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
      : (employees.find((e) => !e.is_human)?.id || employees[0]?.id || '');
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

  const openDeliverablePreview = async (d: DeliverableRow) => {
    setPreviewDeliverable(d);
    try {
      const detail = await apiFetch<{ deliverable: DeliverableRow }>(`/api/deliverables/${d.id}`, ctx);
      setPreviewDeliverable(detail.deliverable);
    } catch {
      // keep card snapshot
    }
  };

  const downloadDeliverable = (d: DeliverableRow) => {
    const md = [
      `# ${d.title}`,
      '',
      `- 版本：v${d.version}`,
      `- 存储路径：${d.storage_uri}`,
      `- 产出人：${d.producer_name || '系统'}`,
      `- 关联工单：${d.work_order_code || '独立入库'}`,
      `- 验收状态：${d.reviewed ? `${d.reviewer_name || '检查官'}已过检` : '未检查'}`,
      d.checksum_sha256 ? `- SHA-256：${d.checksum_sha256}` : '',
      '',
      '## 成品正文',
      '',
      d.content_preview || '暂无正文内容'
    ].filter(Boolean).join('\n');
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${d.work_order_code || 'deliverable'}-v${d.version}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const activePerfEmployees = perf
    ? perf.byEmployee.filter((r) => r.total_orders > 0 || r.total_cost_usd > 0)
    : [];

  return (
    <div className="space-y-5">
      {/* Object Storage Artifact Vault, Online Preview & Region Annotation Rework */}
      <ArtifactVaultPanel ctx={ctx} onToast={onToast} />

      {/* Two-Layer Memory */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-7 bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
                <BookOpen className="w-4 h-4 text-stone-500" /> 公司手册
              </h2>
              <p className="text-xs text-stone-500 mt-0.5">全员共享规范库，检查官打回工单的原因会自动按部门作用域沉淀入库。</p>
            </div>
            <span className="text-xs text-stone-500 tabular-nums shrink-0">共 {handbooks.length} 条</span>
          </div>

          {handbooks.length === 0 ? (
            <div className="py-8 text-center text-xs text-stone-400 border border-dashed border-stone-200 rounded-xl">
              当前公司尚无共享手册条款，可在下方直接录入规范或在工单打回时自动沉淀。
            </div>
          ) : (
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
          )}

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
            <div>
              <h2 className="text-sm font-semibold text-zinc-900">员工个人记忆</h2>
              <p className="text-xs text-stone-500 mt-0.5">沉淀过往完工经验与打回教训。</p>
            </div>
            <select
              value={selectedEmpId}
              onChange={(e) => setSelectedEmpId(e.target.value)}
              className="px-2.5 py-1 text-xs rounded-lg border border-stone-200 bg-white max-w-[160px]"
            >
              {employees.map((e) => (
                <option key={e.id} value={e.id}>{e.name} · {e.title}</option>
              ))}
            </select>
          </div>
          <div className="space-y-2.5 max-h-96 overflow-y-auto">
            {empMemories.length === 0 ? (
              <p className="text-xs text-stone-500 py-8 text-center border border-dashed border-stone-200 rounded-xl">
                该员工暂无历史个人记忆，派活时将自动带上最新公司手册。
              </p>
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
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
              <Archive className="w-4 h-4 text-stone-500" /> 交付物库
            </h2>
            <p className="text-xs text-stone-500 mt-0.5">汇总所有过检工单成品与会议纪要，点击任意卡片可预览全文并导出。</p>
          </div>
          <span className="text-xs text-stone-500 tabular-nums">共 {deliverables.length} 份</span>
        </div>

        {deliverables.length === 0 ? (
          <div className="py-10 text-center text-xs text-stone-400 border border-dashed border-stone-200 rounded-xl">
            当前公司尚无入库成品；工单验收通过或会议散会归档后会自动存入此处。
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {deliverables.map((d) => (
              <button
                key={d.id}
                type="button"
                onClick={() => openDeliverablePreview(d)}
                className="text-left p-4 rounded-xl border border-stone-200 bg-stone-50/40 hover:bg-white hover:border-zinc-400 transition space-y-2 cursor-pointer"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="text-xs font-semibold text-zinc-900">{d.title}</div>
                  <span className="px-2 py-0.5 rounded-full text-[10px] bg-stone-200 text-zinc-800 font-mono shrink-0">v{d.version}</span>
                </div>
                <p className="text-[11px] text-stone-600 line-clamp-2">{d.content_preview || '点击查看全文与校验摘要'}</p>
                <div className="flex items-center justify-between text-[11px] text-stone-500">
                  <span className="font-mono truncate max-w-[75%]">{d.storage_uri}</span>
                  <span className="inline-flex items-center gap-0.5 text-zinc-700 font-medium shrink-0">
                    <Eye className="w-3 h-3" /> 预览
                  </span>
                </div>
                <div className="flex items-center justify-between pt-2 border-t border-stone-200 text-[11px]">
                  <span className="text-stone-600 truncate">产出：{d.producer_name || '系统'} · {d.work_order_code || '独立入库'}</span>
                  {d.reviewed ? (
                    <span className="text-emerald-700 font-medium flex items-center gap-0.5 shrink-0">
                      <CheckCircle2 className="w-3.5 h-3.5" /> {d.reviewer_name || '检查官'}已过检
                    </span>
                  ) : (
                    <span className="text-amber-700 shrink-0">未检查</span>
                  )}
                </div>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Performance Analytics */}
      {perf && (
        <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <div>
            <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
              <BarChart3 className="w-4 h-4 text-stone-500" /> 员工与模型考核数据
            </h2>
            <p className="text-xs text-stone-500 mt-0.5">
              按统一成本账核算，员工花费表与模型花费表共用同一事实源，便于评估模型性价比与流程一次通过率。
            </p>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="overflow-x-auto border border-stone-200 rounded-xl">
              {activePerfEmployees.length === 0 ? (
                <div className="py-8 text-center text-xs text-stone-400">暂无员工工单与调用考核记录</div>
              ) : (
                <table className="w-full text-xs text-left">
                  <thead className="bg-stone-50 text-stone-500 border-b border-stone-200">
                    <tr>
                      <th className="py-2 px-3">员工</th>
                      <th className="py-2 px-2">交付</th>
                      <th className="py-2 px-2">一次通过率</th>
                      <th className="py-2 px-2">打回</th>
                      <th className="py-2 px-2">平均耗时</th>
                      <th className="py-2 px-2">总花费</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100 tabular-nums">
                    {activePerfEmployees.map((r) => (
                      <tr key={r.code}>
                        <td className="py-2 px-3 font-medium text-zinc-900">{r.name} · {r.title}</td>
                        <td className="py-2 px-2">{r.delivered_orders}/{r.total_orders}</td>
                        <td className="py-2 px-2">{r.first_pass_rate !== null ? `${r.first_pass_rate}%` : '—'}</td>
                        <td className={`py-2 px-2 font-medium ${r.total_rejections > 0 ? 'text-rose-600' : 'text-stone-400'}`}>
                          {r.total_rejections}
                        </td>
                        <td className="py-2 px-2">{r.avg_duration_sec > 0 ? formatDurationSec(r.avg_duration_sec) : '—'}</td>
                        <td className="py-2 px-2">${r.total_cost_usd.toFixed(4)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            <div className="overflow-x-auto border border-stone-200 rounded-xl">
              {perf.byModel.length === 0 ? (
                <div className="py-8 text-center text-xs text-stone-400">暂无模型调用记录</div>
              ) : (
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
                        <td className={`py-2 px-2 font-medium ${m.fallback_count > 0 ? 'text-amber-700' : 'text-stone-400'}`}>
                          {m.fallback_count}
                        </td>
                        <td className="py-2 px-2">{formatLatencyMs(m.avg_latency_ms)}</td>
                        <td className="py-2 px-2">${m.total_cost_usd.toFixed(4)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Deliverable Full Preview Modal */}
      {previewDeliverable && (
        <div
          className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setPreviewDeliverable(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl border border-stone-200 shadow-2xl w-full max-w-2xl max-h-[82vh] flex flex-col overflow-hidden animate-modal-in"
          >
            <div className="px-6 py-4 border-b border-stone-200 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-sm font-semibold text-zinc-900">{previewDeliverable.title}</h3>
                  <span className="px-2 py-0.5 rounded-full bg-stone-200 text-zinc-800 text-[10px] font-mono">
                    v{previewDeliverable.version}
                  </span>
                </div>
                <div className="text-[11px] text-stone-500 font-mono mt-1 break-all">
                  {previewDeliverable.storage_uri}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPreviewDeliverable(null)}
                aria-label="关闭预览"
                className="p-1.5 rounded-xl text-stone-400 hover:text-zinc-900 hover:bg-stone-100 cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 overflow-y-auto thin-scroll space-y-4 text-xs">
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                <div className="p-2.5 rounded-xl bg-stone-50 border border-stone-200">
                  <div className="text-[10px] text-stone-500">产出员工</div>
                  <div className="font-semibold text-zinc-900 mt-0.5">{previewDeliverable.producer_name || '系统'}</div>
                </div>
                <div className="p-2.5 rounded-xl bg-stone-50 border border-stone-200">
                  <div className="text-[10px] text-stone-500">关联工单与项目</div>
                  <div className="font-semibold text-zinc-900 mt-0.5">
                    {previewDeliverable.work_order_code || '独立入库'}
                    {previewDeliverable.project_code ? ` · ${previewDeliverable.project_code}` : ''}
                  </div>
                </div>
                <div className="p-2.5 rounded-xl bg-stone-50 border border-stone-200">
                  <div className="text-[10px] text-stone-500">验收状态</div>
                  <div className="font-semibold text-emerald-700 mt-0.5">
                    {previewDeliverable.reviewed ? `${previewDeliverable.reviewer_name || '检查官'}已过检` : '未检查'}
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-stone-200 bg-stone-50/70 p-4">
                <div className="text-[11px] font-semibold text-stone-500 mb-2">成品全文内容</div>
                <pre className="whitespace-pre-wrap font-sans text-xs text-zinc-800 leading-relaxed">
                  {previewDeliverable.content_preview || '暂无正文内容'}
                </pre>
              </div>

              {previewDeliverable.checksum_sha256 && (
                <div className="text-[11px] text-stone-500 font-mono break-all">
                  SHA-256 校验摘要：{previewDeliverable.checksum_sha256}
                </div>
              )}
            </div>

            <div className="px-6 py-3 border-t border-stone-200 bg-stone-50 flex items-center justify-between">
              <span className="text-[11px] text-stone-500">
                归档时间：{new Date(previewDeliverable.created_at).toLocaleString()}
              </span>
              <button
                type="button"
                onClick={() => downloadDeliverable(previewDeliverable)}
                className="px-3.5 py-1.5 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" /> 下载 Markdown
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
