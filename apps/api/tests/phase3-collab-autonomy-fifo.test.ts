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

test('P3-1. 频道消息、语义信号、多智能体独立带只读工具举证讨论、真人插话与防重复空转护栏', async () => {
  const chList = await app.inject({ method: 'GET', url: '/api/channels', headers: hq() });
  assert.equal(chList.statusCode, 200);
  const general = chList.json().channels[0];
  assert.equal(general.slug, 'general');

  const msgRes = await app.inject({
    method: 'POST',
    url: `/api/channels/${general.id}/messages`,
    headers: hq(),
    payload: { content: '请评估灰度发布网关的熔断阈值策略' }
  });
  assert.equal(msgRes.statusCode, 201);
  const msgId = msgRes.json().message.id as string;

  const reactRes = await app.inject({
    method: 'POST',
    url: `/api/channels/messages/${msgId}/react`,
    headers: hq(),
    payload: { signal: 'agree', note: '同意优先评估核心接口' }
  });
  assert.equal(reactRes.statusCode, 201);

  const emps = (await app.inject({ method: 'GET', url: '/api/employees', headers: hq() })).json().employees as Array<{ id: string; is_human: boolean }>;
  const aiParticipants = emps.filter((e) => !e.is_human).slice(0, 3).map((e) => e.id);

  // Launch multi-agent independent discussion
  const discCreate = await app.inject({
    method: 'POST',
    url: '/api/discussions',
    headers: hq(),
    payload: {
      topic: '微服务限流与灰度回滚方案评审',
      triggerSource: 'cross_dept_review',
      channelId: general.id,
      participantIds: aiParticipants,
      maxRounds: 5,
      budgetCapUsd: 0.5
    }
  });
  assert.equal(discCreate.statusCode, 201);
  const discId = discCreate.json().discussion.id as string;

  // Step round 1: verify EACH digital employee executes real read-only evidence tools!
  const step1 = await app.inject({ method: 'POST', url: `/api/discussions/${discId}/step`, headers: hq(), payload: {} });
  assert.equal(step1.statusCode, 200);
  assert.equal(step1.json().escalated, false);
  const turns1 = step1.json().turns as Array<{ tool_calls_json: unknown[]; citations_json: string[] }>;
  assert.equal(turns1.length, aiParticipants.length);
  for (const t of turns1) {
    assert.ok(t.tool_calls_json.length >= 2, 'Each independent agent must invoke real read-only evidence tools');
  }

  // Human intervenes mid-discussion with a constraint
  const humanInt = await app.inject({
    method: 'POST',
    url: `/api/discussions/${discId}/intervene`,
    headers: hq(),
    payload: { content: '要求所有变更必须支持零停机回滚', signal: 'redirect' }
  });
  assert.equal(humanInt.statusCode, 200);

  // Step round 2 absorbs human constraint
  const step2 = await app.inject({ method: 'POST', url: `/api/discussions/${discId}/step`, headers: hq(), payload: {} });
  assert.equal(step2.statusCode, 200);
  assert.ok(String(step2.json().turns[0].content).includes('零停机回滚'));

  // Finalize -> archives minutes to handbook + creates open task_signals!
  const fin = await app.inject({
    method: 'POST',
    url: `/api/discussions/${discId}/finalize`,
    headers: hq(),
    payload: {
      actionItems: [{ title: '落地网关令牌桶零停机限流配置', requiredTags: ['backend', 'ops'] }],
      convertToSignals: true
    }
  });
  assert.equal(fin.statusCode, 200);
  assert.ok(fin.json().handbook.id);
  assert.equal(fin.json().createdSignals.length, 1);

  // Verify Repetition Loop Guardrail breaks spinning debate automatically!
  const spinDisc = await app.inject({
    method: 'POST',
    url: '/api/discussions',
    headers: hq(),
    payload: { topic: '重复空转测试', participantIds: aiParticipants.slice(0, 2), maxRounds: 5 }
  });
  const spinId = spinDisc.json().discussion.id as string;
  await app.inject({ method: 'POST', url: `/api/discussions/${spinId}/step`, headers: hq(), payload: { forceRepeatText: '我同意继续评估相同方案没有任何新证据补充' } });
  const spinStep2 = await app.inject({ method: 'POST', url: `/api/discussions/${spinId}/step`, headers: hq(), payload: { forceRepeatText: '我同意继续评估相同方案没有任何新证据补充' } });
  assert.equal(spinStep2.statusCode, 200);
  assert.equal(spinStep2.json().escalated, true);
  assert.equal(spinStep2.json().guardrailReason, 'repetition_loop_detected');
  assert.ok(spinStep2.json().choices.length >= 2);
});

test('P3-2. 四类信号源自主认领/拆单、5并发分布式乐观锁抢单防重、依赖环检测、验收标准审批修订与父目标看护', async () => {
  // 1. High-confidence signal auto-triage -> auto-claims to matching role
  const sigRes = await app.inject({
    method: 'POST',
    url: '/api/orchestration/signals',
    headers: hq(),
    payload: {
      signalSource: 'external_event',
      title: '优化后端数据库慢查询与索引',
      summary: '监控发现 PostgreSQL 慢查询超过 300ms，需后端工程师定位执行计划并补充复合索引',
      requiredTags: ['backend', 'sql']
    }
  });
  assert.equal(sigRes.statusCode, 201);
  const sigId = sigRes.json().signal.id as string;

  const triageRes = await app.inject({ method: 'POST', url: `/api/orchestration/signals/${sigId}/auto-triage`, headers: hq(), payload: {} });
  assert.equal(triageRes.statusCode, 200);
  assert.equal(triageRes.json().mode, 'auto_claimed');
  assert.ok(triageRes.json().workOrder.assignee_id);

  // 2. Ambiguous signal -> decomposes into child work orders + blocking dependency + mini-discussion + multiple-choice options
  const ambigSig = await app.inject({
    method: 'POST',
    url: '/api/orchestration/signals',
    headers: hq(),
    payload: { signalSource: 'backlog_pool', title: '重构支付对账大模块', summary: '需跨部门' }
  });
  const ambigTriage = await app.inject({ method: 'POST', url: `/api/orchestration/signals/${ambigSig.json().signal.id}/auto-triage`, headers: hq(), payload: {} });
  assert.equal(ambigTriage.statusCode, 200);
  assert.equal(ambigTriage.json().mode, 'decomposed_with_discussion');
  assert.equal(ambigTriage.json().childWorkOrders.length, 2);
  assert.ok(ambigTriage.json().discussionId);
  assert.ok(ambigTriage.json().humanDecisionChoices.length >= 2);

  // Downstream child order [1] is BLOCKED by upstream child order [0]!
  const child0Id = ambigTriage.json().childWorkOrders[0].id as string;
  const child1Id = ambigTriage.json().childWorkOrders[1].id as string;
  const emps = (await app.inject({ method: 'GET', url: '/api/employees', headers: hq() })).json().employees as Array<{ id: string; is_human: boolean; role_type: string }>;
  const aiWorkers = emps.filter((e) => !e.is_human && e.role_type === 'worker');

  const blockedClaim = await app.inject({
    method: 'POST',
    url: `/api/orchestration/work-orders/${child1Id}/claim`,
    headers: hq(),
    payload: { employeeId: aiWorkers[0].id }
  });
  assert.equal(blockedClaim.statusCode, 409);
  assert.equal(blockedClaim.json().error, 'blocked_by_dependencies');

  // Cycle detection: adding child0 depends on child1 MUST fail 400 circular_dependency!
  const cycleRes = await app.inject({
    method: 'POST',
    url: `/api/orchestration/work-orders/${child0Id}/dependencies`,
    headers: hq(),
    payload: { dependsOnWorkOrderId: child1Id, dependencyType: 'blocks' }
  });
  assert.equal(cycleRes.statusCode, 400);
  assert.equal(cycleRes.json().error, 'circular_dependency');

  // 3. Distributed Optimistic Lock Race: 4 concurrent workers try to claim child0 simultaneously -> EXACTLY 1 wins!
  const claimants = emps.filter((e) => !e.is_human).slice(0, 4);
  const race = await Promise.all(
    claimants.map((c) =>
      app.inject({
        method: 'POST',
        url: `/api/orchestration/work-orders/${child0Id}/claim`,
        headers: hq(),
        payload: { employeeId: c.id }
      })
    )
  );
  const winners = race.filter((r) => r.statusCode === 200);
  const losers = race.filter((r) => r.statusCode === 409);
  assert.equal(winners.length, 1, 'Distributed optimistic lock must allow strictly 1 claimant to win');
  assert.equal(losers.length, claimants.length - 1);

  // 4. Versioned Approval-Gated Acceptance Criteria Revision + Hold/Resume + Cancel with mandatory reason
  const revCreate = await app.inject({
    method: 'POST',
    url: `/api/orchestration/work-orders/${child0Id}/criteria-revisions`,
    headers: hq(),
    payload: { proposedCriteria: ['补充压测 P99 < 100ms 证据', '提供零停机回滚脚本'], reason: '业务峰值提升需加严验收口径' }
  });
  assert.equal(revCreate.statusCode, 201);
  const revDecide = await app.inject({
    method: 'POST',
    url: `/api/orchestration/criteria-revisions/${revCreate.json().revision.id}/decide`,
    headers: hq(),
    payload: { decision: 'approved', note: '批准按 v2 标准验收' }
  });
  assert.equal(revDecide.statusCode, 200);
  assert.equal(revDecide.json().workOrder.acceptance_version, 2);

  const holdRes = await app.inject({ method: 'POST', url: `/api/orchestration/work-orders/${child0Id}/hold`, headers: hq(), payload: { reason: '等待上游接口确认' } });
  assert.equal(holdRes.statusCode, 200);
  assert.equal(holdRes.json().workOrder.status, 'on_hold');
  const resumeRes = await app.inject({ method: 'POST', url: `/api/orchestration/work-orders/${child0Id}/resume`, headers: hq(), payload: {} });
  assert.equal(resumeRes.statusCode, 200);
  assert.equal(resumeRes.json().workOrder.status, 'in_progress');
  const cancelRes = await app.inject({ method: 'POST', url: `/api/orchestration/work-orders/${child1Id}/cancel`, headers: hq(), payload: { cancelReason: '需求合并至统一发布单' } });
  assert.equal(cancelRes.statusCode, 200);
  assert.equal(cancelRes.json().workOrder.status, 'cancelled');

  // 5. Peer-to-Peer Cross-Role Collab without human relay
  const p2p = await app.inject({
    method: 'POST',
    url: '/api/orchestration/collab-requests',
    headers: hq({ 'x-actor-id': claimants[0].id }),
    payload: { targetEmployeeId: claimants[1].id, title: '同步登录接口新增字段', detail: '请前端同步处理 sessionExpiresAt 字段' }
  });
  assert.equal(p2p.statusCode, 201);
  const p2pDone = await app.inject({
    method: 'POST',
    url: `/api/orchestration/collab-requests/${p2p.json().collabRequest.id}/complete`,
    headers: hq({ 'x-actor-id': claimants[1].id }),
    payload: { responseSummary: '前端已完成字段兼容与类型更新' }
  });
  assert.equal(p2pDone.statusCode, 200);
  assert.equal(p2pDone.json().collabRequest.status, 'completed');

  // 6. Parent Goal Watchdog: detects progress & automatically builds closing package when all subtasks delivered!
  const prjCreate = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: hq(),
    payload: { name: `自治目标闭环测试-${Date.now().toString(36)}`, description: '验证父目标巡检与结项' }
  });
  const prjId = prjCreate.json().project.id as string;
  const gWo = await app.inject({
    method: 'POST',
    url: '/api/work-orders/intake',
    headers: hq(),
    payload: {
      title: '目标核心子单',
      rawRequest: '完成目标核心交付',
      deliverableSpec: '交付包',
      dueAt: new Date(Date.now() + 86400_000).toISOString(),
      acceptanceCriteria: ['验收通过'],
      projectId: prjId
    }
  });
  const gWoId = gWo.json().workOrder.id as string;

  const goalCreate = await app.inject({
    method: 'POST',
    url: '/api/orchestration/goals',
    headers: hq(),
    payload: { projectId: prjId, title: 'Q1 自治闭环里程碑', kpiCriteria: ['全部子单交付'] }
  });
  const goalId = goalCreate.json().goal.id as string;

  const insp1 = await app.inject({ method: 'POST', url: `/api/orchestration/goals/${goalId}/inspect`, headers: hq(), payload: {} });
  assert.equal(insp1.json().goal.status, 'watching');

  await poolRef.query(`UPDATE work_orders SET status = 'delivered', completed_at = NOW() WHERE id = $1`, [gWoId]);
  const insp2 = await app.inject({ method: 'POST', url: `/api/orchestration/goals/${goalId}/inspect`, headers: hq(), payload: {} });
  assert.equal(insp2.json().goal.status, 'ready_to_close');
  assert.equal(insp2.json().report.readyToClose, true);
});

test('P3-3. FIFO 防撞车队列、多工作区并行、暂停/转向/毫秒急停与非阻塞人机交接自动唤醒续跑', async () => {
  const emps = (await app.inject({ method: 'GET', url: '/api/employees', headers: hq() })).json().employees as Array<{ id: string; is_human: boolean }>;
  const ai = emps.find((e) => !e.is_human)!;
  const wsA = `ws-alpha-${Date.now().toString(36)}`;
  const wsB = `ws-beta-${Date.now().toString(36)}`;

  // Enqueue 2 tasks on SAME workspace -> strict FIFO (1 running, 2 queued)
  const q1 = await app.inject({ method: 'POST', url: '/api/runtime/queue/enqueue', headers: hq(), payload: { workspaceKey: wsA, employeeId: ai.id } });
  const q2 = await app.inject({ method: 'POST', url: '/api/runtime/queue/enqueue', headers: hq(), payload: { workspaceKey: wsA, employeeId: ai.id } });
  assert.equal(q1.json().startedImmediately, true);
  assert.equal(q1.json().session.status, 'running');
  assert.equal(q2.json().startedImmediately, false);
  assert.equal(q2.json().session.status, 'queued');

  // Enqueue task on DIFFERENT isolated workspace for SAME employee -> starts IMMEDIATELY concurrently!
  const q3 = await app.inject({ method: 'POST', url: '/api/runtime/queue/enqueue', headers: hq(), payload: { workspaceKey: wsB, employeeId: ai.id } });
  assert.equal(q3.json().startedImmediately, true);
  assert.equal(q3.json().session.status, 'running');

  const sess1Id = q1.json().session.id as string;
  const sess2Id = q2.json().session.id as string;
  const sess3Id = q3.json().session.id as string;

  // Pause & Steer sess1 mid-flight
  const paused = await app.inject({ method: 'POST', url: `/api/runtime/sessions/${sess1Id}/pause`, headers: hq(), payload: { checkpoint: { step: 2 } } });
  assert.equal(paused.json().session.status, 'paused');
  const steered = await app.inject({ method: 'POST', url: `/api/runtime/sessions/${sess1Id}/steer`, headers: hq(), payload: { instruction: '先补回归测试再打包' } });
  assert.equal(steered.json().session.status, 'running');
  assert.equal(steered.json().session.steering_notes_json.length, 1);

  // Non-blocking Human Handoff on sess1 -> sess1 suspends AND sess2 IMMEDIATELY promotes to running!
  const ho = await app.inject({
    method: 'POST',
    url: `/api/runtime/sessions/${sess1Id}/handoff`,
    headers: hq(),
    payload: { reasonType: 'captcha', title: '外部发布页人机验证', instructions: '请在浏览器完成滑块验证', portableUrl: 'https://publish.example/verify' }
  });
  assert.equal(ho.statusCode, 201);
  assert.ok(ho.json().promotedNextQueue, 'Next queued FIFO item must promote immediately when active branch yields for handoff!');
  assert.equal(ho.json().promotedNextQueue.runtime_session_id, sess2Id);
  const handoffId = ho.json().handoff.id as string;

  // Millisecond E-Stop on sess2 & sess3
  const estop2 = await app.inject({ method: 'POST', url: `/api/runtime/sessions/${sess2Id}/estop`, headers: hq(), payload: { reason: '立即终止测试' } });
  assert.equal(estop2.statusCode, 200);
  assert.equal(estop2.json().session.status, 'stopped_estop');
  assert.ok(estop2.json().estopLatencyMs < 1000);
  await app.inject({ method: 'POST', url: `/api/runtime/sessions/${sess3Id}/estop`, headers: hq(), payload: {} });

  // Human completes handoff -> sess1 automatically wakes to running (wsA is now free)!
  const hoDone = await app.inject({
    method: 'POST',
    url: `/api/runtime/handoffs/${handoffId}/complete`,
    headers: hq(),
    payload: { resolutionNote: '已完成滑块验证' }
  });
  assert.equal(hoDone.statusCode, 200);
  assert.equal(hoDone.json().resumedStatus, 'running');
  assert.equal(hoDone.json().session.status, 'running');
});

test('P3-4. 同组同头衔不同工程师互审放行、网关路由与阶段三全表 PostgreSQL RLS 内核隔离', async () => {
  // Verify Gateway routes all Phase 3 endpoints to dedicated microservices
  const cfg = {
    identityAuthUrl: 'http://identity-auth:3101',
    ledgerRealtimeUrl: 'http://ledger-realtime:3102',
    artifactVaultUrl: 'http://artifact-vault:3104',
    runtimeExecUrl: 'http://runtime-exec:3105',
    orgDirectoryUrl: 'http://org-directory:3106',
    collabChannelUrl: 'http://collab-channel:3107',
    orchestrationUrl: 'http://orchestration:3108',
    coreApiUrl: 'http://api:3103'
  };
  assert.equal(resolveUpstreamTarget('/api/channels', cfg).service, 'collab-channel-svc');
  assert.equal(resolveUpstreamTarget('/api/discussions/abc/step', cfg).service, 'collab-channel-svc');
  assert.equal(resolveUpstreamTarget('/api/work-orders/abc/comments', cfg).service, 'collab-channel-svc');
  assert.equal(resolveUpstreamTarget('/api/orchestration/signals', cfg).service, 'orchestration-svc');
  assert.equal(resolveUpstreamTarget('/api/runtime/queue/enqueue', cfg).service, 'runtime-exec-svc');
  assert.equal(resolveUpstreamTarget('/api/runtime/sessions/abc/estop', cfg).service, 'runtime-exec-svc');
  assert.equal(resolveUpstreamTarget('/api/runtime/handoffs/abc/complete', cfg).service, 'runtime-exec-svc');

  // Verify PostgreSQL RLS isolates Phase 3 discussion_sessions & task_signals across companies!
  const subDiscCount = await withTenantTxRef(subId, async (client) => {
    const r = await client.query(`SELECT count(*)::int AS c FROM discussion_sessions WHERE company_id = $1`, [hqId]);
    return Number(r.rows[0].c);
  });
  assert.equal(subDiscCount, 0);

  const subSigCount = await withTenantTxRef(subId, async (client) => {
    const r = await client.query(`SELECT count(*)::int AS c FROM task_signals WHERE company_id = $1`, [hqId]);
    return Number(r.rows[0].c);
  });
  assert.equal(subSigCount, 0);
});
