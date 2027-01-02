import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bell,
  Building2,
  Check,
  CheckCheck,
  ClipboardCheck,
  FolderKanban,
  Inbox,
  Plus,
  ShieldCheck,
  UserCheck,
  Users,
  X
} from 'lucide-react';
import { apiFetch, formatWorkOrderStatus, type ApiContext } from '../lib/api';
import { useEscapeKey } from '../lib/useEscapeKey';
import type { BuildingSnapshot } from './Building3DView';

interface InboxApproval {
  id: string;
  action_type: string;
  policy_name?: string;
  summary: string;
  requester_name?: string;
  requester_title?: string;
  work_order_code?: string;
  current_step_order?: number;
  total_steps?: number;
  active_step_label?: string;
  is_delegated?: boolean;
  created_at: string;
}

interface InboxWorkOrder {
  id: string;
  code: string;
  title: string;
  status: string;
  deliverable_spec: string;
  assignee_name?: string;
  reviewer_name?: string;
  project_code?: string;
  project_name?: string;
  updated_at: string;
}

interface InboxEscalation {
  id: string;
  employee_name: string;
  employee_code: string;
  reason_type: string;
  message: string;
  work_order_code?: string;
  created_at: string;
}

interface InboxNotification {
  id: string;
  category: string;
  title: string;
  summary: string;
  priority: string;
  is_read: boolean;
  created_at: string;
}

interface InboxPayload {
  employeeId: string | null;
  delegatingForCount: number;
  summary: {
    pendingApprovals: number;
    pendingReviews: number;
    assignedOrders: number;
    openEscalations: number;
    unreadNotifications: number;
    totalActionable: number;
  };
  pendingApprovals: InboxApproval[];
  pendingReviews: InboxWorkOrder[];
  assignedOrders: InboxWorkOrder[];
  openEscalations: InboxEscalation[];
  notifications: InboxNotification[];
}

interface DelegationRow {
  id: string;
  delegator_employee_id: string;
  delegate_employee_id: string;
  delegator_name: string;
  delegate_name: string;
  delegate_title: string;
  reason: string;
  ends_at: string;
}

interface VirtualTeamRow {
  id: string;
  code: string;
  name: string;
  purpose: string;
  lead_name?: string;
  project_code?: string;
  members: Array<{ employeeId: string; name: string; departmentName: string; floorNo: number }>;
}

interface InboxWorkbenchProps {
  ctx: ApiContext;
  currentRole: 'boss' | 'manager' | 'worker' | 'reviewer';
  actorName: string;
  actorTitle: string;
  employees: Array<{ id: string; code: string; name: string; title: string; department_name?: string }>;
  snapshot: BuildingSnapshot | null;
  refreshTick: number;
  onToast: (msg: string, isError?: boolean) => void;
  onRefreshGlobal: () => void;
  onOpenBuilding: () => void;
  onOpenKanban: () => void;
  onOpenProjects: () => void;
  onOpenControl: () => void;
}

type InboxFilter = 'all' | 'approvals' | 'reviews' | 'orders' | 'notifications';

export const InboxWorkbenchView: React.FC<InboxWorkbenchProps> = ({
  ctx,
  currentRole,
  actorName,
  actorTitle,
  employees,
  snapshot,
  refreshTick,
  onToast,
  onRefreshGlobal,
  onOpenBuilding,
  onOpenKanban,
  onOpenProjects,
  onOpenControl
}) => {
  const [filter, setFilter] = useState<InboxFilter>('all');
  const [inbox, setInbox] = useState<InboxPayload | null>(null);
  const [delegations, setDelegations] = useState<DelegationRow[]>([]);
  const [virtualTeams, setVirtualTeams] = useState<VirtualTeamRow[]>([]);
  const [notifMode, setNotifMode] = useState<'all' | 'mentions_only' | 'muted'>('all');
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Delegation modal
  const [showDelegateModal, setShowDelegateModal] = useState(false);
  const [delegateTargetId, setDelegateTargetId] = useState('');
  const [delegateReason, setDelegateReason] = useState('外出或休假期间委托审批');
  const [delegateDays, setDelegateDays] = useState('3');

  // Virtual team modal
  const [showTeamModal, setShowTeamModal] = useState(false);
  const [teamCode, setTeamCode] = useState('');
  const [teamName, setTeamName] = useState('');
  const [teamPurpose, setTeamPurpose] = useState('');
  const [teamMembers, setTeamMembers] = useState<string[]>([]);

  useEscapeKey(showDelegateModal, () => setShowDelegateModal(false));
  useEscapeKey(showTeamModal, () => setShowTeamModal(false));

  const loadAll = useCallback(async () => {
    if (!ctx.companyId) return;
    try {
      const [inb, del, pref, vt] = await Promise.all([
        apiFetch<InboxPayload>('/api/inbox', ctx),
        apiFetch<{ delegations: DelegationRow[] }>('/api/delegations', ctx).catch(() => ({ delegations: [] })),
        apiFetch<{ preferences: Array<{ scope_type: string; scope_id: string; mode: 'all' | 'mentions_only' | 'muted' }> }>(
          '/api/notifications/preferences',
          ctx
        ).catch(() => ({ preferences: [] })),
        apiFetch<{ virtualTeams: VirtualTeamRow[] }>('/api/virtual-teams', ctx).catch(() => ({ virtualTeams: [] }))
      ]);
      setInbox(inb);
      setDelegations(del.delegations);
      setVirtualTeams(vt.virtualTeams);
      const globalPref = pref.preferences.find((p) => p.scope_type === 'global' && p.scope_id === 'all');
      if (globalPref) setNotifMode(globalPref.mode);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '加载个人工作台失败', true);
    } finally {
      setLoading(false);
    }
  }, [ctx, onToast]);

  useEffect(() => {
    loadAll();
  }, [loadAll, refreshTick]);

  const handleDecideApproval = async (approvalId: string, decision: 'approved' | 'rejected') => {
    setBusyId(approvalId);
    try {
      const res = await apiFetch<{ stepAdvanced?: boolean }>(`/api/approvals/${approvalId}/decide`, ctx, {
        method: 'POST',
        body: { decision, note: decision === 'approved' ? '个人工作台同意放行' : '个人工作台驳回' }
      });
      onToast(
        decision === 'approved'
          ? res.stepAdvanced
            ? '本级审批已通过，已自动流转至下一审批人'
            : '审批已通过并恢复关联任务'
          : '已驳回该审批请求'
      );
      await loadAll();
      onRefreshGlobal();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '审批操作失败', true);
    } finally {
      setBusyId(null);
    }
  };

  const handleMarkRead = async (id: string) => {
    try {
      await apiFetch(`/api/inbox/${id}/read`, ctx, { method: 'PATCH' });
      await loadAll();
    } catch {
      // ignore
    }
  };

  const handleMarkAllRead = async () => {
    try {
      await apiFetch('/api/inbox/read-all', ctx, { method: 'POST' });
      onToast('已将全部通知标为已读');
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '操作失败', true);
    }
  };

  const handleNotifModeChange = async (mode: 'all' | 'mentions_only' | 'muted') => {
    setNotifMode(mode);
    try {
      await apiFetch('/api/notifications/preferences', ctx, {
        method: 'PUT',
        body: { scopeType: 'global', scopeId: 'all', mode }
      });
      onToast('已更新个人通知降噪策略');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存通知策略失败', true);
    }
  };

  const handleCreateDelegation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!delegateTargetId) return;
    try {
      const days = Math.max(1, Number(delegateDays) || 3);
      const endsAt = new Date(Date.now() + days * 86400 * 1000).toISOString();
      await apiFetch('/api/delegations', ctx, {
        method: 'POST',
        body: { delegateEmployeeId: delegateTargetId, reason: delegateReason, endsAt }
      });
      setShowDelegateModal(false);
      setDelegateTargetId('');
      onToast('已开启审批委托，代理人在有效期内可直接代批');
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '创建委托失败', true);
    }
  };

  const handleRevokeDelegation = async (id: string) => {
    try {
      await apiFetch(`/api/delegations/${id}`, ctx, { method: 'DELETE' });
      onToast('已取消该审批委托');
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '取消委托失败', true);
    }
  };

  const handleCreateVirtualTeam = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/virtual-teams', ctx, {
        method: 'POST',
        body: {
          code: teamCode.trim().toLowerCase(),
          name: teamName.trim(),
          purpose: teamPurpose.trim(),
          memberIds: teamMembers
        }
      });
      setShowTeamModal(false);
      setTeamCode('');
      setTeamName('');
      setTeamPurpose('');
      setTeamMembers([]);
      onToast('已建立跨部门虚拟项目组');
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '创建虚拟项目组失败', true);
    }
  };

  const summary = inbox?.summary ?? {
    pendingApprovals: 0,
    pendingReviews: 0,
    assignedOrders: 0,
    openEscalations: 0,
    unreadNotifications: 0,
    totalActionable: 0
  };

  const canManageTeams = currentRole === 'boss' || currentRole === 'manager';

  return (
    <div className="space-y-5">
      {/* Header context row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-zinc-900">
            与我相关 · {actorName || '个人工作台'}
          </h1>
          <p className="text-xs text-stone-500 mt-0.5">
            {actorTitle ? `${actorTitle} · ` : ''}聚焦待审批、待复核、个人工单与阻塞提醒，需要查看全公司态势时可随时切换三维大楼
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onOpenBuilding}
            className="px-3.5 py-2 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 flex items-center gap-1.5 cursor-pointer"
          >
            <Building2 className="w-3.5 h-3.5" />
            <span>切换三维大楼态势</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Top 4 quiet metric cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <button
          type="button"
          onClick={() => setFilter('approvals')}
          className={`text-left p-4 rounded-2xl border bg-white transition-colors cursor-pointer ${
            filter === 'approvals' ? 'border-zinc-900' : 'border-[#e6e3dc] hover:border-stone-300'
          }`}
        >
          <div className="text-xs text-stone-500">待我审批</div>
          <div className="mt-1.5 flex items-baseline justify-between">
            <span className="text-2xl font-semibold text-zinc-900 tabular-nums">{summary.pendingApprovals}</span>
            {inbox && inbox.delegatingForCount > 0 && (
              <span className="text-[11px] text-amber-700 bg-amber-50 px-1.5 py-0.5 rounded-md">
                含代理
              </span>
            )}
          </div>
        </button>

        <button
          type="button"
          onClick={() => setFilter('reviews')}
          className={`text-left p-4 rounded-2xl border bg-white transition-colors cursor-pointer ${
            filter === 'reviews' ? 'border-zinc-900' : 'border-[#e6e3dc] hover:border-stone-300'
          }`}
        >
          <div className="text-xs text-stone-500">待我复核验收</div>
          <div className="mt-1.5 text-2xl font-semibold text-zinc-900 tabular-nums">{summary.pendingReviews}</div>
        </button>

        <button
          type="button"
          onClick={() => setFilter('orders')}
          className={`text-left p-4 rounded-2xl border bg-white transition-colors cursor-pointer ${
            filter === 'orders' ? 'border-zinc-900' : 'border-[#e6e3dc] hover:border-stone-300'
          }`}
        >
          <div className="text-xs text-stone-500">指派给我的工单</div>
          <div className="mt-1.5 text-2xl font-semibold text-zinc-900 tabular-nums">{summary.assignedOrders}</div>
        </button>

        <button
          type="button"
          onClick={() => setFilter('notifications')}
          className={`text-left p-4 rounded-2xl border bg-white transition-colors cursor-pointer ${
            filter === 'notifications' ? 'border-zinc-900' : 'border-[#e6e3dc] hover:border-stone-300'
          }`}
        >
          <div className="text-xs text-stone-500">卡住提醒与未读通知</div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-semibold text-zinc-900 tabular-nums">{summary.openEscalations}</span>
            <span className="text-xs text-stone-400 tabular-nums">未读 {summary.unreadNotifications}</span>
          </div>
        </button>
      </div>

      {/* Main 2-column workbench layout */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-start">
        {/* Left 2/3: Actionable Inbox Stream */}
        <div className="lg:col-span-2 bg-white rounded-2xl border border-[#e6e3dc] overflow-hidden">
          <div className="px-5 py-3.5 border-b border-[#ece9e2] flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1 overflow-x-auto">
              {(
                [
                  { id: 'all', label: `全部待办 (${summary.totalActionable})` },
                  { id: 'approvals', label: `审批 (${summary.pendingApprovals})` },
                  { id: 'reviews', label: `复核 (${summary.pendingReviews})` },
                  { id: 'orders', label: `工单 (${summary.assignedOrders})` },
                  { id: 'notifications', label: `通知 (${summary.unreadNotifications})` }
                ] as Array<{ id: InboxFilter; label: string }>
              ).map((tabItem) => (
                <button
                  key={tabItem.id}
                  type="button"
                  onClick={() => setFilter(tabItem.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                    filter === tabItem.id
                      ? 'bg-zinc-900 text-white'
                      : 'text-stone-600 hover:bg-stone-100 hover:text-zinc-900'
                  }`}
                >
                  {tabItem.label}
                </button>
              ))}
            </div>
            {summary.unreadNotifications > 0 && (
              <button
                type="button"
                onClick={handleMarkAllRead}
                className="text-xs text-stone-500 hover:text-zinc-900 flex items-center gap-1 cursor-pointer"
              >
                <CheckCheck className="w-3.5 h-3.5" /> 全部已读
              </button>
            )}
          </div>

          <div className="p-5 space-y-4">
            {loading && (
              <div className="py-12 text-center text-xs text-stone-400">正在加载个人收件箱…</div>
            )}

            {!loading && summary.totalActionable === 0 && (inbox?.notifications.length ?? 0) === 0 && (
              <div className="py-12 text-center space-y-2 border border-dashed border-stone-200 rounded-xl">
                <Inbox className="w-6 h-6 text-stone-300 mx-auto" />
                <div className="text-xs font-medium text-zinc-700">当前没有需要你立刻处理的阻塞事项</div>
                <p className="text-[11px] text-stone-500">可前往工作事项看板领活，或打开三维大楼查看团队整体运转</p>
              </div>
            )}

            {/* Pending Approvals */}
            {(filter === 'all' || filter === 'approvals') && (inbox?.pendingApprovals.length ?? 0) > 0 && (
              <section className="space-y-2.5">
                <div className="text-xs font-semibold text-zinc-800 flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-amber-600" />
                  <span>待审批事项</span>
                </div>
                {inbox!.pendingApprovals.map((ap) => (
                  <div
                    key={ap.id}
                    className="p-4 rounded-xl border border-amber-200/80 bg-amber-50/40 flex flex-wrap items-start justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-semibold text-zinc-900">
                          {ap.policy_name || ap.action_type}
                        </span>
                        {ap.total_steps && ap.total_steps > 1 && (
                          <span className="px-1.5 py-0.5 rounded bg-zinc-900 text-white text-[10px] tabular-nums">
                            第 {ap.current_step_order || 1}/{ap.total_steps} 级
                          </span>
                        )}
                        {ap.active_step_label && (
                          <span className="text-[11px] text-stone-600">{ap.active_step_label}</span>
                        )}
                        {ap.is_delegated && (
                          <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 text-[10px]">
                            代理审批
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-zinc-700">{ap.summary}</div>
                      <div className="text-[11px] text-stone-500">
                        发起人：{ap.requester_name || '系统'}
                        {ap.work_order_code ? ` · 关联工单 ${ap.work_order_code}` : ''}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={busyId === ap.id}
                        onClick={() => handleDecideApproval(ap.id, 'rejected')}
                        className="px-3 py-1.5 rounded-lg border border-stone-300 bg-white text-xs text-zinc-700 hover:bg-stone-100 disabled:opacity-50 cursor-pointer"
                      >
                        驳回
                      </button>
                      <button
                        type="button"
                        disabled={busyId === ap.id}
                        onClick={() => handleDecideApproval(ap.id, 'approved')}
                        className="px-3 py-1.5 rounded-lg bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                      >
                        批准
                      </button>
                    </div>
                  </div>
                ))}
              </section>
            )}

            {/* Open Escalations */}
            {(filter === 'all' || filter === 'notifications') && (inbox?.openEscalations.length ?? 0) > 0 && (
              <section className="space-y-2.5">
                <div className="text-xs font-semibold text-zinc-800 flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-rose-600" />
                  <span>卡住喊人提醒</span>
                </div>
                {inbox!.openEscalations.map((es) => (
                  <div
                    key={es.id}
                    className="p-3.5 rounded-xl border border-rose-200/80 bg-rose-50/40 flex items-start justify-between gap-3"
                  >
                    <div className="space-y-0.5">
                      <div className="text-xs font-medium text-zinc-900">
                        {es.employee_name}（{es.employee_code}）
                        {es.work_order_code ? ` · ${es.work_order_code}` : ''}
                      </div>
                      <div className="text-xs text-rose-900/90">{es.message}</div>
                    </div>
                    <button
                      type="button"
                      onClick={onOpenControl}
                      className="px-2.5 py-1 rounded-lg border border-rose-200 bg-white text-[11px] text-rose-800 hover:bg-rose-50 shrink-0 cursor-pointer"
                    >
                      去处理
                    </button>
                  </div>
                ))}
              </section>
            )}

            {/* Pending Reviews */}
            {(filter === 'all' || filter === 'reviews') && (inbox?.pendingReviews.length ?? 0) > 0 && (
              <section className="space-y-2.5">
                <div className="text-xs font-semibold text-zinc-800 flex items-center gap-1.5">
                  <ClipboardCheck className="w-3.5 h-3.5 text-violet-600" />
                  <span>待我独立复核</span>
                </div>
                {inbox!.pendingReviews.map((wo) => (
                  <div
                    key={wo.id}
                    className="p-3.5 rounded-xl border border-stone-200 flex items-center justify-between gap-3"
                  >
                    <div>
                      <div className="text-xs font-semibold text-zinc-900">
                        <span className="font-mono text-stone-500 mr-1.5">{wo.code}</span>
                        {wo.title}
                      </div>
                      <div className="text-[11px] text-stone-500 mt-0.5">
                        施工者：{wo.assignee_name || '未分配'}
                        {wo.project_name ? ` · 项目：${wo.project_name}` : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={onOpenKanban}
                      className="px-3 py-1.5 rounded-lg border border-stone-200 text-xs text-zinc-800 hover:bg-stone-50 shrink-0 cursor-pointer"
                    >
                      打开验收
                    </button>
                  </div>
                ))}
              </section>
            )}

            {/* Assigned Work Orders */}
            {(filter === 'all' || filter === 'orders') && (inbox?.assignedOrders.length ?? 0) > 0 && (
              <section className="space-y-2.5">
                <div className="text-xs font-semibold text-zinc-800 flex items-center gap-1.5">
                  <FolderKanban className="w-3.5 h-3.5 text-emerald-600" />
                  <span>指派给我的在办工单</span>
                </div>
                {inbox!.assignedOrders.map((wo) => (
                  <div
                    key={wo.id}
                    className="p-3.5 rounded-xl border border-stone-200 flex items-center justify-between gap-3"
                  >
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[11px] text-stone-500">{wo.code}</span>
                        <span className="text-xs font-semibold text-zinc-900">{wo.title}</span>
                        <span className="px-1.5 py-0.5 rounded bg-stone-100 text-stone-700 text-[10px]">
                          {formatWorkOrderStatus(wo.status)}
                        </span>
                      </div>
                      <div className="text-[11px] text-stone-500 mt-0.5">
                        检查员：{wo.reviewer_name || '待指定'}
                        {wo.project_name ? ` · 项目：${wo.project_name}` : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={onOpenKanban}
                      className="px-3 py-1.5 rounded-lg border border-stone-200 text-xs text-zinc-800 hover:bg-stone-50 shrink-0 cursor-pointer"
                    >
                      查看进度
                    </button>
                  </div>
                ))}
              </section>
            )}

            {/* Persisted Notifications */}
            {(filter === 'all' || filter === 'notifications') && (inbox?.notifications.length ?? 0) > 0 && (
              <section className="space-y-2">
                <div className="text-xs font-semibold text-zinc-800 flex items-center gap-1.5">
                  <Bell className="w-3.5 h-3.5 text-stone-500" />
                  <span>收件箱通知流</span>
                </div>
                <div className="divide-y divide-stone-100 border border-stone-200 rounded-xl overflow-hidden">
                  {inbox!.notifications.slice(0, 12).map((n) => (
                    <div
                      key={n.id}
                      className={`px-3.5 py-2.5 flex items-start justify-between gap-3 text-xs ${
                        n.is_read ? 'bg-white text-stone-500' : 'bg-stone-50/80 text-zinc-900'
                      }`}
                    >
                      <div>
                        <div className="font-medium">{n.title}</div>
                        {n.summary && <div className="text-[11px] text-stone-500 mt-0.5">{n.summary}</div>}
                      </div>
                      {!n.is_read && (
                        <button
                          type="button"
                          onClick={() => handleMarkRead(n.id)}
                          title="标为已读"
                          className="p-1 rounded-md text-stone-400 hover:text-zinc-900 hover:bg-stone-200/70 shrink-0 cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        </div>

        {/* Right 1/3: Company Cockpit Snapshot, Delegation, Notification Policy & Virtual Teams */}
        <div className="space-y-4">
          {/* Quick Company Status Card */}
          <div className="bg-white rounded-2xl border border-[#e6e3dc] p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                <Building2 className="w-3.5 h-3.5 text-stone-500" />
                公司实时态势
              </h2>
              <button
                type="button"
                onClick={onOpenProjects}
                className="text-[11px] text-stone-500 hover:text-zinc-900 cursor-pointer"
              >
                全部项目
              </button>
            </div>
            {snapshot ? (
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="p-2.5 rounded-xl bg-stone-50 border border-stone-200/70">
                  <div className="text-base font-semibold text-zinc-900 tabular-nums">
                    {snapshot.summary.totalEmployees - snapshot.summary.unknownStale}/{snapshot.summary.totalEmployees}
                  </div>
                  <div className="text-[10px] text-stone-500 mt-0.5">在岗人数</div>
                </div>
                <div className="p-2.5 rounded-xl bg-stone-50 border border-stone-200/70">
                  <div className="text-base font-semibold text-zinc-900 tabular-nums">
                    {snapshot.summary.activeProjects ?? 0}
                  </div>
                  <div className="text-[10px] text-stone-500 mt-0.5">在办项目</div>
                </div>
                <div className="p-2.5 rounded-xl bg-stone-50 border border-stone-200/70">
                  <div className="text-base font-semibold text-zinc-900 tabular-nums">
                    {snapshot.summary.floorCount ?? 0}
                  </div>
                  <div className="text-[10px] text-stone-500 mt-0.5">组织楼层</div>
                </div>
              </div>
            ) : (
              <div className="text-xs text-stone-400">正在同步实时态势…</div>
            )}
          </div>

          {/* Notification Noise Reduction */}
          <div className="bg-white rounded-2xl border border-[#e6e3dc] p-4 space-y-2.5">
            <h2 className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
              <Bell className="w-3.5 h-3.5 text-stone-500" />
              通知降噪策略
            </h2>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: 'all', label: '全部提醒' },
                  { id: 'mentions_only', label: '仅与我相关' },
                  { id: 'muted', label: '免打扰' }
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => handleNotifModeChange(opt.id)}
                  className={`py-1.5 px-2 rounded-lg text-[11px] font-medium border transition-colors cursor-pointer ${
                    notifMode === opt.id
                      ? 'bg-zinc-900 text-white border-zinc-900'
                      : 'bg-white text-stone-600 border-stone-200 hover:bg-stone-50'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* Out-of-Office Approval Delegation */}
          <div className="bg-white rounded-2xl border border-[#e6e3dc] p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                <UserCheck className="w-3.5 h-3.5 text-stone-500" />
                请假与审批委托
              </h2>
              <button
                type="button"
                onClick={() => setShowDelegateModal(true)}
                className="text-[11px] text-zinc-800 hover:underline flex items-center gap-0.5 cursor-pointer"
              >
                <Plus className="w-3 h-3" /> 设置委托
              </button>
            </div>
            {delegations.length === 0 ? (
              <p className="text-[11px] text-stone-500">当前无生效中的审批委托，请假时可一键指定代理人。</p>
            ) : (
              <div className="space-y-2">
                {delegations.map((d) => (
                  <div key={d.id} className="p-2.5 rounded-xl bg-stone-50 border border-stone-200/80 text-xs flex items-start justify-between gap-2">
                    <div>
                      <div className="font-medium text-zinc-900">
                        {d.delegator_name} → {d.delegate_name}
                      </div>
                      <div className="text-[11px] text-stone-500">
                        {d.reason} · 截止 {new Date(d.ends_at).toLocaleDateString('zh-CN')}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleRevokeDelegation(d.id)}
                      className="text-[11px] text-rose-700 hover:underline shrink-0 cursor-pointer"
                    >
                      取消
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Cross-Department Virtual Teams */}
          <div className="bg-white rounded-2xl border border-[#e6e3dc] p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5 text-stone-500" />
                跨部门虚拟项目组
              </h2>
              {canManageTeams && (
                <button
                  type="button"
                  onClick={() => setShowTeamModal(true)}
                  className="text-[11px] text-zinc-800 hover:underline flex items-center gap-0.5 cursor-pointer"
                >
                  <Plus className="w-3 h-3" /> 新建项目组
                </button>
              )}
            </div>
            {virtualTeams.length === 0 ? (
              <p className="text-[11px] text-stone-500">突破楼层部门边界，按专题组合跨部门真人与数字员工。</p>
            ) : (
              <div className="space-y-2">
                {virtualTeams.map((vt) => (
                  <div key={vt.id} className="p-2.5 rounded-xl bg-stone-50 border border-stone-200/80 text-xs">
                    <div className="font-medium text-zinc-900 flex items-center justify-between">
                      <span>{vt.name}</span>
                      <span className="text-[10px] text-stone-500 tabular-nums">{vt.members.length} 人</span>
                    </div>
                    {vt.purpose && <div className="text-[11px] text-stone-500 mt-0.5">{vt.purpose}</div>}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Create Delegation Modal */}
      {showDelegateModal && (
        <div className="fixed inset-0 z-50 bg-black/35 flex items-center justify-center p-4" onClick={() => setShowDelegateModal(false)}>
          <form onSubmit={handleCreateDelegation} onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl p-5 w-full max-w-md space-y-3 border border-stone-200 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-zinc-900">设置审批代理人</h3>
              <button type="button" onClick={() => setShowDelegateModal(false)} className="p-1 text-stone-400 hover:text-zinc-900 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label className="block text-[11px] text-stone-500 mb-1">指定代理人</label>
              <select
                required
                value={delegateTargetId}
                onChange={(e) => setDelegateTargetId(e.target.value)}
                className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200 bg-white"
              >
                <option value="">请选择代理同事…</option>
                {employees.filter((e) => e.id !== ctx.actorId).map((e) => (
                  <option key={e.id} value={e.id}>{e.name} · {e.title}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] text-stone-500 mb-1">委托事由</label>
              <input value={delegateReason} onChange={(e) => setDelegateReason(e.target.value)} className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
            </div>
            <div>
              <label className="block text-[11px] text-stone-500 mb-1">有效时长（天）</label>
              <input type="number" min="1" max="30" value={delegateDays} onChange={(e) => setDelegateDays(e.target.value)} className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
            </div>
            <div className="flex gap-2 pt-1">
              <button type="button" onClick={() => setShowDelegateModal(false)} className="flex-1 py-2 rounded-xl border border-stone-200 text-xs cursor-pointer">取消</button>
              <button type="submit" className="flex-1 py-2 rounded-xl bg-zinc-900 text-white text-xs cursor-pointer">确认生效</button>
            </div>
          </form>
        </div>
      )}

      {/* Create Virtual Team Modal */}
      {showTeamModal && (
        <div className="fixed inset-0 z-50 bg-black/35 flex items-center justify-center p-4" onClick={() => setShowTeamModal(false)}>
          <form onSubmit={handleCreateVirtualTeam} onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl p-5 w-full max-w-md space-y-3 border border-stone-200 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-zinc-900">新建跨部门虚拟项目组</h3>
              <button type="button" onClick={() => setShowTeamModal(false)} className="p-1 text-stone-400 hover:text-zinc-900 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <input required value={teamName} onChange={(e) => setTeamName(e.target.value)} placeholder="项目组名称（如：多人并发架构专项组）" className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
            <input required value={teamCode} onChange={(e) => setTeamCode(e.target.value)} placeholder="英文标识（小写字母和短横线，如 squad-core）" className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
            <input value={teamPurpose} onChange={(e) => setTeamPurpose(e.target.value)} placeholder="协同目标说明" className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
            <div className="max-h-36 overflow-y-auto border border-stone-200 rounded-xl p-2 space-y-1">
              {employees.map((e) => {
                const checked = teamMembers.includes(e.id);
                return (
                  <label key={e.id} className="flex items-center gap-2 text-xs text-zinc-700 px-1 py-0.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setTeamMembers((prev) => (checked ? prev.filter((x) => x !== e.id) : [...prev, e.id]))
                      }
                    />
                    <span>{e.name} · {e.title}</span>
                  </label>
                );
              })}
            </div>
            <div className="flex gap-2 pt-1">
              <button type="button" onClick={() => setShowTeamModal(false)} className="flex-1 py-2 rounded-xl border border-stone-200 text-xs cursor-pointer">取消</button>
              <button type="submit" className="flex-1 py-2 rounded-xl bg-zinc-900 text-white text-xs cursor-pointer">创建项目组</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
