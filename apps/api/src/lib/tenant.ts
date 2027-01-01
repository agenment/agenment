import type pg from 'pg';
import { pool } from '../db/pool.js';
import { isValidUuid } from './auth.js';

type Queryable = pg.Pool | pg.PoolClient;

export function assertUuidParam(value: string | null | undefined, label = '资源 ID'): string {
  if (!isValidUuid(value)) {
    throw Object.assign(new Error(`${label}格式无效`), {
      statusCode: 400,
      code: 'invalid_uuid'
    });
  }
  return value.trim();
}

export async function assertEmployeeInCompany(
  companyId: string,
  employeeId: string,
  options?: { db?: Queryable; requireActive?: boolean; label?: string }
): Promise<{
  id: string;
  code: string;
  name: string;
  title: string;
  role_type: string;
  is_human: boolean;
  department_id: string;
  active: boolean;
}> {
  const id = assertUuidParam(employeeId, options?.label || '员工 ID');
  const db = options?.db ?? pool;
  const activeClause = options?.requireActive === false ? '' : ' AND active = TRUE';
  const res = await db.query(
    `SELECT id, code, name, title, role_type, is_human, department_id, active
     FROM employees
     WHERE id = $1 AND company_id = $2${activeClause}
     LIMIT 1`,
    [id, companyId]
  );
  if (!res.rowCount) {
    throw Object.assign(new Error(`${options?.label || '员工'}不属于当前公司、不存在或已停用`), {
      statusCode: 404,
      code: 'employee_not_found'
    });
  }
  return res.rows[0];
}

export async function assertDepartmentInCompany(
  companyId: string,
  departmentId: string,
  db: Queryable = pool
): Promise<{ id: string; code: string; name: string; floor_no: number }> {
  const id = assertUuidParam(departmentId, '部门 ID');
  const res = await db.query(
    `SELECT id, code, name, floor_no FROM departments WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [id, companyId]
  );
  if (!res.rowCount) {
    throw Object.assign(new Error('所选部门不属于当前公司或不存在'), {
      statusCode: 404,
      code: 'department_not_found'
    });
  }
  return res.rows[0];
}

export async function assertProjectInCompany(
  companyId: string,
  projectId: string,
  db: Queryable = pool
): Promise<{ id: string; code: string; name: string }> {
  const id = assertUuidParam(projectId, '项目 ID');
  const res = await db.query(
    `SELECT id, code, name FROM projects WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [id, companyId]
  );
  if (!res.rowCount) {
    throw Object.assign(new Error('所选项目不属于当前公司或不存在'), {
      statusCode: 404,
      code: 'project_not_found'
    });
  }
  return res.rows[0];
}

export async function assertWorkOrderInCompany(
  companyId: string,
  workOrderId: string,
  db: Queryable = pool
): Promise<{ id: string; code: string; title: string; status: string; project_id: string | null; assignee_id: string | null; reviewer_id: string | null }> {
  const id = assertUuidParam(workOrderId, '工单 ID');
  const res = await db.query(
    `SELECT id, code, title, status, project_id, assignee_id, reviewer_id
     FROM work_orders WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [id, companyId]
  );
  if (!res.rowCount) {
    throw Object.assign(new Error('所选工单不属于当前公司或不存在'), {
      statusCode: 404,
      code: 'work_order_not_found'
    });
  }
  return res.rows[0];
}

export async function assertWorkflowInCompany(
  companyId: string,
  workflowId: string,
  db: Queryable = pool
): Promise<{ id: string; name: string }> {
  const id = assertUuidParam(workflowId, '工作流 ID');
  const res = await db.query(
    `SELECT id, name FROM workflows WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [id, companyId]
  );
  if (!res.rowCount) {
    throw Object.assign(new Error('所选工作流不属于当前公司或不存在'), {
      statusCode: 404,
      code: 'workflow_not_found'
    });
  }
  return res.rows[0];
}

/**
 * Concurrency-safe per-company sequential number allocator backed by company_code_counters.
 * Guarantees concurrent POST /api/projects or /api/work-orders/intake never collide on unique codes.
 */
export async function nextCompanyCodeSeq(
  companyId: string,
  scope: string,
  baselineMaxSql?: { query: string; params: unknown[] },
  db: Queryable = pool
): Promise<number> {
  // Seed counter if missing using existing max so restored or pre-existing DBs never collide
  const existing = await db.query(
    `SELECT last_value FROM company_code_counters WHERE company_id = $1 AND scope = $2`,
    [companyId, scope]
  );
  if (!existing.rowCount && baselineMaxSql) {
    const base = await db.query(baselineMaxSql.query, baselineMaxSql.params);
    const seedVal = Number(base.rows[0]?.max_val || 0);
    await db.query(
      `INSERT INTO company_code_counters (company_id, scope, last_value)
       VALUES ($1, $2, $3)
       ON CONFLICT (company_id, scope) DO UPDATE
       SET last_value = GREATEST(company_code_counters.last_value, EXCLUDED.last_value)`,
      [companyId, scope, seedVal]
    );
  }

  const res = await db.query(
    `INSERT INTO company_code_counters (company_id, scope, last_value)
     VALUES ($1, $2, 1)
     ON CONFLICT (company_id, scope) DO UPDATE
     SET last_value = company_code_counters.last_value + 1,
         updated_at = NOW()
     RETURNING last_value::int`,
    [companyId, scope]
  );
  return Number(res.rows[0].last_value);
}

export async function generateWorkOrderCode(companyId: string, db: Queryable = pool): Promise<string> {
  const year = new Date().getFullYear();
  const scope = `work_order:${year}`;
  const next = await nextCompanyCodeSeq(
    companyId,
    scope,
    {
      query: `SELECT COALESCE(MAX(NULLIF(substring(code FROM '(\\d+)$'), '')::int), 0) AS max_val
              FROM work_orders WHERE company_id = $1 AND code LIKE $2`,
      params: [companyId, `WO-${year}-%`]
    },
    db
  );
  return `WO-${year}-${String(next).padStart(3, '0')}`;
}

export async function generateProjectCode(companyId: string, db: Queryable = pool): Promise<string> {
  const next = await nextCompanyCodeSeq(
    companyId,
    'project',
    {
      query: `SELECT COALESCE(MAX(NULLIF(substring(code FROM '(\\d+)$'), '')::int), 0) AS max_val
              FROM projects WHERE company_id = $1 AND code ~ '^PRJ-[0-9]+$'`,
      params: [companyId]
    },
    db
  );
  return `PRJ-${String(next).padStart(3, '0')}`;
}
