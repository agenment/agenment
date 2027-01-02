import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FlaskConical,
  GitBranch,
  Maximize2,
  Play,
  Plus,
  Rocket,
  Workflow,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react';
import {
  apiFetch,
  formatWorkflowNodeStatus,
  formatWorkflowRunStatus,
  formatWorkflowTrigger,
  type ApiContext
} from '../lib/api';
import { useEscapeKey } from '../lib/useEscapeKey';

interface WorkflowNode {
  id: string;
  type: string;
  label: string;
  x: number;
  y: number;
  config: Record<string, unknown>;
}

interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
  conditionLabel?: string;
}

interface WorkflowRecord {
  id: string;
  name: string;
  description: string;
  trigger_type: string;
  webhook_token: string;
  status: string;
  current_version_no: number;
  published_version_no?: number | null;
  has_unpublished_changes?: boolean;
  last_dry_run_passed: boolean;
  latest_dry_run_passed?: boolean;
  latest_graph: { nodes: WorkflowNode[]; edges: WorkflowEdge[] };
  version_count: number;
  prod_run_count: number;
}

const NODE_W = 144;
const NODE_H = 66;

const NODE_STYLE: Record<string, { badge: string; border: string; bg: string }> = {
  start: { badge: '触发', border: 'border-zinc-900', bg: 'bg-zinc-900 text-white' },
  parallel_fork: { badge: '并行分叉', border: 'border-sky-300', bg: 'bg-sky-50 text-sky-900' },
  parallel_join: { badge: '并行汇合', border: 'border-sky-300', bg: 'bg-sky-50 text-sky-900' },
  employee: { badge: '员工节点', border: 'border-stone-300', bg: 'bg-white text-zinc-900' },
  review: { badge: '检查循环', border: 'border-violet-300', bg: 'bg-violet-50 text-violet-900' },
  condition: { badge: '条件分支', border: 'border-amber-300', bg: 'bg-amber-50 text-amber-900' },
  boss_approval: { badge: '总监批准', border: 'border-rose-300', bg: 'bg-rose-50 text-rose-900' },
  end: { badge: '归档结束', border: 'border-emerald-300', bg: 'bg-emerald-50 text-emerald-900' }
};

export const WorkflowCanvasView: React.FC<{
  ctx: ApiContext;
  currentRole: 'boss' | 'manager' | 'worker' | 'reviewer';
  employees: Array<{ id: string; code: string; name: string; title: string; role_type: string; is_human?: boolean }>;
  onToast: (msg: string, isError?: boolean) => void;
}> = ({ ctx, currentRole, employees, onToast }) => {
  const canManage = currentRole === 'boss' || currentRole === 'manager';
  const [workflows, setWorkflows] = useState<WorkflowRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [selectedNode, setSelectedNode] = useState<WorkflowNode | null>(null);
  const [versions, setVersions] = useState<Array<{ id: string; version_no: number; change_note: string; dry_run_passed: boolean; created_at: string }>>([]);
  const [runs, setRuns] = useState<Array<{ id: string; mode: string; status: string; waiting_node_ids_json?: string[]; branch_outputs_json?: Record<string, { label?: string; summary?: string }>; started_at: string }>>([]);
  const [dryTrace, setDryTrace] = useState<Array<{ nodeId: string; label: string; status: string; detail: string; attempt: number }>>([]);
  const [busy, setBusy] = useState(false);

  // Canvas zoom / auto-fit state
  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const [containerW, setContainerW] = useState(1200);
  const [zoomScale, setZoomScale] = useState<number | null>(null);

  // Create Workflow Modal state
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newTrigger, setNewTrigger] = useState<'manual' | 'schedule' | 'webhook' | 'message'>('webhook');
  const [newExecCode, setNewExecCode] = useState('');
  const [newRevCode, setNewRevCode] = useState('');
  const [newActionType, setNewActionType] = useState<'external_message' | 'code_merge' | 'spend_money'>('code_merge');

  useEscapeKey(showCreate, () => setShowCreate(false));

  const load = async () => {
    const res = await apiFetch<{ workflows: WorkflowRecord[] }>('/api/workflows', ctx);
    setWorkflows(res.workflows);
    setSelectedId((prev) =>
      res.workflows.some((w) => w.id === prev) ? prev : (res.workflows[0]?.id || '')
    );
  };

  useEffect(() => {
    load().catch(() => undefined);
  }, [ctx.companyId]);

  useEffect(() => {
    if (!selectedId) {
      setVersions([]);
      setRuns([]);
      return;
    }
    apiFetch<{ versions: typeof versions; runs?: typeof runs }>(`/api/workflows/${selectedId}/versions`, ctx)
      .then((r) => {
        setVersions(r.versions);
        setRuns(r.runs || []);
      })
      .catch(() => undefined);
  }, [selectedId, ctx.companyId]);

  // Pre-fill real employees from the current company for the Create Workflow Modal
  useEffect(() => {
    if (employees.length === 0) {
      setNewExecCode('');
      setNewRevCode('');
      return;
    }
    const aiWorker = employees.find((e) => !e.is_human && e.role_type === 'worker') || employees.find((e) => !e.is_human) || employees[0];
    if (!employees.some((e) => e.code === newExecCode)) {
      setNewExecCode(aiWorker.code);
    }
    const rev =
      employees.find((e) => e.role_type === 'reviewer' && e.code !== aiWorker.code) ||
      employees.find((e) => e.code !== aiWorker.code) ||
      employees[0];
    if (!employees.some((e) => e.code === newRevCode)) {
      setNewRevCode(rev.code);
    }
  }, [employees, newExecCode, newRevCode]);

  // Observe canvas wrapper width for automatic fit-to-view
  useEffect(() => {
    const el = canvasWrapRef.current;
    if (!el) return;
    const update = () => setContainerW(Math.max(320, el.clientWidth - 32));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [workflows.length, selectedId]);

  const current = workflows.find((w) => w.id === selectedId) || workflows[0];
  const graph = current?.latest_graph || { nodes: [], edges: [] };
  const nodeMap = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph.nodes]);

  // Compute exact graph bounding box so fit-to-view works for any workflow size
  const bounds = useMemo(() => {
    if (graph.nodes.length === 0) {
      return { minX: 0, minY: 0, width: 960, height: 340 };
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of graph.nodes) {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + NODE_W);
      maxY = Math.max(maxY, n.y + NODE_H);
    }
    const padX = 44;
    const padTop = 36;
    const padBottom = 148; // generous clearance for reject-loop & branch arcs
    return {
      minX: minX - padX,
      minY: minY - padTop,
      width: Math.max(640, maxX - minX + padX * 2),
      height: Math.max(320, maxY - minY + padTop + padBottom)
    };
  }, [graph.nodes]);

  const fitScale = Math.min(1, Math.max(0.45, containerW / bounds.width));
  const effectiveScale = zoomScale ?? fitScale;

  const isLatestAlreadyPublished = Boolean(
    current && current.status === 'published' && !current.has_unpublished_changes
  );

  const handleDryRun = async () => {
    if (!current) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ passed: boolean; report: { steps: typeof dryTrace } }>(
        `/api/workflows/${current.id}/dry-run`,
        ctx,
        { method: 'POST', body: { simulateFirstReviewReject: true, mockPayload: { week: '2027-W01' } } }
      );
      setDryTrace(res.report.steps);
      onToast(res.passed ? '假数据试运行通过，可转正式发布' : '试运行失败，请检查画布节点', !res.passed);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '试运行失败', true);
    } finally {
      setBusy(false);
    }
  };

  const handlePublish = async () => {
    if (!current) return;
    setBusy(true);
    try {
      await apiFetch(`/api/workflows/${current.id}/publish`, ctx, { method: 'POST' });
      onToast(`工作流 v${current.current_version_no} 已正式发布生效`);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '发布被拦截', true);
    } finally {
      setBusy(false);
    }
  };

  const handleTrigger = async () => {
    if (!current) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ status: string; executedVersionNo?: number; steps: typeof dryTrace }>(
        `/api/workflows/${current.id}/trigger`,
        ctx,
        { method: 'POST', body: { triggerSource: 'manual', payload: { initiatedBy: 'web-canvas' } } }
      );
      setDryTrace(res.steps);
      onToast(
        res.status === 'waiting_approval'
          ? `正式工作流已运行至「总监批准」节点，已推送批准提醒`
          : `工作流正式运行完成：${formatWorkflowRunStatus(res.status)}`
      );
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '触发失败', true);
    } finally {
      setBusy(false);
    }
  };

  const handleCreateDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    const execEmp = employees.find((em) => em.code === newExecCode);
    const revEmp = employees.find((em) => em.code === newRevCode);
    if (!execEmp) {
      onToast('请先选择当前公司的有效执行岗位', true);
      return;
    }
    setBusy(true);
    try {
      const hasDistinctReviewer = Boolean(revEmp && revEmp.code !== execEmp.code);
      const nodes: WorkflowNode[] = [
        { id: 's', type: 'start', label: `${formatWorkflowTrigger(newTrigger)}`, x: 40, y: 120, config: {} },
        {
          id: 'w1',
          type: 'employee',
          label: `${execEmp.name}执行`,
          x: 260,
          y: 120,
          config: { employeeCode: execEmp.code, deliverableSpec: newDesc.trim() || newName.trim() }
        }
      ];
      const edges: WorkflowEdge[] = [{ id: 'e1', source: 's', target: 'w1' }];

      let prevId = 'w1';
      let nextX = 480;
      if (hasDistinctReviewer && revEmp) {
        nodes.push({
          id: 'rv',
          type: 'review',
          label: `${revEmp.name}复核`,
          x: nextX,
          y: 120,
          config: { reviewerCode: revEmp.code, backToNodeId: 'w1', maxLoops: 2 }
        });
        edges.push({ id: 'e2', source: prevId, target: 'rv' });
        edges.push({ id: 'e_rej', source: 'rv', target: 'w1', conditionLabel: '打回重做' });
        prevId = 'rv';
        nextX += 220;
      }

      nodes.push({
        id: 'ap',
        type: 'boss_approval',
        label: '总监终审放行',
        x: nextX,
        y: 120,
        config: { actionType: newActionType, approvalSummary: `批准「${newName.trim()}」正式执行` }
      });
      edges.push({ id: 'e3', source: prevId, target: 'ap', conditionLabel: hasDistinctReviewer ? '检查通过' : undefined });
      nextX += 220;

      nodes.push({ id: 'ed', type: 'end', label: '归档入库', x: nextX, y: 120, config: {} });
      edges.push({ id: 'e4', source: 'ap', target: 'ed', conditionLabel: '已批准' });

      const res = await apiFetch<{ workflow: WorkflowRecord }>('/api/workflows', ctx, {
        method: 'POST',
        body: {
          name: newName.trim(),
          description: newDesc.trim() || '新建自定义流程草稿，需通过假数据试运行后方可正式发布',
          triggerType: newTrigger,
          graph: { nodes, edges }
        }
      });
      setShowCreate(false);
      setNewName('');
      setNewDesc('');
      setSelectedId(res.workflow.id);
      setZoomScale(null);
      onToast('已新建草稿工作流，请先执行假数据试运行后再正式发布');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '创建工作流失败', true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-2xl border border-[#e6e3dc] p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {workflows.map((wf) => (
            <button
              key={wf.id}
              onClick={() => {
                setSelectedId(wf.id);
                setSelectedNode(null);
                setDryTrace([]);
                setZoomScale(null);
              }}
              className={`px-3 py-1.5 rounded-xl text-xs font-medium border cursor-pointer flex items-center gap-1.5 ${
                current?.id === wf.id
                  ? 'bg-zinc-900 text-white border-zinc-900'
                  : 'bg-stone-50 text-zinc-700 border-stone-200 hover:bg-stone-100'
              }`}
            >
              <span>{wf.name}</span>
              <span className={`px-1.5 py-0.5 rounded text-[10px] ${
                wf.status === 'published'
                  ? (current?.id === wf.id ? 'bg-emerald-500/25 text-emerald-200' : 'bg-emerald-100 text-emerald-800')
                  : 'bg-amber-100 text-amber-900'
              }`}>
                {wf.status === 'published' ? (wf.has_unpublished_changes ? `正式v${wf.published_version_no}/有新稿` : '正式') : '草稿'}
              </span>
            </button>
          ))}
          <button
            type="button"
            disabled={!canManage}
            title={canManage ? '配置并新建流程画布' : '仅总监或主管可新建流程'}
            onClick={() => setShowCreate(true)}
            className="px-3 py-1.5 rounded-xl text-xs border border-dashed border-stone-300 text-stone-700 hover:border-zinc-900 hover:text-zinc-900 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" /> 新建流程画布
          </button>
        </div>

        {current && (
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              disabled={busy}
              onClick={handleDryRun}
              className="px-3 py-1.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 text-xs font-medium hover:bg-amber-100 disabled:opacity-50 flex items-center gap-1.5 cursor-pointer"
            >
              <FlaskConical className="w-3.5 h-3.5" /> 假数据试运行
            </button>
            <button
              type="button"
              disabled={busy || !canManage || isLatestAlreadyPublished}
              title={
                isLatestAlreadyPublished
                  ? `当前最新版本 v${current.current_version_no} 已正式发布`
                  : !canManage
                    ? '仅总监或主管可发布工作流'
                    : '将已试运行通过的最新版本转正式发布'
              }
              onClick={handlePublish}
              className={`px-3 py-1.5 rounded-xl text-xs font-medium flex items-center gap-1.5 transition-colors ${
                isLatestAlreadyPublished
                  ? 'bg-stone-100 text-stone-500 border border-stone-200 cursor-default'
                  : 'bg-emerald-700 text-white hover:bg-emerald-800 disabled:opacity-40 cursor-pointer'
              }`}
            >
              <Rocket className="w-3.5 h-3.5" />
              {isLatestAlreadyPublished ? `已发布 v${current.current_version_no}` : '转正式发布'}
            </button>
            <button
              type="button"
              disabled={busy || current.status !== 'published'}
              title={current.status !== 'published' ? '请先完成试运行并正式发布后再触发' : '触发正式运行'}
              onClick={handleTrigger}
              className="px-3 py-1.5 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 disabled:opacity-40 flex items-center gap-1.5 cursor-pointer"
            >
              <Play className="w-3.5 h-3.5" /> 立即触发运行
            </button>
          </div>
        )}
      </div>

      {/* Empty State when a company has no workflows yet */}
      {!current ? (
        <div className="bg-white rounded-2xl border border-[#e6e3dc] p-12 text-center space-y-3">
          <div className="w-10 h-10 rounded-2xl bg-stone-100 text-stone-500 flex items-center justify-center mx-auto">
            <Workflow className="w-5 h-5" />
          </div>
          <h2 className="text-sm font-semibold text-zinc-900">当前公司尚未配置固定工作流</h2>
          <p className="text-xs text-stone-500 max-w-md mx-auto">
            固定工作流可按定时、Webhook 或消息自动串联岗位执行、异岗复核打回循环与总监审批放行；上线前强制要求假数据试运行通过。
          </p>
          {canManage && (
            <button
              type="button"
              onClick={() => setShowCreate(true)}
              className="px-4 py-2 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" /> 创建首个流程画布
            </button>
          )}
        </div>
      ) : (
        <>
          {/* Interactive Auto-Fit Scalable Workflow Canvas */}
          <div className="bg-white rounded-2xl border border-[#e6e3dc] overflow-hidden">
            <div className="px-4 py-3 border-b border-[#ece9e2] flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="min-w-0">
                <span className="font-semibold text-zinc-900">{current.name}</span>
                <span className="text-stone-500 ml-2">{current.description}</span>
                {current.has_unpublished_changes && (
                  <span className="ml-2 px-2 py-0.5 rounded-md bg-amber-50 border border-amber-200 text-amber-800 text-[10px]">
                    画布为草稿 v{current.current_version_no}，当前正式运行版本为 v{current.published_version_no}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 text-[11px] text-stone-500 flex-wrap">
                <span>触发：{formatWorkflowTrigger(current.trigger_type)}</span>
                <span className="font-mono">v{current.current_version_no}</span>
                <div className="flex items-center gap-1 pl-2 border-l border-stone-200">
                  <button
                    type="button"
                    onClick={() => setZoomScale(Math.max(0.45, Number((effectiveScale - 0.12).toFixed(2))))}
                    title="缩小画布"
                    className="p-1 rounded-lg border border-stone-200 bg-white hover:bg-stone-50 text-zinc-700 cursor-pointer"
                  >
                    <ZoomOut className="w-3.5 h-3.5" />
                  </button>
                  <span className="font-mono tabular-nums w-10 text-center text-[10px] text-zinc-700">
                    {Math.round(effectiveScale * 100)}%
                  </span>
                  <button
                    type="button"
                    onClick={() => setZoomScale(Math.min(1.25, Number((effectiveScale + 0.12).toFixed(2))))}
                    title="放大画布"
                    className="p-1 rounded-lg border border-stone-200 bg-white hover:bg-stone-50 text-zinc-700 cursor-pointer"
                  >
                    <ZoomIn className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setZoomScale(null)}
                    title="自适应全览画布"
                    className="px-2 py-1 rounded-lg border border-stone-200 bg-white hover:bg-stone-50 text-zinc-700 text-[10px] flex items-center gap-1 cursor-pointer"
                  >
                    <Maximize2 className="w-3 h-3" /> 适配全览
                  </button>
                </div>
              </div>
            </div>

            <div ref={canvasWrapRef} className="overflow-x-auto bg-[#faf9f5] p-4">
              <div
                style={{
                  width: Math.ceil(bounds.width * effectiveScale),
                  height: Math.ceil(bounds.height * effectiveScale)
                }}
              >
                <div
                  className="relative origin-top-left"
                  style={{
                    width: bounds.width,
                    height: bounds.height,
                    transform: `scale(${effectiveScale})`
                  }}
                >
                  <svg className="absolute inset-0 w-full h-full pointer-events-none">
                    <defs>
                      <marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                        <path d="M0,0 L8,4 L0,8 Z" fill="#78716c" />
                      </marker>
                      <marker id="arrow-reject" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                        <path d="M0,0 L8,4 L0,8 Z" fill="#e11d48" />
                      </marker>
                      <marker id="arrow-skip" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                        <path d="M0,0 L8,4 L0,8 Z" fill="#0284c7" />
                      </marker>
                    </defs>
                    {graph.edges.map((edge) => {
                      const src = nodeMap.get(edge.source);
                      const dst = nodeMap.get(edge.target);
                      if (!src || !dst) return null;
                      const sx = src.x - bounds.minX;
                      const sy = src.y - bounds.minY;
                      const dx = dst.x - bounds.minX;
                      const dy = dst.y - bounds.minY;

                      const isReject = Boolean(edge.conditionLabel?.includes('打回')) || dx < sx;
                      const isBypass = !isReject && dx - sx > 280;

                      let d: string;
                      let labelX: number;
                      let labelY: number;

                      if (isReject) {
                        // Deep downward loop with label safely below curve apex — ZERO overlap!
                        const startX = sx + NODE_W / 2;
                        const startY = sy + NODE_H;
                        const endX = dx + NODE_W / 2;
                        const endY = dy + NODE_H;
                        const ctrlY = Math.max(startY, endY) + 92;
                        d = `M ${startX} ${startY} C ${startX} ${ctrlY}, ${endX} ${ctrlY}, ${endX} ${endY}`;
                        labelX = (startX + endX) / 2;
                        labelY = Math.max(startY, endY) + 84;
                      } else if (isBypass) {
                        // Clean upward bypass arc (e.g. n_cond -> n_end skipping boss_approval)
                        const startX = sx + NODE_W / 2;
                        const startY = sy;
                        const endX = dx + NODE_W / 2;
                        const endY = dy;
                        const ctrlY = Math.min(startY, endY) - 72;
                        d = `M ${startX} ${startY} C ${startX} ${ctrlY}, ${endX} ${ctrlY}, ${endX} ${endY}`;
                        labelX = (startX + endX) / 2;
                        labelY = Math.min(startY, endY) - 56;
                      } else {
                        const x1 = sx + NODE_W;
                        const y1 = sy + NODE_H / 2;
                        const x2 = dx;
                        const y2 = dy + NODE_H / 2;
                        const midX = (x1 + x2) / 2;
                        d = `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`;
                        labelX = midX;
                        labelY = (y1 + y2) / 2 - 22;
                      }

                      const labelText = edge.conditionLabel || '';
                      const pillW = Math.max(40, labelText.length * 10 + 12);

                      return (
                        <g key={edge.id}>
                          <path
                            d={d}
                            fill="none"
                            stroke={isReject ? '#e11d48' : isBypass ? '#0284c7' : '#a8a29e'}
                            strokeWidth={isReject ? 2 : 1.75}
                            strokeDasharray={isReject || isBypass ? '5 4' : undefined}
                            markerEnd={isReject ? 'url(#arrow-reject)' : isBypass ? 'url(#arrow-skip)' : 'url(#arrow)'}
                          />
                          {labelText && (
                            <g transform={`translate(${labelX}, ${labelY})`}>
                              <rect
                                x={-pillW / 2}
                                y={-9}
                                width={pillW}
                                height={18}
                                rx={9}
                                fill={isReject ? '#fff1f2' : isBypass ? '#f0f9ff' : '#ffffff'}
                                stroke={isReject ? '#fda4af' : isBypass ? '#7dd3fc' : '#e7e5e4'}
                                strokeWidth={1}
                              />
                              <text
                                x={0}
                                y={3.5}
                                textAnchor="middle"
                                fontSize="10"
                                fontWeight={600}
                                fill={isReject ? '#be123c' : isBypass ? '#0369a1' : '#44403c'}
                              >
                                {labelText}
                              </text>
                            </g>
                          )}
                        </g>
                      );
                    })}
                  </svg>

                  {graph.nodes.map((node) => {
                    const st = NODE_STYLE[node.type] || NODE_STYLE.employee;
                    const active = selectedNode?.id === node.id;
                    return (
                      <button
                        key={node.id}
                        type="button"
                        onClick={() => setSelectedNode(node)}
                        style={{ left: node.x - bounds.minX, top: node.y - bounds.minY, width: NODE_W, height: NODE_H }}
                        className={`absolute p-2.5 rounded-xl border text-left shadow-sm transition cursor-pointer flex flex-col justify-center ${st.bg} ${st.border} ${
                          active ? 'ring-2 ring-zinc-900' : ''
                        }`}
                      >
                        <div className="text-[10px] opacity-75">{st.badge}</div>
                        <div className="text-xs font-semibold truncate mt-0.5">{node.label}</div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* Bottom Grid: Trace + Node Inspector + Version History */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div className="bg-white rounded-2xl border border-[#e6e3dc] p-4 space-y-2.5">
              <div className="text-xs font-semibold text-zinc-900">试运行与执行轨迹</div>
              {runs.filter((r) => r.status === 'waiting_async_output').map((ar) => (
                <div key={ar.id} className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-[11px] space-y-1.5">
                  <div className="font-semibold text-amber-900">
                    异步并行分支等待产物（运行 {ar.id.slice(0, 8)}）
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {(ar.waiting_node_ids_json || []).map((nid) => (
                      <button
                        key={nid}
                        type="button"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            const res = await apiFetch<{ status: string; steps: typeof dryTrace }>(
                              `/api/workflows/runs/${ar.id}/nodes/${nid}/complete`,
                              ctx,
                              { method: 'POST', body: { summary: `节点 ${nid} 异步交付产物已提交并汇总` } }
                            );
                            setDryTrace(res.steps || []);
                            onToast(`节点 ${nid} 产物已回传，工作流状态：${formatWorkflowRunStatus(res.status)}`);
                            const refreshed = await apiFetch<{ versions: typeof versions; runs?: typeof runs }>(`/api/workflows/${selectedId}/versions`, ctx);
                            setVersions(refreshed.versions);
                            setRuns(refreshed.runs || []);
                          } catch (err) {
                            onToast(err instanceof Error ? err.message : '提交产物失败', true);
                          } finally {
                            setBusy(false);
                          }
                        }}
                        className="px-2 py-1 rounded-lg bg-zinc-900 text-white text-[10px] hover:bg-zinc-800 cursor-pointer"
                      >
                        提交节点 {nid} 产物并续跑
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              {dryTrace.length === 0 ? (
                <p className="text-xs text-stone-500">点击上方「假数据试运行」或「立即触发运行」查看每一步节点回放。</p>
              ) : (
                <div className="space-y-1.5 max-h-60 overflow-y-auto">
                  {dryTrace.map((s, idx) => (
                    <div key={idx} className="p-2 rounded-xl bg-stone-50 border border-stone-200 text-[11px]">
                      <div className="flex items-center justify-between font-medium text-zinc-900">
                        <span>{idx + 1}. {s.label}</span>
                        <span className={s.status === 'rejected' || s.status === 'failed' ? 'text-rose-600' : s.status === 'waiting_approval' ? 'text-amber-700' : 'text-emerald-700'}>
                          {formatWorkflowNodeStatus(s.status)}
                        </span>
                      </div>
                      <div className="text-stone-600 mt-0.5">{s.detail}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="bg-white rounded-2xl border border-[#e6e3dc] p-4 space-y-2">
              <div className="text-xs font-semibold text-zinc-900">节点配置详情</div>
              {selectedNode ? (
                <div className="text-xs space-y-1.5">
                  <div className="font-medium text-zinc-900">
                    {selectedNode.label} · {(NODE_STYLE[selectedNode.type]?.badge) || selectedNode.type}
                  </div>
                  <pre className="p-2.5 rounded-xl bg-stone-50 border border-stone-200 text-[11px] overflow-x-auto text-stone-700">
                    {JSON.stringify(selectedNode.config, null, 2)}
                  </pre>
                </div>
              ) : (
                <p className="text-xs text-stone-500">点击画布中任意节点查看绑定的员工、检查官、循环上限或批准规则。</p>
              )}
            </div>

            <div className="bg-white rounded-2xl border border-[#e6e3dc] p-4 space-y-2">
              <div className="flex items-center justify-between">
                <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                  <GitBranch className="w-3.5 h-3.5 text-stone-500" /> 版本历史
                </div>
                <span className="text-[11px] text-stone-500 tabular-nums">共 {versions.length} 版</span>
              </div>
              <div className="space-y-2">
                {versions.map((v) => (
                  <div key={v.id} className="p-2.5 rounded-xl bg-stone-50 border border-stone-200 text-xs flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-medium text-zinc-900 truncate">v{v.version_no} · {v.change_note}</div>
                      <div className="text-[11px] text-stone-500 flex items-center gap-1 mt-0.5">
                        <Clock className="w-3 h-3" /> {new Date(v.created_at).toLocaleString()}
                      </div>
                    </div>
                    {v.dry_run_passed ? (
                      <span className="text-[11px] text-emerald-700 flex items-center gap-0.5 shrink-0"><CheckCircle2 className="w-3.5 h-3.5" /> 试跑通过</span>
                    ) : (
                      <span className="text-[11px] text-amber-700 flex items-center gap-0.5 shrink-0"><AlertTriangle className="w-3.5 h-3.5" /> 待试跑</span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </>
      )}

      {/* Create Workflow Modal (uses real company employees, never hardcoded EMP-013/EMP-015!) */}
      {showCreate && (
        <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs flex items-center justify-center p-4" onClick={() => setShowCreate(false)}>
          <form
            onSubmit={handleCreateDraft}
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl border border-stone-200 shadow-2xl w-full max-w-md p-6 space-y-3.5 animate-modal-in"
          >
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-zinc-900">新建固定工作流</h3>
                <p className="text-[11px] text-stone-500 mt-0.5">绑定当前公司真实岗位，试运行通过后方可发布</p>
              </div>
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                aria-label="关闭弹窗"
                className="p-1 text-stone-400 hover:text-zinc-900 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <input
              required
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="流程名称（如：每日集群健康巡检与发布）"
              className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200"
            />
            <textarea
              rows={2}
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              placeholder="流程说明与产出目标"
              className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200 resize-none"
            />
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] text-stone-500 mb-1">触发方式</label>
                <select
                  value={newTrigger}
                  onChange={(e) => setNewTrigger(e.target.value as typeof newTrigger)}
                  className="w-full px-2.5 py-2 text-xs rounded-xl border border-stone-200 bg-white"
                >
                  <option value="webhook">Webhook 回调</option>
                  <option value="schedule">定时触发</option>
                  <option value="manual">手动触发</option>
                  <option value="message">消息触发</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-stone-500 mb-1">审批红线类型</label>
                <select
                  value={newActionType}
                  onChange={(e) => setNewActionType(e.target.value as typeof newActionType)}
                  className="w-full px-2.5 py-2 text-xs rounded-xl border border-stone-200 bg-white"
                >
                  <option value="code_merge">合并代码</option>
                  <option value="external_message">对外发消息</option>
                  <option value="spend_money">付费采购</option>
                </select>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] text-stone-500 mb-1">执行员工</label>
                <select
                  value={newExecCode}
                  onChange={(e) => setNewExecCode(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs rounded-xl border border-stone-200 bg-white"
                >
                  {employees.map((em) => (
                    <option key={em.id} value={em.code}>
                      {em.name} · {em.title}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-stone-500 mb-1">异岗检查员</label>
                <select
                  value={newRevCode}
                  onChange={(e) => setNewRevCode(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs rounded-xl border border-stone-200 bg-white"
                >
                  {employees
                    .filter((em) => em.code !== newExecCode)
                    .map((em) => (
                      <option key={em.id} value={em.code}>
                        {em.name} · {em.title}
                      </option>
                    ))}
                </select>
              </div>
            </div>
            <div className="flex gap-2 pt-1">
              <button type="button" onClick={() => setShowCreate(false)} className="flex-1 py-2 rounded-xl border border-stone-200 text-xs cursor-pointer">
                取消
              </button>
              <button
                type="submit"
                disabled={busy || employees.length === 0}
                className="flex-1 py-2 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
              >
                {busy ? '创建中…' : '创建草稿画布'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
