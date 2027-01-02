import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import {
  enqueueOutboxEvent,
  generateOpaqueToken,
  hashPassword,
  hashToken,
  verifyGatewayAssertion,
  verifyPassword,
  type GatewayPrincipal
} from '@agenment/service-kit';
import { formatDepartmentGroupLabel, formatDeskSlot } from '@agenment/shared';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_TTL_DAYS = Number(process.env.SESSION_TTL_DAYS || 14);
const COOKIE_NAME = 'agenment_session';

export interface IdentityRouteDeps {
  pool: pg.Pool;
}

export interface AuthenticatedSession {
  userId: string;
  email: string;
  username: string;
  displayName: string;
  isPlatformAdmin: boolean;
  sessionId: string;
  activeCompanyId: string | null;
  memberships: Array<{
    membershipId: string;
    companyId: string;
    companySlug: string;
    companyName: string;
    employeeId: string | null;
    employeeCode: string | null;
    employeeName: string | null;
    employeeTitle: string | null;
    roleType: string | null;
    orgRole: string;
    status: string;
  }>;
}

function getAuthMode(): 'demo' | 'production' {
  const raw = (process.env.AGENMENT_AUTH_MODE || 'demo').trim().toLowerCase();
  return raw === 'production' || raw === 'strict' ? 'production' : 'demo';
}

export function extractSessionToken(req: FastifyRequest): string | null {
  const auth = (req.headers.authorization || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    if (token.startsWith('agm_')) return token;
  }
  const queryToken = ((req.query as Record<string, string | undefined>)?.token || '').trim();
  if (queryToken.startsWith('agm_')) return queryToken;

  const cookieHeader = req.headers.cookie || '';
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === COOKIE_NAME) {
      const v = decodeURIComponent(part.slice(idx + 1).trim());
      if (v) return v;
    }
  }
  return null;
}

export async function lookupSessionByToken(
  pool: pg.Pool,
  rawToken: string
): Promise<AuthenticatedSession | null> {
  const tokenHash = hashToken(rawToken);
  const res = await pool.query(
    `SELECT s.id AS session_id, s.active_company_id,
            u.id AS user_id, u.email, u.username, u.display_name, u.is_platform_admin, u.status AS user_status
     FROM user_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1
       AND s.revoked_at IS NULL
       AND s.expires_at > NOW()
       AND u.status = 'active'
     LIMIT 1`,
    [tokenHash]
  );
  if (!res.rowCount) return null;
  const row = res.rows[0];
  const memRes = await pool.query(
    `SELECT m.id AS membership_id, m.company_id, m.employee_id, m.org_role, m.status,
            c.slug AS company_slug, c.name AS company_name,
            e.code AS employee_code, e.name AS employee_name, e.title AS employee_title, e.role_type
     FROM company_memberships m
     JOIN companies c ON c.id = m.company_id
     LEFT JOIN employees e ON e.id = m.employee_id AND e.active = TRUE
     WHERE m.user_id = $1 AND m.status = 'active'
     ORDER BY CASE m.org_role WHEN 'owner' THEN 1 WHEN 'admin' THEN 2 WHEN 'dept_manager' THEN 3 WHEN 'project_lead' THEN 4 WHEN 'auditor' THEN 5 ELSE 6 END, c.created_at ASC`,
    [row.user_id]
  );
  return {
    userId: row.user_id,
    email: row.email,
    username: row.username,
    displayName: row.display_name,
    isPlatformAdmin: Boolean(row.is_platform_admin),
    sessionId: row.session_id,
    activeCompanyId: row.active_company_id,
    memberships: memRes.rows.map((m) => ({
      membershipId: m.membership_id,
      companyId: m.company_id,
      companySlug: m.company_slug,
      companyName: m.company_name,
      employeeId: m.employee_id,
      employeeCode: m.employee_code,
      employeeName: m.employee_name,
      employeeTitle: m.employee_title,
      roleType: m.role_type,
      orgRole: m.org_role,
      status: m.status
    }))
  };
}

/**
 * Idempotently provisions default human accounts linked to seeded companies & starter roles
 * so multi-user login, multi-company membership, row-level visibility, and multi-level approvals work out of the box.
 */
export async function ensureDefaultIdentityUsers(pool: pg.Pool): Promise<void> {
  const defaultPassword = process.env.AGENMENT_DEFAULT_USER_PASSWORD?.trim() || 'agenment123';
  const defaultHash = await hashPassword(defaultPassword);

  const companiesRes = await pool.query(`SELECT id, slug FROM companies WHERE slug IN ('demo-hq', 'branch-ops')`);
  const hq = companiesRes.rows.find((c) => c.slug === 'demo-hq');
  const sub = companiesRes.rows.find((c) => c.slug === 'branch-ops');
  if (!hq) return;

  const hqEmps = (
    await pool.query(
      `SELECT id, code, name, role_type, title FROM employees WHERE company_id = $1 AND active = TRUE`,
      [hq.id]
    )
  ).rows as Array<{ id: string; code: string; name: string; role_type: string; title: string }>;

  const bossEmp = hqEmps.find((e) => e.role_type === 'boss') || hqEmps[0];
  const techLeadEmp =
    hqEmps.find((e) => e.role_type === 'manager' && /研发|技术/.test(e.title)) ||
    hqEmps.find((e) => e.role_type === 'manager');
  const auditorEmp =
    hqEmps.find((e) => e.role_type === 'reviewer' && /审计|安全|测试|检查/.test(e.title)) ||
    hqEmps.find((e) => e.role_type === 'reviewer');
  const memberEmp =
    hqEmps.find((e) => e.role_type === 'worker' && /渠道|运营|客户|前台/.test(e.title)) ||
    hqEmps.find((e) => e.role_type === 'worker');

  const presets: Array<{
    email: string;
    username: string;
    displayName: string;
    isPlatformAdmin: boolean;
    orgRole: string;
    employeeId?: string;
    alsoJoinSub?: boolean;
  }> = [
    {
      email: 'director@agenment.local',
      username: 'director',
      displayName: bossEmp?.name || '赵明远',
      isPlatformAdmin: true,
      orgRole: 'owner',
      employeeId: bossEmp?.id,
      alsoJoinSub: true
    },
    {
      email: 'lead@agenment.local',
      username: 'lead',
      displayName: techLeadEmp?.name || '陆沉',
      isPlatformAdmin: false,
      orgRole: 'dept_manager',
      employeeId: techLeadEmp?.id
    },
    {
      email: 'qa@agenment.local',
      username: 'qa',
      displayName: auditorEmp?.name || '苏衡',
      isPlatformAdmin: false,
      orgRole: 'auditor',
      employeeId: auditorEmp?.id
    },
    {
      email: 'ops@agenment.local',
      username: 'ops',
      displayName: memberEmp?.name || '夏迎',
      isPlatformAdmin: false,
      orgRole: 'member',
      employeeId: memberEmp?.id
    }
  ];

  for (const p of presets) {
    const uRes = await pool.query(
      `INSERT INTO users (email, username, display_name, password_hash, is_platform_admin)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (email) DO UPDATE SET updated_at = NOW()
       RETURNING id`,
      [p.email, p.username, p.displayName, defaultHash, p.isPlatformAdmin]
    );
    const userId = uRes.rows[0].id as string;

    await pool.query(
      `INSERT INTO company_memberships (user_id, company_id, employee_id, org_role, status)
       VALUES ($1, $2, $3, $4, 'active')
       ON CONFLICT (user_id, company_id) DO NOTHING`,
      [userId, hq.id, p.employeeId ?? null, p.orgRole]
    );

    if (p.alsoJoinSub && sub) {
      const subBoss = await pool.query(
        `SELECT id FROM employees WHERE company_id = $1 AND role_type = 'boss' AND active = TRUE LIMIT 1`,
        [sub.id]
      );
      await pool.query(
        `INSERT INTO company_memberships (user_id, company_id, employee_id, org_role, status)
         VALUES ($1, $2, $3, 'owner', 'active')
         ON CONFLICT (user_id, company_id) DO NOTHING`,
        [userId, sub.id, subBoss.rows[0]?.id ?? null]
      );
    }
  }
}

async function resolveCallerContext(
  pool: pg.Pool,
  req: FastifyRequest
): Promise<{
  companyId: string;
  userId: string | null;
  employeeId: string | null;
  roleType: string;
  orgRole: string;
  isPlatformAdmin: boolean;
  session: AuthenticatedSession | null;
}> {
  const asserted = verifyGatewayAssertion(req.headers);
  const rawToken = extractSessionToken(req);
  const session = rawToken ? await lookupSessionByToken(pool, rawToken) : null;

  const headerCompanyId = ((req.headers['x-company-id'] as string | undefined) || '').trim();
  const queryCompanyId = (((req.query as Record<string, string | undefined>)?.companyId) || '').trim();
  const requestedCompanyId = headerCompanyId || queryCompanyId || asserted?.companyId || session?.activeCompanyId || '';

  let companyId = '';
  if (requestedCompanyId && UUID_RE.test(requestedCompanyId)) {
    companyId = requestedCompanyId;
  } else if (session?.memberships[0]) {
    companyId = session.memberships[0].companyId;
  } else {
    const first = await pool.query(`SELECT id FROM companies ORDER BY created_at ASC LIMIT 1`);
    if (!first.rowCount) {
      throw Object.assign(new Error('尚未初始化公司'), { statusCode: 404, code: 'company_not_found' });
    }
    companyId = first.rows[0].id;
  }

  if (session) {
    const mem = session.memberships.find((m) => m.companyId === companyId);
    if (!mem && !session.isPlatformAdmin) {
      throw Object.assign(new Error('当前账号无权访问该公司'), { statusCode: 403, code: 'company_membership_required' });
    }
    return {
      companyId,
      userId: session.userId,
      employeeId: mem?.employeeId || null,
      roleType: mem?.roleType || (mem?.orgRole === 'owner' || mem?.orgRole === 'admin' ? 'boss' : mem?.orgRole === 'dept_manager' || mem?.orgRole === 'project_lead' ? 'manager' : mem?.orgRole === 'auditor' ? 'reviewer' : 'worker'),
      orgRole: mem?.orgRole || (session.isPlatformAdmin ? 'owner' : 'member'),
      isPlatformAdmin: session.isPlatformAdmin,
      session
    };
  }

  if (asserted && asserted.authSource !== 'demo' && asserted.companyId) {
    return {
      companyId: asserted.companyId,
      userId: asserted.userId || null,
      employeeId: asserted.employeeId || null,
      roleType: asserted.roleType || 'worker',
      orgRole: asserted.orgRole || 'member',
      isPlatformAdmin: Boolean(asserted.isPlatformAdmin),
      session: null
    };
  }

  if (getAuthMode() === 'production') {
    const expectedToken = process.env.AGENMENT_API_TOKEN?.trim();
    const auth = (req.headers.authorization || '').trim();
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    const [tokenPart, boundActor] = bearer.split(':');
    if (!expectedToken || tokenPart !== expectedToken) {
      throw Object.assign(new Error('生产模式下必须提供有效用户会话或访问令牌'), { statusCode: 401, code: 'unauthorized' });
    }
    const empRes = boundActor
      ? await pool.query(`SELECT id, role_type FROM employees WHERE company_id = $1 AND (id::text = $2 OR code = $2) AND active = TRUE LIMIT 1`, [companyId, boundActor])
      : await pool.query(`SELECT id, role_type FROM employees WHERE company_id = $1 AND role_type = 'boss' AND active = TRUE LIMIT 1`, [companyId]);
    return {
      companyId,
      userId: null,
      employeeId: empRes.rows[0]?.id || null,
      roleType: empRes.rows[0]?.role_type || 'boss',
      orgRole: empRes.rows[0]?.role_type === 'boss' ? 'owner' : 'member',
      isPlatformAdmin: empRes.rows[0]?.role_type === 'boss',
      session: null
    };
  }

  // Demo mode fallback: honor x-actor-id if provided, else company boss
  const headerActorId = ((req.headers['x-actor-id'] as string | undefined) || '').trim();
  const empRes = headerActorId
    ? await pool.query(`SELECT id, role_type FROM employees WHERE company_id = $1 AND (id::text = $2 OR code = $2) AND active = TRUE LIMIT 1`, [companyId, headerActorId])
    : await pool.query(`SELECT id, role_type FROM employees WHERE company_id = $1 AND active = TRUE ORDER BY CASE role_type WHEN 'boss' THEN 1 WHEN 'manager' THEN 2 ELSE 3 END, created_at ASC LIMIT 1`, [companyId]);

  const roleType = empRes.rows[0]?.role_type || 'boss';
  return {
    companyId,
    userId: null,
    employeeId: empRes.rows[0]?.id || null,
    roleType,
    orgRole: roleType === 'boss' ? 'owner' : roleType === 'manager' ? 'dept_manager' : roleType === 'reviewer' ? 'auditor' : 'member',
    isPlatformAdmin: roleType === 'boss',
    session: null
  };
}

async function createSessionForUser(
  pool: pg.Pool,
  userId: string,
  req: FastifyRequest,
  activeCompanyId?: string | null
): Promise<{ token: string; expiresAt: string; sessionId: string }> {
  const token = generateOpaqueToken('agm');
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 86400 * 1000);
  const res = await pool.query(
    `INSERT INTO user_sessions (user_id, token_hash, active_company_id, user_agent, ip_address, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      userId,
      tokenHash,
      activeCompanyId ?? null,
      String(req.headers['user-agent'] || '').slice(0, 240),
      String(req.ip || '').slice(0, 64),
      expiresAt.toISOString()
    ]
  );
  return { token, expiresAt: expiresAt.toISOString(), sessionId: res.rows[0].id };
}

export async function registerIdentityAuthRoutes(
  app: FastifyInstance,
  deps: IdentityRouteDeps
): Promise<void> {
  const { pool } = deps;

  // 1. Local email/username + password registration (with optional company invitation acceptance)
  app.post('/api/auth/register', async (req, reply) => {
    const body = z.object({
      email: z.string().email().max(120),
      username: z.string().min(2).max(40).regex(/^[a-zA-Z0-9._-]+$/),
      displayName: z.string().min(1).max(60),
      password: z.string().min(6).max(128),
      inviteToken: z.string().optional()
    }).parse(req.body);

    const passwordHash = await hashPassword(body.password);
    const emailNorm = body.email.trim().toLowerCase();
    const userNorm = body.username.trim().toLowerCase();

    const dup = await pool.query(`SELECT 1 FROM users WHERE email = $1 OR username = $2 LIMIT 1`, [emailNorm, userNorm]);
    if (dup.rowCount) {
      return reply.code(409).send({ error: 'account_exists', message: '该邮箱或用户名已注册' });
    }

    const client = await pool.connect();
    let userId = '';
    let joinedCompanyId: string | null = null;
    try {
      await client.query('BEGIN');
      const uRes = await client.query(
        `INSERT INTO users (email, username, display_name, password_hash)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, username, display_name, is_platform_admin`,
        [emailNorm, userNorm, body.displayName.trim(), passwordHash]
      );
      userId = uRes.rows[0].id;

      if (body.inviteToken?.trim()) {
        const invHash = hashToken(body.inviteToken.trim());
        const invRes = await client.query(
          `SELECT * FROM company_invitations
           WHERE token_hash = $1 AND status = 'pending' AND expires_at > NOW()
           FOR UPDATE`,
          [invHash]
        );
        if (!invRes.rowCount) {
          throw Object.assign(new Error('邀请链接无效或已过期'), { statusCode: 400, code: 'invalid_invitation' });
        }
        const inv = invRes.rows[0];
        joinedCompanyId = inv.company_id;

        // Provision human employee slot in the invited department (or first department)
        const deptRes = inv.department_id
          ? await client.query(`SELECT id, name, floor_no, (SELECT count(*)::int FROM employees e WHERE e.department_id = d.id AND e.active = TRUE) AS headcount FROM departments d WHERE id = $1 AND company_id = $2`, [inv.department_id, inv.company_id])
          : await client.query(`SELECT id, name, floor_no, (SELECT count(*)::int FROM employees e WHERE e.department_id = d.id AND e.active = TRUE) AS headcount FROM departments d WHERE company_id = $1 ORDER BY floor_no ASC LIMIT 1`, [inv.company_id]);
        let empId: string | null = null;
        if (deptRes.rowCount) {
          const dept = deptRes.rows[0];
          const empRole = inv.org_role === 'owner' || inv.org_role === 'admin' ? 'boss' : inv.org_role === 'dept_manager' || inv.org_role === 'project_lead' ? 'manager' : inv.org_role === 'auditor' ? 'reviewer' : 'worker';
          const empCode = `USR-${Date.now().toString().slice(-5)}`;
          const er = await client.query(
            `INSERT INTO employees (company_id, department_id, code, name, title, role_type, is_human, model_profile, fallback_models, allowed_tools, allowed_doc_scopes, monthly_budget_usd, desk_slot, system_prompt, omb_group_label)
             VALUES ($1,$2,$3,$4,$5,$6,TRUE,'human/director','[]'::jsonb,'["*"]'::jsonb,'["company_handbook"]'::jsonb,500,$7,$8,$9)
             RETURNING id`,
            [
              inv.company_id,
              dept.id,
              empCode,
              body.displayName.trim(),
              inv.org_role === 'auditor' ? '审计成员' : inv.org_role === 'dept_manager' ? '部门主管' : '团队成员',
              empRole,
              formatDeskSlot(Number(dept.floor_no), Number(dept.headcount || 0)),
              '通过邀请入组的真人员工',
              formatDepartmentGroupLabel(Number(dept.floor_no), String(dept.name))
            ]
          );
          empId = er.rows[0].id;
        }
        await client.query(
          `INSERT INTO company_memberships (user_id, company_id, employee_id, org_role, status)
           VALUES ($1, $2, $3, $4, 'active')
           ON CONFLICT (user_id, company_id) DO UPDATE SET org_role = EXCLUDED.org_role, status = 'active', employee_id = COALESCE(EXCLUDED.employee_id, company_memberships.employee_id)`,
          [userId, inv.company_id, empId, inv.org_role]
        );
        await client.query(
          `UPDATE company_invitations SET status = 'accepted', accepted_by = $2 WHERE id = $1`,
          [inv.id, userId]
        );
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    const sess = await createSessionForUser(pool, userId, req, joinedCompanyId);
    const full = await lookupSessionByToken(pool, sess.token);
    reply.header('set-cookie', `${COOKIE_NAME}=${encodeURIComponent(sess.token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_DAYS * 86400}`);
    return reply.code(201).send({
      token: sess.token,
      expiresAt: sess.expiresAt,
      user: {
        id: full!.userId,
        email: full!.email,
        username: full!.username,
        displayName: full!.displayName,
        isPlatformAdmin: full!.isPlatformAdmin
      },
      memberships: full!.memberships
    });
  });

  // 2. Local account sign-in
  app.post('/api/auth/login', async (req, reply) => {
    const body = z.object({
      account: z.string().min(1).max(120),
      password: z.string().min(1).max(128),
      companyId: z.string().uuid().optional()
    }).parse(req.body);

    const acc = body.account.trim().toLowerCase();
    const uRes = await pool.query(
      `SELECT id, email, username, display_name, password_hash, is_platform_admin, status
       FROM users
       WHERE (email = $1 OR username = $1)
       LIMIT 1`,
      [acc]
    );
    if (!uRes.rowCount) {
      return reply.code(401).send({ error: 'invalid_credentials', message: '账号或密码错误' });
    }
    const u = uRes.rows[0];
    if (u.status !== 'active') {
      return reply.code(403).send({ error: 'account_disabled', message: '该账号已停用' });
    }
    const ok = await verifyPassword(body.password, String(u.password_hash));
    if (!ok) {
      return reply.code(401).send({ error: 'invalid_credentials', message: '账号或密码错误' });
    }

    const sess = await createSessionForUser(pool, u.id, req, body.companyId ?? null);
    const full = await lookupSessionByToken(pool, sess.token);
    reply.header('set-cookie', `${COOKIE_NAME}=${encodeURIComponent(sess.token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_DAYS * 86400}`);
    return {
      token: sess.token,
      expiresAt: sess.expiresAt,
      user: {
        id: full!.userId,
        email: full!.email,
        username: full!.username,
        displayName: full!.displayName,
        isPlatformAdmin: full!.isPlatformAdmin
      },
      memberships: full!.memberships
    };
  });

  // 3. SSO callback (Feishu / WeCom / OIDC) with JIT user provisioning & external identity binding
  app.post('/api/auth/sso/callback', async (req, reply) => {
    const body = z.object({
      provider: z.enum(['feishu', 'wecom', 'oidc']),
      externalSubject: z.string().min(2).max(160),
      externalTenant: z.string().max(120).optional().default(''),
      email: z.string().email().max(120),
      displayName: z.string().min(1).max(60),
      ssoSecret: z.string().optional(),
      defaultCompanySlug: z.string().optional()
    }).parse(req.body);

    const configuredSecret = process.env.AGENMENT_SSO_CALLBACK_SECRET?.trim();
    if (configuredSecret && body.ssoSecret !== configuredSecret) {
      return reply.code(401).send({ error: 'invalid_sso_assertion', message: 'SSO 回调签名校验失败' });
    }
    if (getAuthMode() === 'production' && !configuredSecret) {
      return reply.code(503).send({ error: 'sso_not_configured', message: '生产环境尚未配置 AGENMENT_SSO_CALLBACK_SECRET' });
    }

    const emailNorm = body.email.trim().toLowerCase();
    const client = await pool.connect();
    let userId = '';
    try {
      await client.query('BEGIN');
      const idRes = await client.query(
        `SELECT user_id FROM user_identities WHERE provider = $1 AND external_subject = $2 LIMIT 1`,
        [body.provider, body.externalSubject]
      );
      if (idRes.rowCount) {
        userId = idRes.rows[0].user_id;
      } else {
        const existingUser = await client.query(`SELECT id FROM users WHERE email = $1 LIMIT 1`, [emailNorm]);
        if (existingUser.rowCount) {
          userId = existingUser.rows[0].id;
        } else {
          const randHash = await hashPassword(generateOpaqueToken('sso'));
          const uname = `${body.provider}_${emailNorm.split('@')[0].replace(/[^a-z0-9._-]/g, '')}_${Date.now().toString().slice(-4)}`;
          const created = await client.query(
            `INSERT INTO users (email, username, display_name, password_hash)
             VALUES ($1, $2, $3, $4) RETURNING id`,
            [emailNorm, uname, body.displayName.trim(), randHash]
          );
          userId = created.rows[0].id;
        }
        await client.query(
          `INSERT INTO user_identities (user_id, provider, external_subject, external_tenant, profile_json)
           VALUES ($1, $2, $3, $4, $5::jsonb)
           ON CONFLICT (provider, external_subject) DO NOTHING`,
          [userId, body.provider, body.externalSubject, body.externalTenant, JSON.stringify({ email: emailNorm, displayName: body.displayName })]
        );
      }

      if (body.defaultCompanySlug) {
        const compRes = await client.query(`SELECT id FROM companies WHERE slug = $1 LIMIT 1`, [body.defaultCompanySlug]);
        if (compRes.rowCount) {
          await client.query(
            `INSERT INTO company_memberships (user_id, company_id, org_role, status)
             VALUES ($1, $2, 'member', 'active')
             ON CONFLICT (user_id, company_id) DO NOTHING`,
            [userId, compRes.rows[0].id]
          );
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    const sess = await createSessionForUser(pool, userId, req);
    const full = await lookupSessionByToken(pool, sess.token);
    reply.header('set-cookie', `${COOKIE_NAME}=${encodeURIComponent(sess.token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_DAYS * 86400}`);
    return {
      provider: body.provider,
      token: sess.token,
      expiresAt: sess.expiresAt,
      user: {
        id: full!.userId,
        email: full!.email,
        username: full!.username,
        displayName: full!.displayName,
        isPlatformAdmin: full!.isPlatformAdmin
      },
      memberships: full!.memberships
    };
  });

  // 4. Current user & memberships across all companies
  app.get('/api/auth/me', async (req) => {
    const rawToken = extractSessionToken(req);
    const session = rawToken ? await lookupSessionByToken(pool, rawToken) : null;
    const authMode = getAuthMode();
    if (!session) {
      return {
        authenticated: false,
        authMode,
        user: null,
        memberships: []
      };
    }
    return {
      authenticated: true,
      authMode,
      sessionId: session.sessionId,
      user: {
        id: session.userId,
        email: session.email,
        username: session.username,
        displayName: session.displayName,
        isPlatformAdmin: session.isPlatformAdmin
      },
      memberships: session.memberships
    };
  });

  // 5. Logout & session revocation
  app.post('/api/auth/logout', async (req, reply) => {
    const rawToken = extractSessionToken(req);
    if (rawToken) {
      await pool.query(`UPDATE user_sessions SET revoked_at = NOW() WHERE token_hash = $1 AND revoked_at IS NULL`, [hashToken(rawToken)]);
    }
    reply.header('set-cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    return { ok: true };
  });

  app.get('/api/auth/sessions', async (req, reply) => {
    const rawToken = extractSessionToken(req);
    const session = rawToken ? await lookupSessionByToken(pool, rawToken) : null;
    if (!session) return reply.code(401).send({ error: 'unauthorized', message: '请先登录账号' });
    const res = await pool.query(
      `SELECT id, active_company_id, user_agent, ip_address, expires_at, created_at
       FROM user_sessions
       WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()
       ORDER BY created_at DESC`,
      [session.userId]
    );
    return { currentSessionId: session.sessionId, sessions: res.rows };
  });

  app.post('/api/auth/sessions/revoke-all', async (req, reply) => {
    const rawToken = extractSessionToken(req);
    const session = rawToken ? await lookupSessionByToken(pool, rawToken) : null;
    if (!session) return reply.code(401).send({ error: 'unauthorized', message: '请先登录账号' });
    const upd = await pool.query(
      `UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL RETURNING id`,
      [session.userId]
    );
    reply.header('set-cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    return { ok: true, revokedCount: upd.rowCount ?? 0 };
  });

  // 6. Internal token verification endpoint for agenment-gateway and ledger-realtime-svc
  app.post('/internal/auth/verify', async (req, reply) => {
    const body = z.object({
      token: z.string().min(4),
      companyId: z.string().optional()
    }).parse(req.body);

    const session = await lookupSessionByToken(pool, body.token);
    if (!session) {
      return reply.code(401).send({ valid: false, error: 'invalid_session' });
    }
    const targetCompanyId =
      body.companyId && UUID_RE.test(body.companyId)
        ? body.companyId
        : session.activeCompanyId || session.memberships[0]?.companyId || null;

    const membership = targetCompanyId
      ? session.memberships.find((m) => m.companyId === targetCompanyId) || null
      : null;

    if (targetCompanyId && !membership && !session.isPlatformAdmin) {
      return reply.code(403).send({ valid: false, error: 'company_membership_required' });
    }

    const principal: GatewayPrincipal = {
      userId: session.userId,
      username: session.username,
      displayName: session.displayName,
      isPlatformAdmin: session.isPlatformAdmin,
      companyId: targetCompanyId,
      employeeId: membership?.employeeId || null,
      employeeCode: membership?.employeeCode || null,
      orgRole: membership?.orgRole || (session.isPlatformAdmin ? 'owner' : 'member'),
      roleType:
        membership?.roleType ||
        (membership?.orgRole === 'owner' || membership?.orgRole === 'admin'
          ? 'boss'
          : membership?.orgRole === 'dept_manager' || membership?.orgRole === 'project_lead'
            ? 'manager'
            : membership?.orgRole === 'auditor'
              ? 'reviewer'
              : 'worker'),
      authSource: 'session'
    };

    return {
      valid: true,
      principal,
      allowedCompanyIds: session.memberships.map((m) => m.companyId)
    };
  });

  // 7. Team Invitations (create / list / accept)
  app.get('/api/companies/:companyId/invitations', async (req, reply) => {
    const caller = await resolveCallerContext(pool, req);
    const { companyId } = req.params as { companyId: string };
    if (!UUID_RE.test(companyId) || (companyId !== caller.companyId && !caller.isPlatformAdmin)) {
      return reply.code(403).send({ error: 'forbidden', message: '无权查看该公司邀请记录' });
    }
    const res = await pool.query(
      `SELECT id, company_id, department_id, email, org_role, status, expires_at, created_at
       FROM company_invitations
       WHERE company_id = $1
       ORDER BY created_at DESC LIMIT 50`,
      [companyId]
    );
    return { invitations: res.rows };
  });

  app.post('/api/companies/:companyId/invitations', async (req, reply) => {
    const caller = await resolveCallerContext(pool, req);
    if (!['owner', 'admin', 'dept_manager'].includes(caller.orgRole) && !caller.isPlatformAdmin) {
      return reply.code(403).send({ error: 'forbidden_role', message: '仅公司负责人或主管可发起团队邀请' });
    }
    const { companyId } = req.params as { companyId: string };
    if (!UUID_RE.test(companyId) || (companyId !== caller.companyId && !caller.isPlatformAdmin)) {
      return reply.code(403).send({ error: 'cross_company_forbidden', message: '无权向其他公司创建邀请' });
    }
    const body = z.object({
      email: z.union([z.literal(''), z.string().email()]).optional().default(''),
      departmentId: z.string().uuid().optional().nullable(),
      orgRole: z.enum(['admin', 'dept_manager', 'project_lead', 'member', 'auditor']).default('member'),
      expiresInHours: z.number().int().min(1).max(720).default(72)
    }).parse(req.body);

    const rawToken = generateOpaqueToken('inv');
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + body.expiresInHours * 3600 * 1000).toISOString();
    const res = await pool.query(
      `INSERT INTO company_invitations (company_id, department_id, email, org_role, token_hash, invited_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, company_id, department_id, email, org_role, status, expires_at, created_at`,
      [companyId, body.departmentId ?? null, body.email.trim().toLowerCase(), body.orgRole, tokenHash, caller.userId, expiresAt]
    );
    return reply.code(201).send({
      invitation: res.rows[0],
      inviteToken: rawToken
    });
  });

  app.post('/api/invitations/accept', async (req, reply) => {
    const rawSess = extractSessionToken(req);
    const session = rawSess ? await lookupSessionByToken(pool, rawSess) : null;
    if (!session) return reply.code(401).send({ error: 'unauthorized', message: '请先登录账号后再接受邀请' });

    const body = z.object({ inviteToken: z.string().min(8) }).parse(req.body);
    const invHash = hashToken(body.inviteToken.trim());

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const invRes = await client.query(
        `SELECT * FROM company_invitations WHERE token_hash = $1 AND status = 'pending' AND expires_at > NOW() FOR UPDATE`,
        [invHash]
      );
      if (!invRes.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'invalid_invitation', message: '邀请链接无效或已过期' });
      }
      const inv = invRes.rows[0];
      const mRes = await client.query(
        `INSERT INTO company_memberships (user_id, company_id, org_role, status)
         VALUES ($1, $2, $3, 'active')
         ON CONFLICT (user_id, company_id) DO UPDATE SET org_role = EXCLUDED.org_role, status = 'active', updated_at = NOW()
         RETURNING *`,
        [session.userId, inv.company_id, inv.org_role]
      );
      await client.query(
        `UPDATE company_invitations SET status = 'accepted', accepted_by = $2 WHERE id = $1`,
        [inv.id, session.userId]
      );
      await client.query('COMMIT');
      return { ok: true, membership: mRes.rows[0] };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // 8. Memberships list & atomic offboarding handover
  app.get('/api/memberships', async (req) => {
    const caller = await resolveCallerContext(pool, req);
    const res = await pool.query(
      `SELECT m.*, u.email, u.username, u.display_name, u.status AS user_status,
              e.code AS employee_code, e.name AS employee_name, e.title AS employee_title, e.role_type
       FROM company_memberships m
       JOIN users u ON u.id = m.user_id
       LEFT JOIN employees e ON e.id = m.employee_id
       WHERE m.company_id = $1
       ORDER BY m.status ASC, m.created_at ASC`,
      [caller.companyId]
    );
    return { memberships: res.rows };
  });

  app.post('/api/memberships/:id/handover', async (req, reply) => {
    const caller = await resolveCallerContext(pool, req);
    if (!['owner', 'admin'].includes(caller.orgRole) && !caller.isPlatformAdmin) {
      return reply.code(403).send({ error: 'forbidden_role', message: '仅公司管理员可执行离职交接与会话吊销' });
    }
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(400).send({ error: 'invalid_id', message: '成员 ID 无效' });
    const body = z.object({
      successorEmployeeId: z.string().uuid(),
      revokeAllUserSessions: z.boolean().optional().default(true),
      deactivateEmployee: z.boolean().optional().default(true),
      reason: z.string().max(300).optional().default('人员离职或调岗交接')
    }).parse(req.body);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const memRes = await client.query(
        `SELECT * FROM company_memberships WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, caller.companyId]
      );
      if (!memRes.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'membership_not_found', message: '成员记录不存在或不属于当前公司' });
      }
      const mem = memRes.rows[0];
      const succRes = await client.query(
        `SELECT id, name, code FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE`,
        [body.successorEmployeeId, caller.companyId]
      );
      if (!succRes.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'successor_not_found', message: '交接接任人不存在或不属于当前公司' });
      }

      await client.query(
        `UPDATE company_memberships SET status = 'offboarded', updated_at = NOW() WHERE id = $1`,
        [id]
      );

      let revokedSessions = 0;
      if (body.revokeAllUserSessions) {
        const sUpd = await client.query(
          `UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL RETURNING id`,
          [mem.user_id]
        );
        revokedSessions = sUpd.rowCount ?? 0;
      }

      let transferredOrders = 0;
      let transferredApprovals = 0;
      let transferredProjects = 0;
      let revokedSecrets = 0;
      let releasedLocks = 0;

      if (mem.employee_id) {
        const woUpd = await client.query(
          `UPDATE work_orders SET assignee_id = $3, updated_at = NOW()
           WHERE company_id = $1 AND assignee_id = $2 AND status NOT IN ('delivered')
           RETURNING id`,
          [caller.companyId, mem.employee_id, body.successorEmployeeId]
        );
        transferredOrders = woUpd.rowCount ?? 0;

        const apprUpd = await client.query(
          `UPDATE approval_request_steps SET assigned_approver_id = $3
           WHERE company_id = $1 AND assigned_approver_id = $2 AND status IN ('pending', 'waiting')
           RETURNING id`,
          [caller.companyId, mem.employee_id, body.successorEmployeeId]
        );
        await client.query(
          `UPDATE approval_requests SET assigned_approver_id = $3
           WHERE company_id = $1 AND assigned_approver_id = $2 AND status = 'pending'`,
          [caller.companyId, mem.employee_id, body.successorEmployeeId]
        );
        transferredApprovals = apprUpd.rowCount ?? 0;

        const prjUpd = await client.query(
          `UPDATE projects SET lead_employee_id = $3, updated_at = NOW()
           WHERE company_id = $1 AND lead_employee_id = $2
           RETURNING id`,
          [caller.companyId, mem.employee_id, body.successorEmployeeId]
        );
        transferredProjects = prjUpd.rowCount ?? 0;

        const secUpd = await client.query(
          `UPDATE secret_grants g SET revoked_at = NOW()
           FROM secrets s WHERE g.secret_id = s.id AND s.company_id = $1 AND g.employee_id = $2 AND g.revoked_at IS NULL
           RETURNING g.id`,
          [caller.companyId, mem.employee_id]
        );
        revokedSecrets = secUpd.rowCount ?? 0;

        await client.query(
          `UPDATE secret_leases SET revoked_at = NOW()
           WHERE company_id = $1 AND employee_id = $2 AND revoked_at IS NULL`,
          [caller.companyId, mem.employee_id]
        ).catch(() => undefined);

        const lockUpd = await client.query(
          `UPDATE resource_locks SET status = 'released', released_at = NOW()
           WHERE company_id = $1 AND holder_employee_id = $2 AND status = 'active'
           RETURNING id`,
          [caller.companyId, mem.employee_id]
        );
        releasedLocks = lockUpd.rowCount ?? 0;

        if (body.deactivateEmployee) {
          await client.query(`UPDATE employees SET active = FALSE, updated_at = NOW() WHERE id = $1 AND company_id = $2`, [mem.employee_id, caller.companyId]);
        }
      }

      const summary = {
        membershipId: id,
        userId: mem.user_id,
        successorEmployeeId: body.successorEmployeeId,
        revokedSessions,
        transferredOrders,
        transferredApprovals,
        transferredProjects,
        revokedSecrets,
        releasedLocks,
        reason: body.reason
      };

      await client.query(
        `INSERT INTO event_ledger (company_id, event_type, actor_id, entity_type, entity_id, payload_json)
         VALUES ($1, 'membership.offboarded_handover', $2, 'company_membership', $3, $4::jsonb)`,
        [caller.companyId, caller.employeeId, id, JSON.stringify(summary)]
      );
      await enqueueOutboxEvent(client, {
        companyId: caller.companyId,
        topic: `agenment.${caller.companyId}.org`,
        eventType: 'membership.offboarded_handover',
        payload: summary
      });

      await client.query('COMMIT');
      return { ok: true, handover: summary };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // 9. Out-of-office Approval Delegations
  app.get('/api/delegations', async (req) => {
    const caller = await resolveCallerContext(pool, req);
    const res = await pool.query(
      `SELECT d.*,
              f.name AS delegator_name, f.code AS delegator_code, f.title AS delegator_title,
              t.name AS delegate_name, t.code AS delegate_code, t.title AS delegate_title
       FROM approval_delegations d
       JOIN employees f ON f.id = d.delegator_employee_id
       JOIN employees t ON t.id = d.delegate_employee_id
       WHERE d.company_id = $1 AND d.active = TRUE
       ORDER BY d.created_at DESC`,
      [caller.companyId]
    );
    return { delegations: res.rows };
  });

  app.post('/api/delegations', async (req, reply) => {
    const caller = await resolveCallerContext(pool, req);
    const body = z.object({
      delegatorEmployeeId: z.string().uuid().optional(),
      delegateEmployeeId: z.string().uuid(),
      reason: z.string().max(240).optional().default('请假期间审批委托'),
      startsAt: z.string().optional(),
      endsAt: z.string()
    }).parse(req.body);

    const delegatorId = body.delegatorEmployeeId || caller.employeeId;
    if (!delegatorId) return reply.code(400).send({ error: 'delegator_required', message: '请指定委托人岗位' });
    if (delegatorId !== caller.employeeId && !['owner', 'admin'].includes(caller.orgRole) && !caller.isPlatformAdmin) {
      return reply.code(403).send({ error: 'forbidden', message: '仅本人或管理员可设置审批委托' });
    }
    if (delegatorId === body.delegateEmployeeId) {
      return reply.code(400).send({ error: 'self_delegation_forbidden', message: '不能将审批委托给自己' });
    }

    const check = await pool.query(
      `SELECT id FROM employees WHERE company_id = $1 AND id IN ($2, $3) AND active = TRUE`,
      [caller.companyId, delegatorId, body.delegateEmployeeId]
    );
    if ((check.rowCount ?? 0) < 2) {
      return reply.code(404).send({ error: 'employee_not_found', message: '委托人或代理人不属于当前公司' });
    }

    const startsAt = body.startsAt ? new Date(body.startsAt).toISOString() : new Date().toISOString();
    const endsAt = new Date(body.endsAt).toISOString();
    const res = await pool.query(
      `INSERT INTO approval_delegations (company_id, delegator_employee_id, delegate_employee_id, reason, starts_at, ends_at, active)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE)
       RETURNING *`,
      [caller.companyId, delegatorId, body.delegateEmployeeId, body.reason, startsAt, endsAt]
    );
    return reply.code(201).send({ delegation: res.rows[0] });
  });

  app.delete('/api/delegations/:id', async (req, reply) => {
    const caller = await resolveCallerContext(pool, req);
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(400).send({ error: 'invalid_id' });
    const upd = await pool.query(
      `UPDATE approval_delegations SET active = FALSE WHERE id = $1 AND company_id = $2 RETURNING id`,
      [id, caller.companyId]
    );
    if (!upd.rowCount) return reply.code(404).send({ error: 'delegation_not_found' });
    return { ok: true };
  });

  // 10. Multi-level Approval Chains CRUD
  app.get('/api/approval-chains', async (req) => {
    const caller = await resolveCallerContext(pool, req);
    const res = await pool.query(
      `SELECT * FROM approval_chains WHERE company_id = $1 ORDER BY action_type ASC, priority ASC, min_amount_usd DESC`,
      [caller.companyId]
    );
    return { chains: res.rows };
  });

  app.post('/api/approval-chains', async (req, reply) => {
    const caller = await resolveCallerContext(pool, req);
    if (!['owner', 'admin', 'dept_manager'].includes(caller.orgRole) && !caller.isPlatformAdmin) {
      return reply.code(403).send({ error: 'forbidden_role', message: '仅管理员或主管可配置多级审批链' });
    }
    const body = z.object({
      name: z.string().min(2).max(120),
      actionType: z.string().min(2).max(64),
      minAmountUsd: z.number().min(0).optional().default(0),
      projectId: z.string().uuid().nullable().optional(),
      departmentId: z.string().uuid().nullable().optional(),
      priority: z.number().int().min(1).max(1000).optional().default(50),
      steps: z.array(
        z.object({
          stepOrder: z.number().int().min(1),
          label: z.string().min(1).max(80),
          approverType: z.enum(['project_lead', 'dept_manager', 'security_auditor', 'boss', 'employee']),
          employeeId: z.string().uuid().optional()
        })
      ).min(1).max(6)
    }).parse(req.body);

    const res = await pool.query(
      `INSERT INTO approval_chains (company_id, name, action_type, min_amount_usd, project_id, department_id, steps_json, priority, enabled)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,TRUE)
       RETURNING *`,
      [
        caller.companyId,
        body.name.trim(),
        body.actionType.trim(),
        body.minAmountUsd,
        body.projectId ?? null,
        body.departmentId ?? null,
        JSON.stringify(body.steps),
        body.priority
      ]
    );
    return reply.code(201).send({ chain: res.rows[0] });
  });
}
