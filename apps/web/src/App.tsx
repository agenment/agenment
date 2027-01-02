import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Bot,
  Building2,
  ChevronDown,
  FolderKanban,
  HelpCircle,
  Inbox,
  Kanban,
  KeyRound,
  Layers,
  Menu,
  Plus,
  Shield,
  Users,
  Workflow,
  X
} from 'lucide-react';
import { apiFetch, buildWsUrl, formatRoleLabel, type ApiContext } from './lib/api';
import { useEscapeKey } from './lib/useEscapeKey';
import { InboxWorkbenchView } from './components/InboxWorkbenchView';
import {
  AccountAuthModal,
  type AuthMembershipSummary,
  type AuthUserSummary
} from './components/AccountAuthModal';
import { Building3DView, type BuildingSnapshot } from './components/Building3DView';
import { ProjectsView } from './components/ProjectsView';
import { KanbanView } from './components/KanbanView';
import { WorkflowCanvasView } from './components/WorkflowCanvasView';
import { OrgAndScheduleView } from './components/OrgAndScheduleView';
import { KnowledgeDeliverablesView } from './components/KnowledgeDeliverablesView';
import { ControlPlaneView } from './components/ControlPlaneView';
import { AutonomyCollabView } from './components/AutonomyCollabView';
import { EcosystemHubView } from './components/EcosystemHubView';
import { HelpModal } from './components/HelpModal';
import { LIGHTING_PRESETS, type LightingMode } from './components/building3d/constants';

export interface Company {
  id: string;
  slug: string;
  name: string;
  runtime_adapter: 'openmausbot' | 'openma';
  workstation_provider: 'pve' | 'docker' | 'local-sandbox';
  egress_strict_mode: boolean;
  telemetry_enabled: boolean;
  employee_count: number;
}

export interface AppEmployee {
  id: string;
  code: string;
  name: string;
  title: string;
  role_type: 'boss' | 'manager' | 'worker' | 'reviewer';
  is_human: boolean;
  department_id?: string;
  department_name?: string;
  floor_no?: number;
}

type TabId = 'inbox' | 'building' | 'autonomy' | 'ecosystem' | 'projects' | 'kanban' | 'workflows' | 'org' | 'knowledge' | 'control';

const VALID_TABS: TabId[] = ['inbox', 'building', 'autonomy', 'ecosystem', 'projects', 'kanban', 'workflows', 'org', 'knowledge', 'control'];

function readUrlState(): { tab: TabId; company: string; project: string | null } {
  if (typeof window === 'undefined') return { tab: 'inbox', company: '', project: null };
  const sp = new URLSearchParams(window.location.search);
  const rawTab = sp.get('tab') as TabId | null;
  const tab: TabId = rawTab && VALID_TABS.includes(rawTab) ? rawTab : 'inbox';
  const company = sp.get('company') || '';
  const project = sp.get('project') || null;
  return { tab, company, project };
}

export default function App() {
  const initialUrl = useMemo(() => readUrlState(), []);
  const [tab, setTab] = useState<TabId>(initialUrl.tab);
  const [focusedProjectId, setFocusedProjectId] = useState<string | null>(initialUrl.project);
  const [focusedWorkOrderId, setFocusedWorkOrderId] = useState<string | null>(null);
  const [lightingMode, setLightingMode] = useState<LightingMode>('night');
  const [companies, setCompanies] = useState<Company[]>([]);
  const [companyId, setCompanyId] = useState<string>('');
  const [employees, setEmployees] = useState<AppEmployee[]>([]);
  const [actorId, setActorId] = useState<string>('');
  const [allowPerspectiveSwitch, setAllowPerspectiveSwitch] = useState(true);
  const [isSuperAdmin, setIsSuperAdmin] = useState(false);
  const [snapshot, setSnapshot] = useState<BuildingSnapshot | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [toast, setToast] = useState<{ msg: string; isError?: boolean } | null>(null);
  const [showNewCompany, setShowNewCompany] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [authUser, setAuthUser] = useState<AuthUserSummary | null>(null);
  const [authMemberships, setAuthMemberships] = useState<AuthMembershipSummary[]>([]);
  const [inboxActionableCount, setInboxActionableCount] = useState(0);
  const [refreshTick, setRefreshTick] = useState(0);
  const [showMoreNav, setShowMoreNav] = useState(false);
  const [showMobileNav, setShowMobileNav] = useState(false);
  const [newCompName, setNewCompName] = useState('');
  const [newCompSlug, setNewCompSlug] = useState('');
  const [newCompStarterOrg, setNewCompStarterOrg] = useState(true);

  useEscapeKey(showNewCompany, () => setShowNewCompany(false));
  useEscapeKey(showMobileNav, () => setShowMobileNav(false));
  useEscapeKey(showMoreNav, () => setShowMoreNav(false));

  const showToast = useCallback((msg: string, isError?: boolean) => {
    setToast({ msg, isError });
    setTimeout(() => setToast((prev) => (prev?.msg === msg ? null : prev)), 4500);
  }, []);

  // Only attach actorId when it belongs to the currently loaded company's employee roster!
  const activeActor = useMemo(
    () => employees.find((e) => e.id === actorId) || null,
    [employees, actorId]
  );
  const safeActorId = activeActor ? activeActor.id : undefined;
  const currentRole = activeActor?.role_type || 'boss';
  const ctx: ApiContext = useMemo(
    () => ({ companyId, actorId: safeActorId }),
    [companyId, safeActorId]
  );

  // Sync URL query params (company, tab, project) so page refresh & back/forward keep full context
  useEffect(() => {
    if (!companyId || typeof window === 'undefined') return;
    const sp = new URLSearchParams(window.location.search);
    const comp = companies.find((c) => c.id === companyId);
    sp.set('company', comp?.slug || companyId);
    sp.set('tab', tab);
    if (focusedProjectId) sp.set('project', focusedProjectId);
    else sp.delete('project');
    const nextUrl = `${window.location.pathname}?${sp.toString()}`;
    if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
      window.history.replaceState(null, '', nextUrl);
    }
  }, [companyId, companies, tab, focusedProjectId]);

  useEffect(() => {
    const onPopState = () => {
      const next = readUrlState();
      setTab(next.tab);
      setFocusedProjectId(next.project);
      if (next.company && companies.length > 0) {
        const matched = companies.find((c) => c.id === next.company || c.slug === next.company);
        if (matched && matched.id !== companyId) {
          setActorId('');
          setSnapshot(null);
          setEmployees([]);
          setCompanyId(matched.id);
        }
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [companies, companyId]);

  const loadCompanies = useCallback(async () => {
    const res = await apiFetch<{ companies: Company[] }>('/api/companies', { companyId: '' });
    setCompanies(res.companies);
    setCompanyId((prev) => {
      if (prev && res.companies.some((c) => c.id === prev)) return prev;
      if (initialUrl.company) {
        const matched = res.companies.find(
          (c) => c.id === initialUrl.company || c.slug === initialUrl.company
        );
        if (matched) return matched.id;
      }
      return res.companies[0]?.id || '';
    });
  }, [initialUrl.company]);

  const handleSwitchCompany = useCallback((nextId: string) => {
    if (nextId === companyId) return;
    // Immediately purge old company actorId & selection BEFORE any new-company requests fire!
    setActorId('');
    setEmployees([]);
    setSnapshot(null);
    setFocusedProjectId(null);
    setFocusedWorkOrderId(null);
    setIsSuperAdmin(false);
    setCompanyId(nextId);
  }, [companyId]);

  const loadCompanyData = useCallback(async () => {
    if (!companyId) return;
    const [snap, emps] = await Promise.all([
      apiFetch<BuildingSnapshot>('/api/building/snapshot', { companyId }),
      apiFetch<{ employees: AppEmployee[] }>('/api/employees', { companyId })
    ]);
    setSnapshot(snap);
    setEmployees(emps.employees);
    setActorId((prev) => {
      if (prev && emps.employees.some((e) => e.id === prev)) return prev;
      return (
        emps.employees.find((e) => e.role_type === 'boss')?.id || emps.employees[0]?.id || ''
      );
    });
  }, [companyId]);

  const loadAuthProfile = useCallback(async () => {
    try {
      const me = await apiFetch<{
        authenticated: boolean;
        user: AuthUserSummary | null;
        memberships: AuthMembershipSummary[];
      }>('/api/auth/me', { companyId: '' });
      setAuthUser(me.authenticated ? me.user : null);
      setAuthMemberships(me.memberships || []);
    } catch {
      setAuthUser(null);
      setAuthMemberships([]);
    }
  }, []);

  useEffect(() => {
    loadAuthProfile().catch(() => undefined);
    loadCompanies().catch(() => undefined);
  }, [loadAuthProfile, loadCompanies]);

  useEffect(() => {
    loadCompanyData().catch(() => undefined);
  }, [loadCompanyData]);

  // Query auth context & personal inbox summary whenever company or actor changes
  useEffect(() => {
    if (!companyId) return;
    apiFetch<{ allowPerspectiveSwitch: boolean; actor: { isSuperAdmin: boolean; employeeId?: string } }>(
      '/api/auth/context',
      { companyId, actorId: safeActorId }
    )
      .then((res) => {
        setAllowPerspectiveSwitch(Boolean(res.allowPerspectiveSwitch));
        setIsSuperAdmin(Boolean(res.actor?.isSuperAdmin));
        if (!res.allowPerspectiveSwitch && res.actor?.employeeId) {
          setActorId(res.actor.employeeId);
        }
      })
      .catch(() => undefined);

    apiFetch<{ totalActionable: number }>('/api/inbox/summary', { companyId, actorId: safeActorId })
      .then((s) => setInboxActionableCount(Number(s.totalActionable || 0)))
      .catch(() => setInboxActionableCount(0));
  }, [companyId, safeActorId, refreshTick]);

  // Realtime WebSocket ledger listener with 300ms batch coalescing & authenticated session token
  useEffect(() => {
    if (!companyId) return;
    let ws: WebSocket | null = null;
    let timer: number | null = null;
    let coalesceTimer: number | null = null;
    let closedByEffect = false;
    let retryMs = 1000;

    const scheduleCoalescedRefresh = () => {
      if (coalesceTimer !== null) return;
      coalesceTimer = window.setTimeout(() => {
        coalesceTimer = null;
        loadCompanyData().catch(() => undefined);
        setRefreshTick((t) => t + 1);
      }, 300);
    };

    const connect = () => {
      if (closedByEffect) return;
      ws = new WebSocket(buildWsUrl(`/ws/events?companyId=${encodeURIComponent(companyId)}`));
      ws.onopen = () => {
        setWsConnected(true);
        retryMs = 1000;
      };
      ws.onclose = () => {
        setWsConnected(false);
        if (!closedByEffect) {
          timer = window.setTimeout(connect, retryMs);
          retryMs = Math.min(retryMs * 2, 10000);
        }
      };
      ws.onerror = () => {
        ws?.close();
      };
      ws.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (
            (data.type === 'ledger.batch' && data.companyId === companyId) ||
            (data.type === 'ledger.event' && data.event?.company_id === companyId)
          ) {
            scheduleCoalescedRefresh();
          }
        } catch {
          // ignore
        }
      };
    };

    connect();
    return () => {
      closedByEffect = true;
      if (timer !== null) window.clearTimeout(timer);
      if (coalesceTimer !== null) window.clearTimeout(coalesceTimer);
      ws?.close();
    };
  }, [companyId, loadCompanyData, authUser?.id]);

  // Global '?' shortcut to toggle Help Modal
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault();
        setShowHelp((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const currentCompany = companies.find((c) => c.id === companyId) || null;
  const isDarkHeader = tab === 'building' && LIGHTING_PRESETS[lightingMode].isDarkChrome;

  // Group all active employees by floor & department for full perspective switcher (no .slice(0,8) truncation!)
  const employeesByFloor = useMemo(() => {
    const groups = new Map<string, { label: string; floorNo: number; items: AppEmployee[] }>();
    for (const emp of employees) {
      const fNo = emp.floor_no ?? 0;
      const dName = emp.department_name || '公司编制';
      const key = `${fNo}-${dName}`;
      const existing = groups.get(key);
      if (existing) existing.items.push(emp);
      else groups.set(key, { label: fNo > 0 ? `${fNo}F ${dName}` : dName, floorNo: fNo, items: [emp] });
    }
    return Array.from(groups.values()).sort((a, b) => b.floorNo - a.floorNo);
  }, [employees]);

  const handleCreateCompany = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiFetch<{ company: Company }>('/api/companies', ctx, {
        method: 'POST',
        body: {
          name: newCompName.trim(),
          slug: newCompSlug.trim().toLowerCase(),
          bootstrapStarterOrg: newCompStarterOrg
        }
      });
      setShowNewCompany(false);
      setNewCompName('');
      setNewCompSlug('');
      setNewCompStarterOrg(true);
      await loadCompanies();
      handleSwitchCompany(res.company.id);
      showToast(
        newCompStarterOrg
          ? `已成立新虚拟公司「${res.company.name}」，已按标准互联网公司模板初始化且账本独立隔离`
          : `已成立新虚拟公司「${res.company.name}」，以 1F 总经办单部门起步且账本独立隔离`
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '创建公司失败', true);
    }
  };

  const TABS: Array<{ id: TabId; label: string; icon: React.ReactNode; primaryOnCompact?: boolean }> = [
    { id: 'inbox', label: '工作台', icon: <Inbox className="w-3.5 h-3.5" />, primaryOnCompact: true },
    { id: 'building', label: '大楼全景', icon: <Building2 className="w-3.5 h-3.5" />, primaryOnCompact: true },
    { id: 'projects', label: '项目管理', icon: <FolderKanban className="w-3.5 h-3.5" /> },
    { id: 'kanban', label: '工作事项', icon: <Kanban className="w-3.5 h-3.5" />, primaryOnCompact: true },
    { id: 'workflows', label: '固定工作流', icon: <Workflow className="w-3.5 h-3.5" /> },
    { id: 'org', label: '编制排班', icon: <Users className="w-3.5 h-3.5" /> },
    { id: 'autonomy', label: '频道与自治', icon: <Bot className="w-3.5 h-3.5" />, primaryOnCompact: true },
    { id: 'ecosystem', label: '生态与多端', icon: <Layers className="w-3.5 h-3.5" /> },
    { id: 'knowledge', label: '手册与考核', icon: <BookOpen className="w-3.5 h-3.5" /> },
    { id: 'control', label: '批准与底座', icon: <Shield className="w-3.5 h-3.5" />, primaryOnCompact: true }
  ];

  const compactPrimaryTabs = TABS.filter((t) => t.primaryOnCompact);
  const compactOverflowTabs = TABS.filter((t) => !t.primaryOnCompact);
  const activeInOverflow = compactOverflowTabs.some((t) => t.id === tab);

  const attentionCount =
    (snapshot?.summary.stuckEscalated ?? 0) + (snapshot?.summary.waitingApproval ?? 0);

  const selectTab = (nextTab: TabId) => {
    setTab(nextTab);
    setShowMoreNav(false);
    setShowMobileNav(false);
  };

  return (
    <div
      className={`min-h-screen transition-colors duration-200 ${
        tab === 'building'
          ? isDarkHeader
            ? 'bg-[#090c14] text-slate-100'
            : 'bg-[#dce6f2] text-[#18181b]'
          : 'bg-[#f7f6f2] text-[#18181b]'
      }`}
    >
      {/* Responsive Single-Row Executive Top Bar (56px): zero clipping across 1440 / 1280 / 1024 / 390 */}
      <header
        className={`sticky top-0 z-30 h-14 border-b backdrop-blur-md transition-colors duration-200 ${
          isDarkHeader
            ? 'bg-[#0d111b]/92 border-white/10 text-slate-100'
            : 'bg-[#f7f6f2]/94 border-[#e6e3dc] text-zinc-900'
        }`}
      >
        <div className="h-full max-w-[1600px] mx-auto px-3 xl:px-4 flex items-center justify-between gap-2">
          {/* Left: Mobile menu button + Brand + Company Selector */}
          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 shrink-0">
            <button
              type="button"
              onClick={() => setShowMobileNav((v) => !v)}
              aria-label="打开导航菜单"
              className={`md:hidden w-8 h-8 rounded-lg border flex items-center justify-center cursor-pointer ${
                isDarkHeader
                  ? 'bg-white/6 border-white/12 text-slate-100'
                  : 'bg-white border-[#dedad0] text-zinc-800'
              }`}
            >
              {showMobileNav ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
            </button>

            <button
              type="button"
              onClick={() => selectTab('building')}
              className="flex items-center gap-1.5 cursor-pointer shrink-0"
              title="回到虚拟公司大楼首页"
            >
              <div
                className={`w-7 h-7 rounded-lg flex items-center justify-center font-semibold text-xs ${
                  isDarkHeader
                    ? 'bg-amber-400/18 text-amber-300 border border-amber-300/35'
                    : 'bg-zinc-900 text-white'
                }`}
              >
                A
              </div>
              <span className="text-sm font-semibold tracking-tight hidden xl:inline">
                Agenment
              </span>
            </button>

            <span className={`hidden xl:inline ${isDarkHeader ? 'text-white/15' : 'text-stone-300'}`}>
              /
            </span>

            <div className="flex items-center gap-1 min-w-0">
              <select
                aria-label="切换虚拟公司"
                value={companyId}
                onChange={(e) => handleSwitchCompany(e.target.value)}
                className={`px-2 py-1.5 rounded-lg text-xs font-medium border max-w-[156px] sm:max-w-[172px] 2xl:max-w-[216px] truncate cursor-pointer transition-colors ${
                  isDarkHeader
                    ? 'bg-white/6 border-white/12 text-slate-100 hover:bg-white/10'
                    : 'bg-white border-[#dedad0] text-zinc-900 hover:border-stone-400'
                }`}
              >
                {companies.map((c) => (
                  <option key={c.id} value={c.id} className="text-zinc-900 bg-white">
                    {c.name} · {c.employee_count}人
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={currentRole !== 'boss' && currentRole !== 'manager'}
                onClick={() => setShowNewCompany(true)}
                title={
                  currentRole === 'boss' || currentRole === 'manager'
                    ? '新建独立虚拟公司'
                    : '仅总监或主管可新建虚拟公司'
                }
                aria-label="新建虚拟公司"
                className={`w-7 h-7 rounded-lg border flex items-center justify-center transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0 ${
                  isDarkHeader
                    ? 'bg-white/6 border-white/12 text-slate-300 hover:bg-white/12 hover:text-white'
                    : 'bg-white border-[#dedad0] text-stone-600 hover:text-zinc-900'
                }`}
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Center Nav (>=1280px): Full 7 tabs cleanly fit with zero truncation */}
          <nav
            aria-label="主功能导航"
            className="hidden xl:flex items-center gap-0.5 2xl:gap-1 shrink-0"
          >
            {TABS.map((t) => {
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => selectTab(t.id)}
                  className={`relative px-2 2xl:px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors shrink-0 cursor-pointer whitespace-nowrap ${
                    active
                      ? isDarkHeader
                        ? 'bg-white text-slate-950'
                        : 'bg-zinc-900 text-white'
                      : isDarkHeader
                        ? 'text-slate-300 hover:bg-white/8 hover:text-white'
                        : 'text-stone-600 hover:bg-stone-200/70 hover:text-zinc-900'
                  }`}
                >
                  {t.icon}
                  <span>{t.label}</span>
                  {t.id === 'inbox' && inboxActionableCount > 0 && !active && (
                    <span
                      title={`${inboxActionableCount} 项与我相关待办`}
                      className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-amber-500 text-white text-[10px] font-semibold tabular-nums shrink-0"
                    >
                      {inboxActionableCount}
                    </span>
                  )}
                  {t.id === 'control' && attentionCount > 0 && !active && (
                    <span
                      title={`${attentionCount} 项待处理提醒`}
                      className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-rose-500 text-white text-[10px] font-semibold tabular-nums shrink-0"
                    >
                      {attentionCount}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Center Nav (768px..1279px): 4 primary tabs (including 批准与底座) + clean "更多" menu so ZERO tabs clip! */}
          <nav
            aria-label="紧凑功能导航"
            className="hidden md:flex xl:hidden items-center gap-1 shrink-0"
          >
            {compactPrimaryTabs.map((t) => {
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => selectTab(t.id)}
                  className={`relative px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors shrink-0 cursor-pointer whitespace-nowrap ${
                    active
                      ? isDarkHeader
                        ? 'bg-white text-slate-950'
                        : 'bg-zinc-900 text-white'
                      : isDarkHeader
                        ? 'text-slate-300 hover:bg-white/8 hover:text-white'
                        : 'text-stone-600 hover:bg-stone-200/70 hover:text-zinc-900'
                  }`}
                >
                  {t.icon}
                  <span>{t.label}</span>
                  {t.id === 'inbox' && inboxActionableCount > 0 && !active && (
                    <span
                      title={`${inboxActionableCount} 项与我相关待办`}
                      className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-amber-500 text-white text-[10px] font-semibold tabular-nums shrink-0"
                    >
                      {inboxActionableCount}
                    </span>
                  )}
                  {t.id === 'control' && attentionCount > 0 && !active && (
                    <span className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-rose-500 text-white text-[10px] font-semibold tabular-nums">
                      {attentionCount}
                    </span>
                  )}
                </button>
              );
            })}

            <div className="relative">
              <button
                type="button"
                onClick={() => setShowMoreNav((v) => !v)}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1 transition-colors cursor-pointer whitespace-nowrap ${
                  activeInOverflow
                    ? isDarkHeader
                      ? 'bg-white text-slate-950'
                      : 'bg-zinc-900 text-white'
                    : isDarkHeader
                      ? 'text-slate-300 hover:bg-white/8 hover:text-white'
                      : 'text-stone-600 hover:bg-stone-200/70 hover:text-zinc-900'
                }`}
              >
                <span>更多</span>
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
              {showMoreNav && (
                <div className="absolute right-0 mt-1.5 w-44 rounded-xl bg-white text-zinc-900 border border-stone-200 shadow-xl py-1 z-50">
                  {compactOverflowTabs.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => selectTab(t.id)}
                      className={`w-full px-3 py-2 text-left text-xs flex items-center gap-2 cursor-pointer ${
                        tab === t.id ? 'bg-zinc-900 text-white font-medium' : 'hover:bg-stone-100 text-zinc-800'
                      }`}
                    >
                      {t.icon}
                      <span>{t.label}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </nav>

          {/* Right: Full Roster Perspective Switcher + Live Sync Dot + Help (?) */}
          <div className="flex items-center gap-1.5 shrink-0">
            {allowPerspectiveSwitch ? (
              <select
                aria-label="当前操作视角"
                value={actorId}
                onChange={(e) => setActorId(e.target.value)}
                title="切换当前操作身份视角（演示模式）"
                className={`hidden sm:block px-2 py-1.5 rounded-lg text-xs border max-w-[132px] 2xl:max-w-[162px] truncate cursor-pointer transition-colors ${
                  isDarkHeader
                    ? 'bg-white/6 border-white/12 text-slate-200 hover:bg-white/10'
                    : 'bg-white border-[#dedad0] text-zinc-700 hover:border-stone-400'
                }`}
              >
                {employeesByFloor.map((grp) => (
                  <optgroup key={grp.label} label={grp.label}>
                    {grp.items.map((e) => (
                      <option key={e.id} value={e.id} className="text-zinc-900 bg-white">
                        {e.name} · {formatRoleLabel(e.role_type)}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            ) : (
              <span
                title="生产鉴权模式已锁定当前登录身份"
                className={`hidden sm:inline-flex items-center px-2 py-1 rounded-lg text-xs border ${
                  isDarkHeader
                    ? 'bg-white/6 border-white/12 text-slate-200'
                    : 'bg-white border-[#dedad0] text-zinc-700'
                }`}
              >
                {activeActor ? `${activeActor.name} · ${formatRoleLabel(activeActor.role_type)}` : '生产认证'}
              </span>
            )}

            <span
              title={wsConnected ? 'WebSocket 账本实时同步中' : '正在连接实时账本'}
              className={`hidden 2xl:inline-flex items-center gap-1.5 px-2 py-1 rounded-lg text-[11px] border ${
                isDarkHeader
                  ? wsConnected
                    ? 'bg-emerald-500/12 border-emerald-400/25 text-emerald-300'
                    : 'bg-white/5 border-white/10 text-slate-400'
                  : wsConnected
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                    : 'bg-stone-100 border-stone-200 text-stone-500'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  wsConnected ? 'bg-emerald-400' : 'bg-stone-400'
                }`}
              />
              {wsConnected ? '实时' : '连接中'}
            </span>

            <button
              type="button"
              onClick={() => setShowAuthModal(true)}
              title={authUser ? `已登录 ${authUser.displayName}，点击管理会话与跨司权限` : '登录真实团队账号或注册'}
              className={`px-2.5 py-1.5 rounded-lg text-xs border flex items-center gap-1.5 transition-colors cursor-pointer shrink-0 ${
                isDarkHeader
                  ? authUser
                    ? 'bg-emerald-500/12 border-emerald-400/25 text-emerald-200 hover:bg-emerald-500/20'
                    : 'bg-white/6 border-white/12 text-slate-200 hover:bg-white/12'
                  : authUser
                    ? 'bg-zinc-900 text-white border-zinc-900 hover:bg-zinc-800'
                    : 'bg-white border-[#dedad0] text-zinc-700 hover:border-stone-400'
              }`}
            >
              <KeyRound className="w-3.5 h-3.5" />
              <span className="hidden sm:inline max-w-[78px] truncate">
                {authUser ? authUser.displayName : '登录'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setShowHelp(true)}
              aria-label="打开帮助与操作指南"
              title="使用帮助与图例说明 (快捷键 ?)"
              className={`w-8 h-8 rounded-full border flex items-center justify-center transition-colors cursor-pointer shrink-0 ${
                isDarkHeader
                  ? 'bg-white/8 border-white/18 text-slate-100 hover:bg-white hover:text-slate-950'
                  : 'bg-white border-stone-300 text-zinc-700 hover:bg-zinc-900 hover:text-white hover:border-zinc-900'
              }`}
            >
              <HelpCircle className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Mobile Slide-Down Navigation Drawer (<768px) */}
        {showMobileNav && (
          <div className="md:hidden border-t border-stone-200 bg-white text-zinc-900 shadow-xl px-4 py-3 space-y-3">
            <div className="grid grid-cols-2 gap-1.5">
              {TABS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => selectTab(t.id)}
                  className={`px-3 py-2 rounded-xl text-xs font-medium flex items-center justify-between gap-1.5 border cursor-pointer ${
                    tab === t.id
                      ? 'bg-zinc-900 text-white border-zinc-900'
                      : 'bg-stone-50 text-zinc-800 border-stone-200'
                  }`}
                >
                  <span className="flex items-center gap-1.5">
                    {t.icon}
                    {t.label}
                  </span>
                  {t.id === 'control' && attentionCount > 0 && (
                    <span className="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px]">
                      {attentionCount}
                    </span>
                  )}
                </button>
              ))}
            </div>
            {allowPerspectiveSwitch && employees.length > 0 && (
              <div className="pt-2 border-t border-stone-100">
                <label className="block text-[11px] text-stone-500 mb-1">当前操作视角</label>
                <select
                  aria-label="移动端切换操作视角"
                  value={actorId}
                  onChange={(e) => setActorId(e.target.value)}
                  className="w-full px-2.5 py-2 rounded-xl text-xs border border-stone-200 bg-white text-zinc-900"
                >
                  {employeesByFloor.map((grp) => (
                    <optgroup key={grp.label} label={grp.label}>
                      {grp.items.map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.name} · {formatRoleLabel(e.role_type)}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </div>
            )}
          </div>
        )}
      </header>

      {/* Keep Building3DView mounted & paused when switching tabs so WebGL context is never destroyed/rebuilt! */}
      <main className={tab === 'building' ? 'w-full' : 'hidden'}>
        <Building3DView
          isActive={tab === 'building'}
          ctx={ctx}
          snapshot={snapshot}
          lightingMode={lightingMode}
          focusedProjectId={focusedProjectId}
          onSelectProject={setFocusedProjectId}
          onLightingModeChange={setLightingMode}
          onOpenControlPlane={() => selectTab('control')}
          onRefresh={() => {
            loadCompanies().catch(() => undefined);
            loadCompanyData().catch(() => undefined);
          }}
          onToast={showToast}
        />
      </main>

      {tab !== 'building' && (
        <main className="max-w-[1440px] mx-auto px-3 sm:px-5 py-4 sm:py-5">
          {tab === 'inbox' && (
            <InboxWorkbenchView
              key={`${companyId}:${safeActorId || 'default'}`}
              ctx={ctx}
              currentRole={currentRole}
              actorName={activeActor?.name || authUser?.displayName || ''}
              actorTitle={activeActor?.title || ''}
              employees={employees}
              snapshot={snapshot}
              refreshTick={refreshTick}
              onToast={showToast}
              onRefreshGlobal={() => {
                loadCompanies().catch(() => undefined);
                loadCompanyData().catch(() => undefined);
                setRefreshTick((t) => t + 1);
              }}
              onOpenBuilding={() => selectTab('building')}
              onOpenKanban={() => selectTab('kanban')}
              onOpenProjects={() => selectTab('projects')}
              onOpenControl={() => selectTab('control')}
            />
          )}
          {tab === 'autonomy' && (
            <AutonomyCollabView
              key={companyId}
              ctx={ctx}
              employees={employees}
              onToast={showToast}
            />
          )}
          {tab === 'ecosystem' && (
            <EcosystemHubView
              key={companyId}
              ctx={ctx}
              employees={employees}
              onToast={showToast}
            />
          )}
          {tab === 'projects' && (
            <ProjectsView
              key={companyId}
              ctx={ctx}
              currentRole={currentRole}
              employees={employees}
              onToast={showToast}
              onLocateInBuilding={(pid) => {
                setFocusedProjectId(pid);
                selectTab('building');
              }}
              onOpenKanbanProject={(pid) => {
                setFocusedProjectId(pid);
                setFocusedWorkOrderId(null);
                selectTab('kanban');
              }}
              onOpenWorkOrder={(pid, woId) => {
                setFocusedProjectId(pid);
                setFocusedWorkOrderId(woId);
                selectTab('kanban');
              }}
              onRefreshBuilding={() => loadCompanyData().catch(() => undefined)}
            />
          )}
          {tab === 'kanban' && (
            <KanbanView
              key={companyId}
              ctx={ctx}
              currentRole={currentRole}
              employees={employees}
              projects={snapshot?.projects || []}
              initialProjectId={focusedProjectId}
              initialWorkOrderId={focusedWorkOrderId}
              onClearInitialWorkOrder={() => setFocusedWorkOrderId(null)}
              onOpenControlPlane={() => selectTab('control')}
              onToast={showToast}
              onRefreshBuilding={() => loadCompanyData().catch(() => undefined)}
            />
          )}
          {tab === 'workflows' && (
            <WorkflowCanvasView
              key={companyId}
              ctx={ctx}
              currentRole={currentRole}
              employees={employees}
              onToast={showToast}
            />
          )}
          {tab === 'org' && (
            <OrgAndScheduleView
              key={companyId}
              ctx={ctx}
              currentRole={currentRole}
              isSuperAdmin={isSuperAdmin}
              companies={companies}
              onToast={showToast}
              onRefreshGlobal={() => {
                loadCompanies().catch(() => undefined);
                loadCompanyData().catch(() => undefined);
              }}
            />
          )}
          {tab === 'knowledge' && (
            <KnowledgeDeliverablesView
              key={companyId}
              ctx={ctx}
              employees={employees}
              onToast={showToast}
            />
          )}
          {tab === 'control' && (
            <ControlPlaneView
              key={companyId}
              ctx={ctx}
              currentRole={currentRole}
              isSuperAdmin={isSuperAdmin}
              company={currentCompany}
              employees={employees}
              onToast={showToast}
              onRefreshGlobal={() => {
                loadCompanies().catch(() => undefined);
                loadCompanyData().catch(() => undefined);
              }}
            />
          )}
        </main>
      )}

      {/* Toast Notification */}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-xl shadow-lg text-xs font-medium border max-w-md ${
            toast.isError
              ? 'bg-rose-950 text-rose-50 border-rose-800'
              : 'bg-zinc-900 text-white border-zinc-800'
          }`}
        >
          {toast.msg}
        </div>
      )}

      {/* Help Modal */}
      <HelpModal
        open={showHelp}
        onClose={() => setShowHelp(false)}
        staleThresholdSec={snapshot?.company.staleThresholdSec}
        runtimeAdapter={snapshot?.company.runtimeAdapter}
        workstationProvider={snapshot?.company.workstationProvider}
        floors={snapshot?.floors}
      />

      <AccountAuthModal
        open={showAuthModal}
        onClose={() => setShowAuthModal(false)}
        ctx={ctx}
        user={authUser}
        memberships={authMemberships}
        onAuthChanged={() => {
          loadAuthProfile().catch(() => undefined);
          loadCompanies().catch(() => undefined);
          loadCompanyData().catch(() => undefined);
          setRefreshTick((t) => t + 1);
        }}
        onSwitchCompany={handleSwitchCompany}
        onToast={showToast}
      />

      {/* New Company Modal */}
      {showNewCompany && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setShowNewCompany(false)}
        >
          <form
            onSubmit={handleCreateCompany}
            onClick={(e) => e.stopPropagation()}
            className="bg-white text-zinc-900 rounded-2xl p-6 w-full max-w-md space-y-3 border border-stone-200 shadow-2xl animate-modal-in"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-zinc-900">新建独立虚拟公司</h3>
                <p className="text-[11px] text-stone-500 mt-0.5">编制、审批策略与审计账本完全独立隔离</p>
              </div>
              <button
                type="button"
                onClick={() => setShowNewCompany(false)}
                aria-label="关闭弹窗"
                className="p-1 rounded-lg text-stone-400 hover:text-zinc-900 hover:bg-stone-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <input
              required
              value={newCompName}
              onChange={(e) => setNewCompName(e.target.value)}
              placeholder="公司名称（如：示例研发分公司）"
              className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200"
            />
            <input
              required
              value={newCompSlug}
              onChange={(e) => setNewCompSlug(e.target.value)}
              placeholder="英文标识（小写字母和短横线，如 demo-branch）"
              className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200"
            />
            <label className="flex items-start gap-2 text-xs text-zinc-700 cursor-pointer pt-0.5">
              <input
                type="checkbox"
                checked={newCompStarterOrg}
                onChange={(e) => setNewCompStarterOrg(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                预置标准互联网公司起步模板（总经办、产品设计部、研发部、质量保障部、运营与职能部；取消勾选则以单部门起步按需扩编）
              </span>
            </label>
            <p className="text-[11px] text-stone-500">
              {newCompStarterOrg
                ? '将自动创建标准互联网公司起步部门与岗位、初始心跳及默认对外动作批准线，后续可在「编制排班」自由增删。'
                : '将创建 1F 总经办与默认对外动作批准线，可在「编制排班」按需扩编。'}
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setShowNewCompany(false)}
                className="flex-1 py-2 rounded-xl border border-stone-200 text-xs cursor-pointer"
              >
                取消
              </button>
              <button
                type="submit"
                className="flex-1 py-2 rounded-xl bg-zinc-900 text-white text-xs cursor-pointer"
              >
                立即成立
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
