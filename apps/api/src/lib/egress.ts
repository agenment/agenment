import type pg from 'pg';
import { pool } from '../db/pool.js';

export interface EgressCallOptions {
  companyId?: string;
  url: string;
  method?: string;
  purpose: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface EgressResult {
  allowed: boolean;
  blockedReason?: string;
  statusCode?: number;
  bodyText?: string;
}

export async function auditedFetch(options: EgressCallOptions): Promise<EgressResult> {
  const parsed = new URL(options.url);
  const host = parsed.hostname.toLowerCase();
  const method = (options.method || 'GET').toUpperCase();

  let strictMode = process.env.EGRESS_STRICT_MODE === 'true';
  let blockedHosts: string[] = [];

  if (options.companyId) {
    const res = await pool.query(
      `SELECT egress_strict_mode, blocked_egress_hosts FROM companies WHERE id = $1`,
      [options.companyId]
    );
    if (res.rowCount && res.rows[0]) {
      strictMode = strictMode || Boolean(res.rows[0].egress_strict_mode);
      blockedHosts = Array.isArray(res.rows[0].blocked_egress_hosts) ? res.rows[0].blocked_egress_hosts : [];
    }
  }

  const isLocal =
    host === '127.0.0.1' ||
    host === 'localhost' ||
    host === 'host.docker.internal' ||
    host.endsWith('.internal');
  const isMetadataHost =
    host === '169.254.169.254' ||
    host.startsWith('169.254.') ||
    host === '100.100.100.200' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog';
  let blockedReason: string | undefined;

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    blockedReason = `禁止使用非 HTTP(S) 协议外呼：${parsed.protocol}`;
  } else if (isMetadataHost) {
    blockedReason = `禁止访问云主机元数据地址 ${host}`;
  } else if (blockedHosts.some((h) => host === h || host.endsWith(`.${h}`))) {
    blockedReason = `域名 ${host} 已被外呼黑名单切断`;
  } else if (strictMode && !isLocal) {
    blockedReason = `公司已开启内网严格模式，禁止外呼公网域名 ${host}`;
  }

  if (blockedReason) {
    await logEgress(pool, {
      companyId: options.companyId,
      targetHost: host,
      method,
      path: parsed.pathname,
      purpose: options.purpose,
      allowed: false,
      blockedReason
    });
    return { allowed: false, blockedReason };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000);
  try {
    const res = await fetch(options.url, {
      method,
      headers: options.headers,
      body: options.body,
      signal: controller.signal
    });
    const bodyText = await res.text();
    await logEgress(pool, {
      companyId: options.companyId,
      targetHost: host,
      method,
      path: parsed.pathname,
      purpose: options.purpose,
      allowed: true,
      statusCode: res.status
    });
    return { allowed: true, statusCode: res.status, bodyText };
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'network_error';
    await logEgress(pool, {
      companyId: options.companyId,
      targetHost: host,
      method,
      path: parsed.pathname,
      purpose: options.purpose,
      allowed: true,
      statusCode: 0,
      blockedReason: reason
    });
    return { allowed: true, statusCode: 0, blockedReason: reason };
  } finally {
    clearTimeout(timer);
  }
}

async function logEgress(
  db: pg.Pool | pg.PoolClient,
  entry: {
    companyId?: string;
    targetHost: string;
    method: string;
    path: string;
    purpose: string;
    allowed: boolean;
    statusCode?: number;
    blockedReason?: string;
  }
): Promise<void> {
  await db.query(
    `INSERT INTO egress_audit_logs (company_id, target_host, method, path, purpose, allowed, status_code, blocked_reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      entry.companyId ?? null,
      entry.targetHost,
      entry.method,
      entry.path,
      entry.purpose,
      entry.allowed,
      entry.statusCode ?? null,
      entry.blockedReason ?? null
    ]
  );
}
