import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  GitBranch,
  KeyRound,
  Play,
  ShieldCheck,
  Terminal,
  Trash2
} from 'lucide-react';
import { apiFetch, type ApiContext } from '../lib/api';

interface RepoBindingRow {
  id: string;
  provider: 'github' | 'gitlab' | 'gitee' | 'local';
  repo_full_name: string;
  default_branch: string;
  active_worktrees: number;
}

interface WorktreeRow {
  id: string;
  repo_full_name: string;
  branch_name: string;
  base_branch: string;
  locked_paths_json: string[];
  status: 'active' | 'conflict_detected' | 'merged' | 'cleaned';
  conflict_summary: string;
  employee_name: string | null;
  work_order_code: string | null;
}

interface GateRunRow {
  id: string;
  work_order_code: string;
  gate_profile: string;
  gate_key: string;
  label: string;
  command_or_rule: string;
  status: string;
  exit_code: number | null;
  duration_ms: number;
  ci_written_back: boolean;
  created_at: string;
}

interface SecretLeaseRow {
  id: string;
  secret_name: string;
  employee_name: string;
  employee_code: string;
  scope_hosts_json: string[];
  inject_header: string;
  use_count: number;
  max_uses: number;
  expires_at: string;
  revoked_at: string | null;
}

export const RuntimeExecutionPanel: React.FC<{
  ctx: ApiContext;
  secrets: Array<{ id: string; name: string }>;
  employees: Array<{ id: string; code: string; name: string }>;
  onToast: (msg: string, isError?: boolean) => void;
}> = ({ ctx, secrets, employees, onToast }) => {
  const [repos, setRepos] = useState<RepoBindingRow[]>([]);
  const [worktrees, setWorktrees] = useState<WorktreeRow[]>([]);
  const [gateRuns, setGateRuns] = useState<GateRunRow[]>([]);
  const [leases, setLeases] = useState<SecretLeaseRow[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  // Forms
  const [repoProvider, setRepoProvider] = useState<'github' | 'gitlab' | 'gitee'>('github');
  const [repoName, setRepoName] = useState('');
  const [wtRepoId, setWtRepoId] = useState('');
  const [wtBranch, setWtBranch] = useState('');
  const [wtPaths, setWtPaths] = useState('src/index.mjs');

  const [leaseSecretId, setLeaseSecretId] = useState('');
  const [leaseEmpId, setLeaseEmpId] = useState('');
  const [leaseHosts, setLeaseHosts] = useState('api.github.com');
  const [issuedLeasePreview, setIssuedLeasePreview] = useState<string | null>(null);

  const load = async () => {
    const [rRes, wRes, gRes, lRes] = await Promise.all([
      apiFetch<{ repos: RepoBindingRow[] }>('/api/runtime/repos', ctx),
      apiFetch<{ worktrees: WorktreeRow[] }>('/api/runtime/worktrees', ctx),
      apiFetch<{ gateRuns: GateRunRow[] }>('/api/runtime/gates', ctx),
      apiFetch<{ leases: SecretLeaseRow[] }>('/api/secrets/leases', ctx)
    ]);
    setRepos(rRes.repos);
    setWorktrees(wRes.worktrees);
    setGateRuns(gRes.gateRuns);
    setLeases(lRes.leases);
    if (!wtRepoId && rRes.repos[0]?.id) setWtRepoId(rRes.repos[0].id);
  };

  useEffect(() => {
    load().catch(() => undefined);
  }, [ctx.companyId]);

  useEffect(() => {
    if (!leaseSecretId && secrets[0]?.id) setLeaseSecretId(secrets[0].id);
    if (!leaseEmpId && employees[0]?.id) setLeaseEmpId(employees[0].id);
  }, [secrets, employees]);

  const handleBindRepo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repoName.trim()) return;
    setBusy('bind-repo');
    try {
      await apiFetch('/api/runtime/repos', ctx, {
        method: 'POST',
        body: { provider: repoProvider, repoFullName: repoName.trim() }
      });
      setRepoName('');
      onToast('已绑定代码仓并初始化隔离 Git 仓库');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '绑定失败', true);
    } finally {
      setBusy(null);
    }
  };

  const handleCreateWorktree = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!wtRepoId || !wtBranch.trim()) return;
    setBusy('create-wt');
    try {
      const res = await apiFetch<{ pathWarnings: Array<{ branchName: string; overlappingPaths: string[] }> }>('/api/runtime/worktrees', ctx, {
        method: 'POST',
        body: {
          repoBindingId: wtRepoId,
          branchName: wtBranch.trim(),
          lockedPaths: wtPaths.split(',').map((s) => s.trim()).filter(Boolean)
        }
      });
      setWtBranch('');
      if (res.pathWarnings.length > 0) {
        onToast(`已创建工作树，检测到 ${res.pathWarnings.length} 处并行路径重叠预警`, true);
      } else {
        onToast('已创建真实 Git worktree 隔离分支');
      }
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '创建工作树失败', true);
    } finally {
      setBusy(null);
    }
  };

  const handleCheckConflicts = async (id: string) => {
    setBusy(`check-${id}`);
    try {
      const res = await apiFetch<{ hasConflicts: boolean; summary: string }>(`/api/runtime/worktrees/${id}/check-conflicts`, ctx, {
        method: 'POST',
        body: {}
      });
      onToast(res.summary, res.hasConflicts);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '预检失败', true);
    } finally {
      setBusy(null);
    }
  };

  const handleCleanupWorktree = async (id: string) => {
    setBusy(`clean-${id}`);
    try {
      await apiFetch(`/api/runtime/worktrees/${id}/cleanup`, ctx, { method: 'POST', body: {} });
      onToast('已清理 Git worktree 工作目录');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '清理失败', true);
    } finally {
      setBusy(null);
    }
  };

  const handleIssueLease = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!leaseSecretId || !leaseEmpId) return;
    setBusy('issue-lease');
    try {
      const res = await apiFetch<{ leaseToken: string }>(`/api/secrets/${leaseSecretId}/lease`, ctx, {
        method: 'POST',
        body: {
          employeeId: leaseEmpId,
          scopeHosts: leaseHosts.split(',').map((s) => s.trim()).filter(Boolean),
          ttlSec: 300,
          maxUses: 10
        }
      });
      setIssuedLeasePreview(res.leaseToken);
      onToast('已签发 5 分钟短期代理租约令牌（原始密钥明文绝不暴露）');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '签发租约失败', true);
    } finally {
      setBusy(null);
    }
  };

  const handleRevokeLease = async (leaseId: string) => {
    setBusy(`rev-${leaseId}`);
    try {
      await apiFetch(`/api/secrets/leases/${leaseId}/revoke`, ctx, { method: 'POST', body: {} });
      onToast('已即时吊销短期密钥租约');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '吊销失败', true);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* Real Git Worktree Isolation & Conflict Precheck */}
      <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
            <GitBranch className="w-4 h-4 text-zinc-700" /> 真实 Git Worktree 隔离与合并冲突预检
          </h3>
          <p className="text-xs text-stone-500 mt-0.5">
            每个研发任务独立分配 Git worktree 分支与路径锁，并行触及同模块自动预警，合入前运行真实 `git merge-tree` 冲突预检。
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <form onSubmit={handleBindRepo} className="p-3 rounded-xl bg-stone-50 border border-stone-200 flex flex-wrap gap-2 items-center">
            <select value={repoProvider} onChange={(e) => setRepoProvider(e.target.value as 'github' | 'gitlab' | 'gitee')} className="px-2 py-1.5 text-xs rounded-lg border border-stone-200 bg-white">
              <option value="github">GitHub</option>
              <option value="gitlab">GitLab</option>
              <option value="gitee">Gitee</option>
            </select>
            <input value={repoName} onChange={(e) => setRepoName(e.target.value)} placeholder="仓库全名（如 agenment/core-api）" className="flex-1 min-w-[160px] px-2.5 py-1.5 text-xs rounded-lg border border-stone-200 bg-white" />
            <button type="submit" disabled={busy === 'bind-repo'} className="px-3 py-1.5 rounded-lg bg-zinc-900 text-white text-xs cursor-pointer disabled:opacity-50">绑定仓库</button>
          </form>

          <form onSubmit={handleCreateWorktree} className="p-3 rounded-xl bg-stone-50 border border-stone-200 flex flex-wrap gap-2 items-center">
            <select value={wtRepoId} onChange={(e) => setWtRepoId(e.target.value)} className="px-2 py-1.5 text-xs rounded-lg border border-stone-200 bg-white">
              {repos.length === 0 ? <option value="">请先绑定仓库</option> : repos.map((r) => <option key={r.id} value={r.id}>{r.repo_full_name}</option>)}
            </select>
            <input value={wtBranch} onChange={(e) => setWtBranch(e.target.value)} placeholder="分支名（如 feat/auth-fix）" className="w-36 px-2.5 py-1.5 text-xs rounded-lg border border-stone-200 bg-white" />
            <input value={wtPaths} onChange={(e) => setWtPaths(e.target.value)} placeholder="锁定路径（逗号分隔）" className="flex-1 min-w-[120px] px-2.5 py-1.5 text-xs font-mono rounded-lg border border-stone-200 bg-white" />
            <button type="submit" disabled={busy === 'create-wt' || !wtRepoId} className="px-3 py-1.5 rounded-lg bg-zinc-900 text-white text-xs cursor-pointer disabled:opacity-50">分配 Worktree</button>
          </form>
        </div>

        {worktrees.length === 0 ? (
          <div className="py-5 text-center text-xs text-stone-400 border border-dashed border-stone-200 rounded-xl">
            当前暂无活跃 Git worktree 会话
          </div>
        ) : (
          <div className="space-y-2">
            {worktrees.map((wt) => (
              <div key={wt.id} className={`p-3 rounded-xl border text-xs flex flex-wrap items-center justify-between gap-2 ${wt.status === 'conflict_detected' ? 'border-amber-300 bg-amber-50/60' : 'border-stone-200 bg-white'}`}>
                <div className="space-y-0.5 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono font-semibold text-zinc-900">{wt.branch_name}</span>
                    <span className="text-stone-400">← {wt.base_branch}</span>
                    <span className="text-[11px] text-stone-500 font-mono">{wt.repo_full_name}</span>
                    <span className={`px-1.5 py-0.5 rounded text-[10px] ${
                      wt.status === 'conflict_detected' ? 'bg-amber-200 text-amber-900' :
                      wt.status === 'cleaned' ? 'bg-stone-200 text-stone-600' : 'bg-emerald-100 text-emerald-800'
                    }`}>{wt.status}</span>
                  </div>
                  {wt.conflict_summary && (
                    <div className="text-[11px] text-amber-800 flex items-center gap-1">
                      <AlertTriangle className="w-3 h-3 shrink-0" /> {wt.conflict_summary}
                    </div>
                  )}
                </div>
                {wt.status !== 'cleaned' && (
                  <div className="flex items-center gap-1.5">
                    <button type="button" disabled={busy === `check-${wt.id}`} onClick={() => handleCheckConflicts(wt.id)} className="px-2.5 py-1 rounded-lg border border-stone-300 bg-white text-[11px] hover:bg-stone-50 cursor-pointer inline-flex items-center gap-1">
                      <Play className="w-3 h-3" /> 变基冲突预检
                    </button>
                    <button type="button" disabled={busy === `clean-${wt.id}`} onClick={() => handleCleanupWorktree(wt.id)} className="px-2 py-1 rounded-lg border border-rose-200 text-rose-700 text-[11px] hover:bg-rose-50 cursor-pointer">
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Role-Differentiated Real Sandbox Gate Runs & Short-Lived Secret Leases */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <div>
            <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
              <Terminal className="w-4 h-4 text-zinc-700" /> 真实沙箱质量闸门执行记录
            </h3>
            <p className="text-xs text-stone-500 mt-0.5">按研发 / 产品 / 设计 / 运营岗位差异化执行真实命令与核验规则，并自动回写 CI 状态。</p>
          </div>
          {gateRuns.length === 0 ? (
            <div className="py-6 text-center text-xs text-stone-400 border border-dashed border-stone-200 rounded-xl">暂无沙箱质量闸门执行记录</div>
          ) : (
            <div className="space-y-1.5 max-h-60 overflow-y-auto">
              {gateRuns.slice(0, 12).map((g) => (
                <div key={g.id} className="p-2.5 rounded-xl bg-stone-50 border border-stone-200 text-[11px] flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-medium text-zinc-900 flex items-center gap-1.5">
                      <span className="font-mono">{g.work_order_code}</span>
                      <span>· {g.label}</span>
                      <span className="px-1.5 py-0.5 rounded bg-stone-200 text-[10px]">{g.gate_profile}</span>
                    </div>
                    <div className="text-[10px] text-stone-500 font-mono truncate">{g.command_or_rule}</div>
                  </div>
                  <div className="text-right shrink-0 tabular-nums">
                    <span className={`font-semibold ${g.status === 'passed' ? 'text-emerald-700' : 'text-rose-700'}`}>
                      {g.status === 'passed' ? '通过' : g.status}
                    </span>
                    <div className="text-[10px] text-stone-400">exit={g.exit_code ?? '-'} · {g.duration_ms}ms</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <div>
            <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
              <KeyRound className="w-4 h-4 text-zinc-700" /> 运行时短期密钥租约与代签代理
            </h3>
            <p className="text-xs text-stone-500 mt-0.5">签发绑定工单、限定目标域名与次数的短期租约令牌，外呼请求由服务端代签注入并自动脱敏。</p>
          </div>
          {secrets.length > 0 && employees.length > 0 && (
            <form onSubmit={handleIssueLease} className="grid grid-cols-2 gap-2 p-3 rounded-xl bg-stone-50 border border-stone-200 text-xs">
              <select value={leaseSecretId} onChange={(e) => setLeaseSecretId(e.target.value)} className="px-2 py-1.5 rounded-lg border border-stone-200 bg-white">
                {secrets.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              <select value={leaseEmpId} onChange={(e) => setLeaseEmpId(e.target.value)} className="px-2 py-1.5 rounded-lg border border-stone-200 bg-white">
                {employees.map((e) => <option key={e.id} value={e.id}>{e.name} ({e.code})</option>)}
              </select>
              <input value={leaseHosts} onChange={(e) => setLeaseHosts(e.target.value)} placeholder="允许主机白名单（逗号分隔）" className="px-2.5 py-1.5 font-mono rounded-lg border border-stone-200 bg-white" />
              <button type="submit" disabled={busy === 'issue-lease'} className="px-3 py-1.5 rounded-lg bg-zinc-900 text-white font-medium cursor-pointer disabled:opacity-50">签发短期租约</button>
            </form>
          )}
          {issuedLeasePreview && (
            <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-[11px] font-mono break-all text-emerald-900">
              <ShieldCheck className="w-3.5 h-3.5 inline mr-1" /> 代理令牌（非原始密钥）：{issuedLeasePreview}
            </div>
          )}
          <div className="space-y-1.5 max-h-44 overflow-y-auto">
            {leases.length === 0 ? (
              <div className="py-4 text-center text-xs text-stone-400">暂无短期密钥租约</div>
            ) : (
              leases.map((l) => (
                <div key={l.id} className="p-2 rounded-xl border border-stone-200 text-[11px] flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-mono font-medium text-zinc-900">{l.secret_name} · {l.employee_name}</div>
                    <div className="text-[10px] text-stone-500">
                      主机：{(l.scope_hosts_json || []).join(', ')} · 已用 {l.use_count}/{l.max_uses}
                    </div>
                  </div>
                  {l.revoked_at ? (
                    <span className="text-[10px] text-stone-400">已吊销</span>
                  ) : (
                    <button type="button" onClick={() => handleRevokeLease(l.id)} className="px-2 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 text-[10px] cursor-pointer">
                      吊销
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
