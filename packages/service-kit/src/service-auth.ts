import type { FastifyRequest, FastifyReply } from 'fastify';
import type pg from 'pg';
import { verifyGatewayAssertion } from './internal-auth.js';
import { hashToken } from './password.js';
import { enqueueOutboxEvent } from './outbox.js';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_COOKIE_NAME = 'agenment_session';

export interface ServiceActorContext {
  companyId: string;
  userId: string | null;
  employeeId: string | null;
  employeeCode: string;
  employeeName: string;
  departmentId: string | null;
  roleType: 'boss' | 'manager' | 'worker' | 'reviewer';
  orgRole: string;
  isPlatformAdmin: boolean;
  authenticated: boolean;
}

export function assertUuid(value: string, label = 'ID'): string {
  const v = (value || '').trim();
  if (!UUID_RE.test(v)) {
    throw Object.assign(new Error(`${label} 格式无效`), { statusCode: 400, code: 'invalid_uuid' });
  }
  return v;
}

export function getServiceAuthMode(): 'demo' | 'production' {
  const raw = (process.env.AGENMENT_AUTH_MODE || 'demo').trim().toLowerCase();
  return raw === 'production' || raw === 'strict' ? 'production' : 'demo';
}

export function hasServiceFullVisibility(actor: ServiceActorContext): boolean {
  return (
    actor.isPlatformAdmin ||
    actor.roleType === 'boss' ||
    ['owner', 'admin', 'auditor'].includes(actor.orgRole)
  );
}

export function requireServiceRoles(
  actor: ServiceActorContext,
  allowed: Array<'boss' | 'manager' | 'worker' | 'reviewer'>,
  reply: FastifyReply
): boolean {
  if (actor.isPlatformAdmin || allowed.includes(actor.roleType)) return true;
  reply.code(403).send({
    error: 'forbidden_role',
    message: `当前岗位（${actor.roleType}）无权执行此操作`
  });
  return false;
}

function extractRawToken(req: FastifyRequest): string | null {
  const auth = String(req.headers.authorization || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) {
    const t = auth.slice(7).trim();
    if (t) return t;
  }
  const q = String(((req.query as Record<string, string | undefined>)?.token) || '').trim();
  if (q) return q;
  const cookieHeader = String(req.headers.cookie || '');
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === SESSION_COOKIE_NAME) {
      const v = decodeURIComponent(part.slice(idx + 1).trim());
      if (v) return v;
    }
  }
  return null;
}

function orgRoleToRoleType(orgRole: string): 'boss' | 'manager' | 'worker' | 'reviewer' {
  if (orgRole === 'owner' || orgRole === 'admin') return 'boss';
  if (orgRole === 'dept_manager' || orgRole === 'project_lead') return 'manager';
  if (orgRole === 'auditor') return 'reviewer';
  return 'worker';
}

/**
 * Shared microservice context resolver:
 * 1. Verifies gateway-signed HMAC assertion (when called through agenment-gateway)
 * 2. Falls back to direct agm_ session cookie/bearer verification
 * 3. Supports AGENMENT_API_TOKEN service tokens in production mode
 * 4. Supports demo perspective switching only in demo mode
 */
export async function resolveServiceActor(
  pool: pg.Pool,
  req: FastifyRequest
): Promise<ServiceActorContext> {
  const asserted = verifyGatewayAssertion(req.headers);
  const queryCompanyId = String(((req.query as Record<string, string | undefined>)?.companyId) || '').trim();
  const headerCompanyId = String((req.headers['x-company-id'] as string | undefined) || '').trim();
  const requestedCompany = headerCompanyId || queryCompanyId || asserted?.companyId || '';

  let companyId = '';
  if (requestedCompany) {
    assertUuid(requestedCompany, '公司 ID');
    const cRes = await pool.query(`SELECT id FROM companies WHERE id = $1 LIMIT 1`, [requestedCompany]);
    if (!cRes.rowCount) {
      throw Object.assign(new Error('所选公司不存在'), { statusCode: 404, code: 'company_not_found' });
    }
    companyId = requestedCompany;
  } else {
    const first = await pool.query(
      `SELECT c.id FROM companies c
       ORDER BY (SELECT count(*) FROM employees e WHERE e.company_id = c.id AND e.active = TRUE) DESC, c.created_at ASC
       LIMIT 1`
    );
    if (!first.rowCount) {
      throw Object.assign(new Error('尚未初始化公司'), { statusCode: 404, code: 'company_not_found' });
    }
    companyId = first.rows[0].id;
  }

  // 1. Gateway-signed user session assertion
  if (asserted && asserted.authSource === 'session') {
    const empRow = asserted.employeeId
      ? (
          await pool.query(
            `SELECT id, code, name, department_id, role_type FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE LIMIT 1`,
            [asserted.employeeId, companyId]
          )
        ).rows[0]
      : null;
    return {
      companyId,
      userId: asserted.userId || null,
      employeeId: empRow?.id || asserted.employeeId || null,
      employeeCode: empRow?.code || asserted.employeeCode || 'USER',
      employeeName: empRow?.name || asserted.displayName || '团队成员',
      departmentId: empRow?.department_id || null,
      roleType: (empRow?.role_type || asserted.roleType || 'worker') as ServiceActorContext['roleType'],
      orgRole: asserted.orgRole || 'member',
      isPlatformAdmin: Boolean(asserted.isPlatformAdmin),
      authenticated: true
    };
  }

  // 2. Direct agm_ session token
  const rawToken = extractRawToken(req);
  if (rawToken && rawToken.startsWith('agm_')) {
    const sRes = await pool.query(
      `SELECT s.user_id, u.display_name, u.is_platform_admin, m.employee_id, m.org_role
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN company_memberships m ON m.user_id = s.user_id AND m.company_id = $2 AND m.status = 'active'
       WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > NOW() AND u.status = 'active'
       LIMIT 1`,
      [hashToken(rawToken), companyId]
    );
    if (!sRes.rowCount) {
      throw Object.assign(new Error('登录会话无效或已过期'), { statusCode: 401, code: 'unauthorized' });
    }
    const row = sRes.rows[0];
    if (!row.org_role && !row.is_platform_admin) {
      throw Object.assign(new Error('当前账号不属于该公司，拒绝访问'), {
        statusCode: 403,
        code: 'company_membership_required'
      });
    }
    const empRow = row.employee_id
      ? (
          await pool.query(
            `SELECT id, code, name, department_id, role_type FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE LIMIT 1`,
            [row.employee_id, companyId]
          )
        ).rows[0]
      : null;
    return {
      companyId,
      userId: row.user_id,
      employeeId: empRow?.id || null,
      employeeCode: empRow?.code || 'USER',
      employeeName: empRow?.name || row.display_name || '团队成员',
      departmentId: empRow?.department_id || null,
      roleType: (empRow?.role_type || orgRoleToRoleType(row.org_role || 'owner')) as ServiceActorContext['roleType'],
      orgRole: row.org_role || 'owner',
      isPlatformAdmin: Boolean(row.isPlatformAdmin ?? row.is_platform_admin),
      authenticated: true
    };
  }

  // 3. Production mode static service token
  if (getServiceAuthMode() === 'production') {
    if (asserted && asserted.authSource === 'service_token') {
      const emp = asserted.employeeCode
        ? (
            await pool.query(
              `SELECT id, code, name, department_id, role_type FROM employees WHERE company_id = $1 AND code = $2 AND active = TRUE LIMIT 1`,
              [companyId, asserted.employeeCode]
            )
          ).rows[0]
        : (
            await pool.query(
              `SELECT id, code, name, department_id, role_type FROM employees WHERE company_id = $1 AND role_type = 'boss' AND active = TRUE LIMIT 1`,
              [companyId]
            )
          ).rows[0];
      return {
        companyId,
        userId: null,
        employeeId: emp?.id || null,
        employeeCode: emp?.code || 'SVC',
        employeeName: emp?.name || '服务令牌',
        departmentId: emp?.department_id || null,
        roleType: (emp?.role_type || 'boss') as ServiceActorContext['roleType'],
        orgRole: emp?.role_type === 'boss' ? 'owner' : 'member',
        isPlatformAdmin: !asserted.employeeCode,
        authenticated: true
      };
    }
    const expected = process.env.AGENMENT_API_TOKEN?.trim();
    const [tok, boundCode] = (rawToken || '').split(':');
    if (!expected || !tok || tok !== expected) {
      throw Object.assign(new Error('生产模式下必须携带有效的访问令牌'), {
        statusCode: 401,
        code: 'unauthorized'
      });
    }
    const emp = boundCode
      ? (
          await pool.query(
            `SELECT id, code, name, department_id, role_type FROM employees WHERE company_id = $1 AND code = $2 AND active = TRUE LIMIT 1`,
            [companyId, boundCode]
          )
        ).rows[0]
      : (
          await pool.query(
            `SELECT id, code, name, department_id, role_type FROM employees WHERE company_id = $1 AND role_type = 'boss' AND active = TRUE LIMIT 1`,
            [companyId]
          )
        ).rows[0];
    return {
      companyId,
      userId: null,
      employeeId: emp?.id || null,
      employeeCode: emp?.code || 'SVC',
      employeeName: emp?.name || '服务令牌',
      departmentId: emp?.department_id || null,
      roleType: (emp?.role_type || 'boss') as ServiceActorContext['roleType'],
      orgRole: emp?.role_type === 'boss' ? 'owner' : 'member',
      isPlatformAdmin: !boundCode,
      authenticated: true
    };
  }

  // 4. Demo perspective fallback (x-actor-id or default company boss)
  const actorHeader = String((req.headers['x-actor-id'] as string | undefined) || '').trim();
  let empRow: Record<string, unknown> | undefined;
  if (actorHeader && UUID_RE.test(actorHeader)) {
    const r = await pool.query(
      `SELECT id, code, name, department_id, role_type FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE LIMIT 1`,
      [actorHeader, companyId]
    );
    empRow = r.rows[0];
  }
  if (!empRow) {
    const r = await pool.query(
      `SELECT id, code, name, department_id, role_type FROM employees
       WHERE company_id = $1 AND active = TRUE
       ORDER BY CASE role_type WHEN 'boss' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END, code ASC
       LIMIT 1`,
      [companyId]
    );
    empRow = r.rows[0];
  }
  const roleType = ((empRow?.role_type as string) || 'boss') as ServiceActorContext['roleType'];
  return {
    companyId,
    userId: null,
    employeeId: (empRow?.id as string) || null,
    employeeCode: (empRow?.code as string) || 'BOSS',
    employeeName: (empRow?.name as string) || '总经理',
    departmentId: (empRow?.department_id as string) || null,
    roleType,
    orgRole: roleType === 'boss' ? 'owner' : roleType === 'manager' ? 'dept_manager' : roleType === 'reviewer' ? 'auditor' : 'member',
    isPlatformAdmin: roleType === 'boss',
    authenticated: false
  };
}

export async function appendServiceLedgerEvent(
  db: pg.Pool | pg.PoolClient,
  input: {
    companyId: string;
    eventType: string;
    actorId?: string | null;
    entityType: string;
    entityId: string;
    payload?: Record<string, unknown>;
    idempotencyKey?: string | null;
  }
): Promise<{ seq: number; id: string }> {
  const res = await db.query(
    `INSERT INTO event_ledger (company_id, event_type, actor_id, entity_type, entity_id, payload_json, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)
     RETURNING seq::int, id`,
    [
      input.companyId,
      input.eventType,
      input.actorId ?? null,
      input.entityType,
      input.entityId,
      JSON.stringify(input.payload ?? {}),
      input.idempotencyKey ?? null
    ]
  );
  const row = res.rows[0] as { seq: number; id: string };
  await enqueueOutboxEvent(db, {
    companyId: input.companyId,
    topic: `agenment.${input.companyId}.${input.entityType}`,
    eventType: input.eventType,
    payload: {
      seq: row.seq,
      id: row.id,
      actorId: input.actorId ?? null,
      entityType: input.entityType,
      entityId: input.entityId,
      ...(input.payload ?? {})
    }
  }).catch(() => undefined);
  return row;
}

export async function createServiceInboxItem(
  db: pg.Pool | pg.PoolClient,
  input: {
    companyId: string;
    recipientEmployeeId: string;
    category: 'approval' | 'review' | 'assigned' | 'escalation' | 'mention' | 'delegated';
    entityType: string;
    entityId: string;
    title: string;
    summary?: string;
    priority?: 'low' | 'normal' | 'high' | 'urgent';
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  await db
    .query(
      `INSERT INTO inbox_items (company_id, recipient_employee_id, category, entity_type, entity_id, title, summary, priority, metadata_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
      [
        input.companyId,
        input.recipientEmployeeId,
        input.category,
        input.entityType,
        input.entityId,
        input.title,
        input.summary ?? '',
        input.priority ?? 'normal',
        JSON.stringify(input.metadata ?? {})
      ]
    )
    .catch(() => undefined);
}
