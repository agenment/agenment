import React, { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  Building2,
  FolderKanban,
  HelpCircle,
  Kanban,
  Plus,
  Shield,
  Users,
  Workflow
} from 'lucide-react';
import { apiFetch, type ApiContext } from './lib/api';
import { Building3DView, type BuildingSnapshot } from './components/Building3DView';
import { ProjectsView } from './components/ProjectsView';
import { KanbanView } from './components/KanbanView';
import { WorkflowCanvasView } from './components/WorkflowCanvasView';
import { OrgAndScheduleView } from './components/OrgAndScheduleView';
import { KnowledgeDeliverablesView } from './components/KnowledgeDeliverablesView';
import { ControlPlaneView } from './components/ControlPlaneView';
import { HelpModal } from './components/HelpModal';
import { LIGHTING_PRESETS, type LightingMode } from './components/building3d/constants';

interface Company {
  id: string;
  slug: string;
  name: string;
  runtime_adapter: 'openmausbot' | 'openma';
  workstation_provider: 'pve' | 'docker' | 'local-sandbox';
  egress_strict_mode: boolean;
  telemetry_enabled: boolean;
  employee_count: number;
}

type TabId = 'building' | 'projects' | 'kanban' | 'workflows' | 'org' | 'knowledge' | 'control';

export default function App() {
  const [tab, setTab] = useState<TabId>('building');
  const [focusedProjectId, setFocusedProjectId] = useState<string | null>(null);
  const [lightingMode, setLightingMode] = useState<LightingMode>('night');
  const [companies, setCompanies] = useState<Company[]>([]);
  const [companyId, setCompanyId] = useState<string>('');
  const [employees, setEmployees] = useState<
    Array<{ id: string; code: string; name: string; title: string; role_type: string; is_human: boolean }>
  >([]);
  const [actorId, setActorId] = useState<string>('');
  const [snapshot, setSnapshot] = useState<BuildingSnapshot | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [toast, setToast] = useState<{ msg: string; isError?: boolean } | null>(null);
  const [showNewCompany, setShowNewCompany] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [newCompName, setNewCompName] = useState('');
  const [newCompSlug, setNewCompSlug] = useState('');
  const [newCompPreset19, setNewCompPreset19] = useState(true);

  const showToast = useCallback((msg: string, isError?: boolean) => {
    setToast({ msg, isError });
    setTimeout(() => setToast((prev) => (prev?.msg === msg ? null : prev)), 4500);
  }, []);

  const ctx: ApiContext = { companyId, actorId: actorId || undefined };

  const loadCompanies = useCallback(async () => {
    const res = await apiFetch<{ companies: Company[] }>('/api/companies', { companyId: '' });
    setCompanies(res.companies);
    setCompanyId((prev) => prev || res.companies[0]?.id || '');
  }, []);

  const loadCompanyData = useCallback(async () => {
    if (!companyId) return;
    const [snap, emps] = await Promise.all([
      apiFetch<BuildingSnapshot>('/api/building/snapshot', { companyId }),
      apiFetch<{ employees: typeof employees }>('/api/employees', { companyId })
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

  useEffect(() => {
    loadCompanies().catch(() => undefined);
  }, [loadCompanies]);

  useEffect(() => {
    setFocusedProjectId(null);
    loadCompanyData().catch(() => undefined);
  }, [loadCompanyData]);

  // Realtime WebSocket ledger listener with automatic reconnect on container restarts
  useEffect(() => {
    let ws: WebSocket | null = null;
    let timer: number | null = null;
    let closedByEffect = false;
    let retryMs = 1000;

    const connect = () => {
      if (closedByEffect) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/ws/events`);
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
          if (data.type === 'ledger.event' && data.event?.company_id === companyId) {
            loadCompanyData().catch(() => undefined);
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
      ws?.close();
    };
  }, [companyId, loadCompanyData]);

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

  const handleCreateCompany = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiFetch<{ company: Company }>('/api/companies', ctx, {
        method: 'POST',
        body: {
          name: newCompName.trim(),
          slug: newCompSlug.trim().toLowerCase(),
          bootstrapPreset19: newCompPreset19
        }
      });
      setShowNewCompany(false);
      setNewCompName('');
      setNewCompSlug('');
      setNewCompPreset19(true);
      await loadCompanies();
      setCompanyId(res.company.id);
      showToast(
        newCompPreset19
          ? `已成立新虚拟公司「${res.company.name}」（预置 6 层 19 岗位，账本完全隔离）`
          : `已成立新虚拟公司「${res.company.name}」（初始 1F 决策层，账本完全隔离）`
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '创建公司失败', true);
    }
  };

  const TABS: Array<{ id: TabId; label: string; icon: React.ReactNode }> = [
    { id: 'building', label: '大楼全景', icon: <Building2 className="w-3.5 h-3.5" /> },
    { id: 'projects', label: '项目管理', icon: <FolderKanban className="w-3.5 h-3.5" /> },
    { id: 'kanban', label: '工作事项', icon: <Kanban className="w-3.5 h-3.5" /> },
    { id: 'workflows', label: '固定工作流', icon: <Workflow className="w-3.5 h-3.5" /> },
    { id: 'org', label: '编制排班', icon: <Users className="w-3.5 h-3.5" /> },
    { id: 'knowledge', label: '手册与考核', icon: <BookOpen className="w-3.5 h-3.5" /> },
    { id: 'control', label: '批准与底座', icon: <Shield className="w-3.5 h-3.5" /> }
  ];

  const attentionCount =
    (snapshot?.summary.stuckEscalated ?? 0) + (snapshot?.summary.waitingApproval ?? 0);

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
      {/* Single-Row Executive Top Bar (56px) */}
      <header
        className={`sticky top-0 z-30 h-14 border-b backdrop-blur-md transition-colors duration-200 ${
          isDarkHeader
            ? 'bg-[#0d111b]/92 border-white/10 text-slate-100'
            : 'bg-[#f7f6f2]/94 border-[#e6e3dc] text-zinc-900'
        }`}
      >
        <div className="h-full max-w-[1600px] mx-auto px-4 flex items-center justify-between gap-3">
          {/* Left: Brand + Company Selector */}
          <div className="flex items-center gap-2.5 min-w-0 shrink-0">
            <button
              type="button"
              onClick={() => setTab('building')}
              className="flex items-center gap-2 cursor-pointer shrink-0"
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
              <span className="text-sm font-semibold tracking-tight hidden sm:inline">
                Agenment
              </span>
            </button>

            <span className={`hidden sm:inline ${isDarkHeader ? 'text-white/15' : 'text-stone-300'}`}>
              /
            </span>

            <div className="flex items-center gap-1">
              <select
                aria-label="切换虚拟公司"
                value={companyId}
                onChange={(e) => setCompanyId(e.target.value)}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-medium border max-w-[216px] truncate cursor-pointer transition-colors ${
                  isDarkHeader
                    ? 'bg-white/6 border-white/12 text-slate-100 hover:bg-white/10'
                    : 'bg-white border-[#dedad0] text-zinc-900 hover:border-stone-400'
                }`}
              >
                {companies.map((c) => (
                  <option key={c.id} value={c.id} className="text-zinc-900 bg-white">
                    {c.name}（{c.employee_count}人）
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => setShowNewCompany(true)}
                title="新建独立虚拟公司"
                aria-label="新建虚拟公司"
                className={`w-7 h-7 rounded-lg border flex items-center justify-center transition-colors cursor-pointer ${
                  isDarkHeader
                    ? 'bg-white/6 border-white/12 text-slate-300 hover:bg-white/12 hover:text-white'
                    : 'bg-white border-[#dedad0] text-stone-600 hover:text-zinc-900'
                }`}
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Center: Clean Single-Row Navigation Tabs */}
          <nav
            aria-label="主功能导航"
            className="flex items-center gap-1 overflow-x-auto no-scrollbar"
          >
            {TABS.map((t) => {
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  className={`relative px-2.5 xl:px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors shrink-0 cursor-pointer ${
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
                  {t.id === 'control' && attentionCount > 0 && !active && (
                    <span className="w-1.5 h-1.5 rounded-full bg-rose-500 shrink-0" />
                  )}
                </button>
              );
            })}
          </nav>

          {/* Right: Perspective + Live Sync Dot + Help (?) Button */}
          <div className="flex items-center gap-2 shrink-0">
            <select
              aria-label="当前操作视角"
              value={actorId}
              onChange={(e) => setActorId(e.target.value)}
              className={`hidden md:block px-2.5 py-1.5 rounded-lg text-xs border max-w-[146px] truncate cursor-pointer transition-colors ${
                isDarkHeader
                  ? 'bg-white/6 border-white/12 text-slate-200 hover:bg-white/10'
                  : 'bg-white border-[#dedad0] text-zinc-700 hover:border-stone-400'
              }`}
            >
              {employees.slice(0, 8).map((e) => (
                <option key={e.id} value={e.id} className="text-zinc-900 bg-white">
                  {e.name} ·{' '}
                  {e.role_type === 'boss'
                    ? '总监'
                    : e.role_type === 'manager'
                      ? '主管'
                      : e.role_type === 'reviewer'
                        ? '检查员'
                        : '员工'}
                </option>
              ))}
            </select>

            <span
              title={wsConnected ? 'WebSocket 账本实时同步中' : '正在连接实时账本'}
              className={`hidden lg:inline-flex items-center gap-1.5 px-2 py-1 rounded-lg text-[11px] border ${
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

            {/* Prominent ? (Help) Button on the Right of the Top Menu Bar */}
            <button
              type="button"
              onClick={() => setShowHelp(true)}
              aria-label="打开帮助与操作指南"
              title="使用帮助与图例说明 (快捷键 ?)"
              className={`w-8 h-8 rounded-full border flex items-center justify-center transition-colors cursor-pointer ${
                isDarkHeader
                  ? 'bg-white/8 border-white/18 text-slate-100 hover:bg-white hover:text-slate-950'
                  : 'bg-white border-stone-300 text-zinc-700 hover:bg-zinc-900 hover:text-white hover:border-zinc-900'
              }`}
            >
              <HelpCircle className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      {/* Main Content: Pure Full-Bleed 3D Building on Homepage; Structured Container on Management Tabs */}
      {tab === 'building' ? (
        <main className="w-full">
          <Building3DView
            ctx={ctx}
            snapshot={snapshot}
            lightingMode={lightingMode}
            focusedProjectId={focusedProjectId}
            onSelectProject={setFocusedProjectId}
            onLightingModeChange={setLightingMode}
            onRefresh={() => {
              loadCompanies().catch(() => undefined);
              loadCompanyData().catch(() => undefined);
            }}
            onToast={showToast}
          />
        </main>
      ) : (
        <main className="max-w-[1440px] mx-auto px-5 py-5">
          {tab === 'projects' && (
            <ProjectsView
              ctx={ctx}
              employees={employees}
              onToast={showToast}
              onLocateInBuilding={(pid) => {
                setFocusedProjectId(pid);
                setTab('building');
              }}
              onOpenKanbanProject={(pid) => {
                setFocusedProjectId(pid);
                setTab('kanban');
              }}
              onRefreshBuilding={() => loadCompanyData().catch(() => undefined)}
            />
          )}
          {tab === 'kanban' && (
            <KanbanView
              ctx={ctx}
              employees={employees}
              projects={snapshot?.projects || []}
              initialProjectId={focusedProjectId}
              onToast={showToast}
              onRefreshBuilding={() => loadCompanyData().catch(() => undefined)}
            />
          )}
          {tab === 'workflows' && <WorkflowCanvasView ctx={ctx} onToast={showToast} />}
          {tab === 'org' && (
            <OrgAndScheduleView
              ctx={ctx}
              companies={companies}
              onToast={showToast}
              onRefreshGlobal={() => {
                loadCompanies().catch(() => undefined);
                loadCompanyData().catch(() => undefined);
              }}
            />
          )}
          {tab === 'knowledge' && (
            <KnowledgeDeliverablesView ctx={ctx} employees={employees} onToast={showToast} />
          )}
          {tab === 'control' && (
            <ControlPlaneView
              ctx={ctx}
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

      {/* Help Modal (?) */}
      <HelpModal
        open={showHelp}
        onClose={() => setShowHelp(false)}
        staleThresholdSec={snapshot?.company.staleThresholdSec}
        runtimeAdapter={snapshot?.company.runtimeAdapter}
        workstationProvider={snapshot?.company.workstationProvider}
        floors={snapshot?.floors}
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
            <h3 className="text-sm font-semibold text-zinc-900">
              新建独立虚拟公司（编制与账本完全隔离）
            </h3>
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
                checked={newCompPreset19}
                onChange={(e) => setNewCompPreset19(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                预置标准 6 层 19 岗位总部编制（取消勾选则以 1F 决策层单层起步，后续按需逐层扩展）
              </span>
            </label>
            <p className="text-[11px] text-stone-500">
              {newCompPreset19
                ? '将自动一键预置 6 层部门、19 岗位编制与默认对外动作批准线。'
                : '将创建 1F 决策层与默认对外动作批准线，可在「编制排班」按需扩编。'}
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
