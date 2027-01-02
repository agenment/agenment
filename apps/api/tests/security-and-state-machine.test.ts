import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';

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
  const { pool } = await import('../src/db/pool.js');
  poolRef = pool;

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

test('B1. 鉴权加固：非法公司头、伪造/跨司身份头与生产令牌模式拦截', async () => {
  // 1. Non-UUID x-company-id returns 400 (never 500 PG syntax error)
  const badComp = await app.inject({ method: 'GET', url: '/api/employees', headers: { 'x-company-id': 'not-a-uuid' } });
  assert.equal(badComp.statusCode, 400);
  assert.equal(badComp.json().error, 'invalid_company_id');

  // 2. Non-existent company UUID returns 404
  const missingComp = await app.inject({
    method: 'GET',
    url: '/api/employees',
    headers: { 'x-company-id': crypto.randomUUID() }
  });
  assert.equal(missingComp.statusCode, 404);
  assert.equal(missingComp.json().error, 'company_not_found');

  // 3. Random fake UUID x-actor-id MUST return 401 (never escalate to virtual boss!)
  const fakeActorSecret = await app.inject({
    method: 'POST',
    url: '/api/secrets',
    headers: hq({ 'x-actor-id': crypto.randomUUID() }),
    payload: { name: 'SHOULD_FAIL_SECRET', value: 'bad' }
  });
  assert.equal(fakeActorSecret.statusCode, 401);
  assert.equal(fakeActorSecret.json().error, 'invalid_actor');

  // 4. HQ employee used against Subsidiary company returns 401
  const hqEmps = (await app.inject({ method: 'GET', url: '/api/employees', headers: hq() })).json().employees;
  const hqBoss = hqEmps.find((e: { code: string }) => e.code === 'EMP-001');
  const crossActor = await app.inject({
    method: 'GET',
    url: '/api/employees',
    headers: sub({ 'x-actor-id': hqBoss.id })
  });
  assert.equal(crossActor.statusCode, 401);
  assert.equal(crossActor.json().error, 'invalid_actor');

  // 5. Production auth mode rejects unauthenticated calls & client actor override
  const prevMode = process.env.AGENMENT_AUTH_MODE;
  const prevToken = process.env.AGENMENT_API_TOKEN;
  try {
    process.env.AGENMENT_AUTH_MODE = 'production';
    process.env.AGENMENT_API_TOKEN = 'prod-secret-token-xyz';

    const noToken = await app.inject({ method: 'GET', url: '/api/employees', headers: hq() });
    assert.equal(noToken.statusCode, 401);

    const spoofAttempt = await app.inject({
      method: 'GET',
      url: '/api/employees',
      headers: hq({ authorization: 'Bearer prod-secret-token-xyz', 'x-actor-id': hqBoss.id })
    });
    assert.equal(spoofAttempt.statusCode, 403);
    assert.equal(spoofAttempt.json().error, 'actor_override_forbidden');

    const validProd = await app.inject({
      method: 'GET',
      url: '/api/auth/context',
      headers: hq({ authorization: `Bearer prod-secret-token-xyz:${hqBoss.code}` })
    });
    assert.equal(validProd.statusCode, 200);
    assert.equal(validProd.json().allowPerspectiveSwitch, false);
    assert.equal(validProd.json().actor.code, 'EMP-001');
  } finally {
    if (prevMode === undefined) delete process.env.AGENMENT_AUTH_MODE;
    else process.env.AGENMENT_AUTH_MODE = prevMode;
    if (prevToken === undefined) delete process.env.AGENMENT_API_TOKEN;
    else process.env.AGENMENT_API_TOKEN = prevToken;
  }
});

test('B2. 多租户跨公司破坏链全部阻断（删员工、改配置、冻工单、密钥授权、工作流版本、分租户备份）', async () => {
  const hqEmps = (await app.inject({ method: 'GET', url: '/api/employees', headers: hq() })).json().employees;
  const subEmps = (await app.inject({ method: 'GET', url: '/api/employees', headers: sub() })).json().employees;
  const hqEmp006 = hqEmps.find((e: { code: string }) => e.code === 'EMP-006');
  const subOps = subEmps.find((e: { code: string }) => e.code === 'SUB-002');

  // Count HQ active secret grants before cross-company DELETE attempt
  const grantsBeforeRes = await poolRef.query(
    `SELECT count(*)::int AS c FROM secret_grants g
     JOIN secrets s ON s.id = g.secret_id
     WHERE s.company_id = $1 AND g.employee_id = $2 AND g.revoked_at IS NULL`,
    [hqId, hqEmp006.id]
  );
  const grantsBefore = Number(grantsBeforeRes.rows[0].c);

  // Subsidiary boss tries to delete HQ EMP-006 -> 404 AND zero grants revoked!
  const crossDel = await app.inject({ method: 'DELETE', url: `/api/employees/${hqEmp006.id}`, headers: sub() });
  assert.equal(crossDel.statusCode, 404);
  const grantsAfterRes = await poolRef.query(
    `SELECT count(*)::int AS c FROM secret_grants g
     JOIN secrets s ON s.id = g.secret_id
     WHERE s.company_id = $1 AND g.employee_id = $2 AND g.revoked_at IS NULL`,
    [hqId, hqEmp006.id]
  );
  assert.equal(Number(grantsAfterRes.rows[0].c), grantsBefore);

  // Subsidiary tries to PATCH HQ settings -> 403 cross_company_forbidden
  const crossSettings = await app.inject({
    method: 'PATCH',
    url: `/api/companies/${hqId}/settings`,
    headers: sub(),
    payload: { staleThresholdSec: 999 }
  });
  assert.equal(crossSettings.statusCode, 403);
  assert.equal(crossSettings.json().error, 'cross_company_forbidden');

  // Subsidiary tries to escalate HQ work order -> 404
  const hqOrders = (await app.inject({ method: 'GET', url: '/api/work-orders', headers: hq() })).json().workOrders;
  const hqWo2 = hqOrders.find((w: { code: string }) => w.code === 'WO-2026-002');
  const crossEsc = await app.inject({
    method: 'POST',
    url: '/api/escalations',
    headers: sub(),
    payload: { workOrderId: hqWo2.id, reasonType: 'question', message: '跨租户冻单攻击' }
  });
  assert.equal(crossEsc.statusCode, 404);

  // Subsidiary tries to grant HQ secret to its own employee -> 404
  const hqSecrets = (await app.inject({ method: 'GET', url: '/api/secrets', headers: hq() })).json().secrets;
  const crossGrant = await app.inject({
    method: 'POST',
    url: `/api/secrets/${hqSecrets[0].id}/grant`,
    headers: sub(),
    payload: { employeeId: subOps.id }
  });
  assert.equal(crossGrant.statusCode, 404);

  // Subsidiary tries to read HQ workflow versions -> 404
  const hqWorkflows = (await app.inject({ method: 'GET', url: '/api/workflows', headers: hq() })).json().workflows;
  const crossWfVer = await app.inject({
    method: 'GET',
    url: `/api/workflows/${hqWorkflows[0].id}/versions`,
    headers: sub()
  });
  assert.equal(crossWfVer.statusCode, 404);

  // Subsidiary cannot export full-DB backup (403), CAN export company-scoped backup & cannot restore HQ backup
  const subFullBackup = await app.inject({
    method: 'POST',
    url: '/api/backup/export',
    headers: sub(),
    payload: { scope: 'full' }
  });
  assert.equal(subFullBackup.statusCode, 403);
  assert.equal(subFullBackup.json().error, 'superadmin_required');

  const hqCompanyBackup = await app.inject({
    method: 'POST',
    url: '/api/backup/export',
    headers: hq(),
    payload: { scope: 'company' }
  });
  assert.equal(hqCompanyBackup.statusCode, 201);
  const subRestoreHq = await app.inject({
    method: 'POST',
    url: '/api/backup/restore',
    headers: sub(),
    payload: { snapshotId: hqCompanyBackup.json().snapshot.id }
  });
  assert.equal(subRestoreHq.statusCode, 403);

  // Subsidiary default approval policies exist -> spend_money must be gated (202)!
  const subAppr = await app.inject({
    method: 'POST',
    url: '/api/approvals/request',
    headers: sub({ 'x-actor-id': subOps.id }),
    payload: { actionType: 'spend_money', summary: '子公司 GPU 扩容审批测试' }
  });
  assert.equal(subAppr.statusCode, 202);
  assert.equal(subAppr.json().gated, true);
});

test('B3. 飞书回调鉴权、终态锁死、双待批防提前解锁与超时过期扫描', async () => {
  const hqEmps = (await app.inject({ method: 'GET', url: '/api/employees', headers: hq() })).json().employees;
  const worker = hqEmps.find((e: { code: string }) => e.code === 'EMP-008');
  const reviewer = hqEmps.find((e: { code: string }) => e.code === 'EMP-010');

  // Create & dispatch a dedicated work order for multi-approval + Feishu test
  const wo = (await app.inject({
    method: 'POST',
    url: '/api/work-orders/intake',
    headers: hq(),
    payload: {
      title: '双审批与飞书回调加固验证',
      rawRequest: '验证双待批与飞书鉴权',
      deliverableSpec: '验证报告',
      dueAt: new Date(Date.now() + 86400000).toISOString(),
      acceptanceCriteria: ['审批通过后看板联动恢复']
    }
  })).json().workOrder;
  await app.inject({
    method: 'POST',
    url: `/api/work-orders/${wo.id}/dispatch`,
    headers: hq(),
    payload: { assigneeId: worker.id, reviewerId: reviewer.id }
  });

  // Raise TWO pending approvals on the same work order
  const a1 = (await app.inject({
    method: 'POST',
    url: '/api/approvals/request',
    headers: hq({ 'x-actor-id': worker.id }),
    payload: { actionType: 'code_merge', workOrderId: wo.id, summary: '第 1 条审批' }
  })).json().approval;
  const a2 = (await app.inject({
    method: 'POST',
    url: '/api/approvals/request',
    headers: hq({ 'x-actor-id': worker.id }),
    payload: { actionType: 'external_message', workOrderId: wo.id, summary: '第 2 条审批' }
  })).json().approval;

  // Worker calling Feishu card-action -> 403 forbidden_role with Chinese role label!
  const workerCard = await app.inject({
    method: 'POST',
    url: '/api/feishu/card-action',
    headers: hq({ 'x-actor-id': worker.id }),
    payload: { approvalId: a1.id, decision: 'approved' }
  });
  assert.equal(workerCard.statusCode, 403);
  assert.ok(workerCard.json().message.includes('施工员工'));

  // FEISHU_VERIFY_TOKEN enforcement when configured
  const prevToken = process.env.FEISHU_VERIFY_TOKEN;
  try {
    process.env.FEISHU_VERIFY_TOKEN = 'feishu-verify-secret-999';
    const badTok = await app.inject({
      method: 'POST',
      url: '/api/feishu/card-action',
      headers: hq(),
      payload: { approvalId: a1.id, decision: 'approved', token: 'wrong-token' }
    });
    assert.equal(badTok.statusCode, 401);

    // Boss approves 1st approval with valid token -> work order MUST remain waiting_approval because a2 is still pending!
    const ok1 = await app.inject({
      method: 'POST',
      url: '/api/feishu/card-action',
      headers: hq(),
      payload: { approvalId: a1.id, decision: 'approved', token: 'feishu-verify-secret-999' }
    });
    assert.equal(ok1.statusCode, 200);
    assert.equal(ok1.json().workOrderState.status, 'waiting_approval');

    // Re-deciding a1 as rejected -> MUST fail 400 already_decided!
    const overwrite = await app.inject({
      method: 'POST',
      url: '/api/feishu/card-action',
      headers: hq(),
      payload: { approvalId: a1.id, decision: 'rejected', token: 'feishu-verify-secret-999' }
    });
    assert.equal(overwrite.statusCode, 400);
    assert.equal(overwrite.json().error, 'already_decided');

    // Boss approves 2nd approval -> BOTH work_orders AND work_items resume in_progress!
    const ok2 = await app.inject({
      method: 'POST',
      url: '/api/feishu/card-action',
      headers: hq(),
      payload: { approvalId: a2.id, decision: 'approved', token: 'feishu-verify-secret-999' }
    });
    assert.equal(ok2.statusCode, 200);
    assert.equal(ok2.json().workOrderState.status, 'in_progress');
    const wiAfter = await poolRef.query(`SELECT status FROM work_items WHERE work_order_id = $1`, [wo.id]);
    assert.equal(wiAfter.rows[0].status, 'in_progress');
  } finally {
    if (prevToken === undefined) delete process.env.FEISHU_VERIFY_TOKEN;
    else process.env.FEISHU_VERIFY_TOKEN = prevToken;
  }

  // Approval timeout expiration scanner (auto_reject_after_min -> expired)
  const expAppr = (await app.inject({
    method: 'POST',
    url: '/api/approvals/request',
    headers: hq({ 'x-actor-id': worker.id }),
    payload: { actionType: 'spend_money', summary: '超时审批验证' }
  })).json().approval;
  await poolRef.query(
    `UPDATE approval_requests SET created_at = NOW() - INTERVAL '3 days' WHERE id = $1`,
    [expAppr.id]
  );
  const scanRes = await app.inject({ method: 'POST', url: '/api/approvals/scan-expired', headers: hq() });
  assert.equal(scanRes.statusCode, 200);
  assert.ok(scanRes.json().expiredCount >= 1);
  const expCheck = await poolRef.query(`SELECT status FROM approval_requests WHERE id = $1`, [expAppr.id]);
  assert.equal(expCheck.rows[0].status, 'expired');
});

test('B4. 质量闸门防绕过、异岗强校验、终态防倒退与看板同步', async () => {
  const hqEmps = (await app.inject({ method: 'GET', url: '/api/employees', headers: hq() })).json().employees;
  const worker13 = hqEmps.find((e: { code: string }) => e.code === 'EMP-008');
  const worker12 = hqEmps.find((e: { code: string }) => e.code === 'EMP-007');
  const reviewer05 = hqEmps.find((e: { code: string }) => e.code === 'EMP-010');

  const wo = (await app.inject({
    method: 'POST',
    url: '/api/work-orders/intake',
    headers: hq(),
    payload: {
      title: '闸门与看板防绕过实测',
      rawRequest: '验证看板拖拽不能绕过四道闸门',
      deliverableSpec: '测试记录',
      dueAt: new Date(Date.now() + 86400000).toISOString(),
      acceptanceCriteria: ['四闸全过方可进检查']
    }
  })).json().workOrder;
  await app.inject({
    method: 'POST',
    url: `/api/work-orders/${wo.id}/dispatch`,
    headers: hq(),
    payload: { assigneeId: worker13.id, reviewerId: reviewer05.id }
  });

  const wiRow = (await poolRef.query(`SELECT id FROM work_items WHERE work_order_id = $1`, [wo.id])).rows[0];

  // Submit FAIL evidence -> gates blocked -> Kanban drag to in_review MUST also fail!
  await app.inject({
    method: 'POST',
    url: `/api/work-orders/${wo.id}/evidence`,
    headers: hq({ 'x-actor-id': worker13.id }),
    payload: { evidenceType: 'test_output', title: '单测失败', uriOrPath: 'logs://fail.log', contentExcerpt: 'FAIL: 1 failed' }
  });
  await app.inject({ method: 'POST', url: `/api/work-orders/${wo.id}/gates/run`, headers: hq() });
  const dragFail = await app.inject({
    method: 'PATCH',
    url: `/api/work-items/${wiRow.id}/move`,
    headers: hq({ 'x-actor-id': worker13.id }),
    payload: { status: 'in_review' }
  });
  assert.equal(dragFail.statusCode, 400);
  assert.equal(dragFail.json().error, 'quality_gate_blocked');

  // Worker cannot manually PATCH gate to passed!
  const workerPatchGate = await app.inject({
    method: 'PATCH',
    url: `/api/work-orders/${wo.id}/gates/unit_test`,
    headers: hq({ 'x-actor-id': worker13.id }),
    payload: { status: 'passed', summary: '施工员试图自勾' }
  });
  assert.equal(workerPatchGate.statusCode, 403);
  assert.equal(workerPatchGate.json().error, 'worker_gate_override_forbidden');

  // Model Diff Review in offline mode (non-JSON output) MUST fail-closed as blocked!
  await poolRef.query(`DELETE FROM work_order_evidences WHERE work_order_id = $1`, [wo.id]);
  await app.inject({
    method: 'POST',
    url: `/api/work-orders/${wo.id}/evidence`,
    headers: hq({ 'x-actor-id': worker13.id }),
    payload: { evidenceType: 'test_output', title: '修复单测', uriOrPath: 'logs://pass.log', contentExcerpt: 'PASS: 10/10' }
  });
  const modelDiffRun = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${wo.id}/gates/run`,
    headers: hq(),
    payload: { useModelDiffReview: true }
  });
  const diffGate = modelDiffRun.json().gates.find((g: { gate_key: string }) => g.gate_key === 'diff_review');
  assert.equal(diffGate.status, 'blocked');

  // Pass all 4 gates cleanly, then blocking gate 1 must cascade reset gates 2..4 to pending!
  await app.inject({ method: 'POST', url: `/api/work-orders/${wo.id}/gates/run`, headers: hq() });
  const cascade = await app.inject({
    method: 'PATCH',
    url: `/api/work-orders/${wo.id}/gates/unit_test`,
    headers: hq({ 'x-actor-id': reviewer05.id }),
    payload: { status: 'blocked', summary: '发现回归缺陷' }
  });
  assert.equal(cascade.statusCode, 200);
  const cascadeGates = cascade.json().gates as Array<{ gate_order: number; status: string }>;
  assert.ok(cascadeGates.filter((g) => g.gate_order > 1).every((g) => g.status === 'pending'));

  // Re-pass gates -> submit review -> unauthorized worker EMP-012 CANNOT review (403)!
  await app.inject({ method: 'POST', url: `/api/work-orders/${wo.id}/gates/run`, headers: hq() });
  const dragPass = await app.inject({
    method: 'PATCH',
    url: `/api/work-items/${wiRow.id}/move`,
    headers: hq({ 'x-actor-id': worker13.id }),
    payload: { status: 'in_review' }
  });
  assert.equal(dragPass.statusCode, 200);

  const unauthReview = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${wo.id}/review`,
    headers: hq({ 'x-actor-id': worker12.id }),
    payload: { decision: 'approved', comments: '越权签收' }
  });
  assert.equal(unauthReview.statusCode, 403);
  assert.equal(unauthReview.json().error, 'unauthorized_reviewer');

  // Designated reviewer approves -> delivered terminal state cannot regress via submit-review or Kanban drag!
  const authReview = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${wo.id}/review`,
    headers: hq({ 'x-actor-id': reviewer05.id }),
    payload: { decision: 'approved', comments: '正式异岗签收交付' }
  });
  assert.equal(authReview.statusCode, 200);
  assert.equal(authReview.json().workOrder.status, 'delivered');

  const regressSubmit = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${wo.id}/submit-review`,
    headers: hq()
  });
  assert.equal(regressSubmit.statusCode, 400);
  assert.equal(regressSubmit.json().error, 'terminal_state_locked');

  const regressDrag = await app.inject({
    method: 'PATCH',
    url: `/api/work-items/${wiRow.id}/move`,
    headers: hq(),
    payload: { status: 'backlog' }
  });
  assert.equal(regressDrag.statusCode, 400);
  assert.equal(regressDrag.json().error, 'terminal_state_locked');
});

test('B5. 工作流条件分支与审批后续跑、真人禁走 AI 计费、资源回收、并发编号与统一口径', async () => {
  const hqEmps = (await app.inject({ method: 'GET', url: '/api/employees', headers: hq() })).json().employees;
  const hqBoss = hqEmps.find((e: { code: string }) => e.code === 'EMP-001');
  const reviewer05 = hqEmps.find((e: { code: string }) => e.code === 'EMP-010');

  // 1. Weekly Report workflow: condition false skips approval; condition true resumes n_end after boss approval!
  const wfs = (await app.inject({ method: 'GET', url: '/api/workflows', headers: hq() })).json().workflows;
  const weekly = wfs.find((w: { name: string }) => w.name.includes('周报'));
  const skipRun = await app.inject({
    method: 'POST',
    url: `/api/workflows/${weekly.id}/trigger`,
    headers: hq(),
    payload: { payload: { containsExternalSummary: false } }
  });
  assert.equal(skipRun.statusCode, 200);
  assert.equal(skipRun.json().status, 'completed');
  assert.ok(!skipRun.json().steps.some((s: { nodeId: string }) => s.nodeId === 'n_approve'));

  const extRun = await app.inject({
    method: 'POST',
    url: `/api/workflows/${weekly.id}/trigger`,
    headers: hq(),
    payload: { payload: { containsExternalSummary: true } }
  });
  assert.equal(extRun.statusCode, 200);
  assert.equal(extRun.json().status, 'waiting_approval');
  const runId = extRun.json().runId as string;
  const apprId = extRun.json().approvalRequestId as string;

  await app.inject({
    method: 'POST',
    url: `/api/approvals/${apprId}/decide`,
    headers: hq(),
    payload: { decision: 'approved', note: '批准周报归档' }
  });
  const nodeRuns = (await poolRef.query(
    `SELECT node_id, status FROM workflow_node_runs WHERE workflow_run_id = $1 ORDER BY started_at ASC`,
    [runId]
  )).rows;
  assert.ok(nodeRuns.some((nr) => nr.node_id === 'n_approve' && nr.status === 'completed'));
  assert.ok(nodeRuns.some((nr) => nr.node_id === 'n_end' && nr.status === 'completed'));

  // 2. Human employee guard: model-gateway returns 400; work-order dispatch runs as human ($0 AI cost)
  const humanGw = await app.inject({
    method: 'POST',
    url: '/api/model-gateway/invoke',
    headers: hq(),
    payload: { employeeId: hqBoss.id, prompt: '不应计费' }
  });
  assert.equal(humanGw.statusCode, 400);
  assert.equal(humanGw.json().error, 'human_employee_no_ai_gateway');

  const humanWo = (await app.inject({
    method: 'POST',
    url: '/api/work-orders/intake',
    headers: hq(),
    payload: {
      title: '真人总监协同决策单',
      rawRequest: '由总监拍板战略路线',
      deliverableSpec: '战略确认意见',
      dueAt: new Date(Date.now() + 86400000).toISOString(),
      acceptanceCriteria: ['完成确认']
    }
  })).json().workOrder;
  const humanDispatch = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${humanWo.id}/dispatch`,
    headers: hq(),
    payload: { assigneeId: hqBoss.id, reviewerId: reviewer05.id, autoExecute: true }
  });
  assert.equal(humanDispatch.statusCode, 200);
  assert.equal(humanDispatch.json().humanAssigned, true);
  assert.equal(Number(humanDispatch.json().workOrder.cost_usd), 0);

  // 3. Concurrent project & work-order creation must never collide with 500!
  const [projResults, woResults] = await Promise.all([
    Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        app.inject({
          method: 'POST',
          url: '/api/projects',
          headers: hq(),
          payload: { name: `并发立项验证-${Date.now()}-${i}` }
        })
      )
    ),
    Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        app.inject({
          method: 'POST',
          url: '/api/work-orders/intake',
          headers: hq(),
          payload: {
            title: `并发工单验证-${Date.now()}-${i}`,
            rawRequest: '验证并发编号原子生成',
            deliverableSpec: '测试记录',
            dueAt: new Date(Date.now() + 86400000).toISOString(),
            acceptanceCriteria: ['编号唯一']
          }
        })
      )
    )
  ]);
  assert.ok(projResults.every((r) => r.statusCode === 201));
  assert.ok(woResults.every((r) => r.statusCode === 201));
  assert.equal(new Set(projResults.map((r) => r.json().project.code)).size, 5);
  assert.equal(new Set(woResults.map((r) => r.json().workOrder.code)).size, 5);

  // 4. Unified cost accounting: totals.total_cost_usd === sum(byEmployee) === sum(perf.byModel)
  const [costSummary, perfRes] = await Promise.all([
    app.inject({ method: 'GET', url: '/api/costs/summary?period=all', headers: hq() }),
    app.inject({ method: 'GET', url: '/api/analytics/performance', headers: hq() })
  ]);
  const totalCost = Number(costSummary.json().totals.total_cost_usd);
  const empSum = (costSummary.json().byEmployee as Array<{ spent_usd: number }>).reduce((a, b) => a + Number(b.spent_usd), 0);
  const perfModelSum = (perfRes.json().byModel as Array<{ total_cost_usd: number }>).reduce((a, b) => a + Number(b.total_cost_usd), 0);
  assert.ok(Math.abs(totalCost - empSum) < 0.001, `totalCost=${totalCost} vs empSum=${empSum}`);
  assert.ok(Math.abs(totalCost - perfModelSum) < 0.001, `totalCost=${totalCost} vs perfModelSum=${perfModelSum}`);

  // 5. Meeting end idempotency & project attribution
  const prj002 = (await app.inject({ method: 'GET', url: '/api/projects', headers: hq() })).json().projects.find((p: { code: string }) => p.code === 'PRJ-002');
  const mCreate = await app.inject({
    method: 'POST',
    url: '/api/building/meetings',
    headers: hq(),
    payload: {
      topic: '幂等散会验证会',
      floorNo: 5,
      projectId: prj002.id,
      participantIds: [hqBoss.id, reviewer05.id]
    }
  });
  const mId = mCreate.json().meeting.id;
  const end1 = await app.inject({ method: 'POST', url: `/api/building/meetings/${mId}/end`, headers: hq() });
  const end2 = await app.inject({ method: 'POST', url: `/api/building/meetings/${mId}/end`, headers: hq() });
  assert.equal(end1.statusCode, 200);
  assert.equal(end2.statusCode, 200);
  assert.equal(end2.json().idempotentReplay, true);
  assert.equal(end1.json().deliverableId, end2.json().deliverableId);

  // 6. WO-2026-005 has synchronized work_item + stale heartbeat NEVER hides open escalations/approvals!
  const wo5Item = await poolRef.query(
    `SELECT wi.id FROM work_items wi JOIN work_orders w ON w.id = wi.work_order_id WHERE w.company_id = $1 AND w.code = 'WO-2026-005'`,
    [hqId]
  );
  assert.equal(wo5Item.rowCount, 1);

  await app.inject({ method: 'PATCH', url: `/api/companies/${hqId}/settings`, headers: hq(), payload: { staleThresholdSec: 10 } });
  const snapLow = (await app.inject({ method: 'GET', url: '/api/building/snapshot', headers: hq() })).json();
  assert.ok(snapLow.summary.stuckEscalated >= 1, 'open escalation must stay visible even when heartbeat is stale');
  assert.ok(snapLow.summary.waitingApproval >= 1, 'pending approval must stay visible even when heartbeat is stale');
  await app.inject({ method: 'PATCH', url: `/api/companies/${hqId}/settings`, headers: hq(), payload: { staleThresholdSec: 1800 } });

  // 7. Employee offboard atomically releases locks, disables schedules & clears project lead
  const depts = (await app.inject({ method: 'GET', url: '/api/departments', headers: hq() })).json().departments;
  const tempEmp = (await app.inject({
    method: 'POST',
    url: '/api/employees',
    headers: hq(),
    payload: { departmentId: depts[0].id, code: `EMP-OFF-${Date.now().toString().slice(-4)}`, name: '离职清理验证员', title: '临时专员', roleType: 'worker' }
  })).json().employee;
  await app.inject({ method: 'POST', url: '/api/locks/acquire', headers: hq(), payload: { resourceUri: `src/offboard-${Date.now()}.ts`, holderEmployeeId: tempEmp.id } });
  await app.inject({ method: 'POST', url: '/api/schedules', headers: hq(), payload: { employeeId: tempEmp.id, title: '临时排班', cronExpr: '0 9 * * 1', dayOfWeek: 1, startMinute: 540, endMinute: 600 } });
  const offRes = await app.inject({ method: 'DELETE', url: `/api/employees/${tempEmp.id}`, headers: hq() });
  assert.equal(offRes.statusCode, 200);
  assert.equal(offRes.json().releasedLocks, 1);
  assert.equal(offRes.json().disabledSchedules, 1);
});
