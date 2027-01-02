import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  Copy,
  Pencil,
  Plus,
  Shield,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
  X
} from 'lucide-react';
import {
  apiFetch,
  DAY_LABELS,
  formatMinutes,
  formatRoleLabel,
  type ApiContext
} from '../lib/api';
import { useEscapeKey } from '../lib/useEscapeKey';

interface EmployeeRow {
  id: string;
  code: string;
  name: string;
  title: string;
  role_type: string;
  is_human: boolean;
  department_id: string;
  department_name: string;
  floor_no: number;
  manager_name: string | null;
  model_profile: string;
  fallback_models: string[];
  allowed_tools: string[];
  allowed_doc_scopes: string[];
  monthly_budget_usd: string;
  month_spent_usd: number;
  total_spent_usd?: number;
  sensitive_isolated: boolean;
  desk_slot: string;
  system_prompt?: string;
  delivered_count: number;
  rejected_order_count: number;
}

interface TemplateRow {
  id: string;
  name: string;
  title: string;
  role_type: string;
  model_profile: string;
  skills: string[];
  default_budget_usd: string;
}

interface ScheduleRow {
  id: string;
  employee_id: string;
  employee_name: string;
  employee_code: string;
  department_name: string;
  title: string;
  cron_expr: string;
  day_of_week: number;
  start_minute: number;
  end_minute: number;
}

interface ScheduleConflict {
  employeeName: string;
  scheduleA: { id: string };
  scheduleB: { id: string };
  reason: string;
}

function minutesToTimeStr(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function timeStrToMinutes(str: string): number {
  const [hStr, mStr] = str.split(':');
  return Number(hStr || 0) * 60 + Number(mStr || 0);
}

export const OrgAndScheduleView: React.FC<{
  ctx: ApiContext;
  currentRole: 'boss' | 'manager' | 'worker' | 'reviewer';
  isSuperAdmin: boolean;
  companies: Array<{ id: string; name: string }>;
  onToast: (msg: string, isError?: boolean) => void;
  onRefreshGlobal: () => void;
}> = ({ ctx, currentRole, isSuperAdmin, companies, onToast, onRefreshGlobal }) => {
  const canManage = currentRole === 'boss' || currentRole === 'manager';
  const isBoss = currentRole === 'boss';

  const [departments, setDepartments] = useState<Array<{ id: string; name: string; floor_no: number }>>([]);
  const [employees, setEmployees] = useState<EmployeeRow[]>([]);
  const [templates, setTemplates] = useState<TemplateRow[]>([]);
  const [schedules, setSchedules] = useState<ScheduleRow[]>([]);
  const [recentCronRuns, setRecentCronRuns] = useState<Array<{ id: string; schedule_title: string; trigger_mode: string; status: string; runner_instance: string; detail: string; started_at: string }>>([]);
  const [conflicts, setConflicts] = useState<ScheduleConflict[]>([]);
  const [busy, setBusy] = useState(false);

  // Hire modal
  const [showHire, setShowHire] = useState(false);
  const [hireName, setHireName] = useState('');
  const [hireTitle, setHireTitle] = useState('');
  const [hireCode, setHireCode] = useState('');
  const [hireDept, setHireDept] = useState('');
  const [hireRole, setHireRole] = useState<'worker' | 'reviewer' | 'manager'>('worker');
  const [hireHuman, setHireHuman] = useState(false);

  // Edit employee modal
  const [editEmp, setEditEmp] = useState<EmployeeRow | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editModel, setEditModel] = useState('');
  const [editFallbacks, setEditFallbacks] = useState('');
  const [editBudget, setEditBudget] = useState('200');
  const [editIsolated, setEditIsolated] = useState(false);

  // Confirm offboard modal
  const [offboardEmp, setOffboardEmp] = useState<EmployeeRow | null>(null);

  // Clone template state
  const [cloneTpl, setCloneTpl] = useState<TemplateRow | null>(null);
  const [cloneName, setCloneName] = useState('');
  const [cloneCode, setCloneCode] = useState('');
  const [cloneDeptId, setCloneDeptId] = useState('');
  const [cloneCompanyId, setCloneCompanyId] = useState(ctx.companyId);
  const [cloneTargetDepts, setCloneTargetDepts] = useState<Array<{ id: string; name: string; floor_no: number }>>([]);

  // Schedule create / edit modal
  const [showSchedModal, setShowSchedModal] = useState(false);
  const [editingSched, setEditingSched] = useState<ScheduleRow | null>(null);
  const [schedEmpId, setSchedEmpId] = useState('');
  const [schedTitle, setSchedTitle] = useState('');
  const [schedDay, setSchedDay] = useState(5);
  const [schedStart, setSchedStart] = useState('10:00');
  const [schedEnd, setSchedEnd] = useState('11:00');
  const [schedCron, setSchedCron] = useState('0 10 * * 5');

  useEscapeKey(showHire, () => setShowHire(false));
  useEscapeKey(Boolean(editEmp), () => setEditEmp(null));
  useEscapeKey(Boolean(offboardEmp), () => setOffboardEmp(null));
  useEscapeKey(Boolean(cloneTpl), () => setCloneTpl(null));
  useEscapeKey(showSchedModal, () => setShowSchedModal(false));

  const conflictScheduleIds = useMemo(() => {
    const s = new Set<string>();
    for (const c of conflicts) {
      if (c.scheduleA?.id) s.add(c.scheduleA.id);
      if (c.scheduleB?.id) s.add(c.scheduleB.id);
    }
    return s;
  }, [conflicts]);

  const load = async () => {
    const [d, e, t, s] = await Promise.all([
      apiFetch<{ departments: typeof departments }>('/api/departments', ctx),
      apiFetch<{ employees: EmployeeRow[] }>('/api/employees', ctx),
      apiFetch<{ templates: TemplateRow[] }>('/api/templates', ctx),
      apiFetch<{ schedules: ScheduleRow[]; conflicts: ScheduleConflict[]; recentRuns?: typeof recentCronRuns }>('/api/schedules', ctx)
    ]);
    setDepartments(d.departments);
    setEmployees(e.employees);
    setTemplates(t.templates);
    setSchedules(s.schedules);
    setRecentCronRuns(s.recentRuns || []);
    setConflicts(s.conflicts);
    setHireDept((prev) =>
      d.departments.some((dep) => dep.id === prev) ? prev : (d.departments[0]?.id || '')
    );
    if (!schedEmpId && e.employees[0]) setSchedEmpId(e.employees[0].id);
    if (cloneCompanyId === ctx.companyId) {
      setCloneTargetDepts(d.departments);
      setCloneDeptId((prev) =>
        d.departments.some((dep) => dep.id === prev) ? prev : (d.departments[0]?.id || '')
      );
    }
  };

  useEffect(() => {
    setCloneCompanyId(ctx.companyId);
    load().catch(() => undefined);
  }, [ctx.companyId]);

  useEffect(() => {
    if (!cloneCompanyId) return;
    apiFetch<{ departments: Array<{ id: string; name: string; floor_no: number }> }>('/api/departments', {
      companyId: cloneCompanyId
    })
      .then((res) => {
        setCloneTargetDepts(res.departments);
        setCloneDeptId((prev) =>
          res.departments.some((dep) => dep.id === prev) ? prev : (res.departments[0]?.id || '')
        );
      })
      .catch(() => setCloneTargetDepts([]));
  }, [cloneCompanyId]);

  const handleHire = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await apiFetch('/api/employees', ctx, {
        method: 'POST',
        body: {
          departmentId: hireDept,
          code: hireCode || `EMP-${String(employees.length + 1).padStart(3, '0')}`,
          name: hireName,
          title: hireTitle,
          roleType: hireRole,
          isHuman: hireHuman
        }
      });
      onToast(`已录用${hireHuman ? '真人' : 'AI'}员工「${hireName}」入编`);
      setShowHire(false);
      setHireName('');
      setHireTitle('');
      setHireCode('');
      await load();
      onRefreshGlobal();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '新增员工失败', true);
    } finally {
      setBusy(false);
    }
  };

  const openEditEmployee = (emp: EmployeeRow) => {
    setEditEmp(emp);
    setEditTitle(emp.title);
    setEditModel(emp.model_profile);
    setEditFallbacks((emp.fallback_models || []).join(', '));
    setEditBudget(String(Number(emp.monthly_budget_usd || 200)));
    setEditIsolated(Boolean(emp.sensitive_isolated));
  };

  const handleSaveEmployee = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editEmp) return;
    setBusy(true);
    try {
      await apiFetch(`/api/employees/${editEmp.id}`, ctx, {
        method: 'PATCH',
        body: {
          title: editTitle.trim(),
          modelProfile: editEmp.is_human ? 'human/director' : editModel.trim(),
          fallbackModels: editEmp.is_human
            ? []
            : editFallbacks.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean),
          monthlyBudgetUsd: Math.max(1, Number(editBudget) || 200),
          sensitiveIsolated: editIsolated
        }
      });
      onToast(`已更新员工「${editEmp.name}」岗位配置`);
      setEditEmp(null);
      await load();
      onRefreshGlobal();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新员工失败', true);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmOffboard = async () => {
    if (!offboardEmp) return;
    setBusy(true);
    try {
      const res = await apiFetch<{
        revokedSecretGrants: number;
        releasedLocks: number;
        disabledSchedules: number;
        reclaimedCompute: number;
      }>(`/api/employees/${offboardEmp.id}`, ctx, { method: 'DELETE' });
      onToast(
        `已停用「${offboardEmp.name}」：吊销 ${res.revokedSecretGrants} 项密钥、释放 ${res.releasedLocks} 把文件锁、停用 ${res.disabledSchedules} 条排班`
      );
      setOffboardEmp(null);
      await load();
      onRefreshGlobal();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '停用员工失败', true);
    } finally {
      setBusy(false);
    }
  };

  const handleClone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cloneTpl) return;
    setBusy(true);
    try {
      await apiFetch(`/api/templates/${cloneTpl.id}/clone`, ctx, {
        method: 'POST',
        body: {
          targetCompanyId: cloneCompanyId,
          targetDepartmentId: cloneDeptId,
          code: cloneCode || `CLN-${Date.now().toString().slice(-3)}`,
          name: cloneName || `${cloneTpl.title}分身`
        }
      });
      onToast(`已按模板「${cloneTpl.name}」一键复制编制`);
      setCloneTpl(null);
      setCloneName('');
      setCloneCode('');
      await load();
      onRefreshGlobal();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '复制失败', true);
    } finally {
      setBusy(false);
    }
  };

  const openCreateSchedule = () => {
    setEditingSched(null);
    setSchedEmpId(employees[0]?.id || '');
    setSchedTitle('');
    setSchedDay(5);
    setSchedStart('14:00');
    setSchedEnd('15:00');
    setSchedCron('0 14 * * 5');
    setShowSchedModal(true);
  };

  const openEditSchedule = (s: ScheduleRow) => {
    setEditingSched(s);
    setSchedEmpId(s.employee_id);
    setSchedTitle(s.title);
    setSchedDay(s.day_of_week);
    setSchedStart(minutesToTimeStr(s.start_minute));
    setSchedEnd(minutesToTimeStr(s.end_minute));
    setSchedCron(s.cron_expr);
    setShowSchedModal(true);
  };

  const handleSaveSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const payload = {
        employeeId: schedEmpId,
        title: schedTitle.trim(),
        dayOfWeek: Number(schedDay),
        startMinute: timeStrToMinutes(schedStart),
        endMinute: timeStrToMinutes(schedEnd),
        cronExpr: schedCron.trim() || '0 10 * * *'
      };
      if (editingSched) {
        await apiFetch(`/api/schedules/${editingSched.id}`, ctx, { method: 'PATCH', body: payload });
        onToast('排班已调整并重新检测冲突');
      } else {
        await apiFetch('/api/schedules', ctx, { method: 'POST', body: payload });
        onToast('已新增排班记录');
      }
      setShowSchedModal(false);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存排班失败', true);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSchedule = async (s: ScheduleRow) => {
    setBusy(true);
    try {
      await apiFetch(`/api/schedules/${s.id}`, ctx, { method: 'DELETE' });
      onToast(`已删除排班「${s.title}」`);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '删除排班失败', true);
    } finally {
      setBusy(false);
    }
  };

  const availableCloneCompanies = isSuperAdmin
    ? companies
    : companies.filter((c) => c.id === ctx.companyId);

  return (
    <div className="space-y-5">
      {/* Staff Roster */}
      <div className="bg-white rounded-2xl border border-[#e6e3dc] overflow-hidden">
        <div className="px-5 py-4 border-b border-[#ece9e2] flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-2">
                <Users className="w-4 h-4 text-stone-500" />
                全公司花名册与汇报线
              </h2>
              <span className="px-2 py-0.5 rounded-full bg-stone-100 text-stone-700 text-[11px] tabular-nums">
                共 {employees.length} 岗 · 真人 {employees.filter((e) => e.is_human).length} 名 · AI {employees.filter((e) => !e.is_human).length} 名
              </span>
            </div>
            <p className="text-xs text-stone-500 mt-0.5">
              支持人机混编领活、检查与协作；每个岗位独立配模型档、回退链、工具集、资料范围与月度预算上限。
            </p>
          </div>
          <button
            type="button"
            disabled={!canManage}
            title={canManage ? '新增人机编制' : '仅总监或主管可新增编制'}
            onClick={() => setShowHire(true)}
            className="px-3.5 py-1.5 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5 cursor-pointer"
          >
            <UserPlus className="w-3.5 h-3.5" /> 新增人机编制
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-stone-50 text-stone-500 border-b border-stone-200">
              <tr>
                <th className="py-2.5 px-4 font-medium">工号与姓名</th>
                <th className="py-2.5 px-3 font-medium">楼层部门</th>
                <th className="py-2.5 px-3 font-medium">岗位与角色</th>
                <th className="py-2.5 px-3 font-medium">汇报给</th>
                <th className="py-2.5 px-3 font-medium">模型档与回退链</th>
                <th className="py-2.5 px-3 font-medium">累计 / 月预算</th>
                <th className="py-2.5 px-3 font-medium">战绩</th>
                <th className="py-2.5 px-3 font-medium text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-100">
              {employees.map((emp) => (
                <tr key={emp.id} className="hover:bg-stone-50/70">
                  <td className="py-2.5 px-4">
                    <div className="font-semibold text-zinc-900 flex items-center gap-1.5">
                      {emp.name}
                      {emp.is_human && <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 text-[10px]">真人</span>}
                      {emp.sensitive_isolated && (
                        <span title="敏感岗位独立虚拟化实例" className="text-amber-700"><Shield className="w-3.5 h-3.5" /></span>
                      )}
                    </div>
                    <div className="text-[11px] font-mono text-stone-400">{emp.code} · {emp.desk_slot}</div>
                  </td>
                  <td className="py-2.5 px-3 text-stone-700 whitespace-nowrap">{emp.floor_no}F {emp.department_name}</td>
                  <td className="py-2.5 px-3">
                    <div className="text-zinc-900 font-medium">{emp.title}</div>
                    <div className="text-[11px] text-stone-500">{formatRoleLabel(emp.role_type)}</div>
                  </td>
                  <td className="py-2.5 px-3 text-stone-600">{emp.manager_name || '—'}</td>
                  <td className="py-2.5 px-3">
                    <div className="font-mono text-[11px] text-zinc-800">{emp.is_human ? '真人编制' : emp.model_profile}</div>
                    {!emp.is_human && emp.fallback_models?.length > 0 && (
                      <div className="text-[10px] text-stone-400 truncate max-w-[180px]">
                        备：{emp.fallback_models.join(' → ')}
                      </div>
                    )}
                  </td>
                  <td className="py-2.5 px-3 tabular-nums whitespace-nowrap">
                    <span className="text-zinc-900 font-medium">
                      ${Number(emp.total_spent_usd ?? emp.month_spent_usd).toFixed(3)}
                    </span>
                    <span className="text-stone-400"> / ${Number(emp.monthly_budget_usd).toFixed(0)}</span>
                    <div className="text-[10px] text-stone-400">本月 ${Number(emp.month_spent_usd).toFixed(3)}</div>
                  </td>
                  <td className="py-2.5 px-3 tabular-nums text-stone-600 whitespace-nowrap">
                    交付 {emp.delivered_count} · 打回 {emp.rejected_order_count}
                  </td>
                  <td className="py-2.5 px-3 text-right whitespace-nowrap">
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        disabled={!canManage}
                        title={canManage ? '编辑模型档与预算' : '仅总监或主管可编辑'}
                        onClick={() => openEditEmployee(emp)}
                        className="px-2 py-1 rounded-lg border border-stone-200 text-[11px] text-zinc-700 hover:bg-stone-100 disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Pencil className="w-3 h-3" /> 编辑
                      </button>
                      {emp.role_type !== 'boss' && (
                        <button
                          type="button"
                          disabled={!isBoss}
                          title={isBoss ? '停用并自动回收密钥、文件锁与排班' : '仅总监可执行停用离职'}
                          onClick={() => setOffboardEmp(emp)}
                          className="px-2 py-1 rounded-lg border border-rose-200 text-[11px] text-rose-700 hover:bg-rose-50 disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1 cursor-pointer"
                        >
                          <UserMinus className="w-3 h-3" /> 停用
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Bottom 2 columns: Employee Templates + Company Schedule with Conflict Resolution */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <div>
            <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
              <Copy className="w-4 h-4 text-stone-500" /> 员工模板库
            </h3>
            <p className="text-xs text-stone-500 mt-0.5">支持按标准岗位模板一键复制到本司部门；总部超级管理员可跨公司复制。</p>
          </div>
          {templates.length === 0 ? (
            <div className="py-8 text-center text-xs text-stone-400 border border-dashed border-stone-200 rounded-xl">
              暂无员工模板
            </div>
          ) : (
            <div className="space-y-2.5">
              {templates.map((tpl) => (
                <div key={tpl.id} className="p-3.5 rounded-xl border border-stone-200 bg-stone-50/50 flex items-center justify-between gap-3">
                  <div>
                    <div className="text-xs font-semibold text-zinc-900">{tpl.name}</div>
                    <div className="text-[11px] text-stone-500 mt-0.5">
                      岗位：{tpl.title} · 模型：{tpl.model_profile} · 预算：${Number(tpl.default_budget_usd).toFixed(0)}/月
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={!canManage}
                    title={canManage ? '按模板复制员工' : '仅总监或主管可复制模板'}
                    onClick={() => setCloneTpl(tpl)}
                    className="px-3 py-1.5 rounded-lg bg-zinc-900 text-white text-xs hover:bg-zinc-800 disabled:opacity-40 disabled:cursor-not-allowed shrink-0 cursor-pointer"
                  >
                    一键复制
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
                <CalendarClock className="w-4 h-4 text-stone-500" /> 全公司排班表
              </h3>
              <p className="text-xs text-stone-500 mt-0.5">支持新增、调整时段或删除冲突排班，自动实时重算重叠预警。</p>
            </div>
            <div className="flex items-center gap-2">
              {conflicts.length > 0 && (
                <span className="px-2.5 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200 text-[11px] font-medium flex items-center gap-1">
                  <AlertTriangle className="w-3.5 h-3.5" /> {conflicts.length} 处冲突
                </span>
              )}
              {canManage && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      const res = await apiFetch<{ triggeredCount: number; skippedDuplicateCount: number }>('/api/schedules/tick', ctx, { method: 'POST', body: {} });
                      onToast(`分布式 Cron 扫描完成：触发 ${res.triggeredCount} 项，防重跳过 ${res.skippedDuplicateCount} 项`);
                      await load();
                    } catch (err) {
                      onToast(err instanceof Error ? err.message : '调度扫描失败', true);
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="px-2.5 py-1 rounded-lg border border-stone-300 bg-white text-zinc-800 text-[11px] hover:bg-stone-50 disabled:opacity-40 cursor-pointer"
                >
                  立即扫描 Cron
                </button>
              )}
              <button
                type="button"
                disabled={!canManage || employees.length === 0}
                title={canManage ? '新增排班' : '仅总监或主管可新增排班'}
                onClick={openCreateSchedule}
                className="px-2.5 py-1 rounded-lg bg-zinc-900 text-white text-[11px] hover:bg-zinc-800 disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> 新增排班
              </button>
            </div>
          </div>

          {conflicts.map((c, idx) => (
            <div key={idx} className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800">
              冲突预警：{c.reason}（点击下方标红排班行可调整时段或移除）
            </div>
          ))}

          {schedules.length === 0 ? (
            <div className="py-8 text-center text-xs text-stone-400 border border-dashed border-stone-200 rounded-xl">
              当前公司暂无排班计划，点击右上角「新增排班」创建例行值守任务。
            </div>
          ) : (
            <div className="space-y-2">
              {schedules.map((s) => {
                const isConflict = conflictScheduleIds.has(s.id);
                return (
                  <div
                    key={s.id}
                    className={`p-3 rounded-xl border flex items-center justify-between gap-2 text-xs ${
                      isConflict
                        ? 'border-rose-300 bg-rose-50/60'
                        : 'border-stone-200 bg-white'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-zinc-900 flex items-center gap-1.5">
                        <span className="truncate">{s.title}</span>
                        {isConflict && (
                          <span className="px-1.5 py-0.5 rounded bg-rose-600 text-white text-[10px] shrink-0">
                            时段冲突
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-stone-500">
                        {s.employee_name}（{s.department_name}） · cron: <span className="font-mono">{s.cron_expr}</span>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <div className="text-right tabular-nums">
                        <div className="font-semibold text-zinc-800">{DAY_LABELS[s.day_of_week]}</div>
                        <div className="text-[11px] text-stone-500">
                          {formatMinutes(s.start_minute)} - {formatMinutes(s.end_minute)}
                        </div>
                      </div>
                      {canManage && (
                        <div className="flex items-center gap-1 pl-1 border-l border-stone-200">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={async () => {
                              setBusy(true);
                              try {
                                const res = await apiFetch<{ run?: { detail?: string } }>(`/api/schedules/${s.id}/trigger`, ctx, { method: 'POST', body: {} });
                                onToast(res.run?.detail || '已手动触发定时排班');
                                await load();
                              } catch (err) {
                                onToast(err instanceof Error ? err.message : '触发失败', true);
                              } finally {
                                setBusy(false);
                              }
                            }}
                            title="立即触发执行一次"
                            className="px-2 py-1 rounded-lg border border-stone-200 text-[10px] text-zinc-700 hover:bg-stone-100 cursor-pointer"
                          >
                            触发
                          </button>
                          <button
                            type="button"
                            onClick={() => openEditSchedule(s)}
                            title="调整排班时段"
                            className="p-1.5 rounded-lg text-stone-500 hover:text-zinc-900 hover:bg-stone-100 cursor-pointer"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleDeleteSchedule(s)}
                            title="删除该排班"
                            className="p-1.5 rounded-lg text-stone-500 hover:text-rose-700 hover:bg-rose-50 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {recentCronRuns.length > 0 && (
            <div className="pt-2 border-t border-stone-200 space-y-1.5">
              <div className="text-[11px] font-semibold text-stone-600">分布式 Cron 调度执行记录（最近 {recentCronRuns.length} 条）</div>
              <div className="space-y-1 max-h-40 overflow-y-auto">
                {recentCronRuns.slice(0, 8).map((r) => (
                  <div key={r.id} className="px-2.5 py-1.5 rounded-lg bg-stone-50 border border-stone-200 text-[11px] flex items-center justify-between gap-2">
                    <div className="min-w-0 truncate">
                      <span className="font-medium text-zinc-900">{r.schedule_title}</span>
                      <span className="text-stone-500"> · {r.detail}</span>
                    </div>
                    <span className={`px-1.5 py-0.5 rounded text-[10px] shrink-0 ${r.status === 'completed' ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-700'}`}>
                      {r.trigger_mode === 'manual' ? '手动' : 'Cron'} · {r.status}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Hire Modal */}
      {showHire && (
        <div className="fixed inset-0 z-40 bg-black/30 flex items-center justify-center p-4" onClick={() => setShowHire(false)}>
          <form onSubmit={handleHire} onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl p-6 w-full max-w-md space-y-3 border border-stone-200 shadow-xl animate-modal-in">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-sm font-semibold text-zinc-900">新增员工入编</h3>
                <p className="text-[11px] text-stone-500 mt-0.5">支持真人与 AI 混编领活、检查与协作</p>
              </div>
              <button type="button" onClick={() => setShowHire(false)} aria-label="关闭弹窗" className="p-1 text-stone-400 hover:text-zinc-900 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <input required value={hireName} onChange={(e) => setHireName(e.target.value)} placeholder="姓名" className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
            <input required value={hireTitle} onChange={(e) => setHireTitle(e.target.value)} placeholder="岗位名称（如：数据工程师 / 真人复核专家）" className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
            <input value={hireCode} onChange={(e) => setHireCode(e.target.value)} placeholder="工号（选填，如 EMP-020）" className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
            <select value={hireDept} onChange={(e) => setHireDept(e.target.value)} className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200 bg-white">
              {departments.map((d) => <option key={d.id} value={d.id}>{d.floor_no}F {d.name}</option>)}
            </select>
            <select value={hireRole} onChange={(e) => setHireRole(e.target.value as 'worker' | 'reviewer' | 'manager')} className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200 bg-white">
              <option value="worker">施工员工</option>
              <option value="reviewer">检查员（只查不改）</option>
              <option value="manager">部门主管</option>
            </select>
            <label className="flex items-center gap-2 text-xs text-zinc-700 cursor-pointer">
              <input type="checkbox" checked={hireHuman} onChange={(e) => setHireHuman(e.target.checked)} />
              真人员工入编（不触发 AI 模型计费）
            </label>
            <div className="flex gap-2 pt-1">
              <button type="button" onClick={() => setShowHire(false)} className="flex-1 py-2 rounded-xl border border-stone-200 text-xs cursor-pointer">取消</button>
              <button type="submit" disabled={busy} className="flex-1 py-2 rounded-xl bg-zinc-900 text-white text-xs cursor-pointer disabled:opacity-50">确认入编</button>
            </div>
          </form>
        </div>
      )}

      {/* Edit Employee Modal */}
      {editEmp && (
        <div className="fixed inset-0 z-40 bg-black/30 flex items-center justify-center p-4" onClick={() => setEditEmp(null)}>
          <form onSubmit={handleSaveEmployee} onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl p-6 w-full max-w-md space-y-3 border border-stone-200 shadow-xl animate-modal-in">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-sm font-semibold text-zinc-900">编辑员工岗位配置</h3>
                <p className="text-[11px] text-stone-500 mt-0.5">{editEmp.name} · {editEmp.code}</p>
              </div>
              <button type="button" onClick={() => setEditEmp(null)} aria-label="关闭弹窗" className="p-1 text-stone-400 hover:text-zinc-900 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label className="block text-[11px] text-stone-500 mb-1">岗位名称</label>
              <input required value={editTitle} onChange={(e) => setEditTitle(e.target.value)} className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
            </div>
            {!editEmp.is_human && (
              <>
                <div>
                  <label className="block text-[11px] text-stone-500 mb-1">主模型档</label>
                  <input required value={editModel} onChange={(e) => setEditModel(e.target.value)} className="w-full px-3 py-2 text-xs font-mono rounded-xl border border-stone-200" />
                </div>
                <div>
                  <label className="block text-[11px] text-stone-500 mb-1">备用回退链（逗号分隔）</label>
                  <input value={editFallbacks} onChange={(e) => setEditFallbacks(e.target.value)} className="w-full px-3 py-2 text-xs font-mono rounded-xl border border-stone-200" />
                </div>
              </>
            )}
            <div>
              <label className="block text-[11px] text-stone-500 mb-1">月度预算上限（USD）</label>
              <input type="number" step="1" min="1" required value={editBudget} onChange={(e) => setEditBudget(e.target.value)} className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
            </div>
            <label className="flex items-center gap-2 text-xs text-zinc-700 cursor-pointer">
              <input type="checkbox" checked={editIsolated} onChange={(e) => setEditIsolated(e.target.checked)} />
              敏感岗位独立虚拟化工位隔离
            </label>
            <div className="flex gap-2 pt-1">
              <button type="button" onClick={() => setEditEmp(null)} className="flex-1 py-2 rounded-xl border border-stone-200 text-xs cursor-pointer">取消</button>
              <button type="submit" disabled={busy} className="flex-1 py-2 rounded-xl bg-zinc-900 text-white text-xs cursor-pointer disabled:opacity-50">保存配置</button>
            </div>
          </form>
        </div>
      )}

      {/* Offboard Confirm Modal */}
      {offboardEmp && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => setOffboardEmp(null)}>
          <div onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl p-6 w-full max-w-md space-y-3.5 border border-stone-200 shadow-2xl animate-modal-in">
            <h3 className="text-sm font-semibold text-zinc-900">确认停用员工编制</h3>
            <p className="text-xs text-stone-600 leading-relaxed">
              即将停用 <strong>{offboardEmp.name}（{offboardEmp.code} · {offboardEmp.title}）</strong>。系统将在同一事务内自动吊销其全部密钥授权、释放其持有的文件锁、停用其名下排班、回收算力租约并清理项目负责人挂靠。
            </p>
            <div className="flex gap-2 pt-1">
              <button type="button" onClick={() => setOffboardEmp(null)} className="flex-1 py-2 rounded-xl border border-stone-200 text-xs cursor-pointer">取消</button>
              <button type="button" disabled={busy} onClick={handleConfirmOffboard} className="flex-1 py-2 rounded-xl bg-rose-600 text-white text-xs font-medium hover:bg-rose-700 disabled:opacity-50 cursor-pointer">
                {busy ? '处理中…' : '确认停用并回收资源'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Clone Template Modal */}
      {cloneTpl && (
        <div className="fixed inset-0 z-40 bg-black/30 flex items-center justify-center p-4" onClick={() => setCloneTpl(null)}>
          <form onSubmit={handleClone} onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl p-6 w-full max-w-md space-y-3 border border-stone-200 shadow-xl animate-modal-in">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-sm font-semibold text-zinc-900">一键复制模板编制</h3>
                <p className="text-[11px] text-stone-500 mt-0.5">来源模板：{cloneTpl.name}</p>
              </div>
              <button type="button" onClick={() => setCloneTpl(null)} aria-label="关闭弹窗" className="p-1 text-stone-400 hover:text-zinc-900 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <input required value={cloneName} onChange={(e) => setCloneName(e.target.value)} placeholder="新员工姓名" className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
            <input required value={cloneCode} onChange={(e) => setCloneCode(e.target.value)} placeholder="新工号（如 EMP-021）" className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
            <select value={cloneCompanyId} onChange={(e) => setCloneCompanyId(e.target.value)} className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200 bg-white">
              {availableCloneCompanies.map((c) => <option key={c.id} value={c.id}>目标公司：{c.name}</option>)}
            </select>
            <select value={cloneDeptId} onChange={(e) => setCloneDeptId(e.target.value)} className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200 bg-white">
              {cloneTargetDepts.map((d) => <option key={d.id} value={d.id}>目标部门：{d.floor_no}F {d.name}</option>)}
            </select>
            <div className="flex gap-2 pt-1">
              <button type="button" onClick={() => setCloneTpl(null)} className="flex-1 py-2 rounded-xl border border-stone-200 text-xs cursor-pointer">取消</button>
              <button type="submit" disabled={busy} className="flex-1 py-2 rounded-xl bg-zinc-900 text-white text-xs cursor-pointer disabled:opacity-50">确认复制</button>
            </div>
          </form>
        </div>
      )}

      {/* Create / Edit Schedule Modal */}
      {showSchedModal && (
        <div className="fixed inset-0 z-40 bg-black/30 flex items-center justify-center p-4" onClick={() => setShowSchedModal(false)}>
          <form onSubmit={handleSaveSchedule} onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl p-6 w-full max-w-md space-y-3 border border-stone-200 shadow-xl animate-modal-in">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-zinc-900">
                {editingSched ? '调整排班时段' : '新增排班计划'}
              </h3>
              <button type="button" onClick={() => setShowSchedModal(false)} aria-label="关闭弹窗" className="p-1 text-stone-400 hover:text-zinc-900 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <input required value={schedTitle} onChange={(e) => setSchedTitle(e.target.value)} placeholder="排班事项名称" className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] text-stone-500 mb-1">负责员工</label>
                <select value={schedEmpId} onChange={(e) => setSchedEmpId(e.target.value)} className="w-full px-2.5 py-2 text-xs rounded-xl border border-stone-200 bg-white">
                  {employees.map((e) => <option key={e.id} value={e.id}>{e.name} · {e.title}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-stone-500 mb-1">重复周期</label>
                <select value={schedDay} onChange={(e) => setSchedDay(Number(e.target.value))} className="w-full px-2.5 py-2 text-xs rounded-xl border border-stone-200 bg-white">
                  {Object.entries(DAY_LABELS).map(([k, v]) => (
                    <option key={k} value={k}>{v}</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] text-stone-500 mb-1">开始时间</label>
                <input type="time" required value={schedStart} onChange={(e) => setSchedStart(e.target.value)} className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
              </div>
              <div>
                <label className="block text-[11px] text-stone-500 mb-1">结束时间</label>
                <input type="time" required value={schedEnd} onChange={(e) => setSchedEnd(e.target.value)} className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
              </div>
            </div>
            <div>
              <label className="block text-[11px] text-stone-500 mb-1">Cron 表达式</label>
              <input required value={schedCron} onChange={(e) => setSchedCron(e.target.value)} className="w-full px-3 py-2 text-xs font-mono rounded-xl border border-stone-200" />
            </div>
            <div className="flex gap-2 pt-1">
              <button type="button" onClick={() => setShowSchedModal(false)} className="flex-1 py-2 rounded-xl border border-stone-200 text-xs cursor-pointer">取消</button>
              <button type="submit" disabled={busy} className="flex-1 py-2 rounded-xl bg-zinc-900 text-white text-xs cursor-pointer disabled:opacity-50">
                {editingSched ? '保存调整' : '确认排班'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
