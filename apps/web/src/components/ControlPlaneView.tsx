import React, { useEffect, useState } from 'react';
import {
  ShieldCheck, BellRing, DollarSign, Lock, KeyRound, ScrollText,
  Server, HardDriveDownload, RotateCcw, GlobeLock, MessageSquare, Download
} from 'lucide-react';
import { apiFetch, type ApiContext } from '../lib/api';

interface ControlPlaneProps {
  ctx: ApiContext;
  company: {
    id: string;
    name: string;
    runtime_adapter: 'openmausbot' | 'openma';
    workstation_provider: 'pve' | 'docker' | 'local-sandbox';
    egress_strict_mode: boolean;
    telemetry_enabled: boolean;
  } | null;
  employees: Array<{ id: string; code: string; name: string; title: string; is_human?: boolean }>;
  onToast: (msg: string, isError?: boolean) => void;
  onRefreshGlobal: () => void;
}

export const ControlPlaneView: React.FC<ControlPlaneProps> = ({
  ctx,
  company,
  employees,
  onToast,
  onRefreshGlobal
}) => {
  const [approvals, setApprovals] = useState<Array<{ id: string; action_type: string; policy_name: string; requester_name: string; summary: string; status: string; created_at: string }>>([]);
  const [escalations, setEscalations] = useState<Array<{ id: string; employee_name: string; reason_type: string; severity: string; message: string; status: string }>>([]);
  const [costs, setCosts] = useState<{
    totals: { total_cost_usd: number; total_tokens: number; total_calls: number; fallback_switches: number };
    byEmployee: Array<{ code: string; name: string; spent_usd: number; monthly_budget_usd: number; utilization_pct: number; over_budget: boolean }>;
  } | null>(null);
  const [locks, setLocks] = useState<Array<{ id: string; resource_uri: string; holder_name: string; base_version: string; status: string }>>([]);
  const [secrets, setSecrets] = useState<Array<{ id: string; name: string; description: string; masked_preview: string; grants: Array<{ id: string; employee_name: string; revoked_at: string | null }> }>>([]);
  const [ledger, setLedger] = useState<Array<{ seq: number; event_type: string; actor_name: string; entity_type: string; created_at: string; payload_json: Record<string, unknown> }>>([]);
  const [workstations, setWorkstations] = useState<{ instances: Array<{ id: string; provider: string; instance_ref: string; isolation_mode: string; dedicated_employee_name: string | null; status: string }>; allocations: Array<{ lease_id: string; employee_name: string; work_order_code: string; cpu_cores: string; memory_mb: number; status: string }> } | null>(null);
  const [runtimeHealth, setRuntimeHealth] = useState<Array<{ adapter: string; healthy: boolean; endpoint: string; mode: string; latencyMs: number; details?: string }>>([]);
  const [magpieCatalog, setMagpieCatalog] = useState<{
    gatewayOnline: boolean;
    gatewayUrl: string | null;
    mcpHubUrl: string | null;
    modelsCount: number;
    models: Array<{ id: string }>;
    skillsCount: number;
    skills: string[];
    mcpServersCount: number;
    mcpServers: Array<{ name: string; transport: string }>;
  } | null>(null);
  const [egress, setEgress] = useState<{ policy: { telemetry_enabled: boolean; egress_strict_mode: boolean }; logs: Array<{ target_host: string; purpose: string; allowed: boolean; blocked_reason: string | null; created_at: string }> } | null>(null);
  const [backups, setBackups] = useState<Array<{ id: string; snapshot_path: string; checksum_sha256: string; size_bytes: number; tables_count: number; created_at: string }>>([]);
  const [feishuLogs, setFeishuLogs] = useState<Array<{ id: string; direction: string; message_type: string; title: string; body: string; created_at: string }>>([]);

  // Quick interactive inputs
  const [feishuMsg, setFeishuMsg] = useState('明天前交付算力集群季度巡检报告，验收标准：附实测日志与数据出处');
  const [secretName, setSecretName] = useState('');
  const [secretVal, setSecretVal] = useState('');

  const loadAll = async () => {
    const [ap, es, cs, lk, sc, lg, ws, rh, eg, bk, fs, mg] = await Promise.all([
      apiFetch<{ approvals: typeof approvals }>('/api/approvals', ctx),
      apiFetch<{ escalations: typeof escalations }>('/api/escalations', ctx),
      apiFetch<NonNullable<typeof costs>>('/api/costs/summary', ctx),
      apiFetch<{ locks: typeof locks }>('/api/locks', ctx),
      apiFetch<{ secrets: typeof secrets }>('/api/secrets', ctx),
      apiFetch<{ events: typeof ledger }>('/api/ledger?limit=35', ctx),
      apiFetch<NonNullable<typeof workstations>>('/api/workstations', ctx),
      apiFetch<{ adapters: typeof runtimeHealth }>('/api/runtime/health', ctx),
      apiFetch<NonNullable<typeof egress>>('/api/egress/logs', ctx),
      apiFetch<{ snapshots: typeof backups }>('/api/backup/list', ctx),
      apiFetch<{ logs: typeof feishuLogs }>('/api/feishu/logs', ctx),
      apiFetch<NonNullable<typeof magpieCatalog>>('/api/magpie/catalog', ctx).catch(() => null)
    ]);
    setApprovals(ap.approvals);
    setEscalations(es.escalations);
    setCosts(cs);
    setLocks(lk.locks);
    setSecrets(sc.secrets);
    setLedger(lg.events);
    setWorkstations(ws);
    setRuntimeHealth(rh.adapters);
    setEgress(eg);
    setBackups(bk.snapshots);
    setFeishuLogs(fs.logs);
    setMagpieCatalog(mg);
  };

  useEffect(() => {
    loadAll().catch(() => undefined);
  }, [ctx.companyId]);

  const decideApproval = async (id: string, decision: 'approved' | 'rejected') => {
    try {
      await apiFetch(`/api/approvals/${id}/decide`, ctx, {
        method: 'POST',
        body: { decision, note: decision === 'approved' ? '人类总监一键批准' : '人类总监驳回' }
      });
      onToast(decision === 'approved' ? '已批准该对外动作并恢复执行' : '已驳回该对外动作');
      await loadAll();
      onRefreshGlobal();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '操作失败', true);
    }
  };

  const resolveEscalation = async (id: string) => {
    try {
      await apiFetch(`/api/escalations/${id}/resolve`, ctx, {
        method: 'POST',
        body: { note: '总监已介入处理并恢复施工' }
      });
      onToast('已处置卡住告警，员工工位状态同步恢复');
      await loadAll();
      onRefreshGlobal();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '处置失败', true);
    }
  };

  const switchAdapter = async (adapter: 'openmausbot' | 'openma') => {
    if (!company) return;
    try {
      await apiFetch(`/api/companies/${company.id}/settings`, ctx, {
        method: 'PATCH',
        body: { runtimeAdapter: adapter }
      });
      onToast(`已热切换执行底座至 ${adapter}（公司层零改动）`);
      onRefreshGlobal();
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '切换失败', true);
    }
  };

  const toggleStrictEgress = async () => {
    if (!company) return;
    const next = !company.egress_strict_mode;
    try {
      await apiFetch(`/api/companies/${company.id}/settings`, ctx, {
        method: 'PATCH',
        body: { egressStrictMode: next }
      });
      onToast(next ? '已开启内网严格模式，所有公网外呼已切断' : '已关闭内网严格模式');
      onRefreshGlobal();
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '切换失败', true);
    }
  };

  const aiEmployees = employees.filter((e) => !e.is_human);

  const testModelFallback = async () => {
    const aiEmp = aiEmployees.find((e) => e.code === 'EMP-013') || aiEmployees[0];
    if (!aiEmp) {
      onToast('当前公司暂无 AI 员工可供测试', true);
      return;
    }
    try {
      const res = await apiFetch<{ modelRequested: string; modelActual: string; fallbackUsed: boolean; costUsd: number }>(
        '/api/model-gateway/invoke',
        ctx,
        {
          method: 'POST',
          body: { employeeId: aiEmp.id, prompt: '验证主模型故障自动切换备用模型', simulatePrimaryFailure: true }
        }
      );
      onToast(`主模型 ${res.modelRequested} 故障 → 自动切备用 ${res.modelActual} 成功（花费 $${res.costUsd}）`);
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '模型网关调用失败', true);
    }
  };

  const handleBackupExport = async () => {
    try {
      const res = await apiFetch<{ snapshot: { checksum_sha256: string; tables_count: number } }>('/api/backup/export', ctx, { method: 'POST' });
      onToast(`整机快照已备份（${res.snapshot.tables_count} 张表 · SHA256 ${res.snapshot.checksum_sha256.slice(0, 12)}…）`);
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '备份失败', true);
    }
  };

  const handleCrashReplay = async () => {
    try {
      const res = await apiFetch<{ scannedOrders: number }>('/api/recovery/replay', ctx, { method: 'POST' });
      onToast(`崩溃回放完成：扫描 ${res.scannedOrders} 个进行中工单，全部按幂等键无重复恢复`);
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '回放失败', true);
    }
  };

  const handleFeishuDispatch = async () => {
    try {
      const res = await apiFetch<{ replyText: string }>('/api/feishu/events', ctx, {
        method: 'POST',
        body: { text: feishuMsg, msgType: 'text' }
      });
      onToast(res.replyText);
      await loadAll();
      onRefreshGlobal();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '飞书派活失败', true);
    }
  };

  const handleAddSecret = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!secretName || !secretVal) return;
    try {
      await apiFetch('/api/secrets', ctx, { method: 'POST', body: { name: secretName, value: secretVal } });
      setSecretName('');
      setSecretVal('');
      onToast('密钥已按 AES-256-GCM 密文入库，不进入员工可见配置');
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存密钥失败', true);
    }
  };

  return (
    <div className="space-y-5">
      {/* Row 1: Boss Approval Queue + Stuck Escalations */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
            <ShieldCheck className="w-4 h-4 text-amber-600" /> 对外动作批准线（发外部邮件消息 / 合并代码 / 花钱）
          </h2>
          <div className="space-y-2.5 max-h-72 overflow-y-auto">
            {approvals.map((a) => (
              <div key={a.id} className="p-3.5 rounded-xl border border-stone-200 bg-stone-50/50 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-zinc-900">{a.policy_name || a.action_type}</span>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
                    a.status === 'pending' ? 'bg-amber-100 text-amber-900' : a.status === 'approved' ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                  }`}>
                    {a.status === 'pending' ? '待总监批' : a.status === 'approved' ? '已批准' : '已驳回'}
                  </span>
                </div>
                <div className="text-xs text-stone-700">{a.summary}</div>
                <div className="flex items-center justify-between text-[11px] text-stone-500">
                  <span>申请人：{a.requester_name || '系统'}</span>
                  {a.status === 'pending' && (
                    <div className="flex gap-1.5">
                      <button onClick={() => decideApproval(a.id, 'approved')} className="px-2.5 py-1 rounded-lg bg-emerald-700 text-white cursor-pointer">一键批准</button>
                      <button onClick={() => decideApproval(a.id, 'rejected')} className="px-2.5 py-1 rounded-lg bg-rose-600 text-white cursor-pointer">驳回</button>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
              <BellRing className="w-4 h-4 text-rose-600" /> 卡住喊人告警台（提问 / 要权限 / 模型报错 / 超时）
            </h2>
            <button
              onClick={() => apiFetch('/api/escalations/scan-timeouts', ctx, { method: 'POST' }).then(() => { onToast('已完成超时工单主动巡检'); loadAll(); })}
              className="px-2.5 py-1 rounded-lg border border-stone-200 text-[11px] text-zinc-700 hover:bg-stone-50 cursor-pointer"
            >
              巡检超时
            </button>
          </div>
          <div className="space-y-2.5 max-h-72 overflow-y-auto">
            {escalations.map((es) => (
              <div key={es.id} className="p-3.5 rounded-xl border border-stone-200 bg-stone-50/50 space-y-1.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-zinc-900">{es.employee_name || '系统'} · {es.reason_type}</span>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] ${es.status === 'open' ? 'bg-rose-100 text-rose-800' : 'bg-emerald-100 text-emerald-800'}`}>
                    {es.status === 'open' ? '待介入' : '已解决'}
                  </span>
                </div>
                <p className="text-stone-600">{es.message}</p>
                {es.status === 'open' && (
                  <button onClick={() => resolveEscalation(es.id)} className="px-3 py-1 rounded-lg bg-zinc-900 text-white text-[11px] cursor-pointer">
                    标记已处置并恢复
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Row 2: Cost Ledger + Runtime Switch & Workstations */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
              <DollarSign className="w-4 h-4 text-stone-500" /> 成本账与模型回退链
            </h2>
            <button onClick={testModelFallback} className="px-3 py-1 rounded-lg bg-stone-900 text-white text-[11px] cursor-pointer">
              实测主模型故障切备用
            </button>
          </div>
          {costs && (
            <>
              <div className="grid grid-cols-3 gap-2.5 text-xs tabular-nums">
                <div className="p-3 rounded-xl bg-stone-50 border border-stone-200">
                  <div className="text-stone-500 text-[11px]">累计花费</div>
                  <div className="text-base font-semibold text-zinc-900 mt-0.5">${costs.totals.total_cost_usd.toFixed(4)}</div>
                </div>
                <div className="p-3 rounded-xl bg-stone-50 border border-stone-200">
                  <div className="text-stone-500 text-[11px]">总 Token</div>
                  <div className="text-base font-semibold text-zinc-900 mt-0.5">{costs.totals.total_tokens.toLocaleString()}</div>
                </div>
                <div className="p-3 rounded-xl bg-stone-50 border border-stone-200">
                  <div className="text-stone-500 text-[11px]">回退切换次数</div>
                  <div className="text-base font-semibold text-amber-700 mt-0.5">{costs.totals.fallback_switches}</div>
                </div>
              </div>
              <div className="space-y-2 max-h-48 overflow-y-auto">
                {costs.byEmployee.slice(0, 8).map((e) => (
                  <div key={e.code} className="text-xs">
                    <div className="flex justify-between tabular-nums">
                      <span className="text-zinc-800">{e.name}（{e.code}）</span>
                      <span className="text-stone-500">${e.spent_usd.toFixed(4)} / ${e.monthly_budget_usd}</span>
                    </div>
                    <div className="w-full h-1.5 bg-stone-100 rounded-full mt-1 overflow-hidden">
                      <div className={`h-full ${e.over_budget ? 'bg-rose-600' : 'bg-zinc-900'}`} style={{ width: `${Math.min(100, Math.max(2, e.utilization_pct))}%` }} />
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
            <Server className="w-4 h-4 text-stone-500" /> 可替换执行底座与虚拟化工位
          </h2>
          <div className="flex items-center gap-2 text-xs">
            <span className="text-stone-500">当前手脚层：</span>
            {(['openmausbot', 'openma'] as const).map((ad) => (
              <button
                key={ad}
                onClick={() => switchAdapter(ad)}
                className={`px-3 py-1.5 rounded-xl border font-mono cursor-pointer ${
                  company?.runtime_adapter === ad ? 'bg-zinc-900 text-white border-zinc-900' : 'bg-stone-50 text-zinc-700 border-stone-200'
                }`}
              >
                {ad}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-2 text-[11px]">
            {runtimeHealth.map((rh) => (
              <div key={rh.adapter} className="p-2.5 rounded-xl bg-stone-50 border border-stone-200 space-y-0.5">
                <div className="flex items-center justify-between">
                  <span className="font-mono font-semibold text-zinc-900">{rh.adapter}</span>
                  <span className={`px-1.5 py-0.5 rounded text-[10px] ${rh.mode === 'remote' ? 'bg-emerald-100 text-emerald-800' : 'bg-stone-200 text-stone-700'}`}>
                    {rh.mode === 'remote' ? '真实底座' : '内置兼容桩'}
                  </span>
                </div>
                <div className={rh.healthy ? 'text-emerald-700' : 'text-rose-700'}>
                  {rh.healthy ? '健康就绪' : '异常'} · {rh.latencyMs}ms
                </div>
                {rh.details && <div className="text-[10px] text-stone-500 truncate" title={rh.details}>{rh.details}</div>}
              </div>
            ))}
          </div>
          {magpieCatalog && (
            <div className="p-3 rounded-xl bg-amber-50/60 border border-amber-200/80 text-[11px] space-y-1.5">
              <div className="flex items-center justify-between font-semibold text-zinc-900">
                <span>本地 Magpie 网关 · Skills · MCP 接入</span>
                <span className={magpieCatalog.gatewayOnline ? 'text-emerald-700' : 'text-stone-500'}>
                  {magpieCatalog.gatewayOnline ? '● 在线已连通' : '○ 未连接'}
                </span>
              </div>
              <div className="text-stone-600">
                模型：{magpieCatalog.modelsCount} 个（{magpieCatalog.models.slice(0, 5).map((m) => m.id).join('、')}）
              </div>
              <div className="text-stone-600">
                Skills：{magpieCatalog.skillsCount} 个 · MCP Hub：{magpieCatalog.mcpServersCount} 个服务（{magpieCatalog.mcpServers.slice(0, 6).map((s) => s.name).join('、')}）
              </div>
              <div className="flex items-center gap-2 pt-1">
                <button
                  onClick={async () => {
                    try {
                      const res = await apiFetch<{ totalSynced: number; created: number; updated: number; mode: string }>('/api/runtime/sync-bots', ctx, { method: 'POST' });
                      onToast(`已按楼层分组同步 ${res.totalSynced} 个 AI Bot（新建 ${res.created}，更新 ${res.updated}，模式 ${res.mode}）`);
                      await loadAll();
                      onRefreshGlobal();
                    } catch (err) {
                      onToast(err instanceof Error ? err.message : '同步 Bot 失败', true);
                    }
                  }}
                  className="px-2.5 py-1 rounded-lg bg-zinc-900 text-white text-[10px] hover:bg-zinc-800 cursor-pointer"
                >
                  同步 {aiEmployees.length} 个 AI Bot 到 OpenMausBot
                </button>
                <button
                  onClick={async () => {
                    try {
                      const res = await apiFetch<{ checked: number; completed: number }>('/api/runtime/reconcile', ctx, { method: 'POST' });
                      onToast(`已完成异步对账：检查 ${res.checked} 条，回收完成 ${res.completed} 条`);
                      await loadAll();
                      onRefreshGlobal();
                    } catch (err) {
                      onToast(err instanceof Error ? err.message : '对账失败', true);
                    }
                  }}
                  className="px-2.5 py-1 rounded-lg border border-stone-300 bg-white text-zinc-800 text-[10px] hover:bg-stone-50 cursor-pointer"
                >
                  立即对账异步任务
                </button>
              </div>
            </div>
          )}
          {workstations && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-semibold text-stone-600">虚拟化工位实例（单实例全员 + 敏感岗位独立拆实例）</div>
              {workstations.instances.map((ins) => (
                <div key={ins.id} className="px-3 py-2 rounded-xl bg-stone-50 border border-stone-200 text-[11px] flex justify-between">
                  <span className="font-mono text-zinc-900">{ins.instance_ref}</span>
                  <span className="text-stone-500">
                    {ins.isolation_mode === 'dedicated_sensitive' ? `敏感隔离：${ins.dedicated_employee_name || ''}` : '共享主实例'}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Row 3: Resource Locks + Secret Vault + Feishu Entry */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
            <Lock className="w-4 h-4 text-stone-500" /> 文件资源锁（防并发改同一文件）
          </h3>
          <div className="space-y-2 max-h-56 overflow-y-auto">
            {locks.map((l) => (
              <div key={l.id} className="p-2.5 rounded-xl border border-stone-200 text-xs flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-mono text-[11px] truncate text-zinc-900">{l.resource_uri}</div>
                  <div className="text-[11px] text-stone-500">持锁：{l.holder_name} · {l.status}</div>
                </div>
                {l.status === 'active' && (
                  <button
                    onClick={() => apiFetch(`/api/locks/${l.id}/release`, ctx, { method: 'POST' }).then(() => { onToast('已释放资源锁'); loadAll(); })}
                    className="px-2 py-1 rounded-lg border border-stone-200 text-[11px] shrink-0 cursor-pointer"
                  >
                    释放
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>

        <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
            <KeyRound className="w-4 h-4 text-stone-500" /> 密钥统一保管箱
          </h3>
          <div className="space-y-2 max-h-40 overflow-y-auto">
            {secrets.map((s) => (
              <div key={s.id} className="p-2.5 rounded-xl border border-stone-200 text-xs">
                <div className="font-mono font-semibold text-zinc-900">{s.name}</div>
                <div className="text-[11px] text-stone-500">{s.masked_preview}</div>
                <div className="text-[10px] text-stone-500 mt-1">
                  授权数：{s.grants.filter((g) => !g.revoked_at).length} 有效 / {s.grants.filter((g) => g.revoked_at).length} 已吊销
                </div>
              </div>
            ))}
          </div>
          <form onSubmit={handleAddSecret} className="space-y-1.5 pt-2 border-t border-stone-200">
            <input value={secretName} onChange={(e) => setSecretName(e.target.value)} placeholder="密钥名（如 GITHUB_DEPLOY_TOKEN）" className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-stone-200" />
            <div className="flex gap-1.5">
              <input type="password" value={secretVal} onChange={(e) => setSecretVal(e.target.value)} placeholder="明文密钥（加密落库）" className="flex-1 px-2.5 py-1.5 text-xs rounded-lg border border-stone-200" />
              <button type="submit" className="px-3 py-1.5 rounded-lg bg-zinc-900 text-white text-xs cursor-pointer">入库</button>
            </div>
          </form>
        </div>

        <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
            <MessageSquare className="w-4 h-4 text-stone-500" /> 飞书日常入口联调
          </h3>
          <textarea rows={2} value={feishuMsg} onChange={(e) => setFeishuMsg(e.target.value)} className="w-full px-2.5 py-1.5 text-xs rounded-xl border border-stone-200" />
          <button onClick={handleFeishuDispatch} className="w-full py-1.5 rounded-xl bg-zinc-900 text-white text-xs cursor-pointer">
            模拟飞书消息派活
          </button>
          <div className="space-y-1.5 max-h-32 overflow-y-auto text-[11px]">
            {feishuLogs.slice(0, 5).map((f) => (
              <div key={f.id} className="p-2 rounded-lg bg-stone-50 border border-stone-200">
                <span className="font-semibold text-zinc-800">[{f.direction === 'inbound' ? '收' : '推'}] {f.title}</span>
                <div className="text-stone-500 truncate">{f.body}</div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Row 4: Backup/Restore + Crash Recovery + Egress Kill Switch + Append-only Ledger */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-5 bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
            <GlobeLock className="w-4 h-4 text-stone-500" /> 底座保命：备份恢复 · 崩溃回放 · 外呼切断
          </h3>
          <div className="flex flex-wrap gap-2">
            <button onClick={handleBackupExport} className="px-3 py-1.5 rounded-xl bg-zinc-900 text-white text-xs flex items-center gap-1.5 cursor-pointer">
              <HardDriveDownload className="w-3.5 h-3.5" /> 整机一键备份
            </button>
            <button onClick={handleCrashReplay} className="px-3 py-1.5 rounded-xl border border-stone-300 text-xs flex items-center gap-1.5 hover:bg-stone-50 cursor-pointer">
              <RotateCcw className="w-3.5 h-3.5" /> 崩溃幂等回放
            </button>
            <button onClick={toggleStrictEgress} className={`px-3 py-1.5 rounded-xl text-xs border cursor-pointer ${company?.egress_strict_mode ? 'bg-rose-600 text-white border-rose-600' : 'bg-stone-50 text-zinc-800 border-stone-300'}`}>
              {company?.egress_strict_mode ? '内网严格模式：已切断公网' : '开启内网严格模式'}
            </button>
          </div>
          <div className="text-[11px] text-stone-500">
            遥测状态：<strong className="text-emerald-700">{egress?.policy?.telemetry_enabled ? '已开启' : '默认关闭'}</strong> · 已有整机快照：{backups.length} 份 · 外呼审计记录：{egress?.logs.length ?? 0} 条
          </div>
          {backups[0] && (
            <div className="p-2.5 rounded-xl bg-stone-50 border border-stone-200 text-[11px] font-mono text-stone-600 truncate">
              最新快照：{backups[0].checksum_sha256.slice(0, 20)}… ({backups[0].tables_count} 表)
            </div>
          )}
        </div>

        <div className="lg:col-span-7 bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
              <ScrollText className="w-4 h-4 text-stone-500" /> 追加式审计账本（不可修改不可删除）
            </h3>
            <a
              href={`/api/ledger/export?format=csv&companyId=${ctx.companyId}`}
              className="px-2.5 py-1 rounded-lg border border-stone-200 text-[11px] text-zinc-700 hover:bg-stone-50 flex items-center gap-1"
            >
              <Download className="w-3 h-3" /> 导出 CSV
            </a>
          </div>
          <div className="space-y-1.5 max-h-56 overflow-y-auto">
            {ledger.map((ev) => (
              <div key={ev.seq} className="px-3 py-2 rounded-xl bg-stone-50 border border-stone-200/70 text-[11px] flex items-center justify-between gap-2">
                <div className="truncate">
                  <span className="font-mono text-stone-400 mr-2">#{ev.seq}</span>
                  <span className="font-semibold text-zinc-900 mr-2">{ev.event_type}</span>
                  <span className="text-stone-600">{ev.actor_name || '系统'} · {ev.entity_type}</span>
                </div>
                <span className="text-stone-400 shrink-0 tabular-nums">{new Date(ev.created_at).toLocaleTimeString()}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
