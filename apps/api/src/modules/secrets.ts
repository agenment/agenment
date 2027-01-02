import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { generateOpaqueToken, hashToken } from '@agenment/service-kit';
import { pool } from '../db/pool.js';
import { requireRoles, resolveContext } from '../lib/auth.js';
import { decryptSecret, encryptSecret } from '../lib/crypto.js';
import { auditedFetch } from '../lib/egress.js';
import { appendLedgerEvent } from '../lib/events.js';
import { assertEmployeeInCompany, assertUuidParam, assertWorkOrderInCompany } from '../lib/tenant.js';

function redactSecret(text: string, secretValue: string): string {
  if (!secretValue || secretValue.length < 4) return text;
  return text.split(secretValue).join('[REDACTED_SECRET]');
}

function hostMatchesAllowlist(hostname: string, allowlist: string[]): boolean {
  const h = hostname.toLowerCase();
  return allowlist.some((pattern) => {
    const p = pattern.trim().toLowerCase();
    if (!p) return false;
    if (p.startsWith('*.')) {
      const suffix = p.slice(1);
      return h.endsWith(suffix) && h.length > suffix.length;
    }
    return h === p;
  });
}

export async function registerSecretRoutes(app: FastifyInstance): Promise<void> {
  // Never returns plaintext secret value!
  app.get('/api/secrets', async (req) => {
    const actor = await resolveContext(req);
    const [secrets, grants, leases] = await Promise.all([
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
      ),
      pool.query(
        `SELECT l.id, l.secret_id, l.work_order_id, l.employee_id, l.scope_hosts_json, l.inject_header,
                l.max_uses, l.use_count, l.expires_at, l.revoked_at, l.created_at,
                e.name AS employee_name, e.code AS employee_code, w.code AS work_order_code
         FROM secret_leases l
         JOIN employees e ON e.id = l.employee_id
         LEFT JOIN work_orders w ON w.id = l.work_order_id
         WHERE l.company_id = $1
         ORDER BY l.created_at DESC
         LIMIT 50`,
        [actor.companyId]
      )
    ]);

    const grantsBySecret = new Map<string, typeof grants.rows>();
    for (const g of grants.rows) {
      const list = grantsBySecret.get(g.secret_id) ?? [];
      list.push(g);
      grantsBySecret.set(g.secret_id, list);
    }
    const leasesBySecret = new Map<string, typeof leases.rows>();
    for (const l of leases.rows) {
      const list = leasesBySecret.get(l.secret_id) ?? [];
      list.push(l);
      leasesBySecret.set(l.secret_id, list);
    }

    return {
      secrets: secrets.rows.map((s) => ({
        ...s,
        masked_preview: '••••••••••••（密文托管，仅支持短期租约代签代理）',
        grants: grantsBySecret.get(s.id) ?? [],
        leases: leasesBySecret.get(s.id) ?? []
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
    // Cascade revoke active runtime leases tied to this employee + secret!
    await pool.query(
      `UPDATE secret_leases SET revoked_at = NOW()
       WHERE company_id = $1 AND secret_id = $2 AND employee_id = $3 AND revoked_at IS NULL`,
      [actor.companyId, res.rows[0].secret_id, res.rows[0].employee_id]
    );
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

  // Runtime Short-Lived Task-Bound Secret Leases (plaintext never returned to sandbox/prompt!)
  app.get('/api/secrets/leases', async (req) => {
    const actor = await resolveContext(req);
    const res = await pool.query(
      `SELECT l.id, l.secret_id, s.name AS secret_name, l.work_order_id, w.code AS work_order_code,
              l.employee_id, e.name AS employee_name, e.code AS employee_code,
              l.scope_hosts_json, l.inject_header, l.max_uses, l.use_count, l.expires_at, l.revoked_at, l.created_at
       FROM secret_leases l
       JOIN secrets s ON s.id = l.secret_id
       JOIN employees e ON e.id = l.employee_id
       LEFT JOIN work_orders w ON w.id = l.work_order_id
       WHERE l.company_id = $1
       ORDER BY l.created_at DESC
       LIMIT 60`,
      [actor.companyId]
    );
    return { leases: res.rows };
  });

  app.post('/api/secrets/:id/lease', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '密钥 ID');
    const body = z.object({
      employeeId: z.string().uuid().optional(),
      workOrderId: z.string().uuid().nullable().optional(),
      scopeHosts: z.array(z.string().min(1).max(160)).min(1).max(10),
      injectHeader: z.string().min(2).max(80).regex(/^[a-zA-Z0-9-]+$/).optional().default('Authorization'),
      injectPrefix: z.string().max(40).optional().default('Bearer '),
      ttlSec: z.number().int().min(30).max(900).optional().default(300),
      maxUses: z.number().int().min(1).max(200).optional().default(10)
    }).parse(req.body);

    const targetEmployeeId = body.employeeId || actor.employeeId;
    if (!targetEmployeeId) {
      return reply.code(400).send({ error: 'employee_required', message: '必须指定租约绑定员工' });
    }
    const blockedHost = body.scopeHosts.find((h) => {
      const lower = h.trim().toLowerCase();
      return lower === '169.254.169.254' || lower.startsWith('169.254.') || lower === '100.100.100.200' || lower.includes('metadata.google');
    });
    if (blockedHost) {
      return reply.code(400).send({ error: 'ssrf_host_forbidden', message: `禁止将云元数据主机 ${blockedHost} 加入租约白名单` });
    }
    const targetEmp = await assertEmployeeInCompany(actor.companyId, targetEmployeeId, { label: '租约绑定员工' });
    if (body.workOrderId) {
      await assertWorkOrderInCompany(actor.companyId, body.workOrderId);
    }

    const secRes = await pool.query(`SELECT id, name FROM secrets WHERE id = $1 AND company_id = $2 LIMIT 1`, [id, actor.companyId]);
    if (!secRes.rowCount) {
      return reply.code(404).send({ error: 'secret_not_found', message: '密钥不存在或不属于当前公司' });
    }

    // Verify employee holds an active secret_grant (unless boss issuing on behalf of themselves)
    const grantCheck = await pool.query(
      `SELECT id FROM secret_grants WHERE secret_id = $1 AND employee_id = $2 AND revoked_at IS NULL LIMIT 1`,
      [id, targetEmp.id]
    );
    if (!grantCheck.rowCount) {
      return reply.code(403).send({
        error: 'secret_grant_required',
        message: `员工 ${targetEmp.name} 尚未获得密钥「${secRes.rows[0].name}」的有效授权，拒绝签发短期租约`
      });
    }

    const leaseToken = generateOpaqueToken('agl');
    const expiresAt = new Date(Date.now() + body.ttlSec * 1000);
    const created = await pool.query(
      `INSERT INTO secret_leases (
         company_id, secret_id, work_order_id, employee_id, lease_token_hash,
         scope_hosts_json, inject_header, inject_prefix, max_uses, expires_at, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11)
       RETURNING id, company_id, secret_id, work_order_id, employee_id, scope_hosts_json, inject_header, max_uses, use_count, expires_at, created_at`,
      [
        actor.companyId,
        id,
        body.workOrderId ?? null,
        targetEmp.id,
        hashToken(leaseToken),
        JSON.stringify(body.scopeHosts),
        body.injectHeader,
        body.injectPrefix,
        body.maxUses,
        expiresAt.toISOString(),
        actor.employeeId || null
      ]
    );

    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'secret.lease_issued',
      actorId: actor.employeeId || targetEmp.id,
      entityType: 'secret_lease',
      entityId: created.rows[0].id,
      payload: {
        secretName: secRes.rows[0].name,
        employeeCode: targetEmp.code,
        workOrderId: body.workOrderId ?? null,
        scopeHosts: body.scopeHosts,
        ttlSec: body.ttlSec,
        maxUses: body.maxUses
      }
    });

    return reply.code(201).send({
      lease: created.rows[0],
      leaseToken,
      notice: '仅返回短期代理令牌，原始密钥明文绝不暴露给沙箱或提示词'
    });
  });

  app.post('/api/secrets/leases/:leaseId/revoke', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const leaseId = assertUuidParam((req.params as { leaseId: string }).leaseId, '租约 ID');
    const upd = await pool.query(
      `UPDATE secret_leases SET revoked_at = NOW()
       WHERE id = $1 AND company_id = $2 AND revoked_at IS NULL
       RETURNING id, secret_id, employee_id, revoked_at`,
      [leaseId, actor.companyId]
    );
    if (!upd.rowCount) return reply.code(404).send({ error: 'lease_not_found', message: '租约不存在或已吊销' });
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'secret.lease_revoked',
      actorId: actor.employeeId || null,
      entityType: 'secret_lease',
      entityId: leaseId,
      payload: { secretId: upd.rows[0].secret_id }
    });
    return { lease: upd.rows[0] };
  });

  // Credential Proxy: injects decrypted secret ONLY on server-side outbound request, redacts any echo!
  app.post('/api/secrets/proxy-request', async (req, reply) => {
    const actor = await resolveContext(req);
    const body = z.object({
      leaseToken: z.string().min(10),
      url: z.string().url(),
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']).optional().default('GET'),
      headers: z.record(z.string()).optional().default({}),
      bodyText: z.string().max(500_000).optional()
    }).parse(req.body);

    const tokenHash = hashToken(body.leaseToken.trim());
    const leaseRes = await pool.query(
      `SELECT l.*, s.name AS secret_name, s.encrypted_value, s.iv, s.auth_tag
       FROM secret_leases l
       JOIN secrets s ON s.id = l.secret_id
       WHERE l.lease_token_hash = $1 AND l.company_id = $2
       LIMIT 1`,
      [tokenHash, actor.companyId]
    );
    if (!leaseRes.rowCount) {
      return reply.code(401).send({ error: 'invalid_lease_token', message: '短期密钥租约令牌无效或不属于当前公司' });
    }
    const lease = leaseRes.rows[0];
    if (lease.revoked_at) {
      return reply.code(403).send({ error: 'lease_revoked', message: '短期密钥租约已被吊销' });
    }
    if (new Date(lease.expires_at).getTime() <= Date.now()) {
      return reply.code(403).send({ error: 'lease_expired', message: '短期密钥租约已过期' });
    }

    // Verify underlying employee grant is still active
    const activeGrant = await pool.query(
      `SELECT id FROM secret_grants WHERE secret_id = $1 AND employee_id = $2 AND revoked_at IS NULL LIMIT 1`,
      [lease.secret_id, lease.employee_id]
    );
    if (!activeGrant.rowCount) {
      return reply.code(403).send({ error: 'secret_grant_revoked', message: '底层员工密钥授权已吊销，代理请求已拦截' });
    }

    const parsedUrl = new URL(body.url);
    const scopeHosts = Array.isArray(lease.scope_hosts_json) ? (lease.scope_hosts_json as string[]) : [];
    if (!hostMatchesAllowlist(parsedUrl.hostname, scopeHosts)) {
      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'secret.proxy_host_blocked',
        actorId: lease.employee_id,
        entityType: 'secret_lease',
        entityId: lease.id,
        payload: { targetHost: parsedUrl.hostname, allowedHosts: scopeHosts }
      });
      return reply.code(403).send({
        error: 'proxy_host_not_allowed',
        message: `目标主机 ${parsedUrl.hostname} 不在当前密钥租约白名单（${scopeHosts.join(', ')}）内`
      });
    }

    // Atomically claim one usage slot
    const useUpd = await pool.query(
      `UPDATE secret_leases
       SET use_count = use_count + 1
       WHERE id = $1 AND use_count < max_uses AND revoked_at IS NULL AND expires_at > NOW()
       RETURNING use_count, max_uses`,
      [lease.id]
    );
    if (!useUpd.rowCount) {
      return reply.code(429).send({ error: 'lease_usage_exhausted', message: '短期密钥租约调用次数已耗尽或失效' });
    }

    const plaintext = decryptSecret({
      encryptedValue: String(lease.encrypted_value),
      iv: String(lease.iv),
      authTag: String(lease.auth_tag)
    });

    const outgoingHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(body.headers)) {
      const lower = k.toLowerCase();
      if (lower === 'host' || lower === 'connection' || lower === String(lease.inject_header).toLowerCase()) continue;
      outgoingHeaders[k] = v;
    }
    outgoingHeaders[String(lease.inject_header)] = `${String(lease.inject_prefix || '')}${plaintext}`;

    const result = await auditedFetch({
      companyId: actor.companyId,
      url: body.url,
      method: body.method,
      purpose: `secret_proxy:${lease.secret_name}`,
      headers: outgoingHeaders,
      body: body.bodyText,
      timeoutMs: 10000
    });

    const safeBody = result.bodyText ? redactSecret(result.bodyText, plaintext) : '';
    const safeReason = result.blockedReason ? redactSecret(result.blockedReason, plaintext) : undefined;

    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'secret.proxy_executed',
      actorId: lease.employee_id,
      entityType: 'secret_lease',
      entityId: lease.id,
      payload: {
        secretName: lease.secret_name,
        targetHost: parsedUrl.hostname,
        method: body.method,
        allowed: result.allowed,
        statusCode: result.statusCode ?? null,
        useCount: useUpd.rows[0].use_count
      }
    });

    if (!result.allowed) {
      return reply.code(403).send({
        error: 'egress_blocked',
        message: safeReason || '出站请求被安全策略拦截',
        allowed: false
      });
    }

    return {
      ok: true,
      allowed: true,
      statusCode: result.statusCode,
      bodyText: safeBody,
      redacted: result.bodyText !== safeBody,
      useCount: useUpd.rows[0].use_count,
      maxUses: useUpd.rows[0].max_uses
    };
  });
}
