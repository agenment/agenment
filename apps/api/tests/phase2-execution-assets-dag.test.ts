import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { resolveUpstreamTarget } from '@agenment/gateway';

const baseUrl = process.env.DATABASE_URL || 'postgresql://agenment:agenment_dev_pass@127.0.0.1:5439/agenment';
const testUrl =
  process.env.TEST_DATABASE_URL ||
  baseUrl.replace(/\/([^/?]+)(\?.*)?$/, '/agenment_test$2');
const adminUrl = baseUrl.replace(/\/([^/?]+)(\?.*)?$/, '/postgres$2');
const testDbName = new URL(testUrl).pathname.replace(/^\//, '');

process.env.DATABASE_URL = testUrl;
process.env.OPENMAUSBOT_URL = '';
process.env.DISABLE_RUNTIME_RECONCILER = 'true';
process.env.DISABLE_CRON_SCHEDULER = 'true';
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
const sub = (extra?: Record<string, string>) => ({ 'x-company-id': subId, ...extra });

test('P2-1. Artifact Vault 分层存储、在线预览解析、乐观锁版本 Diff、划区批注自动返工与虚拟文件空间', async () => {
  // 1. Upload a CSV table artifact (deliverable) + mount to virtual file space
  const csvRes = await app.inject({
    method: 'POST',
    url: '/api/artifacts',
    headers: hq(),
    payload: {
      title: '季度性能压测表',
      layer: 'deliverable',
      artifactType: 'table',
      filename: 'perf.csv',
      mimeType: 'text/csv',
      contentText: 'endpoint,p95_ms,qps\n/api/snapshot,18,1250\n/api/inbox,24,980\n',
      virtualPath: '/reports/q1/perf.csv'
    }
  });
  assert.equal(csvRes.statusCode, 201);
  const csvId = csvRes.json().artifact.id as string;

  const csvDetail = await app.inject({ method: 'GET', url: `/api/artifacts/${csvId}`, headers: hq() });
  assert.equal(csvDetail.statusCode, 200);
  assert.deepEqual(csvDetail.json().preview.table.headers, ['endpoint', 'p95_ms', 'qps']);
  assert.equal(csvDetail.json().preview.table.totalRows, 2);

  // Verify virtual file space & cross-tenant isolation
  const vfHq = await app.inject({ method: 'GET', url: '/api/virtual-files', headers: hq() });
  assert.equal(vfHq.statusCode, 200);
  assert.ok(vfHq.json().files.some((f: { virtual_path: string }) => f.virtual_path === '/reports/q1/perf.csv'));
  const vfSub = await app.inject({ method: 'GET', url: '/api/virtual-files', headers: sub() });
  assert.equal(vfSub.statusCode, 200);
  assert.ok(!vfSub.json().files.some((f: { virtual_path: string }) => f.virtual_path === '/reports/q1/perf.csv'));

  // 2. Upload SVG image linked to a work order in_review, verify CSP sandbox header & region annotation rework routing
  const empsRes = await app.inject({ method: 'GET', url: '/api/employees', headers: hq() });
  const emps = empsRes.json().employees as Array<{ id: string; role_type: string; title: string; is_human: boolean }>;
  const worker = emps.find((e) => !e.is_human && e.role_type === 'worker')!;
  const reviewer = emps.find((e) => e.role_type === 'reviewer' && e.id !== worker.id)!;

  const woCreate = await app.inject({
    method: 'POST',
    url: '/api/work-orders/intake',
    headers: hq(),
    payload: {
      title: '设计首页视觉稿',
      rawRequest: '产出首页高保真视觉图并接受划区评审',
      deliverableSpec: '首页 PNG/SVG 视觉图',
      dueAt: new Date(Date.now() + 86400_000).toISOString(),
      acceptanceCriteria: ['无未关闭视觉批注']
    }
  });
  const woId = woCreate.json().workOrder.id as string;
  await poolRef.query(
    `UPDATE work_orders SET assignee_id = $2, reviewer_id = $3, status = 'in_review' WHERE id = $1`,
    [woId, worker.id, reviewer.id]
  );

  const svgContent = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#18181b"/></svg>';
  const imgRes = await app.inject({
    method: 'POST',
    url: '/api/artifacts',
    headers: hq(),
    payload: {
      title: '首页视觉稿',
      layer: 'deliverable',
      artifactType: 'image',
      filename: 'home-mock.svg',
      mimeType: 'image/svg+xml',
      contentBase64: Buffer.from(svgContent, 'utf8').toString('base64'),
      workOrderId: woId
    }
  });
  assert.equal(imgRes.statusCode, 201);
  const imgId = imgRes.json().artifact.id as string;

  // Content endpoint must return safe nosniff + SVG CSP sandbox header
  const streamRes = await app.inject({ method: 'GET', url: `/api/artifacts/${imgId}/content`, headers: hq() });
  assert.equal(streamRes.statusCode, 200);
  assert.equal(streamRes.headers['x-content-type-options'], 'nosniff');
  assert.ok(String(streamRes.headers['content-security-policy'] || '').includes('sandbox'));

  // Cross-tenant access to artifact must fail 404
  const crossAccess = await app.inject({ method: 'GET', url: `/api/artifacts/${imgId}`, headers: sub() });
  assert.equal(crossAccess.statusCode, 404);

  // Create region annotation -> routes rework back to work order & assignee!
  const annRes = await app.inject({
    method: 'POST',
    url: `/api/artifacts/${imgId}/annotations`,
    headers: hq({ 'x-actor-id': reviewer.id }),
    payload: {
      annotationType: 'region',
      region: { x: 0.1, y: 0.2, w: 0.3, h: 0.25 },
      comment: '顶部导航按钮间距过挤，请增加 8px 留白',
      routeRework: true
    }
  });
  assert.equal(annRes.statusCode, 201);
  assert.equal(annRes.json().routedRework, true);
  assert.equal(annRes.json().workOrderReopened, true);
  const annId = annRes.json().annotation.id as string;

  // Verify Design role gate BLOCKS while open annotation exists, then PASSES after resolving!
  const designBlocked = await app.inject({
    method: 'POST',
    url: `/api/runtime/work-orders/${woId}/run-gates`,
    headers: hq(),
    payload: { gateProfile: 'design' }
  });
  assert.equal(designBlocked.statusCode, 200);
  assert.equal(designBlocked.json().allPassed, false);
  const blockedGate = designBlocked.json().results.find((r: { gateKey: string }) => r.gateKey === 'annotation_closure');
  assert.equal(blockedGate.status, 'blocked');

  // Resolve annotation
  const resolveRes = await app.inject({
    method: 'POST',
    url: `/api/artifacts/${imgId}/annotations/${annId}/resolve`,
    headers: hq(),
    payload: {}
  });
  assert.equal(resolveRes.statusCode, 200);
  assert.equal(resolveRes.json().remainingOpen, 0);

  const designPassed = await app.inject({
    method: 'POST',
    url: `/api/runtime/work-orders/${woId}/run-gates`,
    headers: hq(),
    payload: { gateProfile: 'design' }
  });
  assert.equal(designPassed.statusCode, 200);
  assert.equal(designPassed.json().allPassed, true);

  // 3. Optimistic lock on new artifact version + version diff
  const staleVer = await app.inject({
    method: 'POST',
    url: `/api/artifacts/${csvId}/versions`,
    headers: hq(),
    payload: { contentText: 'endpoint,p95_ms,qps\n/api/snapshot,12,1800\n', expectedVersion: 99 }
  });
  assert.equal(staleVer.statusCode, 409);

  const okVer = await app.inject({
    method: 'POST',
    url: `/api/artifacts/${csvId}/versions`,
    headers: hq(),
    payload: { contentText: 'endpoint,p95_ms,qps\n/api/snapshot,12,1800\n/api/inbox,19,1120\n', expectedVersion: 1 }
  });
  assert.equal(okVer.statusCode, 201);
  assert.equal(okVer.json().version.version_no, 2);

  const diffRes = await app.inject({ method: 'GET', url: `/api/artifacts/${csvId}/diff?from=1&to=2`, headers: hq() });
  assert.equal(diffRes.statusCode, 200);
  assert.ok(diffRes.json().additions >= 1);
  assert.ok(diffRes.json().deletions >= 1);
});

test('P2-2. 真实 Git Worktree 隔离、路径重叠预警、merge-tree 冲突预检与真实沙箱质量闸门 + CI 状态回写', async () => {
  const repoName = `agenment/p2-sandbox-${Date.now().toString(36)}`;
  const bindRes = await app.inject({
    method: 'POST',
    url: '/api/runtime/repos',
    headers: hq(),
    payload: { provider: 'github', repoFullName: repoName, defaultBranch: 'main' }
  });
  assert.equal(bindRes.statusCode, 201);
  const repoId = bindRes.json().repo.id as string;

  // Create work order & bind a GitHub PR link to test real CI writeback
  const emps = (await app.inject({ method: 'GET', url: '/api/employees', headers: hq() })).json().employees as Array<{ id: string; role_type: string; is_human: boolean }>;
  const eng = emps.find((e) => !e.is_human && e.role_type === 'worker')!;
  const rev = emps.find((e) => e.role_type === 'reviewer' && e.id !== eng.id)!;
  const woRes = await app.inject({
    method: 'POST',
    url: '/api/work-orders/intake',
    headers: hq(),
    payload: {
      title: '重构核心计算函数',
      rawRequest: '通过真实 worktree 修改函数并跑通沙箱单测',
      deliverableSpec: '通过全部沙箱单测与 Lint',
      dueAt: new Date(Date.now() + 86400_000).toISOString(),
      acceptanceCriteria: ['单元测试通过', '无合并冲突']
    }
  });
  const woId = woRes.json().workOrder.id as string;
  await poolRef.query(`UPDATE work_orders SET assignee_id = $2, reviewer_id = $3, status = 'in_progress' WHERE id = $1`, [woId, eng.id, rev.id]);

  const gitLinkRes = await app.inject({
    method: 'POST',
    url: '/api/git-links',
    headers: hq(),
    payload: {
      provider: 'github',
      repoFullName: repoName,
      branchName: 'feat/calc-a',
      prNumber: 42,
      workOrderId: woId
    }
  });
  assert.equal(gitLinkRes.statusCode, 201);
  const gitLinkId = gitLinkRes.json().gitLink.id as string;

  // Create two parallel worktrees touching the same file -> triggers overlap warning!
  const wtARes = await app.inject({
    method: 'POST',
    url: '/api/runtime/worktrees',
    headers: hq(),
    payload: { repoBindingId: repoId, workOrderId: woId, branchName: 'feat/calc-a', lockedPaths: ['src/index.mjs'] }
  });
  assert.equal(wtARes.statusCode, 201);
  const wtAId = wtARes.json().worktree.id as string;

  const wtBRes = await app.inject({
    method: 'POST',
    url: '/api/runtime/worktrees',
    headers: hq(),
    payload: { repoBindingId: repoId, branchName: 'feat/calc-b', lockedPaths: ['src/index.mjs'] }
  });
  assert.equal(wtBRes.statusCode, 201);
  const wtBId = wtBRes.json().worktree.id as string;
  assert.equal(wtBRes.json().pathWarnings.length, 1);
  assert.equal(wtBRes.json().worktree.status, 'conflict_detected');

  // Path traversal attempt inside worktree must be blocked
  const travRes = await app.inject({
    method: 'POST',
    url: `/api/runtime/worktrees/${wtAId}/files`,
    headers: hq(),
    payload: { files: [{ relativePath: '../../etc/evil.txt', content: 'nope' }] }
  });
  assert.equal(travRes.statusCode, 400);

  // Write BROKEN code into wtA -> REAL `node --test` fails -> gate blocked -> CI written back as `failure`!
  await app.inject({
    method: 'POST',
    url: `/api/runtime/worktrees/${wtAId}/files`,
    headers: hq(),
    payload: {
      files: [{ relativePath: 'src/index.mjs', content: 'export function add(a, b) {\n  return a - b;\n}\n' }],
      commitMessage: 'feat: broken add impl'
    }
  });
  const failGates = await app.inject({
    method: 'POST',
    url: `/api/runtime/work-orders/${woId}/run-gates`,
    headers: hq(),
    payload: { gateProfile: 'engineering', worktreeSessionId: wtAId }
  });
  assert.equal(failGates.statusCode, 200);
  assert.equal(failGates.json().allPassed, false);
  assert.equal(failGates.json().results[0].status, 'blocked');
  assert.notEqual(failGates.json().results[0].exitCode, 0);
  assert.equal(failGates.json().ciLinksUpdated, 1);

  const linkAfterFail = (await app.inject({ method: 'GET', url: `/api/git-links?workOrderId=${woId}`, headers: hq() })).json().gitLinks.find((l: { id: string }) => l.id === gitLinkId);
  assert.equal(linkAfterFail.ci_status, 'failure');

  // Fix code in wtA (modifying line 2 with a comment so wtA and wtB genuinely diverge on line 2!) -> ALL 4 REAL sandbox gates pass -> CI written back as `success`!
  await app.inject({
    method: 'POST',
    url: `/api/runtime/worktrees/${wtAId}/files`,
    headers: hq(),
    payload: {
      files: [{ relativePath: 'src/index.mjs', content: 'export function add(a, b) {\n  return (a + b); // branch-a implementation\n}\nexport function mul(a, b) {\n  return a * b;\n}\n' }],
      commitMessage: 'fix: restore add with branch-a marker and add mul'
    }
  });
  const passGates = await app.inject({
    method: 'POST',
    url: `/api/runtime/work-orders/${woId}/run-gates`,
    headers: hq(),
    payload: { gateProfile: 'engineering', worktreeSessionId: wtAId }
  });
  assert.equal(passGates.statusCode, 200);
  assert.equal(passGates.json().allPassed, true);
  assert.equal(passGates.json().results[0].exitCode, 0);
  assert.equal(passGates.json().results[1].exitCode, 0);
  assert.equal(passGates.json().results[2].exitCode, 0);
  assert.equal(passGates.json().results[3].exitCode, 0);

  const linkAfterPass = (await app.inject({ method: 'GET', url: `/api/git-links?workOrderId=${woId}`, headers: hq() })).json().gitLinks.find((l: { id: string }) => l.id === gitLinkId);
  assert.equal(linkAfterPass.ci_status, 'success');

  // Write conflicting edit in wtB & run REAL `git merge-tree` against feat/calc-a!
  await app.inject({
    method: 'POST',
    url: `/api/runtime/worktrees/${wtBId}/files`,
    headers: hq(),
    payload: {
      files: [{ relativePath: 'src/index.mjs', content: 'export function add(a, b) {\n  return Number(a) + Number(b) + 100;\n}\n' }],
      commitMessage: 'feat: conflicting edit on same line'
    }
  });
  const conflictCheck = await app.inject({
    method: 'POST',
    url: `/api/runtime/worktrees/${wtBId}/check-conflicts`,
    headers: hq(),
    payload: { againstBranch: 'feat/calc-a' }
  });
  assert.equal(conflictCheck.statusCode, 200);
  assert.equal(conflictCheck.json().hasConflicts, true);

  // Operations DLP gate detects leaked AWS key in evidence
  await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/evidence`,
    headers: hq(),
    payload: { evidenceType: 'data_source', title: '外发草稿', uriOrPath: 'doc://draft', contentExcerpt: 'AKIAIOSFODNN7EXAMPLE leaked key' }
  });
  const opsDlp = await app.inject({
    method: 'POST',
    url: `/api/runtime/work-orders/${woId}/run-gates`,
    headers: hq(),
    payload: { gateProfile: 'operations', writeBackCi: false }
  });
  assert.equal(opsDlp.statusCode, 200);
  assert.equal(opsDlp.json().allPassed, false);
  assert.equal(opsDlp.json().results.find((r: { gateKey: string }) => r.gateKey === 'dlp_compliance').status, 'blocked');

  // Clean up both worktrees cleanly
  assert.equal((await app.inject({ method: 'POST', url: `/api/runtime/worktrees/${wtAId}/cleanup`, headers: hq(), payload: {} })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: `/api/runtime/worktrees/${wtBId}/cleanup`, headers: hq(), payload: {} })).statusCode, 200);
});

test('P2-3. 运行时短期密钥租约签发、服务端代签注入、回显脱敏、主机白名单与吊销拦截', async () => {
  // Spin up local echo server that verifies Authorization header & deliberately echoes it back to test redaction!
  let receivedAuthHeader = '';
  const echoServer = http.createServer((req, res) => {
    receivedAuthHeader = String(req.headers.authorization || '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, echoedAuth: receivedAuthHeader }));
  });
  await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (echoServer.address() as { port: number }).port;

  try {
    const secretPlain = 'SUPER_SECRET_PROD_TOKEN_99887766';
    const secRes = await app.inject({
      method: 'POST',
      url: '/api/secrets',
      headers: hq(),
      payload: { name: `P2_PROXY_KEY_${Date.now()}`, value: secretPlain }
    });
    assert.equal(secRes.statusCode, 201);
    const secretId = secRes.json().secret.id as string;

    const emps = (await app.inject({ method: 'GET', url: '/api/employees', headers: hq() })).json().employees as Array<{ id: string; role_type: string; is_human: boolean }>;
    const emp = emps.find((e) => !e.is_human && e.role_type === 'worker')!;

    // Without secret_grant, issuing lease MUST be rejected 403
    const deniedLease = await app.inject({
      method: 'POST',
      url: `/api/secrets/${secretId}/lease`,
      headers: hq(),
      payload: { employeeId: emp.id, scopeHosts: ['127.0.0.1'], ttlSec: 120, maxUses: 2 }
    });
    assert.equal(deniedLease.statusCode, 403);

    // Grant secret to employee, then issue short-lived lease
    const grantRes = await app.inject({
      method: 'POST',
      url: `/api/secrets/${secretId}/grant`,
      headers: hq(),
      payload: { employeeId: emp.id }
    });
    assert.equal(grantRes.statusCode, 201);
    const grantId = grantRes.json().grant.id as string;

    const leaseRes = await app.inject({
      method: 'POST',
      url: `/api/secrets/${secretId}/lease`,
      headers: hq(),
      payload: { employeeId: emp.id, scopeHosts: ['127.0.0.1'], ttlSec: 120, maxUses: 2 }
    });
    assert.equal(leaseRes.statusCode, 201);
    const leaseToken = leaseRes.json().leaseToken as string;
    assert.ok(leaseToken.startsWith('agl_'));
    assert.ok(!JSON.stringify(leaseRes.json()).includes(secretPlain));

    // Proxy call to disallowed host MUST be blocked 403
    const hostBlocked = await app.inject({
      method: 'POST',
      url: '/api/secrets/proxy-request',
      headers: hq(),
      payload: { leaseToken, url: 'https://evil.example.com/steal', method: 'GET' }
    });
    assert.equal(hostBlocked.statusCode, 403);
    assert.equal(hostBlocked.json().error, 'proxy_host_not_allowed');

    // Proxy call to whitelisted echo server injects secret & REDACTS any echoed secret from response!
    const proxyOk = await app.inject({
      method: 'POST',
      url: '/api/secrets/proxy-request',
      headers: hq(),
      payload: { leaseToken, url: `http://127.0.0.1:${port}/probe`, method: 'GET' }
    });
    assert.equal(proxyOk.statusCode, 200);
    assert.equal(receivedAuthHeader, `Bearer ${secretPlain}`);
    assert.equal(proxyOk.json().redacted, true);
    assert.ok(!String(proxyOk.json().bodyText).includes(secretPlain));
    assert.ok(String(proxyOk.json().bodyText).includes('[REDACTED_SECRET]'));

    // Revoking underlying grant cascades to revoke active lease immediately!
    const revRes = await app.inject({
      method: 'POST',
      url: `/api/secrets/grants/${grantId}/revoke`,
      headers: hq(),
      payload: {}
    });
    assert.equal(revRes.statusCode, 200);

    const afterRevoke = await app.inject({
      method: 'POST',
      url: '/api/secrets/proxy-request',
      headers: hq(),
      payload: { leaseToken, url: `http://127.0.0.1:${port}/probe`, method: 'GET' }
    });
    assert.equal(afterRevoke.statusCode, 403);
  } finally {
    await new Promise<void>((resolve) => echoServer.close(() => resolve()));
  }
});

test('P2-4. 分布式 Cron 定时调度器多副本并发防重入与执行记录验证', async () => {
  const emps = (await app.inject({ method: 'GET', url: '/api/employees', headers: hq() })).json().employees as Array<{ id: string; role_type: string; is_human: boolean }>;
  const emp = emps.find((e) => !e.is_human)!;

  // Invalid cron expression rejected
  const badCron = await app.inject({
    method: 'POST',
    url: '/api/schedules',
    headers: hq(),
    payload: {
      employeeId: emp.id,
      title: '非法定时测试',
      cronExpr: 'not a cron',
      dayOfWeek: 0,
      startMinute: 540,
      endMinute: 600
    }
  });
  assert.equal(badCron.statusCode, 400);

  // Create valid schedule matching minute 15 of hour 09
  const createSched = await app.inject({
    method: 'POST',
    url: '/api/schedules',
    headers: hq(),
    payload: {
      employeeId: emp.id,
      title: `分布式定时巡检-${Date.now().toString(36)}`,
      cronExpr: '15 9 * * *',
      dayOfWeek: 0,
      startMinute: 540,
      endMinute: 570
    }
  });
  assert.equal(createSched.statusCode, 201);
  const schedId = createSched.json().schedule.id as string;

  // Simulate 3 concurrent horizontal replicas ticking the exact same 09:15 minute slot!
  const targetDate = new Date();
  targetDate.setHours(9, 15, 0, 0);
  targetDate.setDate(targetDate.getDate() + 3);
  const slotIso = targetDate.toISOString();

  const [t1, t2, t3] = await Promise.all([
    app.inject({ method: 'POST', url: '/api/schedules/tick', headers: hq(), payload: { atIso: slotIso } }),
    app.inject({ method: 'POST', url: '/api/schedules/tick', headers: hq(), payload: { atIso: slotIso } }),
    app.inject({ method: 'POST', url: '/api/schedules/tick', headers: hq(), payload: { atIso: slotIso } })
  ]);
  assert.equal(t1.statusCode, 200);
  assert.equal(t2.statusCode, 200);
  assert.equal(t3.statusCode, 200);

  const triggeredForThis = [t1, t2, t3]
    .flatMap((r) => (r.json().runs as Array<{ scheduleId: string }>) || [])
    .filter((run) => run.scheduleId === schedId);
  assert.equal(triggeredForThis.length, 1, 'Distributed lock must fire exactly ONCE across concurrent replicas!');

  const runsRes = await app.inject({ method: 'GET', url: `/api/schedules/${schedId}/runs`, headers: hq() });
  assert.equal(runsRes.statusCode, 200);
  assert.equal(runsRes.json().runs.length, 1);
  assert.equal(runsRes.json().runs[0].status, 'completed');
  assert.ok(runsRes.json().runs[0].triggered_work_order_id);
});

test('P2-5. 多步嵌套并行分支 + 真实异步产物挂起续跑 DAG 工作流引擎', async () => {
  const emps = (await app.inject({ method: 'GET', url: '/api/employees', headers: hq() })).json().employees as Array<{ id: string; code: string; role_type: string; is_human: boolean }>;
  const workers = emps.filter((e) => !e.is_human && e.role_type === 'worker');
  const reviewer = emps.find((e) => e.role_type === 'reviewer')!;
  const w1 = workers[0]!;
  const w2 = workers[1] || workers[0]!;

  // Multi-step parallel DAG:
  // start -> fork -> [Branch A: a1 (async) -> a2 (auto)] & [Branch B: b1 (async)] -> join -> synth -> review -> end
  const graph = {
    nodes: [
      { id: 'start', type: 'start', label: '开始', x: 0, y: 0, config: {} },
      { id: 'fork', type: 'parallel_fork', label: '并行分叉', x: 100, y: 0, config: { branches: ['a1', 'b1'] } },
      { id: 'a1', type: 'employee', label: '分支A-步骤1(异步)', x: 200, y: -60, config: { employeeCode: w1.code, asyncAwaitDeliverable: true, deliverableSpec: '前端原型' } },
      { id: 'a2', type: 'employee', label: '分支A-步骤2(自动续跑)', x: 320, y: -60, config: { employeeCode: w1.code, deliverableSpec: '前端联调打包' } },
      { id: 'b1', type: 'employee', label: '分支B-步骤1(异步)', x: 200, y: 60, config: { employeeCode: w2.code, asyncAwaitDeliverable: true, deliverableSpec: '后端接口契约' } },
      { id: 'join', type: 'parallel_join', label: '并行汇合', x: 450, y: 0, config: {} },
      { id: 'synth', type: 'employee', label: '整合发布包', x: 560, y: 0, config: { employeeCode: w1.code, deliverableSpec: '整合前后端交付物' } },
      { id: 'review', type: 'review', label: '独立质量验收', x: 680, y: 0, config: { reviewerCode: reviewer.code, maxLoops: 2 } },
      { id: 'end', type: 'end', label: '归档完成', x: 800, y: 0, config: {} }
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'fork' },
      { id: 'e2', source: 'fork', target: 'a1' },
      { id: 'e3', source: 'a1', target: 'a2' },
      { id: 'e4', source: 'a2', target: 'join' },
      { id: 'e5', source: 'fork', target: 'b1' },
      { id: 'e6', source: 'b1', target: 'join' },
      { id: 'e7', source: 'join', target: 'synth' },
      { id: 'e8', source: 'synth', target: 'review' },
      { id: 'e9', source: 'review', target: 'end' }
    ]
  };

  const created = await app.inject({
    method: 'POST',
    url: '/api/workflows',
    headers: hq(),
    payload: { name: `异步多步并行DAG-${Date.now().toString(36)}`, triggerType: 'manual', graph }
  });
  assert.equal(created.statusCode, 201);
  const wfId = created.json().workflow.id as string;

  const dry = await app.inject({
    method: 'POST',
    url: `/api/workflows/${wfId}/dry-run`,
    headers: hq(),
    payload: { simulateFirstReviewReject: false }
  });
  assert.equal(dry.statusCode, 200);
  assert.equal(dry.json().passed, true);

  const pub = await app.inject({ method: 'POST', url: `/api/workflows/${wfId}/publish`, headers: hq() });
  assert.equal(pub.statusCode, 200);

  // Production run suspends cleanly waiting for BOTH async branch outputs a1 & b1
  const trig = await app.inject({ method: 'POST', url: `/api/workflows/${wfId}/trigger`, headers: hq(), payload: {} });
  assert.equal(trig.statusCode, 200);
  assert.equal(trig.json().status, 'waiting_async_output');
  assert.deepEqual(trig.json().waitingNodeIds.sort(), ['a1', 'b1']);
  const runId = trig.json().runId as string;

  // Complete a1 -> Branch A automatically walks a2, run still waits on b1!
  const compA1 = await app.inject({
    method: 'POST',
    url: `/api/workflows/runs/${runId}/nodes/a1/complete`,
    headers: hq(),
    payload: { summary: '前端页面已完成并通过快照校验', outputPayload: { bundleKb: 188 } }
  });
  assert.equal(compA1.statusCode, 200);
  assert.equal(compA1.json().status, 'waiting_async_output');
  assert.deepEqual(compA1.json().remainingWaitingNodeIds, ['b1']);
  assert.ok(compA1.json().branchOutputs.a1);
  assert.ok(compA1.json().branchOutputs.a2, 'Multi-step branch A must advance automatically to a2!');

  // Complete b1 -> join merges ALL upstream outputs -> synth -> review -> end -> COMPLETED!
  const compB1 = await app.inject({
    method: 'POST',
    url: `/api/workflows/runs/${runId}/nodes/b1/complete`,
    headers: hq(),
    payload: { summary: '后端 OpenAPI 契约与单测已交付', outputPayload: { endpoints: 14 } }
  });
  assert.equal(compB1.statusCode, 200);
  assert.equal(compB1.json().status, 'completed');
  assert.equal(compB1.json().remainingWaitingNodeIds.length, 0);
  assert.ok(compB1.json().branchOutputs.b1);
  assert.ok(compB1.json().branchOutputs.synth);
  const reviewStep = (compB1.json().steps as Array<{ nodeId: string; status: string; detail: string }>).find((s) => s.nodeId === 'review');
  assert.equal(reviewStep?.status, 'completed');
  assert.ok(reviewStep?.detail.includes('审阅'));
});

test('P2-6. 边缘网关微服务路由映射与阶段二全表 PostgreSQL RLS 内核级隔离验证', async () => {
  const cfg = {
    identityAuthUrl: 'http://identity-auth:3101',
    ledgerRealtimeUrl: 'http://ledger-realtime:3102',
    artifactVaultUrl: 'http://artifact-vault:3104',
    runtimeExecUrl: 'http://runtime-exec:3105',
    orgDirectoryUrl: 'http://org-directory:3106',
    coreApiUrl: 'http://api:3103'
  };
  assert.equal(resolveUpstreamTarget('/api/artifacts', cfg).service, 'artifact-vault-svc');
  assert.equal(resolveUpstreamTarget('/api/virtual-files', cfg).service, 'artifact-vault-svc');
  assert.equal(resolveUpstreamTarget('/api/git-links/123/sync-ci', cfg).service, 'artifact-vault-svc');
  assert.equal(resolveUpstreamTarget('/api/runtime/repos', cfg).service, 'runtime-exec-svc');
  assert.equal(resolveUpstreamTarget('/api/runtime/worktrees/abc/check-conflicts', cfg).service, 'runtime-exec-svc');
  assert.equal(resolveUpstreamTarget('/api/runtime/work-orders/abc/run-gates', cfg).service, 'runtime-exec-svc');
  assert.equal(resolveUpstreamTarget('/api/schedules/tick', cfg).service, 'org-directory-svc');
  assert.equal(resolveUpstreamTarget('/api/virtual-teams', cfg).service, 'org-directory-svc');

  // Verify PostgreSQL kernel-level RLS isolates HQ artifacts from Sub tenant even without WHERE clause!
  const subCount = await withTenantTxRef(subId, async (client) => {
    const r = await client.query(`SELECT count(*)::int AS c FROM artifacts WHERE company_id = $1`, [hqId]);
    return Number(r.rows[0].c);
  });
  assert.equal(subCount, 0, 'PostgreSQL RLS must return 0 HQ artifacts when queried inside subId tenant transaction!');
});
