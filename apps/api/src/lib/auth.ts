import type { FastifyRequest, FastifyReply } from 'fastify';
import { extractSessionToken, lookupSessionByToken } from '@agenment/identity-auth';
import { verifyGatewayAssertion } from '@agenment/service-kit';
import { formatRoleLabel, type RoleType } from '@agenment/shared';
import { pool } from '../db/pool.js';

export type AuthMode = 'demo' | 'production';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

export function getAuthMode(): AuthMode {
  const raw = (process.env.AGENMENT_AUTH_MODE || 'demo').trim().toLowerCase();
  return raw === 'production' || raw === 'strict' ? 'production' : 'demo';
}

export function getSuperAdminCompanySlug(): string {
  return (process.env.AGENMENT_SUPERADMIN_COMPANY_SLUG || 'demo-hq').trim();
}

export interface RequestActor {
  companyId: string;
  companySlug: string;
  employeeId: string;
  departmentId: string | null;
  code: string;
  name: string;
  title: string;
  roleType: RoleType;
  orgRole: string;
  userId: string | null;
  isHuman: boolean;
  isSuperAdmin: boolean;
  isPlatformAdmin: boolean;
  isBootstrapActor: boolean;
  authenticated: boolean;
  allowedTools: string[];
  allowedDocScopes: string[];
}

function mapOrgRoleToRoleType(orgRole: string | null | undefined): RoleType {
  if (orgRole === 'owner' || orgRole === 'admin') return 'boss';
  if (orgRole === 'dept_manager' || orgRole === 'project_lead') return 'manager';
  if (orgRole === 'auditor') return 'reviewer';
  return 'worker';
}

export async function resolveOptionalCallerIdentity(req: FastifyRequest): Promise<{
  authenticated: boolean;
  userId: string | null;
  isPlatformAdmin: boolean;
  allowedCompanyIds: string[] | null;
}> {
  const asserted = verifyGatewayAssertion(req.headers);
  if (asserted && asserted.authSource === 'session' && asserted.userId) {
    const mems = await pool.query(
      `SELECT company_id FROM company_memberships WHERE user_id = $1 AND status = 'active'`,
      [asserted.userId]
    );
    return {
      authenticated: true,
      userId: asserted.userId,
      isPlatformAdmin: Boolean(asserted.isPlatformAdmin),
      allowedCompanyIds: mems.rows.map((r) => String(r.company_id))
    };
  }

  const rawSess = extractSessionToken(req);
  if (rawSess) {
    const session = await lookupSessionByToken(pool, rawSess);
    if (!session) {
      throw Object.assign(new Error('登录会话无效或已过期，请重新登录'), {
        statusCode: 401,
        code: 'unauthorized'
      });
    }
    return {
      authenticated: true,
      userId: session.userId,
      isPlatformAdmin: session.isPlatformAdmin,
      allowedCompanyIds: session.memberships.map((m) => m.companyId)
    };
  }

  if (getAuthMode() === 'production') {
    const expectedToken = process.env.AGENMENT_API_TOKEN?.trim();
    const authHeader = (req.headers.authorization || '').trim();
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const tokenPart = bearer.split(':')[0];
    if (!expectedToken || !tokenPart || tokenPart !== expectedToken) {
      throw Object.assign(new Error('生产模式下必须携带有效的用户会话或 Bearer 访问令牌'), {
        statusCode: 401,
        code: 'unauthorized'
      });
    }
    return { authenticated: true, userId: null, isPlatformAdmin: true, allowedCompanyIds: null };
  }

  return { authenticated: false, userId: null, isPlatformAdmin: false, allowedCompanyIds: null };
}

export async function resolveContext(req: FastifyRequest): Promise<RequestActor> {
  const authMode = getAuthMode();
  const asserted = verifyGatewayAssertion(req.headers);
  const rawSessToken = extractSessionToken(req);
  const headerCompanyId = (req.headers['x-company-id'] as string | undefined)?.trim();
  const queryCompanyId = ((req.query as Record<string, string | undefined>)?.companyId)?.trim();
  const requestedCompany = headerCompanyId || queryCompanyId || asserted?.companyId || '';

  // Resolve real user session if token present (or gateway assertion came from a session)
  let sessionUser: {
    userId: string;
    displayName: string;
    isPlatformAdmin: boolean;
    memberships: Array<{ companyId: string; employeeId: string | null; orgRole: string; roleType: string | null }>;
  } | null = null;

  if (asserted && asserted.authSource === 'session' && asserted.userId) {
    const memRes = await pool.query(
      `SELECT m.company_id, m.employee_id, m.org_role, e.role_type
       FROM company_memberships m
       LEFT JOIN employees e ON e.id = m.employee_id AND e.active = TRUE
       WHERE m.user_id = $1 AND m.status = 'active'`,
      [asserted.userId]
    );
    sessionUser = {
      userId: asserted.userId,
      displayName: asserted.displayName || asserted.username || '成员',
      isPlatformAdmin: Boolean(asserted.isPlatformAdmin),
      memberships: memRes.rows.map((r) => ({
        companyId: r.company_id,
        employeeId: r.employee_id,
        orgRole: r.org_role,
        roleType: r.role_type
      }))
    };
  } else if (rawSessToken) {
    const sess = await lookupSessionByToken(pool, rawSessToken);
    if (!sess) {
      throw Object.assign(new Error('登录会话无效或已过期，请重新登录'), {
        statusCode: 401,
        code: 'unauthorized'
      });
    }
    sessionUser = {
      userId: sess.userId,
      displayName: sess.displayName,
      isPlatformAdmin: sess.isPlatformAdmin,
      memberships: sess.memberships.map((m) => ({
        companyId: m.companyId,
        employeeId: m.employeeId,
        orgRole: m.orgRole,
        roleType: m.roleType
      }))
    };
  }

  let companyRow: { id: string; slug: string } | undefined;
  if (requestedCompany) {
    if (!isValidUuid(requestedCompany)) {
      throw Object.assign(new Error('公司标识格式无效，请提供合法的 UUID'), {
        statusCode: 400,
        code: 'invalid_company_id'
      });
    }
    const cRes = await pool.query(`SELECT id, slug FROM companies WHERE id = $1 LIMIT 1`, [requestedCompany]);
    if (!cRes.rowCount) {
      throw Object.assign(new Error('所选公司不存在或已移除'), {
        statusCode: 404,
        code: 'company_not_found'
      });
    }
    companyRow = cRes.rows[0] as { id: string; slug: string };
  } else if (sessionUser?.memberships[0]) {
    const cRes = await pool.query(`SELECT id, slug FROM companies WHERE id = $1 LIMIT 1`, [sessionUser.memberships[0].companyId]);
    if (cRes.rowCount) companyRow = cRes.rows[0] as { id: string; slug: string };
  }

  if (!companyRow) {
    const first = await pool.query(
      `SELECT c.id, c.slug
       FROM companies c
       ORDER BY (SELECT count(*) FROM employees e WHERE e.company_id = c.id AND e.active = TRUE) DESC, c.created_at ASC
       LIMIT 1`
    );
    if (!first.rowCount) {
      throw Object.assign(new Error('尚未初始化任何虚拟公司'), {
        statusCode: 404,
        code: 'company_not_found'
      });
    }
    companyRow = first.rows[0] as { id: string; slug: string };
  }

  const companyId = companyRow.id;
  const companySlug = companyRow.slug;
  const superSlug = getSuperAdminCompanySlug();
  const headerActorId = (req.headers['x-actor-id'] as string | undefined)?.trim();
  const headerRole = (req.headers['x-actor-role'] as RoleType | undefined)?.trim() as RoleType | undefined;

  // Path 1: Authenticated natural-person user session (works in BOTH demo and production!)
  if (sessionUser) {
    const membership = sessionUser.memberships.find((m) => m.companyId === companyId);
    if (!membership && !sessionUser.isPlatformAdmin) {
      throw Object.assign(new Error('当前账号不属于该公司，拒绝访问'), {
        statusCode: 403,
        code: 'company_membership_required'
      });
    }
    const boundEmpId = membership?.employeeId || null;
    if (authMode === 'production' && headerActorId && headerActorId !== boundEmpId) {
      throw Object.assign(new Error('生产模式下禁止客户端通过 x-actor-id 覆盖已登录身份'), {
        statusCode: 403,
        code: 'actor_override_forbidden'
      });
    }
    const targetEmpId = authMode === 'demo' && headerActorId && sessionUser.isPlatformAdmin ? headerActorId : boundEmpId;
    if (targetEmpId) {
      const empRes = await pool.query(
        `SELECT id, company_id, department_id, code, name, title, role_type, is_human, allowed_tools, allowed_doc_scopes
         FROM employees
         WHERE company_id = $1 AND (id::text = $2 OR code = $2) AND active = TRUE
         LIMIT 1`,
        [companyId, targetEmpId]
      );
      if (empRes.rowCount) {
        const row = empRes.rows[0];
        const roleType = row.role_type as RoleType;
        const orgRole = membership?.orgRole || (sessionUser.isPlatformAdmin ? 'owner' : 'member');
        return {
          companyId: row.company_id,
          companySlug,
          employeeId: row.id,
          departmentId: row.department_id,
          code: row.code,
          name: row.name,
          title: row.title,
          roleType,
          orgRole,
          userId: sessionUser.userId,
          isHuman: Boolean(row.is_human),
          isSuperAdmin: (roleType === 'boss' && companySlug === superSlug) || sessionUser.isPlatformAdmin,
          isPlatformAdmin: sessionUser.isPlatformAdmin,
          isBootstrapActor: false,
          authenticated: true,
          allowedTools: Array.isArray(row.allowed_tools) ? row.allowed_tools : [],
          allowedDocScopes: Array.isArray(row.allowed_doc_scopes) ? row.allowed_doc_scopes : []
        };
      }
    }
    const fallbackRole = mapOrgRoleToRoleType(membership?.orgRole || (sessionUser.isPlatformAdmin ? 'owner' : 'member'));
    return {
      companyId,
      companySlug,
      employeeId: '',
      departmentId: null,
      code: 'USER',
      name: sessionUser.displayName,
      title: membership?.orgRole || '成员',
      roleType: fallbackRole,
      orgRole: membership?.orgRole || (sessionUser.isPlatformAdmin ? 'owner' : 'member'),
      userId: sessionUser.userId,
      isHuman: true,
      isSuperAdmin: sessionUser.isPlatformAdmin,
      isPlatformAdmin: sessionUser.isPlatformAdmin,
      isBootstrapActor: false,
      authenticated: true,
      allowedTools: fallbackRole === 'boss' ? ['*'] : ['deliverable_upload'],
      allowedDocScopes: fallbackRole === 'boss' ? ['*'] : ['company_handbook']
    };
  }

  let effectiveActorId = headerActorId;
  let effectiveRole = headerRole;

  if (authMode === 'production') {
    const expectedToken = process.env.AGENMENT_API_TOKEN?.trim();
    const authHeader = (req.headers.authorization || '').trim();
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    if (!expectedToken || !bearer) {
      throw Object.assign(new Error('生产模式下必须携带有效的 Bearer 访问令牌'), {
        statusCode: 401,
        code: 'unauthorized'
      });
    }
    let tokenPart = bearer;
    let boundActor: string | undefined;
    const colonIdx = bearer.indexOf(':');
    if (colonIdx > 0) {
      tokenPart = bearer.slice(0, colonIdx);
      boundActor = bearer.slice(colonIdx + 1).trim() || undefined;
    }
    if (tokenPart !== expectedToken) {
      throw Object.assign(new Error('访问令牌校验失败，拒绝访问'), {
        statusCode: 401,
        code: 'invalid_token'
      });
    }
    if (headerActorId && headerActorId !== boundActor) {
      throw Object.assign(new Error('生产模式下禁止客户端通过 x-actor-id 自由切换操作身份'), {
        statusCode: 403,
        code: 'actor_override_forbidden'
      });
    }
    if (headerRole) {
      throw Object.assign(new Error('生产模式下禁止客户端通过 x-actor-role 指定角色'), {
        statusCode: 403,
        code: 'actor_override_forbidden'
      });
    }
    effectiveActorId = boundActor;
    effectiveRole = undefined;
  }

  let empRes;
  if (effectiveActorId) {
    empRes = await pool.query(
      `SELECT id, company_id, department_id, code, name, title, role_type, is_human, allowed_tools, allowed_doc_scopes
       FROM employees
       WHERE company_id = $1 AND (id::text = $2 OR code = $2) AND active = TRUE
       LIMIT 1`,
      [companyId, effectiveActorId]
    );
    if (!empRes.rowCount) {
      throw Object.assign(new Error('当前身份在所选公司不存在、已停用或属于其他公司，拒绝访问'), {
        statusCode: 401,
        code: 'invalid_actor'
      });
    }
  } else if (effectiveRole) {
    empRes = await pool.query(
      `SELECT id, company_id, department_id, code, name, title, role_type, is_human, allowed_tools, allowed_doc_scopes
       FROM employees
       WHERE company_id = $1 AND role_type = $2 AND active = TRUE
       ORDER BY created_at ASC LIMIT 1`,
      [companyId, effectiveRole]
    );
    if (!empRes.rowCount) {
      const hasBoss = await pool.query(
        `SELECT 1 FROM employees WHERE company_id = $1 AND role_type = 'boss' AND active = TRUE LIMIT 1`,
        [companyId]
      );
      if (effectiveRole === 'boss' && !hasBoss.rowCount) {
        return {
          companyId,
          companySlug,
          employeeId: '',
          departmentId: null,
          code: 'SYSTEM',
          name: '系统初始化总经理',
          title: '总经理',
          roleType: 'boss',
          orgRole: 'owner',
          userId: null,
          isHuman: true,
          isSuperAdmin: companySlug === superSlug,
          isPlatformAdmin: companySlug === superSlug,
          isBootstrapActor: true,
          authenticated: authMode === 'production',
          allowedTools: ['*'],
          allowedDocScopes: ['*']
        };
      }
      throw Object.assign(new Error(`当前公司不存在活跃的「${formatRoleLabel(effectiveRole)}」岗位`), {
        statusCode: 403,
        code: 'actor_role_not_found'
      });
    }
  } else {
    empRes = await pool.query(
      `SELECT id, company_id, department_id, code, name, title, role_type, is_human, allowed_tools, allowed_doc_scopes
       FROM employees
       WHERE company_id = $1 AND active = TRUE
       ORDER BY CASE role_type WHEN 'boss' THEN 1 WHEN 'manager' THEN 2 WHEN 'reviewer' THEN 3 ELSE 4 END, created_at ASC
       LIMIT 1`,
      [companyId]
    );
    if (!empRes.rowCount) {
      return {
        companyId,
        companySlug,
        employeeId: '',
        departmentId: null,
        code: 'SYSTEM',
        name: '系统初始化总经理',
        title: '总经理',
        roleType: 'boss',
        orgRole: 'owner',
        userId: null,
        isHuman: true,
        isSuperAdmin: companySlug === superSlug,
        isPlatformAdmin: companySlug === superSlug,
        isBootstrapActor: true,
        authenticated: authMode === 'production',
        allowedTools: ['*'],
        allowedDocScopes: ['*']
      };
    }
  }

  const row = empRes.rows[0];
  const roleType = row.role_type as RoleType;
  const orgRole = roleType === 'boss' ? 'owner' : roleType === 'manager' ? 'dept_manager' : roleType === 'reviewer' ? 'auditor' : 'member';
  return {
    companyId: row.company_id,
    companySlug,
    employeeId: row.id,
    departmentId: row.department_id,
    code: row.code,
    name: row.name,
    title: row.title,
    roleType,
    orgRole,
    userId: null,
    isHuman: Boolean(row.is_human),
    isSuperAdmin: roleType === 'boss' && companySlug === superSlug,
    isPlatformAdmin: roleType === 'boss' && companySlug === superSlug,
    isBootstrapActor: false,
    authenticated: authMode === 'production',
    allowedTools: Array.isArray(row.allowed_tools) ? row.allowed_tools : [],
    allowedDocScopes: Array.isArray(row.allowed_doc_scopes) ? row.allowed_doc_scopes : []
  };
}

export function hasFullCompanyVisibility(actor: RequestActor): boolean {
  if (actor.roleType === 'boss' || actor.isSuperAdmin || actor.isPlatformAdmin) return true;
  if (actor.orgRole === 'owner' || actor.orgRole === 'admin' || actor.orgRole === 'auditor') return true;
  if (actor.allowedDocScopes.includes('*') || actor.allowedDocScopes.includes('security')) return true;
  return false;
}

export function requireRoles(actor: RequestActor, allowed: RoleType[], reply: FastifyReply): boolean {
  if (!allowed.includes(actor.roleType)) {
    const allowedLabels = allowed.map((r) => formatRoleLabel(r)).join(' / ');
    reply.code(403).send({
      error: 'forbidden_role',
      message: `当前岗位角色「${formatRoleLabel(actor.roleType)}」无权执行此操作，仅允许：${allowedLabels}`
    });
    return false;
  }
  return true;
}

export function requireSuperAdmin(actor: RequestActor, reply: FastifyReply): boolean {
  if (!actor.isSuperAdmin) {
    reply.code(403).send({
      error: 'superadmin_required',
      message: '该操作涉及全平台多公司边界，仅总部超级管理员可执行'
    });
    return false;
  }
  return true;
}

export function hasScopeAccess(actor: RequestActor, requiredScope: string): boolean {
  if (actor.roleType === 'boss') return true;
  if (actor.allowedDocScopes.includes('*')) return true;
  return actor.allowedDocScopes.includes(requiredScope);
}

export function hasToolAccess(actor: RequestActor, requiredTool: string): boolean {
  if (actor.roleType === 'boss') return true;
  if (actor.allowedTools.includes('*')) return true;
  return actor.allowedTools.includes(requiredTool);
}
