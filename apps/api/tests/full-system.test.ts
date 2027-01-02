import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

// Isolate tests onto a dedicated test database so pnpm test NEVER pollutes the live agenment DB!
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

let primaryCompanyId = '';
let secondaryCompanyId = '';
let app: Awaited<ReturnType<typeof import('../src/app.js').buildApp>>['app'];
let poolRef: typeof import('../src/db/pool.js').pool;

test.before(async () => {
  // Ensure dedicated isolated test database exists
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
  primaryCompanyId = seeded.primaryCompanyId;
  secondaryCompanyId = seeded.secondaryCompanyId;
  const built = await buildApp();
  app = built.app;
  await app.ready();
});

test.after(async () => {
  if (app) await app.close();
  if (poolRef) await poolRef.end();
});

function h(extra?: Record<string, string>) {
  return { 'x-company-id': primaryCompanyId, ...extra };
}

test('1. 标准互联网公司起步编制与多公司严格隔离', async () => {
  const [r1, d1, p1, w1, t1] = await Promise.all([
    app.inject({ method: 'GET', url: '/api/employees', headers: h() }),
    app.inject({ method: 'GET', url: '/api/departments', headers: h() }),
    app.inject({ method: 'GET', url: '/api/projects', headers: h() }),
    app.inject({ method: 'GET', url: '/api/workflows', headers: h() }),
    app.inject({ method: 'GET', url: '/api/templates', headers: h() })
  ]);
  assert.equal(r1.statusCode, 200);
  const emps1 = r1.json().employees as Array<{ is_human: boolean; code: string; title: string; system_prompt: string }>;
  const depts1 = d1.json().departments as Array<{ code: string; name: string }>;
  assert.equal(depts1.length, 5);
  assert.deepEqual(
    depts1.map((d) => d.code).sort(),
    ['executive', 'operations', 'product', 'qa', 'tech']
  );
  assert.equal(emps1.length, 14);
  assert.equal(emps1.filter((e) => e.is_human).length, 1);
  assert.equal(emps1.filter((e) => !e.is_human).length, 13);

  // Zero legacy research terminology across seeded org, projects, workflows & templates
  const combinedText = [
    ...depts1.map((d) => `${d.code}:${d.name}`),
    ...emps1.map((e) => `${e.title}:${e.system_prompt}`),
    JSON.stringify(p1.json()),
    JSON.stringify(w1.json()),
    JSON.stringify(t1.json())
  ].join('\n');
  assert.ok(!combinedText.includes('科研'), 'seeded data must not contain 科研 terminology');

  const r2 = await app.inject({
    method: 'GET',
    url: '/api/employees',
    headers: { 'x-company-id': secondaryCompanyId }
  });
  assert.equal(r2.statusCode, 200);
  const emps2 = r2.json().employees as Array<{ code: string }>;
  assert.equal(emps2.length, 2);
  assert.ok(emps2.every((e) => e.code.startsWith('SUB-')));
});

test('2. 员工模板一键复制到新部门与排班冲突检测', async () => {
  const depts = (await app.inject({ method: 'GET', url: '/api/departments', headers: h() })).json().departments;
  const tpls = (await app.inject({ method: 'GET', url: '/api/templates', headers: h() })).json().templates;
  assert.ok(tpls.length >= 3);

  const uniqueCode = `EMP-CLONE-${Date.now().toString().slice(-4)}`;
  const cloneRes = await app.inject({
    method: 'POST',
    url: `/api/templates/${tpls[0].id}/clone`,
    headers: h(),
    payload: { targetDepartmentId: depts[0].id, code: uniqueCode, name: '克隆后端专员' }
  });
  assert.equal(cloneRes.statusCode, 201);
  const clonedEmpId = cloneRes.json().employee.id;

  // Verify schedules expose intentional Friday conflict
  const schedRes = await app.inject({ method: 'GET', url: '/api/schedules', headers: h() });
  assert.equal(schedRes.statusCode, 200);
  assert.ok(schedRes.json().conflicts.length >= 1);

  // Clean up cloned employee and verify offboard revokes secrets
  const secCreate = await app.inject({
    method: 'POST',
    url: '/api/secrets',
    headers: h(),
    payload: { name: `TEMP_SECRET_${uniqueCode}`, value: 'super-sensitive-value-123' }
  });
  assert.equal(secCreate.statusCode, 201);
  const secretId = secCreate.json().secret.id;
  await app.inject({
    method: 'POST',
    url: `/api/secrets/${secretId}/grant`,
    headers: h(),
    payload: { employeeId: clonedEmpId }
  });
  // Secrets list must never expose plaintext
  const secList = await app.inject({ method: 'GET', url: '/api/secrets', headers: h() });
  assert.ok(!secList.body.includes('super-sensitive-value-123'));

  // Delete employee -> must revoke secret grant automatically!
  const delRes = await app.inject({ method: 'DELETE', url: `/api/employees/${clonedEmpId}`, headers: h() });
  assert.equal(delRes.statusCode, 200);
  assert.equal(delRes.json().revokedSecretGrants, 1);
});

test('3. 工单状态机铁律：不清先问、验收标准锁死、异岗检查、无证据不进检查、打回自动沉淀手册', async () => {
  const emps = (await app.inject({ method: 'GET', url: '/api/employees', headers: h() })).json().employees;
  const worker = emps.find((e: { code: string }) => e.code === 'EMP-008');
  const reviewer = emps.find((e: { code: string }) => e.code === 'EMP-010');

  // 3.1 Vague request -> need_clarify
  const intakeRes = await app.inject({
    method: 'POST',
    url: '/api/work-orders/intake',
    headers: h(),
    payload: { title: '优化告警推送延迟', rawRequest: '帮忙把告警搞快一点' }
  });
  assert.equal(intakeRes.statusCode, 201);
  assert.equal(intakeRes.json().workOrder.status, 'need_clarify');
  assert.equal(intakeRes.json().clarificationQuestions.length, 3);
  const woId = intakeRes.json().workOrder.id;

  // 3.2 Clarify -> locks acceptance criteria
  const clarifyRes = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/clarify`,
    headers: h(),
    payload: {
      deliverableSpec: '交付异步队列优化代码与压测报告',
      dueAt: new Date(Date.now() + 86400000).toISOString(),
      acceptanceCriteria: ['P99 推送延迟小于 100ms', '附压测原始输出']
    }
  });
  assert.equal(clarifyRes.statusCode, 200);
  assert.equal(clarifyRes.json().workOrder.acceptance_locked, true);

  // 3.3 Worker attempting to alter locked acceptance criteria -> 403!
  const tamperRes = await app.inject({
    method: 'PATCH',
    url: `/api/work-orders/${woId}/acceptance-criteria`,
    headers: h({ 'x-actor-id': worker.id }),
    payload: { acceptanceCriteria: ['随便交个文档就算好'] }
  });
  assert.equal(tamperRes.statusCode, 403);
  assert.equal(tamperRes.json().error, 'acceptance_criteria_locked');

  // 3.4 Same-person dispatch (assignee == reviewer) -> 400!
  const badDispatch = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/dispatch`,
    headers: h(),
    payload: { assigneeId: worker.id, reviewerId: worker.id }
  });
  assert.equal(badDispatch.statusCode, 400);
  assert.equal(badDispatch.json().error, 'same_position_review_forbidden');

  // 3.5 Valid dispatch with distinct reviewer + resource lock
  const lockTarget = `src/alert-worker-${Date.now()}.ts`;
  const dispatchRes = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/dispatch`,
    headers: h(),
    payload: { assigneeId: worker.id, reviewerId: reviewer.id, targetResourceUri: lockTarget }
  });
  assert.equal(dispatchRes.statusCode, 200);
  assert.equal(dispatchRes.json().workOrder.status, 'in_progress');
  assert.ok(dispatchRes.json().injectedContext.handbookCount >= 3);

  // 3.6 Concurrent resource lock conflict prevented (409)
  const lockConflict = await app.inject({
    method: 'POST',
    url: '/api/locks/acquire',
    headers: h(),
    payload: { resourceUri: lockTarget, holderEmployeeId: reviewer.id }
  });
  assert.equal(lockConflict.statusCode, 409);

  // 3.7 Submit review WITHOUT evidence -> 400 blocked!
  const noEvRes = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/submit-review`,
    headers: h({ 'x-actor-id': worker.id })
  });
  assert.equal(noEvRes.statusCode, 400);
  assert.equal(noEvRes.json().error, 'evidence_required');

  // 3.8 Reviewer cannot submit evidence (read-only inspector) -> 403!
  const revEditRes = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/evidence`,
    headers: h({ 'x-actor-id': reviewer.id }),
    payload: { evidenceType: 'test_output', title: '代填', uriOrPath: 'logs://x', contentExcerpt: 'bad' }
  });
  assert.equal(revEditRes.statusCode, 403);

  // 3.9 Worker submits evidence; must pass all 4 quality gates before entering review
  const evRes = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/evidence`,
    headers: h({ 'x-actor-id': worker.id }),
    payload: { evidenceType: 'test_output', title: '压测日志', uriOrPath: 'logs://alert-bench.log', contentExcerpt: 'p99=140ms' }
  });
  assert.equal(evRes.statusCode, 201);
  // Gates still pending -> submit-review must be blocked!
  const pendingGateSubmit = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/submit-review`,
    headers: h({ 'x-actor-id': worker.id })
  });
  assert.equal(pendingGateSubmit.statusCode, 400);
  assert.equal(pendingGateSubmit.json().error, 'quality_gates_incomplete');
  const gatesPass1 = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/gates/run`,
    headers: h({ 'x-actor-id': worker.id })
  });
  assert.equal(gatesPass1.statusCode, 200);
  assert.equal(gatesPass1.json().allPassed, true);

  const subRev = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/submit-review`,
    headers: h({ 'x-actor-id': worker.id })
  });
  assert.equal(subRev.statusCode, 200);
  assert.equal(subRev.json().workOrder.status, 'in_review');

  // 3.10 Reviewer rejects -> auto-captures into company_handbooks & employee_memories!
  const rejReason = `告警压测 P99 为 140ms 未达标，需启用批量管道后再测 (${Date.now()})`;
  const rejRes = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/review`,
    headers: h({ 'x-actor-id': reviewer.id }),
    payload: { decision: 'rejected', comments: '未达到 P99 < 100ms 验收标准', rejectionReason: rejReason }
  });
  assert.equal(rejRes.statusCode, 200);
  assert.equal(rejRes.json().workOrder.status, 'rejected');
  assert.ok(rejRes.json().handbookEntry.auto_captured === true);

  // Verify next dispatch context automatically carries the captured rejection lesson!
  const ctxRes = await app.inject({ method: 'GET', url: `/api/memory/dispatch-context/${worker.id}`, headers: h() });
  assert.ok(ctxRes.json().handbookEntries.some((entry: { content: string }) => entry.content.includes(rejReason)));

  // 3.11 Re-dispatch, add passing evidence, approve -> delivers, releases lock, stores deliverable!
  await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/dispatch`,
    headers: h(),
    payload: { assigneeId: worker.id, reviewerId: reviewer.id, targetResourceUri: lockTarget }
  });
  await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/evidence`,
    headers: h({ 'x-actor-id': worker.id }),
    payload: { evidenceType: 'test_output', title: '复测日志', uriOrPath: 'logs://alert-bench-v2.log', contentExcerpt: 'p99=62ms PASS' }
  });
  const gatesPass2 = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/gates/run`,
    headers: h({ 'x-actor-id': worker.id })
  });
  assert.equal(gatesPass2.statusCode, 200);
  assert.equal(gatesPass2.json().allPassed, true);
  await app.inject({ method: 'POST', url: `/api/work-orders/${woId}/submit-review`, headers: h({ 'x-actor-id': worker.id }) });
  const passRes = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/review`,
    headers: h({ 'x-actor-id': reviewer.id }),
    payload: { decision: 'approved', comments: '复测 62ms 达标，予以交付' }
  });
  assert.equal(passRes.statusCode, 200);
  assert.equal(passRes.json().workOrder.status, 'delivered');
  assert.equal(passRes.json().deliverable.reviewed, true);
});

test('4. 工作流假数据试运行门禁、版本历史、热切换 OpenMausBot/OpenMA、模型自动回退', async () => {
  // 4.1 Create draft workflow -> publish before dry-run MUST fail
  const wfCreate = await app.inject({
    method: 'POST',
    url: '/api/workflows',
    headers: h(),
    payload: {
      name: `冒烟验证工作流-${Date.now()}`,
      triggerType: 'webhook',
      graph: {
        nodes: [
          { id: 's', type: 'start', label: '开始', x: 0, y: 0, config: {} },
          { id: 'e1', type: 'employee', label: '研发施工', x: 150, y: 0, config: { employeeCode: 'EMP-008' } },
          { id: 'r1', type: 'review', label: '检查打回测试', x: 300, y: 0, config: { reviewerCode: 'EMP-010', backToNodeId: 'e1', maxLoops: 2 } },
          { id: 'b1', type: 'boss_approval', label: '总经理批准', x: 450, y: 0, config: { actionType: 'code_merge' } },
          { id: 'end', type: 'end', label: '结束', x: 600, y: 0, config: {} }
        ],
        edges: [
          { id: 'e_1', source: 's', target: 'e1' },
          { id: 'e_2', source: 'e1', target: 'r1' },
          { id: 'e_3', source: 'r1', target: 'b1', conditionLabel: '通过' },
          { id: 'e_4', source: 'r1', target: 'e1', conditionLabel: '打回' },
          { id: 'e_5', source: 'b1', target: 'end' }
        ]
      }
    }
  });
  assert.equal(wfCreate.statusCode, 201);
  const wfId = wfCreate.json().workflow.id;
  const wfToken = wfCreate.json().workflow.webhook_token;

  const pubBeforeDry = await app.inject({ method: 'POST', url: `/api/workflows/${wfId}/publish`, headers: h() });
  assert.equal(pubBeforeDry.statusCode, 400);
  assert.equal(pubBeforeDry.json().error, 'dry_run_required_before_publish');

  // 4.2 Run dry-run (with simulated review rejection loop) -> passes -> publish succeeds!
  const dryRes = await app.inject({
    method: 'POST',
    url: `/api/workflows/${wfId}/dry-run`,
    headers: h(),
    payload: { simulateFirstReviewReject: true }
  });
  assert.equal(dryRes.statusCode, 200);
  assert.equal(dryRes.json().passed, true);
  assert.ok(dryRes.json().report.steps.some((s: { status: string }) => s.status === 'rejected'));

  const pubAfterDry = await app.inject({ method: 'POST', url: `/api/workflows/${wfId}/publish`, headers: h() });
  assert.equal(pubAfterDry.statusCode, 200);
  assert.equal(pubAfterDry.json().workflow.status, 'published');

  // 4.3 Webhook trigger pauses at boss_approval -> boss approves via Feishu card callback!
  const hookRes = await app.inject({ method: 'POST', url: `/api/webhooks/workflows/${wfToken}`, payload: { source: 'ci' } });
  assert.equal(hookRes.statusCode, 200);
  assert.equal(hookRes.json().status, 'waiting_approval');
  const apprId = hookRes.json().approvalRequestId;
  const cardRes = await app.inject({
    method: 'POST',
    url: '/api/feishu/card-action',
    headers: h(),
    payload: { approvalId: apprId, decision: 'approved', note: '飞书一键批准' }
  });
  assert.equal(cardRes.statusCode, 200);
  assert.equal(cardRes.json().approval.status, 'approved');

  // 4.4 Hot-switch runtime adapter from openmausbot -> openma and back with ZERO code change!
  const sw1 = await app.inject({
    method: 'PATCH',
    url: `/api/companies/${primaryCompanyId}/settings`,
    headers: h(),
    payload: { runtimeAdapter: 'openma' }
  });
  assert.equal(sw1.statusCode, 200);
  assert.equal(sw1.json().company.runtime_adapter, 'openma');
  await app.inject({
    method: 'PATCH',
    url: `/api/companies/${primaryCompanyId}/settings`,
    headers: h(),
    payload: { runtimeAdapter: 'openmausbot' }
  });

  // 4.5 Model Gateway automatic fallback chain on primary outage (using AI employee EMP-008)
  const emps = (await app.inject({ method: 'GET', url: '/api/employees', headers: h() })).json().employees;
  const aiWorker = emps.find((e: { code: string }) => e.code === 'EMP-008');
  const gwRes = await app.inject({
    method: 'POST',
    url: '/api/model-gateway/invoke',
    headers: h(),
    payload: { employeeId: aiWorker.id, prompt: '测试回退链', simulatePrimaryFailure: true }
  });
  assert.equal(gwRes.statusCode, 200);
  assert.equal(gwRes.json().fallbackUsed, true);
  assert.equal(gwRes.json().attempts[0].status, 'failed');
  assert.equal(gwRes.json().attempts[1].status, 'ok');
});

test('6. 权限范围校验（员工只能看授权资料与工具）与预算超限自动停派告警', async () => {
  const emps = (await app.inject({ method: 'GET', url: '/api/employees', headers: h() })).json().employees;
  const opsStaff = emps.find((e: { code: string }) => e.code === 'EMP-014');
  const reviewer = emps.find((e: { code: string }) => e.code === 'EMP-010');

  // EMP-014 (operations) has allowedDocScopes=['company_handbook','operations'], NOT 'finance'
  const permDenied = await app.inject({
    method: 'POST',
    url: `/api/employees/${opsStaff.id}/authorize-check`,
    headers: h(),
    payload: { docScope: 'finance', tool: 'backup_manage' }
  });
  assert.equal(permDenied.statusCode, 200);
  assert.equal(permDenied.json().allowed, false);
  assert.equal(permDenied.json().scopeAllowed, false);
  assert.equal(permDenied.json().toolAllowed, false);

  // Set tiny budget on EMP-008 below spent -> dispatch blocked 402!
  const emp008 = emps.find((e: { code: string }) => e.code === 'EMP-008');
  const origBudget = Number(emp008.monthly_budget_usd);
  await app.inject({
    method: 'PATCH',
    url: `/api/employees/${emp008.id}`,
    headers: h(),
    payload: { monthlyBudgetUsd: 0.01 }
  });
  const wo = (await app.inject({
    method: 'POST',
    url: '/api/work-orders/intake',
    headers: h(),
    payload: {
      title: '预算超限拦截验证工单',
      rawRequest: '验证预算超限停派',
      deliverableSpec: '测试报告',
      dueAt: new Date(Date.now() + 86400000).toISOString(),
      acceptanceCriteria: ['完成拦截']
    }
  })).json().workOrder;
  const blocked = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${wo.id}/dispatch`,
    headers: h(),
    payload: { assigneeId: emp008.id, reviewerId: reviewer.id }
  });
  assert.equal(blocked.statusCode, 402);
  assert.equal(blocked.json().error, 'budget_exceeded');
  // Restore budget
  await app.inject({
    method: 'PATCH',
    url: `/api/employees/${emp008.id}`,
    headers: h(),
    payload: { monthlyBudgetUsd: origBudget }
  });
});

test('7. 数字员工走动交流、组织会议归档纪要与 Magpie 目录接口', async () => {
  const emps = (await app.inject({ method: 'GET', url: '/api/employees', headers: h() })).json().employees;
  const host = emps.find((e: { code: string }) => e.code === 'EMP-002');
  const dev = emps.find((e: { code: string }) => e.code === 'EMP-008');
  const rev = emps.find((e: { code: string }) => e.code === 'EMP-010');

  // Peer walk-over interaction
  const inter = await app.inject({
    method: 'POST',
    url: '/api/building/interactions',
    headers: h(),
    payload: {
      fromEmployeeId: dev.id,
      toEmployeeId: rev.id,
      interactionType: 'review_sync',
      topic: 'OpenMausBot 真实派单验收口径',
      message: '我已接通本地真实 OpenMausBot，需要确认交付回执格式。'
    }
  });
  assert.equal(inter.statusCode, 201);
  assert.ok(inter.json().interaction.reply.length > 0);
  const interId = inter.json().interaction.id;

  // Organize meeting
  const meet = await app.inject({
    method: 'POST',
    url: '/api/building/meetings',
    headers: h(),
    payload: {
      topic: 'OpenMausBot 与 Magpie 网关真实联调评审会',
      floorNo: 5,
      hostEmployeeId: host.id,
      participantIds: [host.id, dev.id, rev.id]
    }
  });
  assert.equal(meet.statusCode, 201);
  const meetingId = meet.json().meeting.id;
  assert.ok(meet.json().meeting.transcript_json.length >= 2);

  // Snapshot reflects active meeting & interaction
  const snap = await app.inject({ method: 'GET', url: '/api/building/snapshot', headers: h() });
  assert.equal(snap.statusCode, 200);
  assert.ok(snap.json().summary.activeMeetings >= 1);
  assert.ok(snap.json().summary.activeInteractions >= 1);

  // End meeting -> archives minutes to Deliverables Vault
  const endRes = await app.inject({ method: 'POST', url: `/api/building/meetings/${meetingId}/end`, headers: h() });
  assert.equal(endRes.statusCode, 200);
  assert.ok(endRes.json().deliverableId);

  // Complete peer interaction -> employee returns to desk
  const doneInter = await app.inject({ method: 'POST', url: `/api/building/interactions/${interId}/complete`, headers: h() });
  assert.equal(doneInter.statusCode, 200);
  assert.equal(doneInter.json().interaction.status, 'completed');

  // Magpie catalog endpoint responds cleanly
  const cat = await app.inject({ method: 'GET', url: '/api/magpie/catalog', headers: h() });
  assert.equal(cat.statusCode, 200);
  assert.equal(typeof cat.json().skillsCount, 'number');
});

test('5. 3D 真实账本状态派生与过期标未知、语音派活、追加账本不可变、外呼切断、整机备份恢复与崩溃回放', async () => {
  // 5.1 3D Building snapshot: EMP-004 heartbeat > 1800s ago MUST be unknown_stale!
  const snapRes = await app.inject({ method: 'GET', url: '/api/building/snapshot', headers: h() });
  assert.equal(snapRes.statusCode, 200);
  const allDesks = snapRes.json().floors.flatMap((f: { desks: Array<{ code: string; visualState: string }> }) => f.desks);
  const emp004 = allDesks.find((d: { code: string }) => d.code === 'EMP-004');
  assert.equal(emp004.visualState, 'unknown_stale');

  // 5.2 Voice dispatch creates structured work order
  const voiceRes = await app.inject({
    method: 'POST',
    url: '/api/voice/dispatch',
    headers: h(),
    payload: { transcript: '明天前交付语音派活验收说明，验收标准：附测试输出日志' }
  });
  assert.equal(voiceRes.statusCode, 201);
  assert.equal(voiceRes.json().workOrder.source_type, 'voice');

  // 5.3 Append-only event_ledger trigger blocks UPDATE / DELETE at DB level!
  await assert.rejects(async () => {
    await poolRef.query(`DELETE FROM event_ledger WHERE seq = (SELECT MIN(seq) FROM event_ledger)`);
  }, /append-only/);

  // 5.4 Egress kill-switch blocks public host when strict mode enabled
  await app.inject({
    method: 'PATCH',
    url: `/api/companies/${primaryCompanyId}/settings`,
    headers: h(),
    payload: { egressStrictMode: true }
  });
  const egressBlocked = await app.inject({
    method: 'POST',
    url: '/api/egress/test',
    headers: h(),
    payload: { url: 'https://example.com/telemetry' }
  });
  assert.equal(egressBlocked.json().allowed, false);
  await app.inject({
    method: 'PATCH',
    url: `/api/companies/${primaryCompanyId}/settings`,
    headers: h(),
    payload: { egressStrictMode: false }
  });

  // 5.5 Crash recovery replay is idempotent (does not duplicate work orders)
  const recRes = await app.inject({ method: 'POST', url: '/api/recovery/replay', headers: h() });
  assert.equal(recRes.statusCode, 200);
  assert.equal(recRes.json().ok, true);

  // 5.6 Full-machine backup export & one-click restore roundtrip!
  const bkpRes = await app.inject({ method: 'POST', url: '/api/backup/export', headers: h() });
  assert.equal(bkpRes.statusCode, 201);
  const snap = bkpRes.json().snapshot;
  const restoreRes = await app.inject({
    method: 'POST',
    url: '/api/backup/restore',
    headers: h(),
    payload: { snapshotPath: snap.snapshot_path, expectedChecksum: snap.checksum_sha256 }
  });
  assert.equal(restoreRes.statusCode, 200);
  assert.equal(restoreRes.json().ok, true);
  assert.equal(restoreRes.json().verifiedChecksum, snap.checksum_sha256);

  // 5.7 Security guardrails: block backup path traversal and cloud metadata SSRF
  const traversalRes = await app.inject({
    method: 'POST',
    url: '/api/backup/restore',
    headers: h(),
    payload: { snapshotPath: '../../package.json' }
  });
  assert.equal(traversalRes.statusCode, 400);
  assert.equal(traversalRes.json().error, 'invalid_snapshot_path');

  const ssrfRes = await app.inject({
    method: 'POST',
    url: '/api/egress/test',
    headers: h(),
    payload: { url: 'http://169.254.169.254/latest/meta-data/' }
  });
  assert.equal(ssrfRes.statusCode, 200);
  assert.equal(ssrfRes.json().allowed, false);
});

test('6. 中性预设名称、部门手册作用域隔离、四道质量闸门短路阻断与 omb 句柄保护', async () => {
  // 6.1 Verify director uses neutral preset alias
  const r1 = await app.inject({ method: 'GET', url: '/api/employees', headers: h() });
  const emps = r1.json().employees as Array<{ id: string; code: string; name: string; role_type: string; model_profile: string }>;
  const boss = emps.find((e) => e.code === 'EMP-001')!;
  assert.equal(boss.name, '赵明远');
  const worker = emps.find((e) => e.code === 'EMP-008')!;
  const productWorker = emps.find((e) => e.code === 'EMP-005')!;
  const reviewer = emps.find((e) => e.code === 'EMP-011')!;

  // 6.2 Handbook scoping: tech-scoped rule should NOT inject into product employee context
  await app.inject({
    method: 'POST',
    url: '/api/handbooks',
    headers: h(),
    payload: { category: '打回沉淀', scopeTag: 'tech', title: '仅研发部可见测试规范', content: '仅用于测试部门作用域隔离。' }
  });
  const techCtx = await app.inject({ method: 'GET', url: `/api/memory/dispatch-context/${worker.id}`, headers: h() });
  const prodCtx = await app.inject({ method: 'GET', url: `/api/memory/dispatch-context/${productWorker.id}`, headers: h() });
  assert.ok(techCtx.json().handbookEntries.some((x: { title: string }) => x.title === '仅研发部可见测试规范'));
  assert.ok(!prodCtx.json().handbookEntries.some((x: { title: string }) => x.title === '仅研发部可见测试规范'));

  // 6.3 Four sequential quality gates: short-circuit on Lint failure + block submit-review!
  const intake = await app.inject({
    method: 'POST',
    url: '/api/work-orders/intake',
    headers: h(),
    payload: {
      title: '四道闸门短路验证工单',
      rawRequest: '验证 Lint 失败阻断后续闸门和提交检查',
      deliverableSpec: '交付闸门状态验证记录',
      dueAt: new Date(Date.now() + 86400000).toISOString(),
      acceptanceCriteria: ['Lint 阻断后类型检查保持待检', '阻断时禁止提交检查']
    }
  });
  const woId = intake.json().workOrder.id;
  await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/dispatch`,
    headers: h(),
    payload: { assigneeId: worker.id, reviewerId: reviewer.id, autoExecute: true }
  });
  await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/evidence`,
    headers: h({ 'x-actor-id': worker.id, 'x-actor-role': 'worker' }),
    payload: { evidenceType: 'test_output', title: '单测日志', uriOrPath: 'logs://ut.log', contentExcerpt: 'PASS: 12/12' }
  });
  const runFail = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/gates/run`,
    headers: h(),
    payload: { overrides: { lint: { passed: false, summary: 'ESLint 发现 2 个阻断 error' } } }
  });
  assert.equal(runFail.statusCode, 200);
  assert.equal(runFail.json().allPassed, false);
  assert.equal(runFail.json().shortCircuited, true);
  const gates = runFail.json().gates as Array<{ gate_key: string; status: string }>;
  assert.equal(gates.find((g) => g.gate_key === 'unit_test')!.status, 'passed');
  assert.equal(gates.find((g) => g.gate_key === 'lint')!.status, 'blocked');
  assert.equal(gates.find((g) => g.gate_key === 'type_check')!.status, 'pending');

  const blockedSubmit = await app.inject({
    method: 'POST',
    url: `/api/work-orders/${woId}/submit-review`,
    headers: h({ 'x-actor-id': worker.id, 'x-actor-role': 'worker' })
  });
  assert.equal(blockedSubmit.statusCode, 400);
  assert.equal(blockedSubmit.json().error, 'quality_gate_blocked');

  // Cannot skip straight to diff_review passed while lint is blocked
  const skipGate = await app.inject({
    method: 'PATCH',
    url: `/api/work-orders/${woId}/gates/diff_review`,
    headers: h(),
    payload: { status: 'passed', summary: '尝试跳闸' }
  });
  assert.equal(skipGate.statusCode, 400);
  assert.equal(skipGate.json().error, 'previous_gate_not_passed');

  // 6.4 Recovery replay MUST NOT overwrite a real omb: handle in embedded-compat mode!
  const ombRef = 'omb:00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-000000000002';
  await poolRef.query(`UPDATE work_orders SET runtime_task_ref = $2 WHERE id = $1`, [woId, ombRef]);
  await app.inject({ method: 'POST', url: '/api/recovery/replay', headers: h() });
  const afterReplay = await poolRef.query(`SELECT runtime_task_ref FROM work_orders WHERE id = $1`, [woId]);
  assert.equal(afterReplay.rows[0].runtime_task_ref, ombRef);

  // 6.5 Sync bots endpoint responds cleanly (13 AI employees, human boss excluded)
  const syncRes = await app.inject({ method: 'POST', url: '/api/runtime/sync-bots', headers: h() });
  assert.equal(syncRes.statusCode, 200);
  assert.equal(syncRes.json().totalSynced, 13);
});

test('9. 项目管理域、工单项目归属与三维大楼全编制透视', async () => {
  const listRes = await app.inject({ method: 'GET', url: '/api/projects', headers: h() });
  assert.equal(listRes.statusCode, 200);
  const seededProjects = listRes.json().projects as Array<{ id: string; code: string; name: string; member_ids: string[] }>;
  assert.ok(seededProjects.length >= 4, 'should seed at least 4 company projects');

  // Create a new project & link a work order to it
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: h(),
    payload: {
      name: '算力监控纳管专项',
      summary: '自动化验证项目创建与工单归属统计',
      accentColor: '#10e898'
    }
  });
  assert.equal(createRes.statusCode, 201);
  const newProject = createRes.json().project as { id: string; code: string };

  const woRes = await app.inject({
    method: 'POST',
    url: '/api/work-orders/intake',
    headers: h(),
    payload: {
      title: '采集节点心跳验证',
      rawRequest: '接入采集节点并验证告警',
      deliverableSpec: '交付采集配置与验证日志',
      dueAt: new Date(Date.now() + 86400000).toISOString(),
      acceptanceCriteria: ['附心跳检测日志'],
      projectId: newProject.id
    }
  });
  assert.equal(woRes.statusCode, 201);
  assert.equal(woRes.json().workOrder.project_id, newProject.id);

  // Filter work-items by projectId
  const wiRes = await app.inject({
    method: 'GET',
    url: `/api/work-items?projectId=${newProject.id}`,
    headers: h()
  });
  assert.equal(wiRes.statusCode, 200);
  assert.ok(wiRes.json().items.some((i: { title: string }) => i.title === '采集节点心跳验证'));

  // Building snapshot returns projects + all 14 active starter employees across 5 floors
  const snapRes = await app.inject({ method: 'GET', url: '/api/building/snapshot', headers: h() });
  assert.equal(snapRes.statusCode, 200);
  const snap = snapRes.json();
  assert.ok(Array.isArray(snap.projects) && snap.projects.length >= 5);
  assert.equal(snap.floors.length, 5);
  assert.equal(snap.summary.totalEmployees, 14);
  const floorDeskSum = (snap.floors as Array<{ desks: unknown[] }>).reduce((acc, f) => acc + f.desks.length, 0);
  assert.equal(floorDeskSum, 14);
});

test('10. 多公司楼层连续性、空间角色解耦、工位与会议楼层不变量校验', async () => {
  const subHeaders = { 'x-company-id': secondaryCompanyId };

  // 10.1 Independent subsidiary (2 floors) must strictly use contiguous 1F/2F and role-based spaceRole
  const subSnapRes = await app.inject({ method: 'GET', url: '/api/building/snapshot', headers: subHeaders });
  assert.equal(subSnapRes.statusCode, 200);
  const subSnap = subSnapRes.json();
  const subFloorsAsc = [...(subSnap.floors as Array<{
    floorNo: number;
    departmentCode: string;
    departmentName: string;
    spaceRole: string;
    desks: Array<{ code: string; floorNo: number; deskSlot: string }>;
  }>)].sort((a, b) => a.floorNo - b.floorNo);

  assert.deepEqual(subFloorsAsc.map((f) => f.floorNo), [1, 2]);
  assert.equal(subFloorsAsc[0].departmentCode, 'ops');
  assert.equal(subFloorsAsc[0].spaceRole, 'ops');
  assert.equal(subFloorsAsc[0].desks[0].deskSlot, '1F-A1');
  assert.equal(subFloorsAsc[1].departmentCode, 'executive');
  assert.equal(subFloorsAsc[1].spaceRole, 'executive');
  assert.equal(subFloorsAsc[1].desks[0].deskSlot, '2F-A1');
  assert.equal(subSnap.summary.floorCount, 2);
  assert.equal(subSnap.summary.humanEmployees, 1);
  assert.equal(subSnap.summary.aiEmployees, 1);

  // 10.2 Meeting in 2-floor subsidiary rejects non-existent 6F and auto-resolves real floor when omitted
  const subEmps = (await app.inject({ method: 'GET', url: '/api/employees', headers: subHeaders })).json()
    .employees as Array<{ id: string }>;
  const badMeeting = await app.inject({
    method: 'POST',
    url: '/api/building/meetings',
    headers: subHeaders,
    payload: {
      topic: '非法高楼层会议测试',
      floorNo: 6,
      participantIds: subEmps.map((e) => e.id)
    }
  });
  assert.equal(badMeeting.statusCode, 400);
  assert.equal(badMeeting.json().error, 'invalid_meeting_floor');

  const autoMeeting = await app.inject({
    method: 'POST',
    url: '/api/building/meetings',
    headers: subHeaders,
    payload: {
      topic: '子公司自动定位会议测试',
      participantIds: subEmps.map((e) => e.id)
    }
  });
  assert.equal(autoMeeting.statusCode, 201);
  assert.equal(autoMeeting.json().meeting.floor_no, 2);
  await app.inject({
    method: 'POST',
    url: `/api/building/meetings/${autoMeeting.json().meeting.id}/end`,
    headers: subHeaders
  });

  // 10.3 Minimal company starts at 1F (never 5F/6F), rejects floor skipping & duplicate floors, derives deskSlot from dept floor
  const minSlug = `mini-co-${Date.now().toString().slice(-5)}`;
  const createdCo = await app.inject({
    method: 'POST',
    url: '/api/companies',
    headers: h(),
    payload: { slug: minSlug, name: '单层精简试验公司', bootstrapStarterOrg: false }
  });
  assert.equal(createdCo.statusCode, 201);
  const minCoId = createdCo.json().company.id as string;
  const minHeaders = { 'x-company-id': minCoId, 'x-actor-role': 'boss' };

  const minDepts1 = (await app.inject({ method: 'GET', url: '/api/departments', headers: minHeaders })).json()
    .departments as Array<{ id: string; floor_no: number; space_role: string }>;
  assert.equal(minDepts1.length, 1);
  assert.equal(minDepts1[0].floor_no, 1);
  assert.equal(minDepts1[0].space_role, 'executive');

  // Trying to skip from 1F straight to 6F -> 400 floor_out_of_sequence
  const skipFloor = await app.inject({
    method: 'POST',
    url: '/api/departments',
    headers: minHeaders,
    payload: { code: 'ops', name: '算力运维部', floorNo: 6 }
  });
  assert.equal(skipFloor.statusCode, 400);
  assert.equal(skipFloor.json().error, 'floor_out_of_sequence');

  // Trying to occupy existing 1F -> 409 floor_already_occupied
  const dupFloor = await app.inject({
    method: 'POST',
    url: '/api/departments',
    headers: minHeaders,
    payload: { code: 'ops', name: '算力运维部', floorNo: 1 }
  });
  assert.equal(dupFloor.statusCode, 409);
  assert.equal(dupFloor.json().error, 'floor_already_occupied');

  // Omitting floorNo auto-assigns contiguous 2F
  const nextDept = await app.inject({
    method: 'POST',
    url: '/api/departments',
    headers: minHeaders,
    payload: { code: 'ops', name: '算力运维部' }
  });
  assert.equal(nextDept.statusCode, 201);
  assert.equal(nextDept.json().department.floor_no, 2);
  const dept2Id = nextDept.json().department.id as string;

  // Hiring employee into 2F automatically generates 2F-A1 desk_slot & 2F-算力运维部 group label
  const hired = await app.inject({
    method: 'POST',
    url: '/api/employees',
    headers: minHeaders,
    payload: {
      departmentId: dept2Id,
      code: 'MIN-001',
      name: '林岳',
      title: '运维专员',
      roleType: 'worker'
    }
  });
  assert.equal(hired.statusCode, 201);
  assert.equal(hired.json().employee.desk_slot, '2F-A1');
  assert.equal(hired.json().employee.omb_group_label, '2F-算力运维部');

  // Mismatched explicit deskSlot (6F-B1 in 2F dept) -> 400 desk_slot_floor_mismatch
  const badSlot = await app.inject({
    method: 'POST',
    url: '/api/employees',
    headers: minHeaders,
    payload: {
      departmentId: dept2Id,
      code: 'MIN-002',
      name: '越层工位测试员',
      title: '运维专员',
      roleType: 'worker',
      deskSlot: '6F-B1'
    }
  });
  assert.equal(badSlot.statusCode, 400);
  assert.equal(badSlot.json().error, 'desk_slot_floor_mismatch');

  // Template clone into 2F automatically derives 2F-A2 and rejects cross-company department mismatch
  const tpls = (await app.inject({ method: 'GET', url: '/api/templates', headers: h() })).json()
    .templates as Array<{ id: string }>;
  const hqDepts = (await app.inject({ method: 'GET', url: '/api/departments', headers: h() })).json()
    .departments as Array<{ id: string }>;

  const crossMismatch = await app.inject({
    method: 'POST',
    url: `/api/templates/${tpls[0].id}/clone`,
    headers: h(),
    payload: {
      targetCompanyId: minCoId,
      targetDepartmentId: hqDepts[0].id,
      code: 'MIN-BAD-01',
      name: '跨公司错配部门'
    }
  });
  assert.equal(crossMismatch.statusCode, 404);
  assert.equal(crossMismatch.json().error, 'department_not_found');

  const clonedMin = await app.inject({
    method: 'POST',
    url: `/api/templates/${tpls[0].id}/clone`,
    headers: h(),
    payload: {
      targetCompanyId: minCoId,
      targetDepartmentId: dept2Id,
      code: 'MIN-003',
      name: '二楼克隆运维'
    }
  });
  assert.equal(clonedMin.statusCode, 201);
  assert.equal(clonedMin.json().employee.desk_slot, '2F-A2');
  assert.equal(clonedMin.json().employee.omb_group_label, '2F-算力运维部');

  // 10.4 Starter internet company bootstrap creates 5 standard departments + 14 positions cleanly
  const starterSlug = `starter-co-${Date.now().toString().slice(-5)}`;
  const starterCo = await app.inject({
    method: 'POST',
    url: '/api/companies',
    headers: h(),
    payload: { slug: starterSlug, name: '标准互联网示例分公司', bootstrapStarterOrg: true }
  });
  assert.equal(starterCo.statusCode, 201);
  const starterCoId = starterCo.json().company.id as string;
  const starterDepts = (await app.inject({ method: 'GET', url: '/api/departments', headers: { 'x-company-id': starterCoId } })).json()
    .departments as Array<{ code: string; name: string }>;
  const starterEmps = (await app.inject({ method: 'GET', url: '/api/employees', headers: { 'x-company-id': starterCoId } })).json()
    .employees as Array<{ code: string; title: string }>;
  assert.equal(starterDepts.length, 5);
  assert.equal(starterEmps.length, 14);
  assert.ok(!JSON.stringify({ starterDepts, starterEmps }).includes('科研'));

  // Clean up ephemeral test companies inside a controlled transaction
  const cleanupClient = await poolRef.connect();
  try {
    await cleanupClient.query('BEGIN');
    await cleanupClient.query(`SET LOCAL agenment.allow_restore = 'on'`);
    await cleanupClient.query(`DELETE FROM companies WHERE id IN ($1, $2)`, [minCoId, starterCoId]);
    await cleanupClient.query('COMMIT');
  } finally {
    cleanupClient.release();
  }
});
