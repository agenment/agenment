import type { FastifyRequest, FastifyReply } from 'fastify';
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
  code: string;
  name: string;
  title: string;
  roleType: RoleType;
  isHuman: boolean;
  isSuperAdmin: boolean;
  isBootstrapActor: boolean;
  allowedTools: string[];
  allowedDocScopes: string[];
}

export async function resolveContext(req: FastifyRequest): Promise<RequestActor> {
  const authMode = getAuthMode();
  const headerCompanyId = (req.headers['x-company-id'] as string | undefined)?.trim();
  const queryCompanyId = ((req.query as Record<string, string | undefined>)?.companyId)?.trim();
  const requestedCompany = headerCompanyId || queryCompanyId;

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
  } else {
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
    // Supports either "<token>" (resolves default company boss) or "<token>:<employeeCodeOrUuid>"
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
    // STRICT: Explicit actor MUST exist as an active employee in THIS exact company!
    empRes = await pool.query(
      `SELECT id, company_id, code, name, title, role_type, is_human, allowed_tools, allowed_doc_scopes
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
      `SELECT id, company_id, code, name, title, role_type, is_human, allowed_tools, allowed_doc_scopes
       FROM employees
       WHERE company_id = $1 AND role_type = $2 AND active = TRUE
       ORDER BY created_at ASC LIMIT 1`,
      [companyId, effectiveRole]
    );
    if (!empRes.rowCount) {
      // Only allow virtual bootstrap boss when the company has NO boss employee yet (newly created minimal company)
      const hasBoss = await pool.query(
        `SELECT 1 FROM employees WHERE company_id = $1 AND role_type = 'boss' AND active = TRUE LIMIT 1`,
        [companyId]
      );
      if (effectiveRole === 'boss' && !hasBoss.rowCount) {
        return {
          companyId,
          companySlug,
          employeeId: '',
          code: 'SYSTEM',
          name: '系统初始化总监',
          title: '总监',
          roleType: 'boss',
          isHuman: true,
          isSuperAdmin: companySlug === superSlug,
          isBootstrapActor: true,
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
      `SELECT id, company_id, code, name, title, role_type, is_human, allowed_tools, allowed_doc_scopes
       FROM employees
       WHERE company_id = $1 AND active = TRUE
       ORDER BY CASE role_type WHEN 'boss' THEN 1 WHEN 'manager' THEN 2 WHEN 'reviewer' THEN 3 ELSE 4 END, created_at ASC
       LIMIT 1`,
      [companyId]
    );
    if (!empRes.rowCount) {
      // Only valid for a newly-created empty company with 0 active employees
      return {
        companyId,
        companySlug,
        employeeId: '',
        code: 'SYSTEM',
        name: '系统初始化总监',
        title: '总监',
        roleType: 'boss',
        isHuman: true,
        isSuperAdmin: companySlug === superSlug,
        isBootstrapActor: true,
        allowedTools: ['*'],
        allowedDocScopes: ['*']
      };
    }
  }

  const row = empRes.rows[0];
  const roleType = row.role_type as RoleType;
  return {
    companyId: row.company_id,
    companySlug,
    employeeId: row.id,
    code: row.code,
    name: row.name,
    title: row.title,
    roleType,
    isHuman: Boolean(row.is_human),
    isSuperAdmin: roleType === 'boss' && companySlug === superSlug,
    isBootstrapActor: false,
    allowedTools: Array.isArray(row.allowed_tools) ? row.allowed_tools : [],
    allowedDocScopes: Array.isArray(row.allowed_doc_scopes) ? row.allowed_doc_scopes : []
  };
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
