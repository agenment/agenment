import React, { useEffect, useState } from 'react';
import {
  BellRing,
  ChevronDown,
  ChevronRight,
  DollarSign,
  Download,
  GlobeLock,
  HardDriveDownload,
  KeyRound,
  Lock,
  MessageSquare,
  RotateCcw,
  ScrollText,
  Server,
  ShieldCheck,
  Wrench,
  X
} from 'lucide-react';
import {
  apiFetch,
  formatApprovalStatus,
  formatEntityType,
  formatEscalationReason,
  formatLedgerEventLabel,
  formatLockStatus,
  type ApiContext
} from '../lib/api';
import { useEscapeKey } from '../lib/useEscapeKey';
import { RuntimeExecutionPanel } from './RuntimeExecutionPanel';

interface ControlPlaneProps {
  ctx: ApiContext;
  currentRole: 'boss' | 'manager' | 'worker' | 'reviewer';
  isSuperAdmin: boolean;
  company: {
    id: string;
    name: string;
    runtime_adapter: 'openmausbot' | 'openma';
    workstation_provider: 'pve' | 'docker' | 'local-sandbox';
    egress_strict_mode: boolean;
    telemetry_enabled: boolean;
  } | null;
  employees: Array<{ id: string; code: string; name: string; title: string; is_human?: boolean; role_type?: string }>;
  onToast: (msg: string, isError?: boolean) => void;
  onRefreshGlobal: () => void;
}

type ControlSubTab = 'governance' | 'resources' | 'ops';

interface PendingConfirm {
  title: string;
  description: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
}

export const ControlPlaneView: React.FC<ControlPlaneProps> = ({
  ctx,
  currentRole,
  isSuperAdmin,
  company,
  employees,
  onToast,
  onRefreshGlobal
}) => {
  const isBoss = currentRole === 'boss';
  const canManage = currentRole === 'boss' || currentRole === 'manager';

  const [subTab, setSubTab] = useState<ControlSubTab>('governance');
  const [costPeriod, setCostPeriod] = useState<'all' | 'month'>('all');
  const [hideHeartbeats, setHideHeartbeats] = useState(true);
  const [ledgerEventFilter, setLedgerEventFilter] = useState('');
  const [showLabTools, setShowLabTools] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<PendingConfirm | null>(null);

  const [approvals, setApprovals] = useState<Array<{ id: string; action_type: string; policy_name: string; requester_name: string; summary: string; status: string; created_at: string }>>([]);
  const [escalations, setEscalations] = useState<Array<{ id: string; employee_name: string; reason_type: string; severity: string; message: string; status: string }>>([]);
  const [costs, setCosts] = useState<{
    period: 'all' | 'month';
    totals: { total_cost_usd: number; total_tokens: number; total_calls: number; fallback_switches: number };
    byEmployee: Array<{ code: string; name: string; title: string; spent_usd: number; monthly_budget_usd: number; utilization_pct: number; over_budget: boolean }>;
  } | null>(null);
  const [locks, setLocks] = useState<Array<{ id: string; resource_uri: string; holder_name: string; base_version: string; status: string }>>([]);
  const [secrets, setSecrets] = useState<Array<{
    id: string;
    name: string;
    description: string;
    masked_preview: string;
    grants: Array<{ id: string; employee_id: string; employee_name: string; employee_code: string; revoked_at: string | null }>;
  }>>([]);
  const [ledger, setLedger] = useState<Array<{ seq: number; event_type: string; actor_name: string; entity_type: string; created_at: string; payload_json: Record<string, unknown> }>>([]);
  const [workstations, setWorkstations] = useState<{ instances: Array<{ id: string; provider: string; instance_ref: string; isolation_mode: string; dedicated_employee_name: string | null; status: string }>; allocations: Array<{ lease_id: string; employee_name: string; work_order_code: string; cpu_cores: string; memory_mb: number; status: string }> } | null>(null);
  const [runtimeHealth, setRuntimeHealth] = useState<Array<{ adapter: string; healthy: boolean; endpoint: string; mode: string; latencyMs: number; details?: string }>>([]);
  const [magpieCatalog, setMagpieCatalog] = useState<{
    gatewayOnline: boolean;
    modelsCount: number;
    models: Array<{ id: string }>;
    skillsCount: number;
    mcpServersCount: number;
    mcpServers: Array<{ name: string; transport: string }>;
  } | null>(null);
  const [egress, setEgress] = useState<{ policy: { telemetry_enabled: boolean; egress_strict_mode: boolean }; logs: Array<{ target_host: string; purpose: string; allowed: boolean; blocked_reason: string | null; created_at: string }> } | null>(null);
  const [backups, setBackups] = useState<Array<{ id: string; scope?: 'company' | 'full'; snapshot_path: string; checksum_sha256: string; size_bytes: number; tables_count: number; created_at: string }>>([]);
  const [canManageFullBackup, setCanManageFullBackup] = useState(false);
  const [feishuLogs, setFeishuLogs] = useState<Array<{ id: string; direction: string; message_type: string; title: string; body: string; created_at: string }>>([]);

  // Secret create & grant inputs
  const [feishuMsg, setFeishuMsg] = useState('明天前交付算力集群季度巡检报告，验收标准：附实测日志与数据出处');
  const [secretName, setSecretName] = useState('');
  const [secretVal, setSecretVal] = useState('');
  const [grantTargetBySecret, setGrantTargetBySecret] = useState<Record<string, string>>({});

  useEscapeKey(Boolean(confirmState), () => setConfirmState(null));

  const loadLedger = async (excludeHb = hideHeartbeats, eventType = ledgerEventFilter) => {
    const qs = new URLSearchParams({ limit: '50' });
    if (eventType) qs.set('eventType', eventType);
    else if (excludeHb) qs.set('excludeEventType', 'employee.heartbeat');
    const lg = await apiFetch<{ events: typeof ledger }>(`/api/ledger?${qs.toString()}`, ctx);
    setLedger(lg.events);
  };

  const loadCosts = async (period = costPeriod) => {
    const cs = await apiFetch<NonNullable<typeof costs>>(`/api/costs/summary?period=${period}`, ctx);
    setCosts(cs);
  };

  const loadAll = async () => {
    const ledgerQs = new URLSearchParams({ limit: '50' });
    if (ledgerEventFilter) ledgerQs.set('eventType', ledgerEventFilter);
    else if (hideHeartbeats) ledgerQs.set('excludeEventType', 'employee.heartbeat');

    const [ap, es, cs, lk, sc, lg, ws, rh, eg, bk, fs, mg] = await Promise.all([
      apiFetch<{ approvals: typeof approvals }>('/api/approvals', ctx),
      apiFetch<{ escalations: typeof escalations }>('/api/escalations', ctx),
      apiFetch<NonNullable<typeof costs>>(`/api/costs/summary?period=${costPeriod}`, ctx),
      apiFetch<{ locks: typeof locks }>('/api/locks', ctx),
      apiFetch<{ secrets: typeof secrets }>('/api/secrets', ctx),
      apiFetch<{ events: typeof ledger }>(`/api/ledger?${ledgerQs.toString()}`, ctx),
      apiFetch<NonNullable<typeof workstations>>('/api/workstations', ctx),
      apiFetch<{ adapters: typeof runtimeHealth }>('/api/runtime/health', ctx),
      apiFetch<NonNullable<typeof egress>>('/api/egress/logs', ctx),
      apiFetch<{ snapshots: typeof backups; canManageFullBackup?: boolean }>('/api/backup/list', ctx),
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
    setCanManageFullBackup(Boolean(bk.canManageFullBackup));
    setFeishuLogs(fs.logs);
    setMagpieCatalog(mg);
  };

  useEffect(() => {
    loadAll().catch(() => undefined);
  }, [ctx.companyId]);

  useEffect(() => {
    loadCosts(costPeriod).catch(() => undefined);
  }, [costPeriod]);

  useEffect(() => {
    loadLedger(hideHeartbeats, ledgerEventFilter).catch(() => undefined);
  }, [hideHeartbeats, ledgerEventFilter]);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyAction(key);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  };

  const askConfirm = (spec: PendingConfirm) => setConfirmState(spec);

  const decideApproval = (a: (typeof approvals)[number], decision: 'approved' | 'rejected') => {
    askConfirm({
      title: decision === 'approved' ? '确认批准对外动作' : '确认驳回该申请',
      description: `${a.policy_name || a.action_type}：${a.summary}`,
      confirmLabel: decision === 'approved' ? '确认批准放行' : '确认驳回',
      danger: decision === 'rejected',
      onConfirm: async () => {
        await runAction(`appr-${a.id}`, async () => {
          await apiFetch(`/api/approvals/${a.id}/decide`, ctx, {
            method: 'POST',
            body: { decision, note: decision === 'approved' ? '人类总监一键批准' : '人类总监驳回' }
          });
          onToast(decision === 'approved' ? '已批准该对外动作并恢复关联流转' : '已驳回该对外动作');
          await loadAll();
          onRefreshGlobal();
        });
      }
    });
  };

  const resolveEscalation = async (id: string) => {
    await runAction(`esc-${id}`, async () => {
      try {
        await apiFetch(`/api/escalations/${id}/resolve`, ctx, {
          method: 'POST',
          body: { note: '总监已介入处理并恢复施工' }
        });
        onToast('已处置卡住告警，工单与看板状态已同步恢复');
        await loadAll();
        onRefreshGlobal();
      } catch (err) {
        onToast(err instanceof Error ? err.message : '处置失败', true);
      }
    });
  };

  const switchAdapter = (adapter: 'openmausbot' | 'openma') => {
    if (!company || company.runtime_adapter === adapter) return;
    askConfirm({
      title: `切换执行底座至 ${adapter}`,
      description: `当前公司将热切换手脚层为 ${adapter}，公司控制面与账本保持不变。`,
      confirmLabel: '确认切换',
      onConfirm: async () => {
        await runAction(`adapter-${adapter}`, async () => {
          await apiFetch(`/api/companies/${company.id}/settings`, ctx, {
            method: 'PATCH',
            body: { runtimeAdapter: adapter }
          });
          onToast(`已热切换执行底座至 ${adapter}`);
          onRefreshGlobal();
          await loadAll();
        });
      }
    });
  };

  const toggleStrictEgress = () => {
    if (!company) return;
    const next = !company.egress_strict_mode;
    askConfirm({
      title: next ? '开启内网严格模式' : '关闭内网严格模式',
      description: next
        ? '开启后将立即切断所有公网外呼请求，仅放行本机与 .internal 内网地址。'
        : '关闭后允许经外呼审计网关访问受控外部服务。',
      confirmLabel: next ? '确认切断公网' : '确认关闭严格模式',
      danger: next,
      onConfirm: async () => {
        await runAction('egress-mode', async () => {
          await apiFetch(`/api/companies/${company.id}/settings`, ctx, {
            method: 'PATCH',
            body: { egressStrictMode: next }
          });
          onToast(next ? '已开启内网严格模式，所有公网外呼已切断' : '已关闭内网严格模式');
          onRefreshGlobal();
          await loadAll();
        });
      }
    });
  };

  const aiEmployees = employees.filter((e) => !e.is_human);

  const testModelFallback = async () => {
    const aiEmp = aiEmployees.find((e) => e.role_type === 'worker') || aiEmployees[0];
    if (!aiEmp) {
      onToast('当前公司暂无 AI 员工可供测试', true);
      return;
    }
    await runAction('model-fallback', async () => {
      try {
        const res = await apiFetch<{ modelRequested: string; modelActual: string; costUsd: number }>(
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
    });
  };

  const handleBackupExport = async (scope: 'company' | 'full') => {
    await runAction(`backup-${scope}`, async () => {
      try {
        const res = await apiFetch<{ snapshot: { checksum_sha256: string; tables_count: number } }>(
          '/api/backup/export',
          ctx,
          { method: 'POST', body: { scope } }
        );
        onToast(
          `${scope === 'full' ? '整库级快照' : '当前公司快照'}已备份（${res.snapshot.tables_count} 张表 · SHA256 ${res.snapshot.checksum_sha256.slice(0, 12)}…）`
        );
        await loadAll();
      } catch (err) {
        onToast(err instanceof Error ? err.message : '备份失败', true);
      }
    });
  };

  const handleBackupRestore = (snap: (typeof backups)[number]) => {
    const isFull = snap.scope === 'full';
    askConfirm({
      title: isFull ? '确认恢复整库快照' : '确认恢复当前公司快照',
      description: isFull
        ? `即将使用整库快照（SHA-256 ${snap.checksum_sha256.slice(0, 16)}…）覆盖恢复全平台数据，恢复前会做完整哈希校验。`
        : `即将使用本公司快照（SHA-256 ${snap.checksum_sha256.slice(0, 16)}…）恢复当前公司数据，不影响其他虚拟公司。`,
      confirmLabel: '确认校验并恢复',
      danger: true,
      onConfirm: async () => {
        await runAction(`restore-${snap.id}`, async () => {
          await apiFetch('/api/backup/restore', ctx, {
            method: 'POST',
            body: { snapshotId: snap.id, expectedChecksum: snap.checksum_sha256 }
          });
          onToast('快照 SHA-256 校验通过，数据已恢复');
          await loadAll();
          onRefreshGlobal();
        });
      }
    });
  };

  const handleCrashReplay = () => {
    askConfirm({
      title: '执行崩溃幂等回放',
      description: '将扫描本公司全部进行中工单，按原幂等键核对执行句柄并跳过重复派发。',
      confirmLabel: '立即执行回放',
      onConfirm: async () => {
        await runAction('crash-replay', async () => {
          const res = await apiFetch<{ scannedOrders: number }>('/api/recovery/replay', ctx, { method: 'POST' });
          onToast(`崩溃回放完成：扫描 ${res.scannedOrders} 个进行中工单，全部按幂等键无重复恢复`);
          await loadAll();
        });
      }
    });
  };

  const handleFeishuDispatch = async () => {
    await runAction('feishu-sim', async () => {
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
    });
  };

  const handleAddSecret = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!secretName || !secretVal) return;
    await runAction('add-secret', async () => {
      try {
        await apiFetch('/api/secrets', ctx, { method: 'POST', body: { name: secretName, value: secretVal } });
        setSecretName('');
        setSecretVal('');
        onToast('密钥已按 AES-256-GCM 密文入库，不进入员工可见配置');
        await loadAll();
      } catch (err) {
        onToast(err instanceof Error ? err.message : '保存密钥失败', true);
      }
    });
  };

  const handleGrantSecret = async (secretId: string) => {
    const empId = grantTargetBySecret[secretId] || employees[0]?.id;
    if (!empId) return;
    await runAction(`grant-${secretId}`, async () => {
      try {
        await apiFetch(`/api/secrets/${secretId}/grant`, ctx, { method: 'POST', body: { employeeId: empId } });
        onToast('已授予员工密钥使用权限并记入审计账本');
        await loadAll();
      } catch (err) {
        onToast(err instanceof Error ? err.message : '授权失败', true);
      }
    });
  };

  const handleRevokeGrant = (grantId: string, empName: string, secretNameLabel: string) => {
    askConfirm({
      title: '确认吊销密钥授权',
      description: `将立即吊销「${empName}」对密钥 ${secretNameLabel} 的访问授权。`,
      confirmLabel: '确认吊销',
      danger: true,
      onConfirm: async () => {
        await runAction(`revoke-${grantId}`, async () => {
          await apiFetch(`/api/secrets/grants/${grantId}/revoke`, ctx, { method: 'POST' });
          onToast(`已吊销 ${empName} 的密钥授权`);
          await loadAll();
        });
      }
    });
  };

  const pendingApprovalsCount = approvals.filter((a) => a.status === 'pending').length;
  const openEscalationsCount = escalations.filter((e) => e.status === 'open').length;
  const totalAttention = pendingApprovalsCount + openEscalationsCount;

  return (
    <div className="space-y-4">
      {/* Sub-navigation bar splitting 10 modules into 3 crisp operator domains */}
      <div className="bg-white rounded-2xl border border-[#e6e3dc] p-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: 'governance' as const, label: '待办与风控', badge: totalAttention },
            { id: 'resources' as const, label: '成本与底座', badge: 0 },
            { id: 'ops' as const, label: '运维与审计', badge: 0 }
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id)}
              className={`px-3.5 py-2 rounded-xl text-xs font-medium flex items-center gap-2 transition-colors cursor-pointer ${
                subTab === t.id
                  ? 'bg-zinc-900 text-white'
                  : 'text-stone-600 hover:bg-stone-100 hover:text-zinc-900'
              }`}
            >
              <span>{t.label}</span>
              {t.badge > 0 && (
                <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-semibold tabular-nums ${
                  subTab === t.id ? 'bg-rose-500 text-white' : 'bg-rose-100 text-rose-700'
                }`}>
                  {t.badge}
                </span>
              )}
            </button>
          ))}
        </div>

        <div className="text-[11px] text-stone-500 px-2">
          当前权限视角：<strong className="text-zinc-800">{isBoss ? '总监（全权审批）' : canManage ? '主管（运维调度）' : '只读核验'}</strong>
        </div>
      </div>

      {/* SUB-TAB 1: 待办与风控 (Approvals, Escalations, File Resource Locks) */}
      {subTab === 'governance' && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-amber-600" /> 对外动作批准线
                  </h2>
                  <p className="text-xs text-stone-500 mt-0.5">发外部邮件消息、合并代码与花钱动作均暂停在此等待总监拍板。</p>
                </div>
                <span className="text-xs text-stone-500 tabular-nums shrink-0">待批 {pendingApprovalsCount}</span>
              </div>

              {approvals.length === 0 ? (
                <div className="py-10 text-center text-xs text-stone-400 border border-dashed border-stone-200 rounded-xl">
                  暂无对外审批请求，所有受控动作均正常放行或尚未触发。
                </div>
              ) : (
                <div className="space-y-2.5 max-h-80 overflow-y-auto">
                  {approvals.map((a) => (
                    <div key={a.id} className="p-3.5 rounded-xl border border-stone-200 bg-stone-50/50 space-y-2">
                      <div className="flex items-center justify-between text-xs gap-2">
                        <span className="font-semibold text-zinc-900">{a.policy_name || a.action_type}</span>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-medium shrink-0 ${
                          a.status === 'pending'
                            ? 'bg-amber-100 text-amber-900'
                            : a.status === 'approved'
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-rose-100 text-rose-800'
                        }`}>
                          {formatApprovalStatus(a.status)}
                        </span>
                      </div>
                      <div className="text-xs text-stone-700">{a.summary}</div>
                      <div className="flex items-center justify-between text-[11px] text-stone-500">
                        <span>申请人：{a.requester_name || '系统'}</span>
                        {a.status === 'pending' && (
                          <div className="flex gap-1.5">
                            <button
                              type="button"
                              disabled={!isBoss || busyAction === `appr-${a.id}`}
                              title={isBoss ? '一键批准并恢复执行' : '仅总监可审批对外高风险动作'}
                              onClick={() => decideApproval(a, 'approved')}
                              className="px-2.5 py-1 rounded-lg bg-emerald-700 text-white hover:bg-emerald-800 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                            >
                              一键批准
                            </button>
                            <button
                              type="button"
                              disabled={!isBoss || busyAction === `appr-${a.id}`}
                              title={isBoss ? '驳回申请' : '仅总监可驳回申请'}
                              onClick={() => decideApproval(a, 'rejected')}
                              className="px-2.5 py-1 rounded-lg bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                            >
                              驳回
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
                    <BellRing className="w-4 h-4 text-rose-600" /> 卡住喊人告警台
                  </h2>
                  <p className="text-xs text-stone-500 mt-0.5">覆盖提问求助、权限申请、模型报错与超时未动四类阻断告警。</p>
                </div>
                <button
                  type="button"
                  disabled={busyAction === 'scan-timeout'}
                  onClick={() =>
                    runAction('scan-timeout', async () => {
                      await apiFetch('/api/escalations/scan-timeouts', ctx, { method: 'POST' });
                      onToast('已完成超时工单主动巡检');
                      await loadAll();
                      onRefreshGlobal();
                    })
                  }
                  className="px-2.5 py-1 rounded-lg border border-stone-200 text-[11px] text-zinc-700 hover:bg-stone-50 cursor-pointer shrink-0"
                >
                  巡检超时
                </button>
              </div>

              {escalations.length === 0 ? (
                <div className="py-10 text-center text-xs text-stone-400 border border-dashed border-stone-200 rounded-xl">
                  当前无卡住喊人告警，全员运转顺畅。
                </div>
              ) : (
                <div className="space-y-2.5 max-h-80 overflow-y-auto">
                  {escalations.map((es) => (
                    <div key={es.id} className="p-3.5 rounded-xl border border-stone-200 bg-stone-50/50 space-y-1.5 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-zinc-900">
                          {es.employee_name || '系统'} · {formatEscalationReason(es.reason_type)}
                        </span>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] shrink-0 ${
                          es.status === 'open' ? 'bg-rose-100 text-rose-800' : 'bg-emerald-100 text-emerald-800'
                        }`}>
                          {es.status === 'open' ? '待介入' : '已处置'}
                        </span>
                      </div>
                      <p className="text-stone-600">{es.message}</p>
                      {es.status === 'open' && (
                        <button
                          type="button"
                          disabled={busyAction === `esc-${es.id}`}
                          onClick={() => resolveEscalation(es.id)}
                          className="px-3 py-1 rounded-lg bg-zinc-900 text-white text-[11px] hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                        >
                          标记已处置并恢复
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* File Resource Locks */}
          <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
                <Lock className="w-4 h-4 text-stone-500" /> 文件资源锁
              </h3>
              <p className="text-xs text-stone-500 mt-0.5">防止多名员工并发修改同一代码或配置文件，验收交付或停用员工时自动释放。</p>
            </div>
            {locks.length === 0 ? (
              <div className="py-8 text-center text-xs text-stone-400 border border-dashed border-stone-200 rounded-xl">
                当前无文件资源锁记录。
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 max-h-64 overflow-y-auto">
                {locks.map((l) => (
                  <div
                    key={l.id}
                    className={`p-3 rounded-xl border text-xs flex items-center justify-between gap-2 ${
                      l.status === 'active'
                        ? 'border-amber-200 bg-amber-50/40'
                        : 'border-stone-200 bg-stone-50/50 opacity-80'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="font-mono text-[11px] truncate text-zinc-900">{l.resource_uri}</div>
                      <div className="text-[11px] text-stone-500 flex items-center gap-1.5 mt-0.5">
                        <span>持锁：{l.holder_name}</span>
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                          l.status === 'active'
                            ? 'bg-amber-100 text-amber-900'
                            : 'bg-stone-200 text-stone-600'
                        }`}>
                          {formatLockStatus(l.status)}
                        </span>
                      </div>
                    </div>
                    {l.status === 'active' && (
                      <button
                        type="button"
                        disabled={busyAction === `lock-${l.id}`}
                        onClick={() =>
                          askConfirm({
                            title: '确认释放文件资源锁',
                            description: `将释放 ${l.holder_name} 持有的「${l.resource_uri}」文件锁，请确认当前无并发写入。`,
                            confirmLabel: '确认释放',
                            onConfirm: async () => {
                              await runAction(`lock-${l.id}`, async () => {
                                await apiFetch(`/api/locks/${l.id}/release`, ctx, { method: 'POST' });
                                onToast('已释放资源锁');
                                await loadAll();
                              });
                            }
                          })
                        }
                        className="px-2.5 py-1 rounded-lg border border-stone-300 bg-white text-[11px] text-zinc-800 hover:bg-stone-50 shrink-0 cursor-pointer"
                      >
                        释放
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB 2: 成本与底座 (Unified Costs, Runtime Adapters & Workstations, Secret Vault with Grant/Revoke) */}
      {subTab === 'resources' && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {/* Cost Ledger with Period Toggle + Full Employee List + Strict 0% Bar */}
            <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
                    <DollarSign className="w-4 h-4 text-stone-500" /> 成本账与预算监控
                  </h2>
                  <p className="text-xs text-stone-500 mt-0.5">顶部汇总与下方全员明细使用完全一致的统计周期口径。</p>
                </div>
                <div className="inline-flex rounded-xl border border-stone-200 p-0.5 bg-stone-50 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setCostPeriod('all')}
                    className={`px-2.5 py-1 rounded-lg cursor-pointer ${costPeriod === 'all' ? 'bg-zinc-900 text-white font-medium' : 'text-stone-600'}`}
                  >
                    全部累计
                  </button>
                  <button
                    type="button"
                    onClick={() => setCostPeriod('month')}
                    className={`px-2.5 py-1 rounded-lg cursor-pointer ${costPeriod === 'month' ? 'bg-zinc-900 text-white font-medium' : 'text-stone-600'}`}
                  >
                    本月统计
                  </button>
                </div>
              </div>

              {costs && (
                <>
                  <div className="grid grid-cols-3 gap-2.5 text-xs tabular-nums">
                    <div className="p-3 rounded-xl bg-stone-50 border border-stone-200">
                      <div className="text-stone-500 text-[11px]">{costPeriod === 'month' ? '本月花费' : '累计花费'}</div>
                      <div className="text-base font-semibold text-zinc-900 mt-0.5">${costs.totals.total_cost_usd.toFixed(4)}</div>
                    </div>
                    <div className="p-3 rounded-xl bg-stone-50 border border-stone-200">
                      <div className="text-stone-500 text-[11px]">总 Token</div>
                      <div className="text-base font-semibold text-zinc-900 mt-0.5">{costs.totals.total_tokens.toLocaleString()}</div>
                    </div>
                    <div className="p-3 rounded-xl bg-stone-50 border border-stone-200">
                      <div className="text-stone-500 text-[11px]">回退切换次数</div>
                      <div className={`text-base font-semibold mt-0.5 ${costs.totals.fallback_switches > 0 ? 'text-amber-700' : 'text-stone-400'}`}>
                        {costs.totals.fallback_switches}
                      </div>
                    </div>
                  </div>
                  <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                    {costs.byEmployee.map((e) => (
                      <div key={e.code} className="text-xs">
                        <div className="flex justify-between tabular-nums">
                          <span className="text-zinc-800">{e.name} · {e.code}</span>
                          <span className="text-stone-500">${e.spent_usd.toFixed(4)} / ${e.monthly_budget_usd}</span>
                        </div>
                        <div className="w-full h-1.5 bg-stone-100 rounded-full mt-1 overflow-hidden">
                          <div
                            className={`h-full ${e.over_budget ? 'bg-rose-600' : 'bg-zinc-900'}`}
                            style={{ width: `${e.spent_usd > 0 ? Math.min(100, e.utilization_pct) : 0}%` }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>

            {/* Runtime Adapter + Magpie + Workstations */}
            <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
              <div>
                <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
                  <Server className="w-4 h-4 text-stone-500" /> 可替换执行底座与虚拟化工位
                </h2>
                <p className="text-xs text-stone-500 mt-0.5">可在 OpenMausBot 与 OpenMA 间热切换，并为敏感岗位拆分独立实例。</p>
              </div>
              <div className="flex items-center gap-2 text-xs flex-wrap">
                <span className="text-stone-500">当前手脚层：</span>
                {(['openmausbot', 'openma'] as const).map((ad) => (
                  <button
                    key={ad}
                    type="button"
                    disabled={!canManage || Boolean(busyAction)}
                    title={canManage ? `切换为 ${ad}` : '仅总监或主管可切换执行底座'}
                    onClick={() => switchAdapter(ad)}
                    className={`px-3 py-1.5 rounded-xl border font-mono cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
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
                    模型：{magpieCatalog.modelsCount} 个 · Skills：{magpieCatalog.skillsCount} 个 · MCP：{magpieCatalog.mcpServersCount} 个服务
                  </div>
                  <div className="flex items-center gap-2 pt-1 flex-wrap">
                    <button
                      type="button"
                      disabled={!canManage || company?.runtime_adapter !== 'openmausbot' || busyAction === 'sync-bots'}
                      title={
                        !canManage
                          ? '仅总监或主管可同步 Bot'
                          : company?.runtime_adapter !== 'openmausbot'
                            ? '当前公司使用 openma 底座，切换为 openmausbot 后可同步'
                            : '按楼层部门编组同步 AI Bot'
                      }
                      onClick={() =>
                        runAction('sync-bots', async () => {
                          const res = await apiFetch<{ totalSynced: number; created: number; updated: number; mode: string }>('/api/runtime/sync-bots', ctx, { method: 'POST' });
                          onToast(`已同步 ${res.totalSynced} 个 AI Bot（新建 ${res.created}，更新 ${res.updated}）`);
                          await loadAll();
                          onRefreshGlobal();
                        })
                      }
                      className="px-2.5 py-1 rounded-lg bg-zinc-900 text-white text-[10px] hover:bg-zinc-800 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                    >
                      同步 {aiEmployees.length} 个 AI Bot 到 OpenMausBot
                    </button>
                    <button
                      type="button"
                      disabled={busyAction === 'reconcile'}
                      onClick={() =>
                        runAction('reconcile', async () => {
                          const res = await apiFetch<{ checked: number; completed: number }>('/api/runtime/reconcile', ctx, { method: 'POST' });
                          onToast(`已完成异步对账：检查 ${res.checked} 条，回收完成 ${res.completed} 条`);
                          await loadAll();
                          onRefreshGlobal();
                        })
                      }
                      className="px-2.5 py-1 rounded-lg border border-stone-300 bg-white text-zinc-800 text-[10px] hover:bg-stone-50 cursor-pointer"
                    >
                      立即对账异步任务
                    </button>
                  </div>
                </div>
              )}
              {workstations && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-stone-600">虚拟化工位实例</div>
                  {workstations.instances.length === 0 ? (
                    <div className="py-4 text-center text-[11px] text-stone-400 border border-dashed border-stone-200 rounded-xl">
                      首次派单时按需自动分配虚拟化工位实例
                    </div>
                  ) : (
                    workstations.instances.map((ins) => (
                      <div key={ins.id} className="px-3 py-2 rounded-xl bg-stone-50 border border-stone-200 text-[11px] flex justify-between">
                        <span className="font-mono text-zinc-900">{ins.instance_ref}</span>
                        <span className="text-stone-500">
                          {ins.isolation_mode === 'dedicated_sensitive' ? `敏感隔离：${ins.dedicated_employee_name || ''}` : '共享主实例'}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Secret Vault with full Grant / Revoke management */}
          <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
                <KeyRound className="w-4 h-4 text-stone-500" /> 密钥统一保管箱
              </h3>
              <p className="text-xs text-stone-500 mt-0.5">全部密钥按 AES-256-GCM 密文托管，不进入员工可见配置，可按人精细授权与一键吊销。</p>
            </div>

            {secrets.length === 0 ? (
              <div className="py-6 text-center text-xs text-stone-400 border border-dashed border-stone-200 rounded-xl">
                当前公司尚未入库任何托管密钥。
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {secrets.map((s) => {
                  const activeGrants = s.grants.filter((g) => !g.revoked_at);
                  const revokedCount = s.grants.length - activeGrants.length;
                  return (
                    <div key={s.id} className="p-3.5 rounded-xl border border-stone-200 bg-stone-50/40 text-xs space-y-2.5">
                      <div>
                        <div className="font-mono font-semibold text-zinc-900">{s.name}</div>
                        <div className="text-[11px] text-stone-500">{s.masked_preview}</div>
                      </div>

                      <div className="space-y-1">
                        <div className="text-[11px] text-stone-500">
                          有效授权 {activeGrants.length} 人 · 已吊销 {revokedCount} 条
                        </div>
                        {activeGrants.length === 0 ? (
                          <div className="text-[11px] text-stone-400">暂无有效授权员工</div>
                        ) : (
                          <div className="flex flex-wrap gap-1.5">
                            {activeGrants.map((g) => (
                              <span key={g.id} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white border border-stone-200 text-[11px]">
                                <span>{g.employee_name}（{g.employee_code}）</span>
                                {isBoss && (
                                  <button
                                    type="button"
                                    disabled={busyAction === `revoke-${g.id}`}
                                    onClick={() => handleRevokeGrant(g.id, g.employee_name, s.name)}
                                    title="吊销该员工授权"
                                    className="text-rose-600 hover:text-rose-800 cursor-pointer ml-0.5"
                                  >
                                    ×
                                  </button>
                                )}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      {isBoss && employees.length > 0 && (
                        <div className="flex gap-1.5 pt-1 border-t border-stone-200/80">
                          <select
                            value={grantTargetBySecret[s.id] || employees[0]?.id || ''}
                            onChange={(e) => setGrantTargetBySecret((prev) => ({ ...prev, [s.id]: e.target.value }))}
                            className="flex-1 px-2 py-1 text-[11px] rounded-lg border border-stone-200 bg-white"
                          >
                            {employees.map((em) => (
                              <option key={em.id} value={em.id}>{em.name} · {em.code}</option>
                            ))}
                          </select>
                          <button
                            type="button"
                            disabled={busyAction === `grant-${s.id}`}
                            onClick={() => handleGrantSecret(s.id)}
                            className="px-2.5 py-1 rounded-lg bg-zinc-900 text-white text-[11px] hover:bg-zinc-800 cursor-pointer"
                          >
                            授权
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <form onSubmit={handleAddSecret} className="grid grid-cols-1 sm:grid-cols-12 gap-2 pt-2 border-t border-stone-200">
              <input
                value={secretName}
                onChange={(e) => setSecretName(e.target.value)}
                disabled={!isBoss}
                placeholder="密钥名（如 GITHUB_DEPLOY_TOKEN）"
                className="sm:col-span-4 px-2.5 py-1.5 text-xs rounded-lg border border-stone-200 disabled:bg-stone-50"
              />
              <input
                type="password"
                value={secretVal}
                onChange={(e) => setSecretVal(e.target.value)}
                disabled={!isBoss}
                placeholder="明文密钥（加密落库）"
                className="sm:col-span-6 px-2.5 py-1.5 text-xs rounded-lg border border-stone-200 disabled:bg-stone-50"
              />
              <button
                type="submit"
                disabled={!isBoss || busyAction === 'add-secret'}
                title={isBoss ? '密文入库' : '仅总监可入库密钥'}
                className="sm:col-span-2 px-3 py-1.5 rounded-lg bg-zinc-900 text-white text-xs disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                加密入库
              </button>
            </form>
          </div>

          <RuntimeExecutionPanel ctx={ctx} secrets={secrets} employees={employees} onToast={onToast} />
        </div>
      )}

      {/* SUB-TAB 3: 运维与审计 (Scoped Backup/Restore, Recovery, Egress, Filterable Ledger, Collapsed Lab Tools) */}
      {subTab === 'ops' && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Backup & Restore + Crash Recovery + Egress Kill Switch */}
            <div className="lg:col-span-5 bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3.5">
              <div>
                <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
                  <GlobeLock className="w-4 h-4 text-stone-500" /> 备份恢复与安全管控
                </h3>
                <p className="text-xs text-stone-500 mt-0.5">
                  常规备份严格隔离在当前公司范围内；总部超级管理员可导出或恢复整库快照。
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={!canManage || busyAction === 'backup-company'}
                  title={canManage ? '导出当前公司独立快照' : '仅总监或主管可导出备份'}
                  onClick={() => handleBackupExport('company')}
                  className="px-3 py-1.5 rounded-xl bg-zinc-900 text-white text-xs flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <HardDriveDownload className="w-3.5 h-3.5" /> 导出本公司备份
                </button>
                {(isSuperAdmin || canManageFullBackup) && (
                  <button
                    type="button"
                    disabled={busyAction === 'backup-full'}
                    onClick={() => handleBackupExport('full')}
                    className="px-3 py-1.5 rounded-xl border border-zinc-900 text-zinc-900 text-xs flex items-center gap-1.5 hover:bg-stone-50 cursor-pointer"
                  >
                    <HardDriveDownload className="w-3.5 h-3.5" /> 导出整库快照
                  </button>
                )}
                <button
                  type="button"
                  disabled={!canManage || busyAction === 'crash-replay'}
                  title={canManage ? '崩溃幂等回放' : '仅总监或主管可执行回放'}
                  onClick={handleCrashReplay}
                  className="px-3 py-1.5 rounded-xl border border-stone-300 text-xs flex items-center gap-1.5 hover:bg-stone-50 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" /> 崩溃幂等回放
                </button>
                <button
                  type="button"
                  disabled={!canManage || busyAction === 'egress-mode'}
                  title={canManage ? '切换内网严格外呼模式' : '仅总监或主管可修改外呼模式'}
                  onClick={toggleStrictEgress}
                  className={`px-3 py-1.5 rounded-xl text-xs border disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer ${
                    company?.egress_strict_mode ? 'bg-rose-600 text-white border-rose-600' : 'bg-stone-50 text-zinc-800 border-stone-300'
                  }`}
                >
                  {company?.egress_strict_mode ? '内网严格模式：已切断公网' : '开启内网严格模式'}
                </button>
              </div>
              <div className="text-[11px] text-stone-500">
                遥测状态：<strong className="text-emerald-700">{egress?.policy?.telemetry_enabled ? '已开启' : '默认关闭'}</strong> · 可见快照：{backups.length} 份 · 外呼记录：{egress?.logs.length ?? 0} 条
              </div>

              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                {backups.length === 0 ? (
                  <div className="py-5 text-center text-[11px] text-stone-400 border border-dashed border-stone-200 rounded-xl">
                    暂无本公司备份快照，点击上方按钮可立即生成。
                  </div>
                ) : (
                  backups.slice(0, 6).map((b) => (
                    <div key={b.id} className="p-2.5 rounded-xl bg-stone-50 border border-stone-200 text-[11px] flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${b.scope === 'full' ? 'bg-amber-100 text-amber-900' : 'bg-sky-100 text-sky-900'}`}>
                            {b.scope === 'full' ? '整库' : '本公司'}
                          </span>
                          <span className="font-mono text-stone-700 truncate">{b.checksum_sha256.slice(0, 14)}…</span>
                        </div>
                        <div className="text-[10px] text-stone-500 mt-0.5">
                          {new Date(b.created_at).toLocaleString()} · {b.tables_count} 张表
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={!isBoss || (b.scope === 'full' && !isSuperAdmin) || busyAction === `restore-${b.id}`}
                        title={!isBoss ? '仅总监可恢复备份快照' : '校验 SHA-256 并恢复该快照'}
                        onClick={() => handleBackupRestore(b)}
                        className="px-2.5 py-1 rounded-lg border border-stone-300 bg-white text-zinc-800 hover:bg-stone-100 disabled:opacity-40 disabled:cursor-not-allowed shrink-0 cursor-pointer"
                      >
                        恢复
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* Append-only Audit Ledger with Heartbeat Toggle & Event Type Filter */}
            <div className="lg:col-span-7 bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
                    <ScrollText className="w-4 h-4 text-stone-500" /> 追加式审计账本
                  </h3>
                  <p className="text-xs text-stone-500 mt-0.5">数据库触发器保护不可修改、不可删除；默认折叠高频心跳便于聚焦业务变更。</p>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <select
                    aria-label="按事件类型筛选账本"
                    value={ledgerEventFilter}
                    onChange={(e) => setLedgerEventFilter(e.target.value)}
                    className="px-2 py-1 rounded-lg border border-stone-200 bg-white text-[11px] text-zinc-700"
                  >
                    <option value="">全部关键事件</option>
                    <option value="work_order.dispatched">派发执行工单</option>
                    <option value="work_order.delivered">验收通过交付</option>
                    <option value="work_order.rejected_handbook_captured">打回沉淀手册</option>
                    <option value="approval.requested">触发对外审批</option>
                    <option value="approval.approved">总监批准放行</option>
                    <option value="escalation.raised">员工卡住喊人</option>
                    <option value="employee.heartbeat">员工心跳上报</option>
                  </select>
                  {!ledgerEventFilter && (
                    <label className="inline-flex items-center gap-1 text-[11px] text-stone-600 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={hideHeartbeats}
                        onChange={(e) => setHideHeartbeats(e.target.checked)}
                      />
                      隐藏高频心跳
                    </label>
                  )}
                  <a
                    href={`/api/ledger/export?format=csv&companyId=${ctx.companyId}`}
                    className="px-2.5 py-1 rounded-lg border border-stone-200 text-[11px] text-zinc-700 hover:bg-stone-50 flex items-center gap-1"
                  >
                    <Download className="w-3 h-3" /> 导出 CSV
                  </a>
                </div>
              </div>

              {ledger.length === 0 ? (
                <div className="py-10 text-center text-xs text-stone-400 border border-dashed border-stone-200 rounded-xl">
                  当前筛选条件下暂无审计账本记录。
                </div>
              ) : (
                <div className="space-y-1.5 max-h-72 overflow-y-auto">
                  {ledger.map((ev) => (
                    <div key={ev.seq} className="px-3 py-2 rounded-xl bg-stone-50 border border-stone-200/70 text-[11px] flex items-center justify-between gap-2">
                      <div className="truncate">
                        <span className="font-mono text-stone-400 mr-2">#{ev.seq}</span>
                        <span className="font-semibold text-zinc-900 mr-2">{formatLedgerEventLabel(ev.event_type)}</span>
                        <span className="text-stone-600">{ev.actor_name || '系统'} · {formatEntityType(ev.entity_type)}</span>
                      </div>
                      <span className="text-stone-400 shrink-0 tabular-nums">{new Date(ev.created_at).toLocaleTimeString()}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Isolated Collapsible Debug / Drill Toolbox (prevents accidental clicks during daily operations!) */}
          <div className="bg-white rounded-2xl border border-[#e6e3dc] overflow-hidden">
            <button
              type="button"
              onClick={() => setShowLabTools((v) => !v)}
              className="w-full px-5 py-3.5 flex items-center justify-between text-left hover:bg-stone-50 cursor-pointer"
            >
              <div className="flex items-center gap-2">
                <Wrench className="w-4 h-4 text-stone-500" />
                <span className="text-xs font-semibold text-zinc-900">联调与故障演练工具箱</span>
                <span className="text-[11px] text-stone-500">主模型故障切备用实测、模拟飞书消息入单（与日常生产操作隔离）</span>
              </div>
              {showLabTools ? <ChevronDown className="w-4 h-4 text-stone-500" /> : <ChevronRight className="w-4 h-4 text-stone-500" />}
            </button>
            {showLabTools && (
              <div className="px-5 pb-5 pt-2 border-t border-stone-100 grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="p-4 rounded-xl bg-stone-50 border border-stone-200 space-y-2.5">
                  <div className="text-xs font-semibold text-zinc-900">模型回退链故障演练</div>
                  <p className="text-[11px] text-stone-600">
                    向 AI 员工触发一次模拟主模型故障调用，验证自动切入备用模型并记入成本账与审计账本。
                  </p>
                  <button
                    type="button"
                    disabled={busyAction === 'model-fallback' || aiEmployees.length === 0}
                    onClick={testModelFallback}
                    className="px-3 py-1.5 rounded-xl bg-zinc-900 text-white text-xs hover:bg-zinc-800 disabled:opacity-40 cursor-pointer"
                  >
                    {busyAction === 'model-fallback' ? '演练中…' : '实测主模型故障切备用'}
                  </button>
                </div>

                <div className="p-4 rounded-xl bg-stone-50 border border-stone-200 space-y-2.5">
                  <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                    <MessageSquare className="w-3.5 h-3.5 text-stone-500" /> 飞书消息入口联调
                  </div>
                  <textarea rows={2} value={feishuMsg} onChange={(e) => setFeishuMsg(e.target.value)} className="w-full px-2.5 py-1.5 text-xs rounded-xl border border-stone-200 bg-white" />
                  <button
                    type="button"
                    disabled={busyAction === 'feishu-sim'}
                    onClick={handleFeishuDispatch}
                    className="px-3 py-1.5 rounded-xl bg-zinc-900 text-white text-xs hover:bg-zinc-800 disabled:opacity-40 cursor-pointer"
                  >
                    {busyAction === 'feishu-sim' ? '发送中…' : '模拟飞书消息派活'}
                  </button>
                  {feishuLogs.length > 0 && (
                    <div className="space-y-1 max-h-24 overflow-y-auto text-[11px]">
                      {feishuLogs.slice(0, 4).map((f) => (
                        <div key={f.id} className="p-1.5 rounded-lg bg-white border border-stone-200 truncate">
                          <span className="font-semibold text-zinc-800">[{f.direction === 'inbound' ? '收' : '推'}] {f.title}：</span>
                          <span className="text-stone-500">{f.body}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Confirmation Modal for High-Impact & Approval Actions */}
      {confirmState && (
        <div
          className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setConfirmState(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl border border-stone-200 shadow-2xl w-full max-w-md p-6 space-y-3.5 animate-modal-in"
          >
            <div className="flex items-start justify-between gap-2">
              <h3 className="text-sm font-semibold text-zinc-900">{confirmState.title}</h3>
              <button type="button" onClick={() => setConfirmState(null)} aria-label="关闭弹窗" className="p-1 text-stone-400 hover:text-zinc-900 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-stone-600 leading-relaxed">{confirmState.description}</p>
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => setConfirmState(null)}
                className="flex-1 py-2 rounded-xl border border-stone-200 text-xs cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                disabled={Boolean(busyAction)}
                onClick={async () => {
                  const fn = confirmState.onConfirm;
                  setConfirmState(null);
                  try {
                    await fn();
                  } catch (err) {
                    onToast(err instanceof Error ? err.message : '操作失败', true);
                  }
                }}
                className={`flex-1 py-2 rounded-xl text-white text-xs font-medium cursor-pointer disabled:opacity-50 ${
                  confirmState.danger ? 'bg-rose-600 hover:bg-rose-700' : 'bg-zinc-900 hover:bg-zinc-800'
                }`}
              >
                {confirmState.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
