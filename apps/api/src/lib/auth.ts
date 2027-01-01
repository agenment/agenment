import type { FastifyRequest, FastifyReply } from 'fastify';
import type { RoleType } from '@agenment/shared';
import { pool } from '../db/pool.js';

export interface RequestActor {
  companyId: string;
  employeeId: string;
  code: string;
  name: string;
  title: string;
  roleType: RoleType;
  allowedTools: string[];
  allowedDocScopes: string[];
}

export async function resolveContext(req: FastifyRequest): Promise<RequestActor> {
  const headerCompanyId = (req.headers['x-company-id'] as string | undefined)?.trim();
  const queryCompanyId = ((req.query as Record<string, string | undefined>)?.companyId)?.trim();
  const requestedCompany = headerCompanyId || queryCompanyId;

  let companyId = requestedCompany;
  if (!companyId) {
    const first = await pool.query(`SELECT id FROM companies ORDER BY created_at ASC LIMIT 1`);
    if (!first.rowCount) {
      throw Object.assign(new Error('No company initialized'), { statusCode: 404 });
    }
    companyId = first.rows[0].id as string;
  }

  const headerActorId = (req.headers['x-actor-id'] as string | undefined)?.trim();
  const headerRole = (req.headers['x-actor-role'] as RoleType | undefined)?.trim() as RoleType | undefined;

  let empRes;
  if (headerActorId) {
    empRes = await pool.query(
      `SELECT id, company_id, code, name, title, role_type, allowed_tools, allowed_doc_scopes
       FROM employees
       WHERE company_id = $1 AND (id::text = $2 OR code = $2) AND active = TRUE
       LIMIT 1`,
      [companyId, headerActorId]
    );
  } else if (headerRole) {
    empRes = await pool.query(
      `SELECT id, company_id, code, name, title, role_type, allowed_tools, allowed_doc_scopes
       FROM employees
       WHERE company_id = $1 AND role_type = $2 AND active = TRUE
       ORDER BY created_at ASC LIMIT 1`,
      [companyId, headerRole]
    );
  } else {
    empRes = await pool.query(
      `SELECT id, company_id, code, name, title, role_type, allowed_tools, allowed_doc_scopes
       FROM employees
       WHERE company_id = $1 AND active = TRUE
       ORDER BY CASE role_type WHEN 'boss' THEN 1 WHEN 'manager' THEN 2 WHEN 'reviewer' THEN 3 ELSE 4 END, created_at ASC
       LIMIT 1`,
      [companyId]
    );
  }

  if (!empRes.rowCount) {
    // Fallback virtual boss actor for empty newly-created company
    return {
      companyId,
      employeeId: '',
      code: 'SYSTEM',
      name: '系统总监',
      title: '总监',
      roleType: headerRole ?? 'boss',
      allowedTools: ['*'],
      allowedDocScopes: ['*']
    };
  }

  const row = empRes.rows[0];
  return {
    companyId: row.company_id,
    employeeId: row.id,
    code: row.code,
    name: row.name,
    title: row.title,
    roleType: row.role_type as RoleType,
    allowedTools: Array.isArray(row.allowed_tools) ? row.allowed_tools : [],
    allowedDocScopes: Array.isArray(row.allowed_doc_scopes) ? row.allowed_doc_scopes : []
  };
}

export function requireRoles(actor: RequestActor, allowed: RoleType[], reply: FastifyReply): boolean {
  if (!allowed.includes(actor.roleType)) {
    reply.code(403).send({
      error: 'forbidden_role',
      message: `当前岗位角色「${actor.roleType}」无权执行此操作，仅允许：${allowed.join(' / ')}`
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
