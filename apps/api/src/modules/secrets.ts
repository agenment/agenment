import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { requireRoles, resolveContext } from '../lib/auth.js';
import { encryptSecret } from '../lib/crypto.js';
import { appendLedgerEvent } from '../lib/events.js';
import { assertEmployeeInCompany, assertUuidParam } from '../lib/tenant.js';

export async function registerSecretRoutes(app: FastifyInstance): Promise<void> {
  // Never returns plaintext secret value!
  app.get('/api/secrets', async (req) => {
    const actor = await resolveContext(req);
    const [secrets, grants] = await Promise.all([
      pool.query(
        `SELECT id, company_id, name, description, created_by, rotated_at, created_at
         FROM secrets WHERE company_id = $1 ORDER BY created_at DESC`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT g.id, g.secret_id, g.employee_id, g.revoked_at, g.created_at,
                e.name AS employee_name, e.code AS employee_code, e.title AS employee_title, e.active AS employee_active
         FROM secret_grants g
         JOIN secrets s ON s.id = g.secret_id
         JOIN employees e ON e.id = g.employee_id
         WHERE s.company_id = $1 AND e.company_id = $1
         ORDER BY g.revoked_at NULLS FIRST, g.created_at DESC`,
        [actor.companyId]
      )
    ]);

    const grantsBySecret = new Map<string, typeof grants.rows>();
    for (const g of grants.rows) {
      const list = grantsBySecret.get(g.secret_id) ?? [];
      list.push(g);
      grantsBySecret.set(g.secret_id, list);
    }

    return {
      secrets: secrets.rows.map((s) => ({
        ...s,
        masked_preview: '••••••••••••（密文托管，不进入员工可见配置）',
        grants: grantsBySecret.get(s.id) ?? []
      }))
    };
  });

  app.post('/api/secrets', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss'], reply)) return;
    const body = z.object({
      name: z.string().min(2).max(80),
      description: z.string().optional().default(''),
      value: z.string().min(1)
    }).parse(req.body);

    const enc = encryptSecret(body.value);
    const res = await pool.query(
      `INSERT INTO secrets (company_id, name, description, encrypted_value, iv, auth_tag, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (company_id, name) DO UPDATE
       SET description = EXCLUDED.description, encrypted_value = EXCLUDED.encrypted_value,
           iv = EXCLUDED.iv, auth_tag = EXCLUDED.auth_tag, rotated_at = NOW()
       RETURNING id, company_id, name, description, rotated_at, created_at`,
      [actor.companyId, body.name, body.description, enc.encryptedValue, enc.iv, enc.authTag, actor.employeeId || null]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'secret.stored_or_rotated',
      actorId: actor.employeeId || null,
      entityType: 'secret',
      entityId: res.rows[0].id,
      payload: { name: body.name }
    });
    return reply.code(201).send({ secret: { ...res.rows[0], masked_preview: '••••••••••••' } });
  });

  app.post('/api/secrets/:id/grant', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss'], reply)) return;
    const id = assertUuidParam((req.params as { id: string }).id, '密钥 ID');
    const body = z.object({ employeeId: z.string().uuid() }).parse(req.body);

    // Strictly verify BOTH the secret and target employee belong to actor.companyId!
    const secRes = await pool.query(
      `SELECT id, name FROM secrets WHERE id = $1 AND company_id = $2 LIMIT 1`,
      [id, actor.companyId]
    );
    if (!secRes.rowCount) {
      return reply.code(404).send({ error: 'secret_not_found', message: '密钥不存在或不属于当前公司' });
    }
    const targetEmp = await assertEmployeeInCompany(actor.companyId, body.employeeId, { label: '授权目标员工' });

    const existingActive = await pool.query(
      `SELECT * FROM secret_grants WHERE secret_id = $1 AND employee_id = $2 AND revoked_at IS NULL LIMIT 1`,
      [id, targetEmp.id]
    );
    if (existingActive.rowCount) {
      return reply.code(200).send({ grant: existingActive.rows[0], alreadyGranted: true });
    }

    const res = await pool.query(
      `INSERT INTO secret_grants (secret_id, employee_id, granted_by)
       VALUES ($1,$2,$3) RETURNING *`,
      [id, targetEmp.id, actor.employeeId || null]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'secret.granted',
      actorId: actor.employeeId || null,
      entityType: 'secret',
      entityId: id,
      payload: { secretName: secRes.rows[0].name, employeeId: targetEmp.id, employeeCode: targetEmp.code }
    });
    return reply.code(201).send({ grant: res.rows[0] });
  });

  app.post('/api/secrets/grants/:grantId/revoke', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss'], reply)) return;
    const grantId = assertUuidParam((req.params as { grantId: string }).grantId, '授权记录 ID');

    // Strictly verify the grant's parent secret belongs to actor.companyId!
    const res = await pool.query(
      `UPDATE secret_grants g
       SET revoked_at = NOW()
       FROM secrets s
       WHERE g.id = $1
         AND g.secret_id = s.id
         AND s.company_id = $2
         AND g.revoked_at IS NULL
       RETURNING g.*`,
      [grantId, actor.companyId]
    );
    if (!res.rowCount) {
      return reply.code(404).send({ error: 'grant_not_found', message: '授权记录不存在、已吊销或不属于当前公司' });
    }
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'secret.revoked',
      actorId: actor.employeeId || null,
      entityType: 'secret_grant',
      entityId: grantId,
      payload: { secretId: res.rows[0].secret_id, employeeId: res.rows[0].employee_id }
    });
    return { grant: res.rows[0] };
  });
}
