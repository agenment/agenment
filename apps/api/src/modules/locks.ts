import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { resolveContext } from '../lib/auth.js';
import { appendLedgerEvent } from '../lib/events.js';
import {
  assertEmployeeInCompany,
  assertUuidParam,
  assertWorkOrderInCompany
} from '../lib/tenant.js';

export async function registerLockRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/locks', async (req) => {
    const actor = await resolveContext(req);
    const res = await pool.query(
      `SELECT l.*, e.name AS holder_name, e.code AS holder_code, w.code AS work_order_code
       FROM resource_locks l
       JOIN employees e ON e.id = l.holder_employee_id
       LEFT JOIN work_orders w ON w.id = l.work_order_id
       WHERE l.company_id = $1
       ORDER BY CASE l.status WHEN 'active' THEN 0 ELSE 1 END, l.acquired_at DESC`,
      [actor.companyId]
    );
    return { locks: res.rows };
  });

  app.post('/api/locks/acquire', async (req, reply) => {
    const actor = await resolveContext(req);
    const body = z.object({
      resourceUri: z.string().min(2),
      holderEmployeeId: z.string().uuid().optional(),
      workOrderId: z.string().uuid().nullable().optional(),
      baseVersion: z.string().optional().default('v1')
    }).parse(req.body);

    const holderId = body.holderEmployeeId || actor.employeeId;
    if (!holderId) {
      return reply.code(400).send({ error: 'holder_required', message: '请指定持锁员工' });
    }
    await assertEmployeeInCompany(actor.companyId, holderId, { label: '持锁员工' });
    if (body.workOrderId) {
      await assertWorkOrderInCompany(actor.companyId, body.workOrderId);
    }

    const existing = await pool.query(
      `SELECT l.*, e.name AS holder_name, e.code AS holder_code
       FROM resource_locks l
       JOIN employees e ON e.id = l.holder_employee_id
       WHERE l.company_id = $1 AND l.resource_uri = $2 AND l.status = 'active'`,
      [actor.companyId, body.resourceUri]
    );
    if (existing.rowCount) {
      return reply.code(409).send({
        error: 'resource_locked',
        message: `文件「${body.resourceUri}」当前已由 ${existing.rows[0].holder_name} 锁定，不能并发修改`,
        lock: existing.rows[0]
      });
    }

    const res = await pool.query(
      `INSERT INTO resource_locks (company_id, resource_uri, work_order_id, holder_employee_id, base_version, status)
       VALUES ($1,$2,$3,$4,$5,'active') RETURNING *`,
      [actor.companyId, body.resourceUri, body.workOrderId ?? null, holderId, body.baseVersion]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'resource_lock.acquired',
      actorId: holderId,
      entityType: 'resource_lock',
      entityId: res.rows[0].id,
      payload: { resourceUri: body.resourceUri, baseVersion: body.baseVersion }
    });
    return reply.code(201).send({ lock: res.rows[0] });
  });

  app.post('/api/locks/:id/release', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '文件锁 ID');
    const res = await pool.query(
      `UPDATE resource_locks SET status = 'released', released_at = NOW()
       WHERE id = $1 AND company_id = $2 AND status = 'active' RETURNING *`,
      [id, actor.companyId]
    );
    if (!res.rowCount) return reply.code(404).send({ error: 'lock_not_found', message: '文件锁不存在、已释放或不属于当前公司' });
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'resource_lock.released',
      actorId: actor.employeeId || null,
      entityType: 'resource_lock',
      entityId: id,
      payload: { resourceUri: res.rows[0].resource_uri }
    });
    return { lock: res.rows[0] };
  });

  app.post('/api/locks/check-conflict', async (req) => {
    const actor = await resolveContext(req);
    const body = z.object({
      resourceUri: z.string().min(2),
      expectedBaseVersion: z.string().min(1),
      currentHeadVersion: z.string().min(1),
      employeeId: z.string().uuid().optional()
    }).parse(req.body);

    const activeRes = await pool.query(
      `SELECT l.*, e.name AS holder_name
       FROM resource_locks l
       JOIN employees e ON e.id = l.holder_employee_id
       WHERE l.company_id = $1 AND l.resource_uri = $2 AND l.status = 'active'`,
      [actor.companyId, body.resourceUri]
    );
    const lock = activeRes.rows[0] || null;
    const heldByOther = Boolean(lock && body.employeeId && lock.holder_employee_id !== body.employeeId);
    const versionDrift = body.expectedBaseVersion !== body.currentHeadVersion;
    const hasConflict = heldByOther || versionDrift;
    return {
      hasConflict,
      heldByOther,
      versionDrift,
      activeLock: lock,
      message: hasConflict
        ? heldByOther
          ? `冲突：该文件正被 ${lock.holder_name} 持有锁`
          : `合并冲突：基线版本 ${body.expectedBaseVersion} 与当前最新版本 ${body.currentHeadVersion} 不一致`
        : '无冲突，可以安全合并'
    };
  });
}
