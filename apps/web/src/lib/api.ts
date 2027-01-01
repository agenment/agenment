export interface ApiContext {
  companyId: string;
  actorId?: string;
}

export async function apiFetch<T>(
  path: string,
  ctx: ApiContext,
  options?: { method?: string; body?: unknown }
): Promise<T> {
  const headers: Record<string, string> = {};
  if (ctx.companyId) headers['x-company-id'] = ctx.companyId;
  if (ctx.actorId) headers['x-actor-id'] = ctx.actorId;
  if (options?.body !== undefined) headers['content-type'] = 'application/json';

  const res = await fetch(path, {
    method: options?.method ?? 'GET',
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined
  });

  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    throw new Error(data.message || data.error || `请求失败 (${res.status})`);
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
  waiting_approval: { label: '待老板批', color: 'text-amber-700', bg: 'bg-amber-50 border-amber-200', dot: '#f59e0b' },
  stuck_escalated: { label: '卡住喊人', color: 'text-rose-700', bg: 'bg-rose-50 border-rose-200', dot: '#ef4444' },
  idle: { label: '工位待命', color: 'text-stone-600', bg: 'bg-stone-50 border-stone-200', dot: '#94a3b8' },
  unknown_stale: { label: '状态未知', color: 'text-zinc-500', bg: 'bg-zinc-100 border-zinc-300', dot: '#71717a' }
};
