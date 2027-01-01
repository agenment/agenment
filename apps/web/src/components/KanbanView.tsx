import React, { useEffect, useState } from 'react';
import { Plus, Search, Lock, CheckCircle2, XCircle, FileCheck2, ChevronDown, ChevronRight, Mic } from 'lucide-react';
import { apiFetch, type ApiContext } from '../lib/api';

interface WorkItem {
  id: string;
  item_type: 'task' | 'event' | 'goal' | 'work_order';
  title: string;
  description: string;
  status: 'backlog' | 'in_progress' | 'in_review' | 'blocked' | 'done';
  priority: string;
  owner_id: string | null;
  owner_name: string | null;
  owner_title: string | null;
  department_name: string | null;
  work_order_id: string | null;
  work_order_code: string | null;
  work_order_status: string | null;
  acceptance_locked: boolean | null;
  reject_count: number | null;
  cost_usd: number | null;
  resolved_project_id?: string | null;
  project_code?: string | null;
  project_name?: string | null;
  project_color?: string | null;
}

interface WorkOrderDetail {
  workOrder: {
    id: string;
    code: string;
    title: string;
    raw_request: string;
    deliverable_spec: string;
    acceptance_criteria: string[];
    acceptance_locked: boolean;
    clarification_questions: string[];
    status: string;
    assignee_id: string | null;
    assignee_name: string | null;
    reviewer_id: string | null;
    reviewer_name: string | null;
    reject_count: number;
    cost_usd: string;
    result_summary: string;
    process_trace: Array<{ step: string; detail: string }>;
  };
  evidences: Array<{ id: string; evidence_type: string; title: string; uri_or_path: string; content_excerpt: string }>;
  reviews: Array<{ id: string; reviewer_name: string; decision: string; comments: string; rejection_reason: string; created_at: string }>;
  gates?: Array<{ id: string; gate_order: number; gate_key: string; label: string; status: 'pending' | 'running' | 'passed' | 'blocked'; summary: string; checked_at: string | null }>;
}

const COLUMNS: Array<{ id: WorkItem['status']; title: string; hint: string }> = [
  { id: 'backlog', title: '待办与接活', hint: '待澄清或待派单' },
  { id: 'in_progress', title: '施工中', hint: '执行层运行中' },
  { id: 'in_review', title: '检查中', hint: '异岗检查官核验' },
  { id: 'blocked', title: '待批或卡住', hint: '等待老板批或被打回' },
  { id: 'done', title: '已交付', hint: '过检入交付物库' }
];

const TYPE_LABELS: Record<WorkItem['item_type'], { label: string; cls: string }> = {
  work_order: { label: '工单', cls: 'bg-zinc-900 text-white' },
  task: { label: '任务', cls: 'bg-sky-50 text-sky-700 border border-sky-200' },
  event: { label: '事件', cls: 'bg-amber-50 text-amber-800 border border-amber-200' },
  goal: { label: '目标', cls: 'bg-emerald-50 text-emerald-700 border border-emerald-200' }
};

export const KanbanView: React.FC<{
  ctx: ApiContext;
  employees: Array<{ id: string; code: string; name: string; title: string; role_type: string }>;
  projects?: Array<{ id: string; code: string; name: string; accent_color: string }>;
  initialProjectId?: string | null;
  onToast: (msg: string, isError?: boolean) => void;
  onRefreshBuilding: () => void;
}> = ({ ctx, employees, projects = [], initialProjectId = null, onToast, onRefreshBuilding }) => {
  const [items, setItems] = useState<WorkItem[]>([]);
  const [typeFilter, setTypeFilter] = useState<string>('');
  const [projectFilter, setProjectFilter] = useState<string>(initialProjectId || '');
  const [search, setSearch] = useState('');
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [selectedItem, setSelectedItem] = useState<WorkItem | null>(null);
  const [orderDetail, setOrderDetail] = useState<WorkOrderDetail | null>(null);
  const [showTrace, setShowTrace] = useState(false);

  // Evidence & Review form state
  const [evTitle, setEvTitle] = useState('');
  const [evUri, setEvUri] = useState('logs://verify-output.log');
  const [evExcerpt, setEvExcerpt] = useState('PASS: 全部测试与校验项通过');
  const [reviewComment, setReviewComment] = useState('');
  const [rejectReason, setRejectReason] = useState('');

  // New modal
  const [showCreate, setShowCreate] = useState(false);
  const [newType, setNewType] = useState<WorkItem['item_type']>('work_order');
  const [newTitle, setNewTitle] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newCriteria, setNewCriteria] = useState('附实测日志；输出 Markdown 交付成品');
  const [newProjectId, setNewProjectId] = useState<string>(initialProjectId || '');

  useEffect(() => {
    setProjectFilter(initialProjectId || '');
    setNewProjectId(initialProjectId || '');
  }, [initialProjectId]);

  const loadItems = async () => {
    const qs = new URLSearchParams();
    if (typeFilter) qs.set('type', typeFilter);
    if (projectFilter) qs.set('projectId', projectFilter);
    if (search.trim()) qs.set('search', search.trim());
    const res = await apiFetch<{ items: WorkItem[] }>(`/api/work-items?${qs.toString()}`, ctx);
    setItems(res.items);
  };

  useEffect(() => {
    setSelectedItem(null);
    setOrderDetail(null);
    setShowTrace(false);
  }, [ctx.companyId]);

  useEffect(() => {
    loadItems().catch(() => undefined);
  }, [ctx.companyId, typeFilter, projectFilter, search]);

  const openDetail = async (item: WorkItem) => {
    setSelectedItem(item);
    setShowTrace(false);
    setOrderDetail(null);
    if (item.work_order_id) {
      const d = await apiFetch<WorkOrderDetail>(`/api/work-orders/${item.work_order_id}`, ctx);
      setOrderDetail(d);
    }
  };

  const handleDrop = async (targetStatus: WorkItem['status']) => {
    if (!draggingId) return;
    const id = draggingId;
    setDraggingId(null);
    try {
      await apiFetch(`/api/work-items/${id}/move`, ctx, {
        method: 'PATCH',
        body: { status: targetStatus }
      });
      onToast('事项状态已更新并同步账本');
      await loadItems();
      onRefreshBuilding();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '移动状态被工单规则拦截', true);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      if (newType === 'work_order') {
        const res = await apiFetch<{ workOrder: { code: string; status: string } }>('/api/work-orders/intake', ctx, {
          method: 'POST',
          body: {
            title: newTitle,
            rawRequest: newDesc || newTitle,
            deliverableSpec: newDesc,
            dueAt: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
            acceptanceCriteria: newCriteria.split(/[；;\n]/).map((s) => s.trim()).filter(Boolean),
            projectId: newProjectId || undefined
          }
        });
        onToast(`已建工单 ${res.workOrder.code}（状态：${res.workOrder.status}）`);
      } else {
        await apiFetch('/api/work-items', ctx, {
          method: 'POST',
          body: { itemType: newType, title: newTitle, description: newDesc, priority: 'high', projectId: newProjectId || undefined }
        });
        onToast('已创建工作事项');
      }
      setShowCreate(false);
      setNewTitle('');
      setNewDesc('');
      await loadItems();
      onRefreshBuilding();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '创建失败', true);
    }
  };

  const handleAddEvidence = async () => {
    if (!orderDetail) return;
    try {
      await apiFetch(`/api/work-orders/${orderDetail.workOrder.id}/evidence`, ctx, {
        method: 'POST',
        body: {
          evidenceType: 'test_output',
          title: evTitle || '实测验证日志',
          uriOrPath: evUri,
          contentExcerpt: evExcerpt
        }
      });
      onToast('已完成证据入账，现在可提交检查');
      await openDetail(selectedItem!);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '提交证据失败', true);
    }
  };

  const handleSubmitReview = async () => {
    if (!orderDetail) return;
    try {
      await apiFetch(`/api/work-orders/${orderDetail.workOrder.id}/submit-review`, ctx, { method: 'POST' });
      onToast('已提交异岗检查官核验');
      await openDetail(selectedItem!);
      await loadItems();
      onRefreshBuilding();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '提交检查失败', true);
    }
  };

  const handleReviewDecision = async (decision: 'approved' | 'rejected') => {
    if (!orderDetail) return;
    try {
      const reviewerActor = orderDetail.workOrder.reviewer_id || employees.find((e) => e.role_type === 'reviewer')?.id;
      await apiFetch(
        `/api/work-orders/${orderDetail.workOrder.id}/review`,
        { ...ctx, actorId: reviewerActor },
        {
          method: 'POST',
          body: {
            decision,
            comments: reviewComment || (decision === 'approved' ? '证据完整，核验通过' : '证据不足，打回修改'),
            rejectionReason: decision === 'rejected' ? rejectReason || '缺少可复现的实测证据与对比数据' : ''
          }
        }
      );
      onToast(decision === 'approved' ? '验收通过，已入交付物库并释放资源锁' : '已打回，打回原因已自动沉淀进公司手册');
      await openDetail(selectedItem!);
      await loadItems();
      onRefreshBuilding();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '检查操作失败', true);
    }
  };

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="bg-white rounded-2xl border border-[#e6e3dc] p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {[
            ['', '全部事项'],
            ['work_order', '工单'],
            ['task', '任务'],
            ['event', '事件'],
            ['goal', '目标']
          ].map(([k, label]) => (
            <button
              key={k}
              onClick={() => setTypeFilter(k)}
              className={`px-3 py-1.5 rounded-xl text-xs font-medium transition cursor-pointer ${
                typeFilter === k ? 'bg-zinc-900 text-white' : 'bg-stone-100 text-zinc-700 hover:bg-stone-200/70'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {projects.length > 0 && (
            <select
              aria-label="按项目筛选"
              value={projectFilter}
              onChange={(e) => setProjectFilter(e.target.value)}
              className="px-2.5 py-1.5 text-xs rounded-xl border border-stone-200 bg-stone-50 focus:bg-white text-zinc-700 max-w-[180px]"
            >
              <option value="">全部项目</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.code} {p.name}
                </option>
              ))}
            </select>
          )}
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索标题或说明…"
              className="pl-8 pr-3 py-1.5 text-xs rounded-xl border border-stone-200 bg-stone-50 focus:bg-white focus:outline-none focus:border-zinc-900 w-52"
            />
          </div>
          <button
            onClick={() => setShowCreate(true)}
            className="px-3.5 py-1.5 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 flex items-center gap-1.5 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" /> 新建事项 / 接活
          </button>
        </div>
      </div>

      {/* 5-column Kanban Board */}
      <div className="grid grid-cols-1 md:grid-cols-5 gap-3.5">
        {COLUMNS.map((col) => {
          const colItems = items.filter((i) => i.status === col.id);
          return (
            <div
              key={col.id}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => handleDrop(col.id)}
              className="bg-[#f1efe9] rounded-2xl p-3 min-h-[460px] flex flex-col border border-[#e6e3dc]"
            >
              <div className="flex items-center justify-between mb-2.5 px-1">
                <div>
                  <div className="text-xs font-semibold text-zinc-900">{col.title}</div>
                  <div className="text-[10px] text-stone-500">{col.hint}</div>
                </div>
                <span className="px-2 py-0.5 rounded-full bg-white text-[11px] font-semibold text-zinc-700 tabular-nums border border-stone-200">
                  {colItems.length}
                </span>
              </div>

              <div className="space-y-2.5 flex-1">
                {colItems.map((item) => {
                  const tMeta = TYPE_LABELS[item.item_type];
                  return (
                    <div
                      key={item.id}
                      draggable
                      onDragStart={() => setDraggingId(item.id)}
                      onClick={() => openDetail(item)}
                      className="bg-white rounded-xl p-3 border border-[#e6e3dc] shadow-[0_1px_2px_rgba(0,0,0,0.03)] hover:border-zinc-400 transition cursor-pointer space-y-2"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className={`px-1.5 py-0.5 rounded-md text-[10px] font-medium ${tMeta.cls}`}>
                          {tMeta.label}
                        </span>
                        {item.work_order_code && (
                          <span className="text-[10px] font-mono text-stone-500">{item.work_order_code}</span>
                        )}
                      </div>
                      <div className="text-xs font-medium text-zinc-900 leading-snug">{item.title}</div>
                      {item.project_name && (
                        <div className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-stone-100 border border-stone-200 text-[10px] text-zinc-700 max-w-full truncate">
                          <span
                            className="w-1.5 h-1.5 rounded-full shrink-0"
                            style={{ backgroundColor: item.project_color || '#38bdf8' }}
                          />
                          <span className="font-mono text-stone-500">{item.project_code}</span>
                          <span className="truncate">{item.project_name}</span>
                        </div>
                      )}
                      <div className="flex items-center justify-between text-[11px] text-stone-500">
                        <span>{item.owner_name || '待指派'}</span>
                        <div className="flex items-center gap-1.5">
                          {item.acceptance_locked && (
                            <span title="验收标准已锁定" className="text-emerald-700">
                              <Lock className="w-3 h-3" />
                            </span>
                          )}
                          {item.reject_count ? (
                            <span className="text-rose-600 tabular-nums">打回 {item.reject_count}</span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {/* Muse-style Result-First Detail Drawer */}
      {selectedItem && (
        <div className="fixed inset-0 z-40 bg-black/25 flex justify-end" onClick={() => setSelectedItem(null)}>
          <div
            className="w-full max-w-lg bg-white h-full overflow-y-auto p-6 shadow-2xl space-y-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-stone-200 pb-4">
              <div>
                <div className="flex items-center gap-2">
                  <span className={`px-2 py-0.5 rounded-md text-[11px] font-medium ${TYPE_LABELS[selectedItem.item_type].cls}`}>
                    {TYPE_LABELS[selectedItem.item_type].label}
                  </span>
                  {orderDetail && <span className="text-xs font-mono text-stone-500">{orderDetail.workOrder.code}</span>}
                </div>
                <h3 className="text-base font-semibold text-zinc-900 mt-1.5">{selectedItem.title}</h3>
                <p className="text-xs text-stone-500 mt-1">{selectedItem.description}</p>
              </div>
              <button onClick={() => setSelectedItem(null)} className="text-xs text-stone-500 hover:text-zinc-900 cursor-pointer">
                关闭
              </button>
            </div>

            {orderDetail && (
              <>
                <div className="grid grid-cols-2 gap-2.5 text-xs">
                  <div className="p-3 rounded-xl bg-stone-50 border border-stone-200">
                    <div className="text-stone-500 text-[11px]">施工岗位</div>
                    <div className="font-semibold text-zinc-900 mt-0.5">{orderDetail.workOrder.assignee_name || '待派单'}</div>
                  </div>
                  <div className="p-3 rounded-xl bg-stone-50 border border-stone-200">
                    <div className="text-stone-500 text-[11px]">异岗检查员</div>
                    <div className="font-semibold text-zinc-900 mt-0.5">{orderDetail.workOrder.reviewer_name || '待指定'}</div>
                  </div>
                </div>

                {/* Result Summary (Muse results-first!) */}
                {orderDetail.workOrder.result_summary && (
                  <div className="p-3.5 rounded-xl bg-emerald-50/70 border border-emerald-200 text-xs text-emerald-950">
                    <div className="font-semibold mb-1">交付结果摘要</div>
                    <div>{orderDetail.workOrder.result_summary}</div>
                  </div>
                )}

                {/* Locked Acceptance Criteria */}
                <div className="space-y-1.5">
                  <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                    <Lock className="w-3.5 h-3.5 text-emerald-700" />
                    验收标准 {orderDetail.workOrder.acceptance_locked ? '（接活已锁死，施工者不可改）' : '（待澄清锁定）'}
                  </div>
                  <ul className="list-disc pl-5 text-xs text-stone-700 space-y-1">
                    {(orderDetail.workOrder.acceptance_criteria || []).map((c, idx) => (
                      <li key={idx}>{c}</li>
                    ))}
                  </ul>
                </div>

                {/* Four Sequential Quality Gates Strip */}
                {orderDetail.gates && orderDetail.gates.length > 0 && (
                  <div className="space-y-2 p-3 rounded-xl bg-stone-50 border border-stone-200">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-zinc-900">四道质量闸门流水线</span>
                      <button
                        onClick={async () => {
                          try {
                            const r = await apiFetch<{ allPassed: boolean; shortCircuited: boolean }>(`/api/work-orders/${orderDetail.workOrder.id}/gates/run`, ctx, {
                              method: 'POST',
                              body: { useModelDiffReview: false }
                            });
                            onToast(r.allPassed ? '四道质量闸门全部通过' : '闸门已阻断并短路后续环节', !r.allPassed);
                            await openDetail(selectedItem!);
                            onRefreshBuilding();
                          } catch (err) {
                            onToast(err instanceof Error ? err.message : '运行闸门失败', true);
                          }
                        }}
                        className="px-2.5 py-1 rounded-lg bg-zinc-900 text-white text-[11px] hover:bg-zinc-800 cursor-pointer"
                      >
                        运行四道闸门
                      </button>
                    </div>
                    <div className="grid grid-cols-4 gap-1.5">
                      {orderDetail.gates.map((g) => (
                        <div
                          key={g.gate_key}
                          title={g.summary || g.label}
                          className={`px-2 py-1.5 rounded-lg border text-center text-[11px] ${
                            g.status === 'passed'
                              ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                              : g.status === 'blocked'
                                ? 'bg-rose-50 border-rose-300 text-rose-800'
                                : g.status === 'running'
                                  ? 'bg-amber-50 border-amber-300 text-amber-800'
                                  : 'bg-white border-stone-200 text-stone-500'
                          }`}
                        >
                          <div className="font-semibold truncate">{g.label}</div>
                          <div className="text-[10px] opacity-80">
                            {g.status === 'passed' ? '通过' : g.status === 'blocked' ? '阻断' : g.status === 'running' ? '检查中' : '待检'}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Evidences */}
                <div className="space-y-2">
                  <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                    <FileCheck2 className="w-3.5 h-3.5 text-stone-500" />
                    完成证据（{orderDetail.evidences.length} 条 · 无证据禁止进检查）
                  </div>
                  {orderDetail.evidences.map((ev) => (
                    <div key={ev.id} className="p-2.5 rounded-xl bg-stone-50 border border-stone-200 text-xs">
                      <div className="font-medium text-zinc-900">{ev.title} <span className="text-stone-400 font-mono text-[10px]">{ev.uri_or_path}</span></div>
                      <div className="text-stone-600 mt-0.5 text-[11px]">{ev.content_excerpt}</div>
                    </div>
                  ))}

                  {orderDetail.workOrder.status === 'in_progress' && (
                    <div className="p-3 rounded-xl border border-stone-200 space-y-2 bg-stone-50/50">
                      <div className="text-[11px] font-medium text-zinc-800">补充完成证据并提交检查</div>
                      <input value={evTitle} onChange={(e) => setEvTitle(e.target.value)} placeholder="证据标题" className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-stone-200 bg-white" />
                      <input value={evUri} onChange={(e) => setEvUri(e.target.value)} placeholder="文件路径或日志链接" className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-stone-200 bg-white" />
                      <input value={evExcerpt} onChange={(e) => setEvExcerpt(e.target.value)} placeholder="测试输出摘要" className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-stone-200 bg-white" />
                      <div className="flex gap-2">
                        <button onClick={handleAddEvidence} className="flex-1 py-1.5 rounded-lg bg-stone-800 text-white text-xs cursor-pointer">附证据</button>
                        <button onClick={handleSubmitReview} className="flex-1 py-1.5 rounded-lg bg-violet-700 text-white text-xs cursor-pointer">提交检查</button>
                      </div>
                    </div>
                  )}

                  {orderDetail.workOrder.status === 'in_review' && (
                    <div className="p-3 rounded-xl border border-violet-200 bg-violet-50/40 space-y-2">
                      <div className="text-xs font-semibold text-violet-900">异岗检查官验收（只查不改）</div>
                      <input value={reviewComment} onChange={(e) => setReviewComment(e.target.value)} placeholder="检查结论说明" className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-stone-200 bg-white" />
                      <input value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} placeholder="若打回，写明原因（将自动沉淀进公司手册）" className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-stone-200 bg-white" />
                      <div className="flex gap-2">
                        <button onClick={() => handleReviewDecision('approved')} className="flex-1 py-1.5 rounded-lg bg-emerald-700 text-white text-xs flex items-center justify-center gap-1 cursor-pointer">
                          <CheckCircle2 className="w-3.5 h-3.5" /> 验收交付
                        </button>
                        <button onClick={() => handleReviewDecision('rejected')} className="flex-1 py-1.5 rounded-lg bg-rose-600 text-white text-xs flex items-center justify-center gap-1 cursor-pointer">
                          <XCircle className="w-3.5 h-3.5" /> 打回并沉淀手册
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Collapsible Process Trace (hidden by default, auditable on click — Muse style!) */}
                <div className="border-t border-stone-200 pt-3">
                  <button
                    onClick={() => setShowTrace(!showTrace)}
                    className="flex items-center gap-1 text-xs text-stone-500 hover:text-zinc-900 cursor-pointer"
                  >
                    {showTrace ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                    查看折叠的执行过程留档（{orderDetail.workOrder.process_trace?.length || 0} 步）
                  </button>
                  {showTrace && (
                    <div className="mt-2 space-y-1.5 bg-stone-50 rounded-xl p-3 border border-stone-200 text-[11px]">
                      {(orderDetail.workOrder.process_trace || []).map((t, i) => (
                        <div key={i} className="text-stone-600">
                          <span className="font-mono text-zinc-800">[{t.step}]</span> {t.detail}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* New Work Item / Intake Modal */}
      {showCreate && (
        <div className="fixed inset-0 z-40 bg-black/25 flex items-center justify-center p-4" onClick={() => setShowCreate(false)}>
          <form
            onSubmit={handleCreate}
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl border border-[#e6e3dc] p-6 w-full max-w-md space-y-3.5 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-zinc-900">新建工作事项 / 接活建单</h3>
              <button type="button" onClick={() => setShowCreate(false)} className="text-xs text-stone-500 cursor-pointer">取消</button>
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {(['work_order', 'task', 'event', 'goal'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setNewType(t)}
                  className={`py-1.5 rounded-lg text-xs border cursor-pointer ${
                    newType === t ? 'bg-zinc-900 text-white border-zinc-900' : 'bg-stone-50 text-zinc-700 border-stone-200'
                  }`}
                >
                  {TYPE_LABELS[t].label}
                </button>
              ))}
            </div>
            <input
              required
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="事项标题（如：核验本周集群备份恢复演练）"
              className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200"
            />
            {projects.length > 0 && (
              <select
                value={newProjectId}
                onChange={(e) => setNewProjectId(e.target.value)}
                className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200 bg-white"
              >
                <option value="">归属项目（选填）</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.code} · {p.name}
                  </option>
                ))}
              </select>
            )}
            <textarea
              rows={2}
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              placeholder={newType === 'work_order' ? '交付物说明（留空将自动进入待澄清追问）' : '事项说明'}
              className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200"
            />
            {newType === 'work_order' && (
              <textarea
                rows={2}
                value={newCriteria}
                onChange={(e) => setNewCriteria(e.target.value)}
                placeholder="验收标准（分号分隔；留空触发接活追问）"
                className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200"
              />
            )}
            <button type="submit" className="w-full py-2 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 flex items-center justify-center gap-1.5 cursor-pointer">
              <Mic className="w-3.5 h-3.5" /> 提交建单
            </button>
          </form>
        </div>
      )}
    </div>
  );
};
