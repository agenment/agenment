import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { requireRoles, resolveContext } from '../lib/auth.js';
import { encryptSecret } from '../lib/crypto.js';
import { appendLedgerEvent } from '../lib/events.js';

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
                e.name AS employee_name, e.code AS employee_code, e.active AS employee_active
         FROM secret_grants g
         JOIN secrets s ON s.id = g.secret_id
         JOIN employees e ON e.id = g.employee_id
         WHERE s.company_id = $1
         ORDER BY g.created_at DESC`,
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
    const { id } = req.params as { id: string };
    const body = z.object({ employeeId: z.string().uuid() }).parse(req.body);

    const res = await pool.query(
      `INSERT INTO secret_grants (secret_id, employee_id, granted_by)
       VALUES ($1,$2,$3) RETURNING *`,
      [id, body.employeeId, actor.employeeId || null]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'secret.granted',
      actorId: actor.employeeId || null,
      entityType: 'secret',
      entityId: id,
      payload: { employeeId: body.employeeId }
    });
    return reply.code(201).send({ grant: res.rows[0] });
  });

  app.post('/api/secrets/grants/:grantId/revoke', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss'], reply)) return;
    const { grantId } = req.params as { grantId: string };
    const res = await pool.query(
      `UPDATE secret_grants SET revoked_at = NOW() WHERE id = $1 RETURNING *`,
      [grantId]
    );
    if (!res.rowCount) return reply.code(404).send({ error: 'grant_not_found' });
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
