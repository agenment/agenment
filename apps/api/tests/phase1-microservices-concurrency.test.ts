import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import WebSocket from 'ws';

const baseUrl = process.env.DATABASE_URL || 'postgresql://agenment:agenment_dev_pass@127.0.0.1:5439/agenment';
const testUrl =
  process.env.TEST_DATABASE_URL ||
  baseUrl.replace(/\/([^/?]+)(\?.*)?$/, '/agenment_test$2');
const adminUrl = baseUrl.replace(/\/([^/?]+)(\?.*)?$/, '/postgres$2');
const testDbName = new URL(testUrl).pathname.replace(/^\//, '');

process.env.DATABASE_URL = testUrl;
process.env.OPENMAUSBOT_URL = '';
process.env.DISABLE_RUNTIME_RECONCILER = 'true';
process.env.NODE_ENV = 'test';

let hqId = '';
let subId = '';
let app: Awaited<ReturnType<typeof import('../src/app.js').buildApp>>['app'];
let poolRef: typeof import('../src/db/pool.js').pool;
let withTenantTxRef: typeof import('../src/db/pool.js').withTenantTx;

test.before(async () => {
  const adminClient = new pg.Client({ connectionString: adminUrl });
  await adminClient.connect();
  const exists = await adminClient.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [testDbName]);
  if (!exists.rowCount) {
    await adminClient.query(`CREATE DATABASE "${testDbName}"`);
  }
  await adminClient.end();

  const { buildApp } = await import('../src/app.js');
  const { runMigrations } = await import('../src/db/migrate.js');
  const { seedDatabase } = await import('../src/db/seed.js');
  const { pool, withTenantTx } = await import('../src/db/pool.js');
  poolRef = pool;
  withTenantTxRef = withTenantTx;

  await runMigrations();
  const seeded = await seedDatabase();
  hqId = seeded.primaryCompanyId;
  subId = seeded.secondaryCompanyId;
  const built = await buildApp();
  app = built.app;
  await app.ready();
});

test.after(async () => {
  if (app) await app.close();
  if (poolRef) await poolRef.end();
});

const hq = (extra?: Record<string, string>) => ({ 'x-company-id': hqId, ...extra });

test('P1. 自然人账号体系、跨双司兼任、SSO 回调、邀请入组与会话即时吊销', async () => {
  // 1. Default director logs in and holds active memberships in BOTH demo-hq & branch-ops
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { account: 'director@agenment.local', password: 'agenment123' }
  });
  assert.equal(loginRes.statusCode, 200);
  const directorToken = loginRes.json().token as string;
  assert.ok(directorToken.startsWith('agm_'));
  assert.ok(loginRes.json().memberships.length >= 2);

  // 2. Non-admin member (ops) only sees companies they belong to on GET /api/companies
  const opsLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { account: 'ops@agenment.local', password: 'agenment123' }
  });
  assert.equal(opsLogin.statusCode, 200);
  const opsToken = opsLogin.json().token as string;
  const opsCompanies = await app.inject({
    method: 'GET',
    url: '/api/companies',
    headers: { authorization: `Bearer ${opsToken}` }
  });
  assert.equal(opsCompanies.statusCode, 200);
  assert.equal(opsCompanies.json().companies.length, 1);
  assert.equal(opsCompanies.json().companies[0].id, hqId);

  // 3. Ops user cannot access branch-ops (403 company_membership_required)
  const opsSubForbidden = await app.inject({
    method: 'GET',
    url: '/api/employees',
    headers: { authorization: `Bearer ${opsToken}`, 'x-company-id': subId }
  });
  assert.equal(opsSubForbidden.statusCode, 403);
  assert.equal(opsSubForbidden.json().error, 'company_membership_required');

  // 4. Feishu SSO callback JIT provisions user & binds identity
  const ssoEmail = `sso-${Date.now()}@example.com`;
  const ssoRes = await app.inject({
    method: 'POST',
    url: '/api/auth/sso/callback',
    payload: {
      provider: 'feishu',
      externalSubject: `ou_test_${Date.now()}`,
      email: ssoEmail,
      displayName: '飞书单点成员',
      defaultCompanySlug: 'demo-hq'
    }
  });
  assert.equal(ssoRes.statusCode, 200);
  assert.ok(ssoRes.json().token.startsWith('agm_'));

  // 5. Invite link onboarding creates new user + human employee slot, then logout revokes session immediately
  const invRes = await app.inject({
    method: 'POST',
    url: `/api/companies/${hqId}/invitations`,
    headers: { authorization: `Bearer ${directorToken}`, 'x-company-id': hqId },
    payload: { orgRole: 'member', expiresInHours: 24 }
  });
  assert.equal(invRes.statusCode, 201);
  const inviteToken = invRes.json().inviteToken as string;

  const regRes = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      email: `invitee-${Date.now()}@example.com`,
      username: `invitee_${Date.now().toString().slice(-5)}`,
      displayName: '受邀研发成员',
      password: 'password123',
      inviteToken
    }
  });
  assert.equal(regRes.statusCode, 201);
  const invUserToken = regRes.json().token as string;
  assert.equal(regRes.json().memberships.length, 1);

  const logoutRes = await app.inject({
    method: 'POST',
    url: '/api/auth/logout',
    headers: { authorization: `Bearer ${invUserToken}` }
  });
  assert.equal(logoutRes.statusCode, 200);
  const afterLogout = await app.inject({
    method: 'GET',
    url: '/api/employees',
    headers: { authorization: `Bearer ${invUserToken}`, 'x-company-id': hqId }
  });
  assert.equal(afterLogout.statusCode, 401);
});

test('P2. 生产模式 /api/companies 鉴权、部门与项目行级隔离及 PostgreSQL RLS 内核兜底', async () => {
  const prevMode = process.env.AGENMENT_AUTH_MODE;
  const prevTok = process.env.AGENMENT_API_TOKEN;
  try {
    process.env.AGENMENT_AUTH_MODE = 'production';
    process.env.AGENMENT_API_TOKEN = 'prod-phase1-token';

    // Unauthenticated GET /api/companies blocked in production mode
    const anonCompanies = await app.inject({ method: 'GET', url: '/api/companies' });
    assert.equal(anonCompanies.statusCode, 401);

    // Real user session token works in production mode
    const opsLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { account: 'ops@agenment.local', password: 'agenment123' }
    });
    const opsToken = opsLogin.json().token as string;
    const authCompanies = await app.inject({
      method: 'GET',
      url: '/api/companies',
      headers: { authorization: `Bearer ${opsToken}` }
    });
    assert.equal(authCompanies.statusCode, 200);
    assert.equal(authCompanies.json().companies.length, 1);
  } finally {
    if (prevMode === undefined) delete process.env.AGENMENT_AUTH_MODE;
    else process.env.AGENMENT_AUTH_MODE = prevMode;
    if (prevTok === undefined) delete process.env.AGENMENT_API_TOKEN;
    else process.env.AGENMENT_API_TOKEN = prevTok;
  }

  // Row-level visibility: finance-scoped handbook hidden from ops worker, visible to boss
  const secretHbTitle = `财务核心风控台账-${Date.now()}`;
  await app.inject({
    method: 'POST',
    url: '/api/handbooks',
    headers: hq(),
    payload: { category: '财务机密', scopeTag: 'finance', title: secretHbTitle, content: '仅财务与高管可见' }
  });
  const opsLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { account: 'ops@agenment.local', password: 'agenment123' }
  });
  const opsToken = opsLogin.json().token as string;
  const opsHandbooks = await app.inject({
    method: 'GET',
    url: '/api/handbooks',
    headers: { authorization: `Bearer ${opsToken}`, 'x-company-id': hqId }
  });
  assert.ok(!opsHandbooks.json().handbooks.some((h: { title: string }) => h.title === secretHbTitle));

  const bossHandbooks = await app.inject({ method: 'GET', url: '/api/handbooks', headers: hq() });
  assert.ok(bossHandbooks.json().handbooks.some((h: { title: string }) => h.title === secretHbTitle));

  // PostgreSQL Row-Level Security kernel check: inside subId tenant tx, querying hqId rows MUST return 0!
  const leakedCount = await withTenantTxRef(subId, async (client) => {
    const r = await client.query(`SELECT count(*)::int AS c FROM employees WHERE company_id = $1`, [hqId]);
    return Number(r.rows[0].c);
  });
  assert.equal(leakedCount, 0, 'PostgreSQL FORCE RLS must block cross-tenant reads inside tenant transaction');
});

test('P3. 多级审批链流转、请假审批委托代批与离职原子交接', async () => {
  const emps = (await app.inject({ method: 'GET', url: '/api/employees', headers: hq() })).json().employees as Array<{
    id: string;
    code: string;
    role_type: string;
  }>;
  const boss = emps.find((e) => e.code === 'EMP-001')!;
  const pmo = emps.find((e) => e.code === 'EMP-002')!;
  const devLead = emps.find((e) => e.code === 'EMP-006')!;
  const backend = emps.find((e) => e.code === 'EMP-008')!;
  const qaLead = emps.find((e) => e.code === 'EMP-010')!;

  // 1. Backend requests spend_money -> matches 2-step chain: Step 1 dept_manager (EMP-006), Step 2 boss (EMP-001)
  const reqRes = await app.inject({
    method: 'POST',
    url: '/api/approvals/request',
    headers: hq({ 'x-actor-id': backend.id }),
    payload: { actionType: 'spend_money', amountUsd: 1200, summary: '多级审批实测：申请集群节点扩容' }
  });
  assert.equal(reqRes.statusCode, 202);
  const approvalId = reqRes.json().approval.id as string;
  assert.equal(reqRes.json().approval.total_steps, 2);

  // Unauthorized worker (EMP-008) cannot approve Step 1 -> 403
  const badApprove = await app.inject({
    method: 'POST',
    url: `/api/approvals/${approvalId}/decide`,
    headers: hq({ 'x-actor-id': backend.id }),
    payload: { decision: 'approved' }
  });
  assert.equal(badApprove.statusCode, 403);

  // Step 1: Dev Lead (EMP-006) approves -> advances to Step 2 (Boss), approval stays pending!
  const step1Res = await app.inject({
    method: 'POST',
    url: `/api/approvals/${approvalId}/decide`,
    headers: hq({ 'x-actor-id': devLead.id }),
    payload: { decision: 'approved', note: '部门主管初审通过' }
  });
  assert.equal(step1Res.statusCode, 200);
  assert.equal(step1Res.json().stepAdvanced, true);
  assert.equal(step1Res.json().approval.status, 'pending');
  assert.equal(step1Res.json().approval.current_step_order, 2);

  // 2. Boss sets out-of-office approval delegation to PMO (EMP-002)
  const delRes = await app.inject({
    method: 'POST',
    url: '/api/delegations',
    headers: hq({ 'x-actor-id': boss.id }),
    payload: {
      delegateEmployeeId: pmo.id,
      reason: '出差委托项目统筹经理代批',
      endsAt: new Date(Date.now() + 86400 * 1000).toISOString()
    }
  });
  assert.equal(delRes.statusCode, 201);
  const delegationId = delRes.json().delegation.id as string;

  // Delegate (PMO) sees delegated approval in Personal Inbox!
  const pmoInbox = await app.inject({
    method: 'GET',
    url: '/api/inbox',
    headers: hq({ 'x-actor-id': pmo.id })
  });
  assert.equal(pmoInbox.statusCode, 200);
  assert.ok(pmoInbox.json().pendingApprovals.some((a: { id: string; is_delegated: boolean }) => a.id === approvalId && a.is_delegated));

  // Delegate approves Step 2 on Boss's behalf -> completes final approval & records delegatedFromId!
  const step2Res = await app.inject({
    method: 'POST',
    url: `/api/approvals/${approvalId}/decide`,
    headers: hq({ 'x-actor-id': pmo.id }),
    payload: { decision: 'approved', note: '受托代批放行' }
  });
  assert.equal(step2Res.statusCode, 200);
  assert.equal(step2Res.json().approval.status, 'approved');
  assert.equal(step2Res.json().delegatedFromId, boss.id);

  // Clean up delegation
  await app.inject({ method: 'DELETE', url: `/api/delegations/${delegationId}`, headers: hq({ 'x-actor-id': boss.id }) });

  // 3. Atomic offboarding handover: create temp user via invite, assign a work order, then handover to qaLead
  const dirLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { account: 'director@agenment.local', password: 'agenment123' }
  });
  const dirTok = dirLogin.json().token as string;
  const inv = (
    await app.inject({
      method: 'POST',
      url: `/api/companies/${hqId}/invitations`,
      headers: { authorization: `Bearer ${dirTok}`, 'x-company-id': hqId },
      payload: { orgRole: 'member' }
    })
  ).json();
  const reg = (
    await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: `offboard-${Date.now()}@example.com`,
        username: `off_${Date.now().toString().slice(-5)}`,
        displayName: '待离职成员',
        password: 'password123',
        inviteToken: inv.inviteToken
      }
    })
  ).json();
  const memId = reg.memberships[0].membershipId as string;
  const empId = reg.memberships[0].employeeId as string;
  const offToken = reg.token as string;

  // Create work order assigned to the soon-to-offboard employee
  const wo = (
    await app.inject({
      method: 'POST',
      url: '/api/work-orders/intake',
      headers: hq(),
      payload: {
        title: '离职交接工单验证',
        rawRequest: '验证离职原子交接',
        deliverableSpec: '交接记录',
        dueAt: new Date(Date.now() + 86400 * 1000).toISOString(),
        acceptanceCriteria: ['平滑转移给接任人']
      }
    })
  ).json().workOrder;
  await app.inject({
    method: 'POST',
    url: `/api/work-orders/${wo.id}/dispatch`,
    headers: hq(),
    payload: { assigneeId: empId, reviewerId: qaLead.id, autoExecute: true }
  });

  const handoverRes = await app.inject({
    method: 'POST',
    url: `/api/memberships/${memId}/handover`,
    headers: { authorization: `Bearer ${dirTok}`, 'x-company-id': hqId },
    payload: { successorEmployeeId: backend.id, reason: '离职交接测试' }
  });
  assert.equal(handoverRes.statusCode, 200);
  assert.ok(handoverRes.json().handover.revokedSessions >= 1);
  assert.ok(handoverRes.json().handover.transferredOrders >= 1);

  // Offboarded user's session is immediately revoked (401)
  const revokedCheck = await app.inject({
    method: 'GET',
    url: '/api/employees',
    headers: { authorization: `Bearer ${offToken}`, 'x-company-id': hqId }
  });
  assert.equal(revokedCheck.statusCode, 401);
});

test('P4. 同岗不同人互审放行、乐观锁防并发覆盖、虚拟项目组与个人通知降噪', async () => {
  const depts = (await app.inject({ method: 'GET', url: '/api/departments', headers: hq() })).json().departments as Array<{ id: string; code: string }>;
  const techDept = depts.find((d) => d.code === 'tech')!;
  const emps = (await app.inject({ method: 'GET', url: '/api/employees', headers: hq() })).json().employees as Array<{ id: string; code: string; title: string }>;
  const backend1 = emps.find((e) => e.code === 'EMP-008')!;

  // 1. Hire a second 后端工程师 (same title as EMP-008) -> distinct actors CAN now peer-review each other!
  const peer = (
    await app.inject({
      method: 'POST',
      url: '/api/employees',
      headers: hq(),
      payload: {
        departmentId: techDept.id,
        code: `EMP-BE2-${Date.now().toString().slice(-4)}`,
        name: '林码',
        title: backend1.title,
        roleType: 'worker'
      }
    })
  ).json().employee;

  const peerWo = (
    await app.inject({
      method: 'POST',
      url: '/api/work-orders/intake',
      headers: hq(),
      payload: {
        title: '同岗互审验证工单',
        rawRequest: '验证两名不同后端工程师可互审',
        deliverableSpec: '代码与日志',
        dueAt: new Date(Date.now() + 86400 * 1000).toISOString(),
        acceptanceCriteria: ['同岗不同人放行']
      }
    })
  ).json().workOrder;

  const peerDispatch = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${peerWo.id}/dispatch`,
    headers: hq(),
    payload: { assigneeId: backend1.id, reviewerId: peer.id, autoExecute: true }
  });
  assert.equal(peerDispatch.statusCode, 200);
  await app.inject({ method: 'DELETE', url: `/api/employees/${peer.id}`, headers: hq() });

  // 2. Optimistic locking on projects returns 409 version_conflict when stale expectedVersion sent
  const prj = (
    await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: hq(),
      payload: { name: `乐观锁项目-${Date.now()}` }
    })
  ).json().project;
  assert.equal(prj.version, 1);

  const okPatch = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${prj.id}`,
    headers: hq(),
    payload: { summary: '第一次合法更新', expectedVersion: 1 }
  });
  assert.equal(okPatch.statusCode, 200);
  assert.equal(okPatch.json().project.version, 2);

  const stalePatch = await app.inject({
    method: 'PATCH',
    url: `/api/projects/${prj.id}`,
    headers: hq(),
    payload: { summary: '陈旧版本覆盖应被拦', expectedVersion: 1 }
  });
  assert.equal(stalePatch.statusCode, 409);
  assert.equal(stalePatch.json().error, 'version_conflict');

  // 3. Cross-department virtual team creation & member lookup
  const vtRes = await app.inject({
    method: 'POST',
    url: '/api/virtual-teams',
    headers: hq(),
    payload: {
      code: `squad-${Date.now().toString().slice(-4)}`,
      name: '跨部门并发攻关组',
      purpose: '联动产品、研发与测试推进多人底盘',
      memberIds: [backend1.id]
    }
  });
  assert.equal(vtRes.statusCode, 201);
  const vtList = await app.inject({ method: 'GET', url: '/api/virtual-teams', headers: hq() });
  assert.ok(vtList.json().virtualTeams.some((t: { id: string }) => t.id === vtRes.json().virtualTeam.id));

  // 4. Notification preferences save & read back
  const prefRes = await app.inject({
    method: 'PUT',
    url: '/api/notifications/preferences',
    headers: hq({ 'x-actor-id': backend1.id }),
    payload: { scopeType: 'global', scopeId: 'all', mode: 'mentions_only' }
  });
  assert.equal(prefRes.statusCode, 200);
  assert.equal(prefRes.json().preference.mode, 'mentions_only');
});

test('P5. 真实四微服务联调：Gateway 路由鉴权、Outbox 扇出 300ms WebSocket 合并、读投影缓存失效与 429 限流', async () => {
  const { buildIdentityAuthApp } = await import('@agenment/identity-auth');
  const { buildLedgerRealtimeApp } = await import('@agenment/ledger-realtime');
  const { buildGatewayApp } = await import('@agenment/gateway');
  const { buildApp } = await import('../src/app.js');

  const prevDisable = process.env.DISABLE_EMBEDDED_GATEWAY_ROUTES;
  process.env.DISABLE_EMBEDDED_GATEWAY_ROUTES = 'true';

  const idSvc = await buildIdentityAuthApp({ pool: poolRef });
  const rtSvc = await buildLedgerRealtimeApp({ pool: poolRef, outboxIntervalMs: 80, wsBatchWindowMs: 120 });
  const coreSvc = await buildApp();

  await idSvc.app.listen({ port: 0, host: '127.0.0.1' });
  await rtSvc.app.listen({ port: 0, host: '127.0.0.1' });
  await coreSvc.app.listen({ port: 0, host: '127.0.0.1' });

  const idPort = (idSvc.app.server.address() as { port: number }).port;
  const rtPort = (rtSvc.app.server.address() as { port: number }).port;
  const corePort = (coreSvc.app.server.address() as { port: number }).port;

  const gw = await buildGatewayApp({
    identityAuthUrl: `http://127.0.0.1:${idPort}`,
    ledgerRealtimeUrl: `http://127.0.0.1:${rtPort}`,
    coreApiUrl: `http://127.0.0.1:${corePort}`,
    userRateLimitPerMin: 25,
    tenantRateLimitPerMin: 100
  });
  await gw.app.listen({ port: 0, host: '127.0.0.1' });
  const gwPort = (gw.app.server.address() as { port: number }).port;
  const gwBase = `http://127.0.0.1:${gwPort}`;

  try {
    // 1. Gateway readiness verifies all 3 downstream microservices
    const readyRes = await fetch(`${gwBase}/readyz`);
    assert.equal(readyRes.status, 200);
    const readyJson = (await readyRes.json()) as { ok: boolean; checks: Record<string, boolean> };
    assert.equal(readyJson.ok, true);
    assert.equal(readyJson.checks['identity-auth-svc'], true);
    assert.equal(readyJson.checks['ledger-realtime-svc'], true);
    assert.equal(readyJson.checks['core-api-svc'], true);

    // 2. Login routed through gateway -> identity-auth-svc
    const loginRes = await fetch(`${gwBase}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: 'director@agenment.local', password: 'agenment123' })
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.headers.get('x-agenment-upstream'), 'identity-auth-svc');
    const { token } = (await loginRes.json()) as { token: string };

    // 3. Snapshot routed through gateway -> ledger-realtime-svc: first MISS, second HIT!
    const snap1 = await fetch(`${gwBase}/api/building/snapshot`, {
      headers: { authorization: `Bearer ${token}`, 'x-company-id': hqId }
    });
    assert.equal(snap1.status, 200);
    assert.equal(snap1.headers.get('x-agenment-upstream'), 'ledger-realtime-svc');
    assert.equal(snap1.headers.get('x-projection-cache'), 'MISS');

    const snap2 = await fetch(`${gwBase}/api/building/snapshot`, {
      headers: { authorization: `Bearer ${token}`, 'x-company-id': hqId }
    });
    assert.equal(snap2.status, 200);
    assert.equal(snap2.headers.get('x-projection-cache'), 'HIT');

    // 4. WebSocket via gateway -> ledger-realtime-svc receives coalesced ledger.batch when core-api mutates state!
    const ws = new WebSocket(`ws://127.0.0.1:${gwPort}/ws/events?companyId=${hqId}&token=${encodeURIComponent(token)}`);
    const received: Array<{ type: string; count?: number }> = [];
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WS connect timeout')), 4000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string; count?: number };
        received.push(msg);
        if (msg.type === 'connected') {
          clearTimeout(t);
          resolve();
        }
      });
      ws.on('error', reject);
    });

    // Trigger 2 mutations via gateway -> core-api-svc -> transactional outbox -> ledger-realtime-svc -> WS batch
    const m1 = await fetch(`${gwBase}/api/projects`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'x-company-id': hqId, 'content-type': 'application/json' },
      body: JSON.stringify({ name: `网关穿透项目A-${Date.now()}` })
    });
    assert.equal(m1.status, 201);
    assert.equal(m1.headers.get('x-agenment-upstream'), 'core-api-svc');

    await rtSvc.outboxRelay.flushOnce();

    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Expected ledger.batch on WS')), 3000);
      const check = () => {
        if (received.some((m) => m.type === 'ledger.batch')) {
          clearTimeout(t);
          resolve();
        }
      };
      check();
      ws.on('message', () => check());
    });
    ws.close();

    // After outbox event invalidated cache, next snapshot MUST be a fresh MISS!
    const snap3 = await fetch(`${gwBase}/api/building/snapshot`, {
      headers: { authorization: `Bearer ${token}`, 'x-company-id': hqId }
    });
    assert.equal(snap3.headers.get('x-projection-cache'), 'MISS');

    // 5. Rate limiter enforces 429 rate_limit_exceeded cleanly
    let hit429 = false;
    for (let i = 0; i < 30; i++) {
      const r = await fetch(`${gwBase}/api/inbox/summary`, {
        headers: { authorization: `Bearer ${token}`, 'x-company-id': hqId }
      });
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true, 'Gateway must enforce per-user token-bucket 429 rate limiting');
  } finally {
    if (prevDisable === undefined) delete process.env.DISABLE_EMBEDDED_GATEWAY_ROUTES;
    else process.env.DISABLE_EMBEDDED_GATEWAY_ROUTES = prevDisable;
    await gw.app.close();
    await coreSvc.app.close();
    await rtSvc.app.close();
    await idSvc.app.close();
  }
});
