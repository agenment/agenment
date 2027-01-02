export {
  formatApprovalStatus,
  formatDurationSec,
  formatEntityType,
  formatEscalationReason,
  formatLatencyMs,
  formatLedgerEventLabel,
  formatLockStatus,
  formatQualityGateStatus,
  formatRoleLabel,
  formatWorkflowNodeStatus,
  formatWorkflowRunStatus,
  formatWorkflowTrigger,
  formatWorkOrderStatus,
  ROLE_LABELS,
  WORK_ORDER_STATUS_LABELS
} from '@agenment/shared';

export interface ApiContext {
  companyId: string;
  actorId?: string;
}

const SESSION_STORAGE_KEY = 'agenment_session_token';
const API_BASE_STORAGE_KEY = 'agenment_api_base_url';

export function getStoredSessionToken(): string {
  if (typeof window === 'undefined') return '';
  return window.localStorage.getItem(SESSION_STORAGE_KEY) || '';
}

export function setStoredSessionToken(token: string | null): void {
  if (typeof window === 'undefined') return;
  if (token) window.localStorage.setItem(SESSION_STORAGE_KEY, token);
  else window.localStorage.removeItem(SESSION_STORAGE_KEY);
}

export function getApiBaseUrl(): string {
  if (typeof window === 'undefined') return '';
  return (window.localStorage.getItem(API_BASE_STORAGE_KEY) || '').replace(/\/$/, '');
}

export function buildWsUrl(pathWithQuery: string): string {
  const base = getApiBaseUrl();
  const token = getStoredSessionToken();
  const sep = pathWithQuery.includes('?') ? '&' : '?';
  const withToken = token ? `${pathWithQuery}${sep}token=${encodeURIComponent(token)}` : pathWithQuery;
  if (base) {
    return `${base.replace(/^http/i, 'ws')}${withToken}`;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${withToken}`;
}

export async function apiFetch<T>(
  path: string,
  ctx: ApiContext,
  options?: { method?: string; body?: unknown }
): Promise<T> {
  const headers: Record<string, string> = {};
  if (ctx.companyId) headers['x-company-id'] = ctx.companyId;
  if (ctx.actorId) headers['x-actor-id'] = ctx.actorId;
  const sessionToken = getStoredSessionToken();
  if (sessionToken) headers.authorization = `Bearer ${sessionToken}`;
  if (options?.body !== undefined) headers['content-type'] = 'application/json';

  const url = `${getApiBaseUrl()}${path}`;
  const res = await fetch(url, {
    method: options?.method ?? 'GET',
    headers,
    credentials: 'include',
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined
  });

  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = {};
  }

  if (!res.ok) {
    const issues = Array.isArray(data.issues)
      ? (data.issues as Array<{ path?: Array<string | number>; message?: string }>)
          .slice(0, 3)
          .map((it) => {
            const p = Array.isArray(it.path) && it.path.length > 0 ? `${it.path.join('.')}: ` : '';
            return `${p}${it.message || '格式无效'}`;
          })
          .filter(Boolean)
      : [];

    const baseMsg =
      (typeof data.message === 'string' && data.message) ||
      (typeof data.error === 'string' && data.error) ||
      `请求失败 (${res.status})`;

    const finalMsg =
      issues.length > 0 && !baseMsg.includes('：') && !baseMsg.includes('（')
        ? `${baseMsg}：${issues.join('；')}`
        : baseMsg;

    throw new Error(finalMsg);
  }
  return data as T;
}

export function formatMinutes(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export const DAY_LABELS: Record<number, string> = {
  0: '每天',
  1: '周一',
  2: '周二',
  3: '周三',
  4: '周四',
  5: '周五',
  6: '周六',
  7: '周日'
};

export const DESK_STATE_META: Record<
  string,
  { label: string; color: string; bg: string; dot: string }
> = {
  working: { label: '施工中', color: 'text-emerald-700', bg: 'bg-emerald-50 border-emerald-200', dot: '#10b981' },
  in_review: { label: '检查中', color: 'text-violet-700', bg: 'bg-violet-50 border-violet-200', dot: '#7c3aed' },
  waiting_approval: { label: '待审批', color: 'text-amber-700', bg: 'bg-amber-50 border-amber-200', dot: '#f59e0b' },
  stuck_escalated: { label: '卡住喊人', color: 'text-rose-700', bg: 'bg-rose-50 border-rose-200', dot: '#ef4444' },
  idle: { label: '工位待命', color: 'text-stone-600', bg: 'bg-stone-50 border-stone-200', dot: '#94a3b8' },
  unknown_stale: { label: '状态未知', color: 'text-zinc-500', bg: 'bg-zinc-100 border-zinc-300', dot: '#71717a' }
};
