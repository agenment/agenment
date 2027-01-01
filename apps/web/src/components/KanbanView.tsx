import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileCheck2,
  Lock,
  Plus,
  Search,
  Send,
  X,
  XCircle
} from 'lucide-react';
import {
  apiFetch,
  formatQualityGateStatus,
  formatWorkOrderStatus,
  type ApiContext
} from '../lib/api';
import { useEscapeKey } from '../lib/useEscapeKey';

interface WorkItem {
  id: string;
  item_type: 'task' | 'event' | 'goal' | 'work_order';
  title: string;
  description: string;
  status: 'backlog' | 'in_progress' | 'in_review' | 'blocked' | 'done';
  priority: 'low' | 'medium' | 'high' | 'urgent';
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
    due_at: string | null;
    acceptance_criteria: string[];
    acceptance_locked: boolean;
    clarification_questions: string[];
    status: string;
    assignee_id: string | null;
    assignee_name: string | null;
    reviewer_id: string | null;
    reviewer_name: string | null;
    target_resource_uri: string | null;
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
  { id: 'blocked', title: '待批或卡住', hint: '等待总监批或被打回' },
  { id: 'done', title: '已交付', hint: '过检入交付物库' }
];

const TYPE_LABELS: Record<WorkItem['item_type'], { label: string; cls: string }> = {
  work_order: { label: '工单', cls: 'bg-zinc-900 text-white' },
  task: { label: '任务', cls: 'bg-sky-50 text-sky-800 border border-sky-200' },
  event: { label: '事件', cls: 'bg-amber-50 text-amber-800 border border-amber-200' },
  goal: { label: '目标', cls: 'bg-emerald-50 text-emerald-800 border border-emerald-200' }
};

export const KanbanView: React.FC<{
  ctx: ApiContext;
  currentRole: 'boss' | 'manager' | 'worker' | 'reviewer';
  employees: Array<{ id: string; code: string; name: string; title: string; role_type: string; is_human?: boolean }>;
  projects?: Array<{ id: string; code: string; name: string; accent_color: string }>;
  initialProjectId?: string | null;
  initialWorkOrderId?: string | null;
  onClearInitialWorkOrder?: () => void;
  onOpenControlPlane: () => void;
  onToast: (msg: string, isError?: boolean) => void;
  onRefreshBuilding: () => void;
}> = ({
  ctx,
  currentRole,
  employees,
  projects = [],
  initialProjectId = null,
  initialWorkOrderId = null,
  onClearInitialWorkOrder,
  onOpenControlPlane,
  onToast,
  onRefreshBuilding
}) => {
  const canDispatch = currentRole === 'boss' || currentRole === 'manager';
  const [items, setItems] = useState<WorkItem[]>([]);
  const [typeFilter, setTypeFilter] = useState<string>('');
  const [projectFilter, setProjectFilter] = useState<string>(initialProjectId || '');
  const [search, setSearch] = useState('');
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [selectedItem, setSelectedItem] = useState<WorkItem | null>(null);
  const [orderDetail, setOrderDetail] = useState<WorkOrderDetail | null>(null);
  const [showTrace, setShowTrace] = useState(false);
  const [busy, setBusy] = useState(false);

  // Clarify form state
  const [clarifySpec, setClarifySpec] = useState('');
  const [clarifyDue, setClarifyDue] = useState('');
  const [clarifyCriteria, setClarifyCriteria] = useState('');

  // Dispatch / re-dispatch form state
  const [dispatchAssigneeId, setDispatchAssigneeId] = useState('');
  const [dispatchReviewerId, setDispatchReviewerId] = useState('');
  const [dispatchResourceUri, setDispatchResourceUri] = useState('');

  // Non-work-order edit form state
  const [editTitle, setEditTitle] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editPriority, setEditPriority] = useState<WorkItem['priority']>('medium');
  const [editStatus, setEditStatus] = useState<WorkItem['status']>('backlog');
  const [editOwnerId, setEditOwnerId] = useState('');
  const [editProjectId, setEditProjectId] = useState('');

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

  useEscapeKey(Boolean(selectedItem), () => setSelectedItem(null));
  useEscapeKey(showCreate, () => setShowCreate(false));

  useEffect(() => {
    setProjectFilter(initialProjectId || '');
    setNewProjectId(initialProjectId || '');
  }, [initialProjectId]);

  const loadItems = async (): Promise<WorkItem[]> => {
    const qs = new URLSearchParams();
    if (typeFilter) qs.set('type', typeFilter);
    if (projectFilter) qs.set('projectId', projectFilter);
    if (search.trim()) qs.set('search', search.trim());
    const res = await apiFetch<{ items: WorkItem[] }>(`/api/work-items?${qs.toString()}`, ctx);
    setItems(res.items);
    return res.items;
  };

  useEffect(() => {
    loadItems()
      .then((loaded) => {
        if (initialWorkOrderId) {
          const target = loaded.find((it) => it.work_order_id === initialWorkOrderId);
          if (target) {
            openDetail(target).catch(() => undefined);
            onClearInitialWorkOrder?.();
          }
        }
      })
      .catch(() => undefined);
  }, [ctx.companyId, typeFilter, projectFilter, search, initialWorkOrderId]);

  const openDetail = async (item: WorkItem) => {
    setSelectedItem(item);
    setShowTrace(false);
    setOrderDetail(null);

    // Populate non-work-order edit fields
    setEditTitle(item.title);
    setEditDesc(item.description || '');
    setEditPriority(item.priority || 'medium');
    setEditStatus(item.status);
    setEditOwnerId(item.owner_id || '');
    setEditProjectId(item.resolved_project_id || '');

    if (item.work_order_id) {
      const d = await apiFetch<WorkOrderDetail>(`/api/work-orders/${item.work_order_id}`, ctx);
      setOrderDetail(d);
      setClarifySpec(d.workOrder.deliverable_spec || d.workOrder.raw_request || '');
      setClarifyDue(
        d.workOrder.due_at
          ? new Date(d.workOrder.due_at).toISOString().slice(0, 16)
          : new Date(Date.now() + 48 * 3600 * 1000).toISOString().slice(0, 16)
      );
      setClarifyCriteria(
        (d.workOrder.acceptance_criteria || []).length > 0
          ? d.workOrder.acceptance_criteria.join('；')
          : '输出完整交付物；附可复现的实测日志'
      );
      const defaultAssignee =
        d.workOrder.assignee_id ||
        employees.find((e) => !e.is_human && e.role_type === 'worker')?.id ||
        employees.find((e) => !e.is_human)?.id ||
        employees[0]?.id ||
        '';
      setDispatchAssigneeId(defaultAssignee);
      const assigneeObj = employees.find((e) => e.id === defaultAssignee);
      const defaultReviewer =
        d.workOrder.reviewer_id ||
        employees.find(
          (e) => e.role_type === 'reviewer' && e.id !== defaultAssignee && e.title !== assigneeObj?.title
        )?.id ||
        employees.find((e) => e.id !== defaultAssignee && e.title !== assigneeObj?.title)?.id ||
        '';
      setDispatchReviewerId(defaultReviewer);
      setDispatchResourceUri(d.workOrder.target_resource_uri || '');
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
    setBusy(true);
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
        onToast(`已建工单 ${res.workOrder.code}（${formatWorkOrderStatus(res.workOrder.status)}）`);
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
    } finally {
      setBusy(false);
    }
  };

  const handleSaveNonOrderItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedItem || selectedItem.work_order_id) return;
    setBusy(true);
    try {
      await apiFetch(`/api/work-items/${selectedItem.id}`, ctx, {
        method: 'PATCH',
        body: {
          title: editTitle.trim(),
          description: editDesc.trim(),
          priority: editPriority,
          status: editStatus,
          ownerId: editOwnerId || null,
          projectId: editProjectId || null
        }
      });
      onToast('已更新工作事项');
      const refreshed = await loadItems();
      const updated = refreshed.find((i) => i.id === selectedItem.id);
      if (updated) setSelectedItem(updated);
      onRefreshBuilding();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新事项失败', true);
    } finally {
      setBusy(false);
    }
  };

  const handleClarify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!orderDetail) return;
    setBusy(true);
    try {
      const criteria = clarifyCriteria.split(/[；;\n]/).map((s) => s.trim()).filter(Boolean);
      await apiFetch(`/api/work-orders/${orderDetail.workOrder.id}/clarify`, ctx, {
        method: 'POST',
        body: {
          deliverableSpec: clarifySpec.trim(),
          dueAt: new Date(clarifyDue || Date.now() + 48 * 3600 * 1000).toISOString(),
          acceptanceCriteria: criteria
        }
      });
      onToast('已完成要素澄清并锁定验收标准，现在可以派单');
      await openDetail(selectedItem!);
      await loadItems();
      onRefreshBuilding();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '澄清失败', true);
    } finally {
      setBusy(false);
    }
  };

  const handleDispatchOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!orderDetail || !dispatchAssigneeId || !dispatchReviewerId) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ humanAssigned?: boolean; pendingAsync?: boolean }>(
        `/api/work-orders/${orderDetail.workOrder.id}/dispatch`,
        ctx,
        {
          method: 'POST',
          body: {
            assigneeId: dispatchAssigneeId,
            reviewerId: dispatchReviewerId,
            targetResourceUri: dispatchResourceUri.trim() || undefined,
            autoExecute: true
          }
        }
      );
      onToast(
        res.humanAssigned
          ? '已派发真人协同工单，未触发 AI 模型计费'
          : res.pendingAsync
            ? '已派单并交由执行底座后台运行'
            : '已派单进入施工状态'
      );
      await openDetail(selectedItem!);
      await loadItems();
      onRefreshBuilding();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '派单失败', true);
    } finally {
      setBusy(false);
    }
  };

  const handleAddEvidence = async () => {
    if (!orderDetail) return;
    setBusy(true);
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
      onToast('已完成证据入账，请运行四道质量闸门后提交检查');
      await openDetail(selectedItem!);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '提交证据失败', true);
    } finally {
      setBusy(false);
    }
  };

  const handleRunGates = async () => {
    if (!orderDetail) return;
    setBusy(true);
    try {
      const r = await apiFetch<{ allPassed: boolean; shortCircuited: boolean }>(
        `/api/work-orders/${orderDetail.workOrder.id}/gates/run`,
        ctx,
        { method: 'POST', body: { useModelDiffReview: false } }
      );
      onToast(r.allPassed ? '四道质量闸门全部通过，可提交异岗检查' : '闸门已阻断并短路后续环节', !r.allPassed);
      await openDetail(selectedItem!);
      onRefreshBuilding();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '运行闸门失败', true);
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitReview = async () => {
    if (!orderDetail) return;
    setBusy(true);
    try {
      await apiFetch(`/api/work-orders/${orderDetail.workOrder.id}/submit-review`, ctx, { method: 'POST' });
      onToast('已提交异岗检查官核验');
      await openDetail(selectedItem!);
      await loadItems();
      onRefreshBuilding();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '提交检查失败', true);
    } finally {
      setBusy(false);
    }
  };

  // Strict non-impersonating review: uses actual ctx.actorId!
  const handleReviewDecision = async (decision: 'approved' | 'rejected') => {
    if (!orderDetail) return;
    setBusy(true);
    try {
      await apiFetch(
        `/api/work-orders/${orderDetail.workOrder.id}/review`,
        ctx,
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
    } finally {
      setBusy(false);
    }
  };

  const isAuthorizedReviewer = Boolean(
    orderDetail &&
      ctx.actorId !== orderDetail.workOrder.assignee_id &&
      (currentRole === 'boss' ||
        (orderDetail.workOrder.reviewer_id && ctx.actorId === orderDetail.workOrder.reviewer_id) ||
        (!orderDetail.workOrder.reviewer_id && currentRole === 'reviewer'))
  );

  const selectedAssigneeObj = employees.find((e) => e.id === dispatchAssigneeId);

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="bg-white rounded-2xl border border-[#e6e3dc] p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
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
              className="pl-8 pr-3 py-1.5 text-xs rounded-xl border border-stone-200 bg-stone-50 focus:bg-white focus:outline-none focus:border-zinc-900 w-44 sm:w-52"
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
              className="bg-[#f1efe9] rounded-2xl p-3 min-h-[260px] md:min-h-[460px] flex flex-col border border-[#e6e3dc]"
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
                {colItems.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-stone-300/80 py-8 px-3 text-center text-[11px] text-stone-400">
                    暂无{col.title}事项
                  </div>
                ) : (
                  colItems.map((item) => {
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
                          <div className="flex items-center gap-1">
                            {item.work_order_status && (
                              <span className="text-[10px] text-stone-500">
                                {formatWorkOrderStatus(item.work_order_status)}
                              </span>
                            )}
                            {item.work_order_code && (
                              <span className="text-[10px] font-mono text-stone-500">{item.work_order_code}</span>
                            )}
                          </div>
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
                  })
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Full-Lifecycle Detail Drawer */}
      {selectedItem && (
        <div className="fixed inset-0 z-40 bg-black/25 flex justify-end" onClick={() => setSelectedItem(null)}>
          <div
            className="w-full max-w-lg bg-white h-full overflow-y-auto p-6 shadow-2xl space-y-5 animate-drawer-in"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-stone-200 pb-4">
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className={`px-2 py-0.5 rounded-md text-[11px] font-medium ${TYPE_LABELS[selectedItem.item_type].cls}`}>
                    {TYPE_LABELS[selectedItem.item_type].label}
                  </span>
                  {orderDetail && (
                    <>
                      <span className="text-xs font-mono text-stone-500">{orderDetail.workOrder.code}</span>
                      <span className="px-2 py-0.5 rounded-md bg-stone-100 border border-stone-200 text-[11px] text-zinc-800">
                        {formatWorkOrderStatus(orderDetail.workOrder.status)}
                      </span>
                    </>
                  )}
                </div>
                <h3 className="text-base font-semibold text-zinc-900 mt-1.5">{selectedItem.title}</h3>
                <p className="text-xs text-stone-500 mt-1">{selectedItem.description}</p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedItem(null)}
                aria-label="关闭详情抽屉"
                className="p-1.5 rounded-xl text-stone-400 hover:text-zinc-900 hover:bg-stone-100 cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Non-work-order Item Editor (Task / Event / Goal) */}
            {!selectedItem.work_order_id && (
              <form onSubmit={handleSaveNonOrderItem} className="space-y-3 text-xs">
                <div>
                  <label className="block text-[11px] text-stone-500 mb-1">事项标题</label>
                  <input
                    required
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-stone-200"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-stone-500 mb-1">详细说明</label>
                  <textarea
                    rows={3}
                    value={editDesc}
                    onChange={(e) => setEditDesc(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-stone-200"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] text-stone-500 mb-1">当前状态</label>
                    <select
                      value={editStatus}
                      onChange={(e) => setEditStatus(e.target.value as WorkItem['status'])}
                      className="w-full px-2.5 py-2 rounded-xl border border-stone-200 bg-white"
                    >
                      {COLUMNS.map((c) => (
                        <option key={c.id} value={c.id}>{c.title}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] text-stone-500 mb-1">优先级</label>
                    <select
                      value={editPriority}
                      onChange={(e) => setEditPriority(e.target.value as WorkItem['priority'])}
                      className="w-full px-2.5 py-2 rounded-xl border border-stone-200 bg-white"
                    >
                      <option value="low">低</option>
                      <option value="medium">中</option>
                      <option value="high">高</option>
                      <option value="urgent">紧急</option>
                    </select>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] text-stone-500 mb-1">负责人</label>
                    <select
                      value={editOwnerId}
                      onChange={(e) => setEditOwnerId(e.target.value)}
                      className="w-full px-2.5 py-2 rounded-xl border border-stone-200 bg-white"
                    >
                      <option value="">待指派</option>
                      {employees.map((e) => (
                        <option key={e.id} value={e.id}>{e.name} · {e.title}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] text-stone-500 mb-1">归属项目</label>
                    <select
                      value={editProjectId}
                      onChange={(e) => setEditProjectId(e.target.value)}
                      className="w-full px-2.5 py-2 rounded-xl border border-stone-200 bg-white"
                    >
                      <option value="">不归属项目</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>{p.code} {p.name}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={busy}
                  className="w-full py-2 rounded-xl bg-zinc-900 text-white font-medium hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                >
                  {busy ? '保存中…' : '保存事项更新'}
                </button>
              </form>
            )}

            {/* Full Work-Order Lifecycle Panel */}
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

                {orderDetail.workOrder.result_summary && (
                  <div className="p-3.5 rounded-xl bg-emerald-50/70 border border-emerald-200 text-xs text-emerald-950">
                    <div className="font-semibold mb-1">交付结果摘要</div>
                    <div>{orderDetail.workOrder.result_summary}</div>
                  </div>
                )}

                {/* need_clarify: Inline Clarification Form */}
                {orderDetail.workOrder.status === 'need_clarify' && (
                  <form onSubmit={handleClarify} className="p-3.5 rounded-xl border border-amber-200 bg-amber-50/50 space-y-2.5 text-xs">
                    <div className="font-semibold text-amber-950 flex items-center gap-1.5">
                      <AlertTriangle className="w-4 h-4 text-amber-600" />
                      要素澄清并锁定验收标准
                    </div>
                    {(orderDetail.workOrder.clarification_questions || []).length > 0 && (
                      <ul className="list-disc pl-5 text-[11px] text-amber-900 space-y-0.5">
                        {orderDetail.workOrder.clarification_questions.map((q, i) => <li key={i}>{q}</li>)}
                      </ul>
                    )}
                    <input
                      required
                      value={clarifySpec}
                      onChange={(e) => setClarifySpec(e.target.value)}
                      placeholder="明确交付物要求"
                      className="w-full px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white"
                    />
                    <input
                      required
                      type="datetime-local"
                      value={clarifyDue}
                      onChange={(e) => setClarifyDue(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white"
                    />
                    <textarea
                      required
                      rows={2}
                      value={clarifyCriteria}
                      onChange={(e) => setClarifyCriteria(e.target.value)}
                      placeholder="验收标准（分号分隔，确认后将写死锁定）"
                      className="w-full px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white"
                    />
                    <button
                      type="submit"
                      disabled={busy}
                      className="w-full py-2 rounded-lg bg-zinc-900 text-white font-medium hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                    >
                      {busy ? '提交中…' : '确认澄清并锁定标准'}
                    </button>
                  </form>
                )}

                {/* intake / rejected: Inline Dispatch / Re-dispatch Form */}
                {(orderDetail.workOrder.status === 'intake' || orderDetail.workOrder.status === 'rejected') && (
                  <form onSubmit={handleDispatchOrder} className="p-3.5 rounded-xl border border-stone-200 bg-stone-50/70 space-y-2.5 text-xs">
                    <div className="font-semibold text-zinc-900">
                      {orderDetail.workOrder.status === 'rejected' ? '打回后重新派单' : '指派施工岗位与异岗检查员'}
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-[11px] text-stone-500 mb-1">施工岗位</label>
                        <select
                          value={dispatchAssigneeId}
                          onChange={(e) => setDispatchAssigneeId(e.target.value)}
                          className="w-full px-2 py-1.5 rounded-lg border border-stone-200 bg-white"
                        >
                          {employees.map((e) => (
                            <option key={e.id} value={e.id}>
                              {e.name} · {e.title}{e.is_human ? '（真人）' : ''}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] text-stone-500 mb-1">异岗检查员</label>
                        <select
                          value={dispatchReviewerId}
                          onChange={(e) => setDispatchReviewerId(e.target.value)}
                          className="w-full px-2 py-1.5 rounded-lg border border-stone-200 bg-white"
                        >
                          {employees
                            .filter((e) => e.id !== dispatchAssigneeId && e.title !== selectedAssigneeObj?.title)
                            .map((e) => (
                              <option key={e.id} value={e.id}>
                                {e.name} · {e.title}
                              </option>
                            ))}
                        </select>
                      </div>
                    </div>
                    <input
                      value={dispatchResourceUri}
                      onChange={(e) => setDispatchResourceUri(e.target.value)}
                      placeholder="可选：锁定目标文件路径（防并发修改）"
                      className="w-full px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white"
                    />
                    <button
                      type="submit"
                      disabled={busy || !canDispatch}
                      title={canDispatch ? '派单并进入施工' : '仅总监或主管可执行派单'}
                      className="w-full py-2 rounded-lg bg-zinc-900 text-white font-medium hover:bg-zinc-800 disabled:opacity-40 cursor-pointer"
                    >
                      {busy ? '派单中…' : orderDetail.workOrder.status === 'rejected' ? '立即重派进入施工' : '确认派单并分配算力'}
                    </button>
                  </form>
                )}

                {/* waiting_approval / escalated: Direct Jump to Control Plane */}
                {(orderDetail.workOrder.status === 'waiting_approval' || orderDetail.workOrder.status === 'escalated') && (
                  <div className="p-3.5 rounded-xl border border-rose-200 bg-rose-50/70 space-y-2 text-xs">
                    <div className="font-semibold text-rose-900">
                      {orderDetail.workOrder.status === 'waiting_approval'
                        ? '该工单涉及对外高风险动作，正等待总监在批准线拍板'
                        : '该工单处于卡住喊人状态，需解除未决告警后恢复施工'}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedItem(null);
                        onOpenControlPlane();
                      }}
                      className="px-3 py-1.5 rounded-lg bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      前往批准与底座处理 <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                {/* Locked Acceptance Criteria */}
                <div className="space-y-1.5">
                  <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                    <Lock className="w-3.5 h-3.5 text-emerald-700" />
                    <span>验收标准</span>
                    <span className="text-[11px] font-normal text-stone-500">
                      {orderDetail.workOrder.acceptance_locked ? '接活已锁死，施工者不可改' : '待澄清锁定'}
                    </span>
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
                      {orderDetail.workOrder.status !== 'delivered' && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={handleRunGates}
                          className="px-2.5 py-1 rounded-lg bg-zinc-900 text-white text-[11px] hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                        >
                          运行四道闸门
                        </button>
                      )}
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
                          <div className="text-[10px] opacity-80">{formatQualityGateStatus(g.status)}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Evidences */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                      <FileCheck2 className="w-3.5 h-3.5 text-stone-500" />
                      完成证据
                    </div>
                    <span className="text-[11px] text-stone-500">
                      共 {orderDetail.evidences.length} 条 · 无证据且四闸未过禁止进检查
                    </span>
                  </div>
                  {orderDetail.evidences.length === 0 ? (
                    <div className="p-3 rounded-xl border border-dashed border-stone-200 text-[11px] text-stone-400 text-center">
                      暂未提交完成证据
                    </div>
                  ) : (
                    orderDetail.evidences.map((ev) => (
                      <div key={ev.id} className="p-2.5 rounded-xl bg-stone-50 border border-stone-200 text-xs">
                        <div className="font-medium text-zinc-900">
                          {ev.title}{' '}
                          <span className="text-stone-400 font-mono text-[10px]">{ev.uri_or_path}</span>
                        </div>
                        <div className="text-stone-600 mt-0.5 text-[11px]">{ev.content_excerpt}</div>
                      </div>
                    ))
                  )}

                  {orderDetail.workOrder.status === 'in_progress' && (
                    <div className="p-3 rounded-xl border border-stone-200 space-y-2 bg-stone-50/50">
                      <div className="text-[11px] font-medium text-zinc-800">补充完成证据、跑四闸并提交检查</div>
                      <input value={evTitle} onChange={(e) => setEvTitle(e.target.value)} placeholder="证据标题" className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-stone-200 bg-white" />
                      <input value={evUri} onChange={(e) => setEvUri(e.target.value)} placeholder="文件路径或日志链接" className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-stone-200 bg-white" />
                      <input value={evExcerpt} onChange={(e) => setEvExcerpt(e.target.value)} placeholder="测试输出摘要" className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-stone-200 bg-white" />
                      <div className="flex gap-2">
                        <button type="button" disabled={busy} onClick={handleAddEvidence} className="flex-1 py-1.5 rounded-lg bg-stone-800 text-white text-xs cursor-pointer disabled:opacity-50">
                          附证据
                        </button>
                        <button type="button" disabled={busy} onClick={handleSubmitReview} className="flex-1 py-1.5 rounded-lg bg-violet-700 text-white text-xs cursor-pointer disabled:opacity-50">
                          提交检查
                        </button>
                      </div>
                    </div>
                  )}

                  {orderDetail.workOrder.status === 'in_review' && (
                    <div className="p-3 rounded-xl border border-violet-200 bg-violet-50/40 space-y-2">
                      <div className="text-xs font-semibold text-violet-900">异岗检查官验收</div>
                      {!isAuthorizedReviewer && (
                        <div className="p-2 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-900">
                          当前操作视角无权验收该工单，请在顶栏切换至指定检查员「{orderDetail.workOrder.reviewer_name || '检查员'}」或总监视角。
                        </div>
                      )}
                      <input value={reviewComment} onChange={(e) => setReviewComment(e.target.value)} placeholder="检查结论说明" className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-stone-200 bg-white" />
                      <input value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} placeholder="若打回，写明原因以便自动沉淀进公司手册" className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-stone-200 bg-white" />
                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={busy || !isAuthorizedReviewer}
                          onClick={() => handleReviewDecision('approved')}
                          className="flex-1 py-1.5 rounded-lg bg-emerald-700 text-white text-xs flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" /> 验收交付
                        </button>
                        <button
                          type="button"
                          disabled={busy || !isAuthorizedReviewer}
                          onClick={() => handleReviewDecision('rejected')}
                          className="flex-1 py-1.5 rounded-lg bg-rose-600 text-white text-xs flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <XCircle className="w-3.5 h-3.5" /> 打回并沉淀手册
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Collapsible Process Trace */}
                <div className="border-t border-stone-200 pt-3">
                  <button
                    type="button"
                    onClick={() => setShowTrace(!showTrace)}
                    className="flex items-center gap-1 text-xs text-stone-500 hover:text-zinc-900 cursor-pointer"
                  >
                    {showTrace ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                    查看折叠的执行过程留档 · {orderDetail.workOrder.process_trace?.length || 0} 步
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
            className="bg-white rounded-2xl border border-[#e6e3dc] p-6 w-full max-w-md space-y-3.5 shadow-xl animate-modal-in"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-zinc-900">新建工作事项与接活建单</h3>
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                aria-label="关闭弹窗"
                className="p-1 rounded-lg text-stone-400 hover:text-zinc-900 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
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
            <button
              type="submit"
              disabled={busy}
              className="w-full py-2 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 disabled:opacity-50 flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" /> 提交建单
            </button>
          </form>
        </div>
      )}
    </div>
  );
};
