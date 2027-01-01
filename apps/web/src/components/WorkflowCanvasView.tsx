import React, { useEffect, useState } from 'react';
import { Play, FlaskConical, Rocket, GitBranch, Clock, CheckCircle2, AlertTriangle } from 'lucide-react';
import { apiFetch, type ApiContext } from '../lib/api';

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
  last_dry_run_passed: boolean;
  latest_graph: { nodes: WorkflowNode[]; edges: WorkflowEdge[] };
  version_count: number;
  prod_run_count: number;
}

const NODE_STYLE: Record<string, { badge: string; border: string; bg: string }> = {
  start: { badge: '触发', border: 'border-zinc-900', bg: 'bg-zinc-900 text-white' },
  parallel_fork: { badge: '并行分叉', border: 'border-sky-300', bg: 'bg-sky-50 text-sky-900' },
  parallel_join: { badge: '并行汇合', border: 'border-sky-300', bg: 'bg-sky-50 text-sky-900' },
  employee: { badge: '员工节点', border: 'border-stone-300', bg: 'bg-white text-zinc-900' },
  review: { badge: '检查循环', border: 'border-violet-300', bg: 'bg-violet-50 text-violet-900' },
  condition: { badge: '条件分支', border: 'border-amber-300', bg: 'bg-amber-50 text-amber-900' },
  boss_approval: { badge: '老板批准', border: 'border-rose-300', bg: 'bg-rose-50 text-rose-900' },
  end: { badge: '归档结束', border: 'border-emerald-300', bg: 'bg-emerald-50 text-emerald-900' }
};

export const WorkflowCanvasView: React.FC<{
  ctx: ApiContext;
  onToast: (msg: string, isError?: boolean) => void;
}> = ({ ctx, onToast }) => {
  const [workflows, setWorkflows] = useState<WorkflowRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [selectedNode, setSelectedNode] = useState<WorkflowNode | null>(null);
  const [versions, setVersions] = useState<Array<{ id: string; version_no: number; change_note: string; dry_run_passed: boolean; created_at: string }>>([]);
  const [dryTrace, setDryTrace] = useState<Array<{ nodeId: string; label: string; status: string; detail: string; attempt: number }>>([]);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const res = await apiFetch<{ workflows: WorkflowRecord[] }>('/api/workflows', ctx);
    setWorkflows(res.workflows);
    setSelectedId((prev) =>
      res.workflows.some((w) => w.id === prev) ? prev : (res.workflows[0]?.id || '')
    );
  };

  useEffect(() => {
    setSelectedId('');
    setSelectedNode(null);
    setDryTrace([]);
    setVersions([]);
    load().catch(() => undefined);
  }, [ctx.companyId]);

  useEffect(() => {
    if (!selectedId) return;
    apiFetch<{ versions: typeof versions }>(`/api/workflows/${selectedId}/versions`, ctx)
      .then((r) => setVersions(r.versions))
      .catch(() => undefined);
  }, [selectedId, ctx.companyId]);

  const current = workflows.find((w) => w.id === selectedId) || workflows[0];

  const handleDryRun = async () => {
    if (!current) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ passed: boolean; report: { steps: typeof dryTrace } }>(
        `/api/workflows/${current.id}/dry-run`,
        ctx,
        { method: 'POST', body: { simulateFirstReviewReject: true, mockPayload: { week: '2026-W53' } } }
      );
      setDryTrace(res.report.steps);
      onToast(res.passed ? '假数据试运行通过（含检查打回循环验证），可转正式发布' : '试运行失败，请检查画布', !res.passed);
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
      onToast('工作流已正式发布生效');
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
      const res = await apiFetch<{ status: string; steps: typeof dryTrace; approvalRequestId?: string }>(
        `/api/workflows/${current.id}/trigger`,
        ctx,
        { method: 'POST', body: { triggerSource: 'manual', payload: { initiatedBy: 'web-canvas' } } }
      );
      setDryTrace(res.steps);
      onToast(
        res.status === 'waiting_approval'
          ? '正式工作流已运行至「老板批准」节点，已推送飞书与手机等待批准'
          : `工作流正式运行完成（状态：${res.status}）`
      );
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '触发失败', true);
    } finally {
      setBusy(false);
    }
  };

  const handleCreateDraft = async () => {
    try {
      const res = await apiFetch<{ workflow: WorkflowRecord }>('/api/workflows', ctx, {
        method: 'POST',
        body: {
          name: `新建固定流程 ${new Date().toLocaleTimeString()}`,
          description: '示例草稿流程，未试运行前禁止发布上线',
          triggerType: 'webhook',
          graph: {
            nodes: [
              { id: 's', type: 'start', label: 'Webhook 触发', x: 60, y: 140, config: {} },
              { id: 'w1', type: 'employee', label: '研发施工', x: 300, y: 140, config: { employeeCode: 'EMP-013' } },
              { id: 'rv', type: 'review', label: '代码检查官复核', x: 560, y: 140, config: { reviewerCode: 'EMP-015', backToNodeId: 'w1', maxLoops: 2 } },
              { id: 'ap', type: 'boss_approval', label: '总监批合并代码', x: 820, y: 140, config: { actionType: 'code_merge' } },
              { id: 'ed', type: 'end', label: '归档入库', x: 1080, y: 140, config: {} }
            ],
            edges: [
              { id: 'e1', source: 's', target: 'w1' },
              { id: 'e2', source: 'w1', target: 'rv' },
              { id: 'e3', source: 'rv', target: 'ap', conditionLabel: '通过' },
              { id: 'e4', source: 'rv', target: 'w1', conditionLabel: '打回重做' },
              { id: 'e5', source: 'ap', target: 'ed' }
            ]
          }
        }
      });
      setSelectedId(res.workflow.id);
      onToast('已新建草稿工作流：请先运行假数据试运行再转正式');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '创建失败', true);
    }
  };

  const graph = current?.latest_graph || { nodes: [], edges: [] };
  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));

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
                {wf.status === 'published' ? '正式' : '草稿'}
              </span>
            </button>
          ))}
          <button
            onClick={handleCreateDraft}
            className="px-3 py-1.5 rounded-xl text-xs border border-dashed border-stone-300 text-stone-600 hover:border-zinc-900 hover:text-zinc-900 cursor-pointer"
          >
            + 新建流程画布
          </button>
        </div>

        {current && (
          <div className="flex items-center gap-2">
            <button
              disabled={busy}
              onClick={handleDryRun}
              className="px-3 py-1.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 text-xs font-medium hover:bg-amber-100 flex items-center gap-1.5 cursor-pointer"
            >
              <FlaskConical className="w-3.5 h-3.5" /> 假数据试运行
            </button>
            <button
              disabled={busy}
              onClick={handlePublish}
              className="px-3 py-1.5 rounded-xl bg-emerald-700 text-white text-xs font-medium hover:bg-emerald-800 flex items-center gap-1.5 cursor-pointer"
            >
              <Rocket className="w-3.5 h-3.5" /> 转正式发布
            </button>
            <button
              disabled={busy}
              onClick={handleTrigger}
              className="px-3 py-1.5 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 flex items-center gap-1.5 cursor-pointer"
            >
              <Play className="w-3.5 h-3.5" /> 立即触发运行
            </button>
          </div>
        )}
      </div>

      {current && (
        <>
          {/* Interactive Visual Workflow Canvas */}
          <div className="bg-white rounded-2xl border border-[#e6e3dc] overflow-hidden">
            <div className="px-4 py-3 border-b border-[#ece9e2] flex flex-wrap items-center justify-between gap-2 text-xs">
              <div>
                <span className="font-semibold text-zinc-900">{current.name}</span>
                <span className="text-stone-500 ml-2">{current.description}</span>
              </div>
              <div className="flex items-center gap-3 text-[11px] text-stone-500 font-mono">
                <span>触发：{current.trigger_type}</span>
                <span>Webhook: /api/webhooks/workflows/{current.webhook_token}</span>
                <span>v{current.current_version_no}</span>
              </div>
            </div>

            <div className="overflow-x-auto bg-[#faf9f5] p-6">
              <div className="relative" style={{ width: 1850, height: 390 }}>
                <svg className="absolute inset-0 w-full h-full pointer-events-none">
                  <defs>
                    <marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                      <path d="M0,0 L8,4 L0,8 Z" fill="#78716c" />
                    </marker>
                    <marker id="arrow-reject" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                      <path d="M0,0 L8,4 L0,8 Z" fill="#e11d48" />
                    </marker>
                  </defs>
                  {graph.edges.map((edge) => {
                    const src = nodeMap.get(edge.source);
                    const dst = nodeMap.get(edge.target);
                    if (!src || !dst) return null;
                    const isReject = Boolean(edge.conditionLabel?.includes('打回'));
                    const x1 = src.x + 150;
                    const y1 = src.y + 34;
                    const x2 = dst.x;
                    const y2 = dst.y + 34;
                    const d = isReject
                      ? `M ${src.x + 75} ${src.y + 68} C ${src.x + 75} ${src.y + 135}, ${dst.x + 75} ${dst.y + 135}, ${dst.x + 75} ${dst.y + 68}`
                      : `M ${x1} ${y1} C ${(x1 + x2) / 2} ${y1}, ${(x1 + x2) / 2} ${y2}, ${x2} ${y2}`;
                    return (
                      <g key={edge.id}>
                        <path
                          d={d}
                          fill="none"
                          stroke={isReject ? '#e11d48' : '#a8a29e'}
                          strokeWidth={isReject ? 2 : 1.75}
                          strokeDasharray={isReject ? '5 4' : undefined}
                          markerEnd={isReject ? 'url(#arrow-reject)' : 'url(#arrow)'}
                        />
                        {edge.conditionLabel && (
                          <text
                            x={isReject ? (src.x + dst.x) / 2 + 75 : (x1 + x2) / 2}
                            y={isReject ? src.y + 125 : (y1 + y2) / 2 - 6}
                            textAnchor="middle"
                            fontSize="11"
                            fill={isReject ? '#be123c' : '#57534e'}
                          >
                            {edge.conditionLabel}
                          </text>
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
                      onClick={() => setSelectedNode(node)}
                      style={{ left: node.x, top: node.y, width: 150 }}
                      className={`absolute p-2.5 rounded-xl border text-left shadow-sm transition cursor-pointer ${st.bg} ${st.border} ${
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

          {/* Bottom Grid: Dry-Run/Execution Trace + Node Inspector + Version History */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div className="bg-white rounded-2xl border border-[#e6e3dc] p-4 space-y-2.5">
              <div className="text-xs font-semibold text-zinc-900">试运行与执行轨迹</div>
              {dryTrace.length === 0 ? (
                <p className="text-xs text-stone-500">点击上方「假数据试运行」或「立即触发运行」查看每一步节点回放。</p>
              ) : (
                <div className="space-y-1.5 max-h-60 overflow-y-auto">
                  {dryTrace.map((s, idx) => (
                    <div key={idx} className="p-2 rounded-xl bg-stone-50 border border-stone-200 text-[11px]">
                      <div className="flex items-center justify-between font-medium text-zinc-900">
                        <span>{idx + 1}. {s.label}</span>
                        <span className={s.status === 'rejected' ? 'text-rose-600' : s.status === 'waiting_approval' ? 'text-amber-700' : 'text-emerald-700'}>
                          {s.status}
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
                  <div className="font-medium text-zinc-900">{selectedNode.label}（{selectedNode.type}）</div>
                  <pre className="p-2.5 rounded-xl bg-stone-50 border border-stone-200 text-[11px] overflow-x-auto text-stone-700">
                    {JSON.stringify(selectedNode.config, null, 2)}
                  </pre>
                </div>
              ) : (
                <p className="text-xs text-stone-500">点击画布中任意节点查看绑定的员工、检查官、循环上限或批准规则。</p>
              )}
            </div>

            <div className="bg-white rounded-2xl border border-[#e6e3dc] p-4 space-y-2">
              <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                <GitBranch className="w-3.5 h-3.5 text-stone-500" /> 版本历史（共 {versions.length} 版）
              </div>
              <div className="space-y-2">
                {versions.map((v) => (
                  <div key={v.id} className="p-2.5 rounded-xl bg-stone-50 border border-stone-200 text-xs flex items-center justify-between">
                    <div>
                      <div className="font-medium text-zinc-900">v{v.version_no} · {v.change_note}</div>
                      <div className="text-[11px] text-stone-500 flex items-center gap-1 mt-0.5">
                        <Clock className="w-3 h-3" /> {new Date(v.created_at).toLocaleString()}
                      </div>
                    </div>
                    {v.dry_run_passed ? (
                      <span className="text-[11px] text-emerald-700 flex items-center gap-0.5"><CheckCircle2 className="w-3.5 h-3.5" /> 试跑通过</span>
                    ) : (
                      <span className="text-[11px] text-amber-700 flex items-center gap-0.5"><AlertTriangle className="w-3.5 h-3.5" /> 待试跑</span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
