import React, { useEffect, useState } from 'react';
import { Users, Copy, CalendarClock, AlertTriangle, UserPlus, Shield } from 'lucide-react';
import { apiFetch, DAY_LABELS, formatMinutes, type ApiContext } from '../lib/api';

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
  sensitive_isolated: boolean;
  desk_slot: string;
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
  reason: string;
}

export const OrgAndScheduleView: React.FC<{
  ctx: ApiContext;
  companies: Array<{ id: string; name: string }>;
  onToast: (msg: string, isError?: boolean) => void;
  onRefreshGlobal: () => void;
}> = ({ ctx, companies, onToast, onRefreshGlobal }) => {
  const [departments, setDepartments] = useState<Array<{ id: string; name: string; floor_no: number }>>([]);
  const [employees, setEmployees] = useState<EmployeeRow[]>([]);
  const [templates, setTemplates] = useState<TemplateRow[]>([]);
  const [schedules, setSchedules] = useState<ScheduleRow[]>([]);
  const [conflicts, setConflicts] = useState<ScheduleConflict[]>([]);

  // Hire human/AI modal
  const [showHire, setShowHire] = useState(false);
  const [hireName, setHireName] = useState('');
  const [hireTitle, setHireTitle] = useState('');
  const [hireCode, setHireCode] = useState('');
  const [hireDept, setHireDept] = useState('');
  const [hireRole, setHireRole] = useState<'worker' | 'reviewer' | 'manager'>('worker');
  const [hireHuman, setHireHuman] = useState(false);

  // Clone template state
  const [cloneTpl, setCloneTpl] = useState<TemplateRow | null>(null);
  const [cloneName, setCloneName] = useState('');
  const [cloneCode, setCloneCode] = useState('');
  const [cloneDeptId, setCloneDeptId] = useState('');
  const [cloneCompanyId, setCloneCompanyId] = useState(ctx.companyId);
  const [cloneTargetDepts, setCloneTargetDepts] = useState<Array<{ id: string; name: string; floor_no: number }>>([]);

  const load = async () => {
    const [d, e, t, s] = await Promise.all([
      apiFetch<{ departments: typeof departments }>('/api/departments', ctx),
      apiFetch<{ employees: EmployeeRow[] }>('/api/employees', ctx),
      apiFetch<{ templates: TemplateRow[] }>('/api/templates', ctx),
      apiFetch<{ schedules: ScheduleRow[]; conflicts: ScheduleConflict[] }>('/api/schedules', ctx)
    ]);
    setDepartments(d.departments);
    setEmployees(e.employees);
    setTemplates(t.templates);
    setSchedules(s.schedules);
    setConflicts(s.conflicts);
    setHireDept((prev) =>
      d.departments.some((dep) => dep.id === prev) ? prev : (d.departments[0]?.id || '')
    );
    if (cloneCompanyId === ctx.companyId) {
      setCloneTargetDepts(d.departments);
      setCloneDeptId((prev) =>
        d.departments.some((dep) => dep.id === prev) ? prev : (d.departments[0]?.id || '')
      );
    }
  };

  useEffect(() => {
    setCloneCompanyId(ctx.companyId);
    setHireDept('');
    setCloneDeptId('');
    load().catch(() => undefined);
  }, [ctx.companyId]);

  useEffect(() => {
    if (!cloneCompanyId) return;
    apiFetch<{ departments: Array<{ id: string; name: string; floor_no: number }> }>('/api/departments', {
      companyId: cloneCompanyId,
      actorId: ctx.actorId
    })
      .then((res) => {
        setCloneTargetDepts(res.departments);
        setCloneDeptId((prev) =>
          res.departments.some((dep) => dep.id === prev) ? prev : (res.departments[0]?.id || '')
        );
      })
      .catch(() => setCloneTargetDepts([]));
  }, [cloneCompanyId, ctx.actorId]);

  const handleHire = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/employees', ctx, {
        method: 'POST',
        body: {
          departmentId: hireDept,
          code: hireCode || `EMP-${employees.length + 1}`,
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
    }
  };

  const handleClone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cloneTpl) return;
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
    }
  };

  return (
    <div className="space-y-5">
      {/* Staff Roster */}
      <div className="bg-white rounded-2xl border border-[#e6e3dc] overflow-hidden">
        <div className="px-5 py-4 border-b border-[#ece9e2] flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-2">
              <Users className="w-4 h-4 text-stone-500" />
              全公司花名册与汇报线（共 {employees.length} 岗：真人 {employees.filter((e) => e.is_human).length} 名 · AI {employees.filter((e) => !e.is_human).length} 名）
            </h2>
            <p className="text-xs text-stone-500 mt-0.5">支持人机混编领活、检查与协作；每个岗位独立配模型档、回退链、工具集、资料范围与月度预算上限。</p>
          </div>
          <button
            onClick={() => setShowHire(true)}
            className="px-3.5 py-1.5 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 flex items-center gap-1.5 cursor-pointer"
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
                <th className="py-2.5 px-3 font-medium">月度预算</th>
                <th className="py-2.5 px-3 font-medium">战绩</th>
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
                  <td className="py-2.5 px-3 text-stone-700">{emp.floor_no}F {emp.department_name}</td>
                  <td className="py-2.5 px-3">
                    <div className="text-zinc-900 font-medium">{emp.title}</div>
                    <div className="text-[11px] text-stone-500">
                      {emp.role_type === 'boss' ? '总监' : emp.role_type === 'manager' ? '主管' : emp.role_type === 'reviewer' ? '检查员' : '施工员工'}
                    </div>
                  </td>
                  <td className="py-2.5 px-3 text-stone-600">{emp.manager_name || '—'}</td>
                  <td className="py-2.5 px-3">
                    <div className="font-mono text-[11px] text-zinc-800">{emp.model_profile}</div>
                    {emp.fallback_models?.length > 0 && (
                      <div className="text-[10px] text-stone-400 truncate max-w-[200px]">
                        备：{emp.fallback_models.join(' → ')}
                      </div>
                    )}
                  </td>
                  <td className="py-2.5 px-3 tabular-nums">
                    <span className="text-zinc-900 font-medium">${Number(emp.month_spent_usd).toFixed(3)}</span>
                    <span className="text-stone-400"> / ${Number(emp.monthly_budget_usd).toFixed(0)}</span>
                  </td>
                  <td className="py-2.5 px-3 tabular-nums text-stone-600">
                    交付 {emp.delivered_count} · 打回 {emp.rejected_order_count}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Bottom 2 columns: Employee Templates + Company Schedule with Conflicts */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
              <Copy className="w-4 h-4 text-stone-500" /> 员工模板库（新部门 / 新公司一键复制编制）
            </h3>
          </div>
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
                  onClick={() => setCloneTpl(tpl)}
                  className="px-3 py-1.5 rounded-lg bg-zinc-900 text-white text-xs hover:bg-zinc-800 shrink-0 cursor-pointer"
                >
                  一键复制
                </button>
              </div>
            ))}
          </div>
        </div>

        <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
              <CalendarClock className="w-4 h-4 text-stone-500" /> 全公司排班表
            </h3>
            {conflicts.length > 0 && (
              <span className="px-2.5 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200 text-[11px] font-medium flex items-center gap-1">
                <AlertTriangle className="w-3.5 h-3.5" /> 提前暴露 {conflicts.length} 处时段冲突
              </span>
            )}
          </div>

          {conflicts.map((c, idx) => (
            <div key={idx} className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800">
              冲突预警：{c.reason}
            </div>
          ))}

          <div className="space-y-2">
            {schedules.map((s) => (
              <div key={s.id} className="p-3 rounded-xl border border-stone-200 flex items-center justify-between text-xs">
                <div>
                  <div className="font-medium text-zinc-900">{s.title}</div>
                  <div className="text-[11px] text-stone-500">
                    {s.employee_name}（{s.department_name}） · cron: <span className="font-mono">{s.cron_expr}</span>
                  </div>
                </div>
                <div className="text-right tabular-nums">
                  <div className="font-semibold text-zinc-800">{DAY_LABELS[s.day_of_week]}</div>
                  <div className="text-[11px] text-stone-500">{formatMinutes(s.start_minute)} - {formatMinutes(s.end_minute)}</div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Hire Modal */}
      {showHire && (
        <div className="fixed inset-0 z-40 bg-black/25 flex items-center justify-center p-4" onClick={() => setShowHire(false)}>
          <form onSubmit={handleHire} onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl p-6 w-full max-w-md space-y-3 border border-stone-200 shadow-xl">
            <h3 className="text-sm font-semibold text-zinc-900">新增员工入编（支持真人混编）</h3>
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
            <label className="flex items-center gap-2 text-xs text-zinc-700">
              <input type="checkbox" checked={hireHuman} onChange={(e) => setHireHuman(e.target.checked)} />
              真人员工入编（与 AI 混编领活、检查、协作）
            </label>
            <div className="flex gap-2 pt-1">
              <button type="button" onClick={() => setShowHire(false)} className="flex-1 py-2 rounded-xl border border-stone-200 text-xs cursor-pointer">取消</button>
              <button type="submit" className="flex-1 py-2 rounded-xl bg-zinc-900 text-white text-xs cursor-pointer">确认入编</button>
            </div>
          </form>
        </div>
      )}

      {/* Clone Template Modal */}
      {cloneTpl && (
        <div className="fixed inset-0 z-40 bg-black/25 flex items-center justify-center p-4" onClick={() => setCloneTpl(null)}>
          <form onSubmit={handleClone} onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl p-6 w-full max-w-md space-y-3 border border-stone-200 shadow-xl">
            <h3 className="text-sm font-semibold text-zinc-900">一键复制模板：{cloneTpl.name}</h3>
            <input required value={cloneName} onChange={(e) => setCloneName(e.target.value)} placeholder="新员工姓名" className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
            <input required value={cloneCode} onChange={(e) => setCloneCode(e.target.value)} placeholder="新工号（如 EMP-021）" className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200" />
            <select value={cloneCompanyId} onChange={(e) => setCloneCompanyId(e.target.value)} className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200 bg-white">
              {companies.map((c) => <option key={c.id} value={c.id}>目标公司：{c.name}</option>)}
            </select>
            <select value={cloneDeptId} onChange={(e) => setCloneDeptId(e.target.value)} className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200 bg-white">
              {cloneTargetDepts.map((d) => <option key={d.id} value={d.id}>目标部门：{d.floor_no}F {d.name}</option>)}
            </select>
            <div className="flex gap-2 pt-1">
              <button type="button" onClick={() => setCloneTpl(null)} className="flex-1 py-2 rounded-xl border border-stone-200 text-xs cursor-pointer">取消</button>
              <button type="submit" className="flex-1 py-2 rounded-xl bg-zinc-900 text-white text-xs cursor-pointer">确认复制</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
