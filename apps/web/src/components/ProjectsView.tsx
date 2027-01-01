import React, { useCallback, useEffect, useState } from 'react';
import {
  Building2,
  CheckCircle2,
  Clock,
  DollarSign,
  FileArchive,
  FolderKanban,
  Plus,
  Users,
  X
} from 'lucide-react';
import { apiFetch, type ApiContext } from '../lib/api';
import type { BuildingProject } from './Building3DView';

const STATUS_META: Record<
  BuildingProject['status'],
  { label: string; cls: string }
> = {
  active: { label: '推进中', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  planning: { label: '规划中', cls: 'bg-sky-50 text-sky-700 border-sky-200' },
  on_hold: { label: '暂停中', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  completed: { label: '已结项', cls: 'bg-stone-100 text-stone-700 border-stone-200' }
};

const COLOR_SWATCHES = ['#10e898', '#ff3b8d', '#38bdf8', '#fbbf24', '#a855f7', '#f97316'];

const WO_STATUS_LABEL: Record<string, string> = {
  delivered: '已交付',
  in_progress: '施工中',
  in_review: '检查中',
  waiting_approval: '待批准',
  escalated: '卡住喊人',
  rejected: '已打回',
  need_clarify: '待澄清',
  intake: '待派单',
  dispatched: '已派单'
};

export const ProjectsView: React.FC<{
  ctx: ApiContext;
  employees: Array<{ id: string; code: string; name: string; title: string; role_type: string }>;
  onToast: (msg: string, isError?: boolean) => void;
  onLocateInBuilding: (projectId: string) => void;
  onOpenKanbanProject: (projectId: string) => void;
  onRefreshBuilding: () => void;
}> = ({
  ctx,
  employees,
  onToast,
  onLocateInBuilding,
  onOpenKanbanProject,
  onRefreshBuilding
}) => {
  const [projects, setProjects] = useState<BuildingProject[]>([]);
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);

  const [name, setName] = useState('');
  const [summary, setSummary] = useState('');
  const [leadId, setLeadId] = useState('');
  const [accentColor, setAccentColor] = useState(COLOR_SWATCHES[0]);
  const [submitting, setSubmitting] = useState(false);

  const loadProjects = useCallback(async () => {
    if (!ctx.companyId) return;
    setLoading(true);
    try {
      const res = await apiFetch<{ projects: BuildingProject[] }>('/api/projects', ctx);
      setProjects(res.projects || []);
    } finally {
      setLoading(false);
    }
  }, [ctx.companyId]);

  useEffect(() => {
    loadProjects().catch(() => undefined);
  }, [loadProjects]);

  useEffect(() => {
    if (employees.length === 0) {
      setLeadId('');
      return;
    }
    if (!employees.some((e) => e.id === leadId)) {
      const mgr = employees.find((e) => e.role_type === 'manager') || employees[0];
      setLeadId(mgr.id);
    }
  }, [employees, leadId]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSubmitting(true);
    try {
      const res = await apiFetch<{ project: { code: string; name: string } }>('/api/projects', ctx, {
        method: 'POST',
        body: {
          name: name.trim(),
          summary: summary.trim(),
          accentColor,
          leadEmployeeId: leadId || null,
          targetDate: new Date(Date.now() + 21 * 24 * 3600 * 1000).toISOString()
        }
      });
      onToast(`已立项 ${res.project.code}「${res.project.name}」，已写入审计账本`);
      setShowCreate(false);
      setName('');
      setSummary('');
      await loadProjects();
      onRefreshBuilding();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '新建项目失败', true);
    } finally {
      setSubmitting(false);
    }
  };

  const totalOrders = projects.reduce((a, p) => a + p.total_work_orders, 0);
  const deliveredOrders = projects.reduce((a, p) => a + p.delivered_work_orders, 0);
  const totalDeliverables = projects.reduce((a, p) => a + p.deliverable_count, 0);
  const totalCost = projects.reduce((a, p) => a + p.total_cost_usd, 0);

  return (
    <div className="space-y-5">
      {/* Executive Header Strip */}
      <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <FolderKanban className="w-4 h-4 text-zinc-700" />
            <h1 className="text-base font-semibold text-zinc-900">公司项目总览</h1>
          </div>
          <p className="text-xs text-stone-500">
            所有工单、交付物与跨楼层协作均按项目归属聚合，点击卡片可直接在三维大楼中定位项目团队与协作链路。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-4 px-4 py-2 rounded-xl bg-stone-50 border border-stone-200/80 text-xs tabular-nums">
            <div>
              <div className="text-[10px] text-stone-500">在办项目</div>
              <div className="font-semibold text-zinc-900">{projects.length} 个</div>
            </div>
            <div className="w-px h-6 bg-stone-200" />
            <div>
              <div className="text-[10px] text-stone-500">工单交付</div>
              <div className="font-semibold text-zinc-900">
                {deliveredOrders}/{totalOrders}
              </div>
            </div>
            <div className="w-px h-6 bg-stone-200" />
            <div>
              <div className="text-[10px] text-stone-500">入库成品</div>
              <div className="font-semibold text-zinc-900">{totalDeliverables} 份</div>
            </div>
            <div className="w-px h-6 bg-stone-200" />
            <div>
              <div className="text-[10px] text-stone-500">累计模型成本</div>
              <div className="font-semibold text-zinc-900">${totalCost.toFixed(4)}</div>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setShowCreate(true)}
            className="px-3.5 py-2 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 flex items-center gap-1.5 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" /> 新建项目
          </button>
        </div>
      </div>

      {loading ? (
        <div className="text-center py-12 text-xs text-stone-500">正在加载公司项目账本…</div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {projects.map((p) => {
            const st = STATUS_META[p.status] || STATUS_META.active;
            return (
              <div
                key={p.id}
                className="bg-white rounded-2xl border border-[#e6e3dc] p-5 flex flex-col justify-between gap-4 shadow-[0_1px_3px_rgba(0,0,0,0.03)] hover:border-stone-300 transition-colors"
              >
                <div className="space-y-3.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span
                          className="w-2.5 h-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: p.accent_color }}
                        />
                        <span className="font-mono text-xs text-stone-500">{p.code}</span>
                        <span className={`px-2 py-0.5 rounded-md text-[10px] font-medium border ${st.cls}`}>
                          {st.label}
                        </span>
                      </div>
                      <h2 className="text-base font-semibold text-zinc-900 mt-1">{p.name}</h2>
                      <p className="text-xs text-stone-600 mt-1 leading-relaxed">{p.summary}</p>
                    </div>
                    <div className="text-right shrink-0">
                      <div
                        className="text-xl font-bold tabular-nums"
                        style={{ color: p.accent_color }}
                      >
                        {p.progress_pct}%
                      </div>
                      <div className="text-[10px] text-stone-400">综合进度</div>
                    </div>
                  </div>

                  {/* Progress Track */}
                  <div className="w-full h-2 rounded-full bg-stone-100 overflow-hidden">
                    <div
                      className="h-full rounded-full transition-all duration-300"
                      style={{
                        width: `${Math.max(4, p.progress_pct)}%`,
                        backgroundColor: p.accent_color
                      }}
                    />
                  </div>

                  {/* Key Metrics */}
                  <div className="grid grid-cols-4 gap-2 text-xs">
                    <div className="p-2.5 rounded-xl bg-stone-50 border border-stone-200/70">
                      <div className="text-[10px] text-stone-500 flex items-center gap-1">
                        <Users className="w-3 h-3" /> 项目负责人
                      </div>
                      <div className="font-semibold text-zinc-900 mt-0.5 truncate">
                        {p.lead_name ? `${p.lead_name}` : '待指定'}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-stone-50 border border-stone-200/70 tabular-nums">
                      <div className="text-[10px] text-stone-500 flex items-center gap-1">
                        <CheckCircle2 className="w-3 h-3" /> 关联工单
                      </div>
                      <div className="font-semibold text-zinc-900 mt-0.5">
                        {p.delivered_work_orders}/{p.total_work_orders} 已交
                      </div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-stone-50 border border-stone-200/70 tabular-nums">
                      <div className="text-[10px] text-stone-500 flex items-center gap-1">
                        <FileArchive className="w-3 h-3" /> 交付物
                      </div>
                      <div className="font-semibold text-zinc-900 mt-0.5">
                        {p.deliverable_count} 份
                      </div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-stone-50 border border-stone-200/70 tabular-nums">
                      <div className="text-[10px] text-stone-500 flex items-center gap-1">
                        <DollarSign className="w-3 h-3" /> 项目花费
                      </div>
                      <div className="font-semibold text-zinc-900 mt-0.5">
                        ${p.total_cost_usd.toFixed(4)}
                      </div>
                    </div>
                  </div>

                  {/* Participating Cross-Floor Team */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] font-medium text-stone-500">
                      <span>跨楼层参与团队</span>
                      <span className="font-mono tabular-nums">{p.members.length} 人</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {p.members.map((m) => (
                        <span
                          key={m.employeeId}
                          className="px-2 py-0.5 rounded-lg bg-stone-100 border border-stone-200 text-[11px] text-zinc-800"
                        >
                          <span className="font-mono text-stone-500 mr-1">{m.floorNo}F</span>
                          {m.name} · <span className="text-stone-500">{m.title}</span>
                        </span>
                      ))}
                      {p.members.length === 0 && (
                        <span className="text-[11px] text-stone-400">暂无指派成员</span>
                      )}
                    </div>
                  </div>

                  {/* Linked Work Orders */}
                  {p.work_orders.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-medium text-stone-500">在办与已交付工单</div>
                      <div className="space-y-1">
                        {p.work_orders.slice(0, 4).map((wo) => (
                          <div
                            key={wo.id}
                            className="px-3 py-1.5 rounded-xl bg-stone-50/80 border border-stone-200/70 flex items-center justify-between gap-2 text-xs"
                          >
                            <div className="min-w-0 flex items-center gap-2">
                              <span className="font-mono text-[11px] text-stone-500 shrink-0">
                                {wo.code}
                              </span>
                              <span className="truncate text-zinc-800">{wo.title}</span>
                            </div>
                            <span className="text-[10px] px-2 py-0.5 rounded-md bg-white border border-stone-200 text-stone-600 shrink-0">
                              {WO_STATUS_LABEL[wo.status] || wo.status}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {/* Action Footer */}
                <div className="pt-3 border-t border-stone-100 flex items-center justify-between gap-2">
                  <div className="text-[11px] text-stone-400 flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    {p.target_date
                      ? `目标交付：${new Date(p.target_date).toLocaleDateString('zh-CN')}`
                      : '持续推进中'}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onOpenKanbanProject(p.id)}
                      className="px-3 py-1.5 rounded-xl border border-stone-200 text-xs font-medium text-zinc-700 hover:bg-stone-50 cursor-pointer"
                    >
                      看项目看板
                    </button>
                    <button
                      type="button"
                      onClick={() => onLocateInBuilding(p.id)}
                      className="px-3 py-1.5 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 flex items-center gap-1.5 cursor-pointer"
                    >
                      <Building2 className="w-3.5 h-3.5" /> 在大楼定位团队
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create Project Modal */}
      {showCreate && (
        <div
          className="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setShowCreate(false)}
        >
          <form
            onSubmit={handleCreate}
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl border border-stone-200 shadow-2xl w-full max-w-md p-6 space-y-3.5"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-zinc-900">新建公司项目</h3>
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                className="p-1 text-stone-400 hover:text-zinc-900 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <input
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="项目名称（如：算力集群统一纳管二期）"
              className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200"
            />
            <textarea
              rows={3}
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              placeholder="项目目标、范围与核心交付说明"
              className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200 resize-none"
            />
            <div>
              <label className="block text-[11px] text-stone-500 mb-1">项目负责人</label>
              <select
                value={leadId}
                onChange={(e) => setLeadId(e.target.value)}
                className="w-full px-2.5 py-2 text-xs rounded-xl border border-stone-200 bg-white"
              >
                {employees.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name} · {e.title}（{e.code}）
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] text-stone-500 mb-1.5">项目标识色</label>
              <div className="flex items-center gap-2">
                {COLOR_SWATCHES.map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    onClick={() => setAccentColor(hex)}
                    className={`w-6 h-6 rounded-full border-2 transition-transform cursor-pointer ${
                      accentColor === hex ? 'border-zinc-900 scale-110' : 'border-transparent'
                    }`}
                    style={{ backgroundColor: hex }}
                  />
                ))}
              </div>
            </div>
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                className="flex-1 py-2 rounded-xl border border-stone-200 text-xs cursor-pointer"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="flex-1 py-2 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
              >
                {submitting ? '创建中…' : '立即立项'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
