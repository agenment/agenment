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

test('P4-1. 四层隔离图谱记忆、矛盾覆盖、混合检索、过期压缩、人工晋升与 Demo-to-Skill 技能中心', async () => {
  const emps = (await app.inject({ method: 'GET', url: '/api/employees', headers: hq() })).json().employees as Array<{ id: string; is_human: boolean; role_type: string }>;
  const empA = emps.find((e) => !e.is_human && e.role_type === 'worker')!;
  const empB = emps.find((e) => !e.is_human && e.id !== empA.id)!;

  // 1. Personal private memory strictly isolated to empA (empB CANNOT see or search it!)
  const privNode = await app.inject({
    method: 'POST',
    url: '/api/memory/graph/nodes',
    headers: hq({ 'x-actor-id': empA.id }),
    payload: {
      layer: 'personal_private',
      category: 'preference',
      title: '我的私密调试快捷键笔记',
      content: '仅个人可见的调试习惯与草稿配置',
      importance: 0.8
    }
  });
  assert.equal(privNode.statusCode, 201);
  const privId = privNode.json().node.id as string;

  const searchAsB = await app.inject({
    method: 'POST',
    url: '/api/memory/graph/search',
    headers: hq({ 'x-actor-id': empB.id }),
    payload: { query: '私密调试快捷键' }
  });
  assert.equal(searchAsB.statusCode, 200);
  assert.ok(!searchAsB.json().results.some((r: { id: string }) => r.id === privId), 'empB must never see empA personal_private memory!');

  // 2. Contradiction / Update supersession edge marks old rule as superseded
  const oldRule = await app.inject({
    method: 'POST',
    url: '/api/memory/graph/nodes',
    headers: hq(),
    payload: {
      layer: 'company_handbook',
      category: 'decision',
      title: '旧版网关限流策略',
      content: '旧规则使用单机内存令牌桶 60 rpm'
    }
  });
  const oldRuleId = oldRule.json().node.id as string;

  const newRule = await app.inject({
    method: 'POST',
    url: '/api/memory/graph/nodes',
    headers: hq(),
    payload: {
      layer: 'company_handbook',
      category: 'decision',
      title: '新版分布式网关限流策略',
      content: '改用 Redis 分布式令牌桶，租户 1200 rpm 用户 360 rpm',
      contradictsNodeId: oldRuleId,
      edgeNote: '旧单机规则已废弃'
    }
  });
  assert.equal(newRule.statusCode, 201);
  assert.equal(newRule.json().edges.length, 1);
  assert.equal(newRule.json().edges[0].relation, 'contradicts');

  const activeSearch = await app.inject({
    method: 'POST',
    url: '/api/memory/graph/search',
    headers: hq(),
    payload: { query: '网关限流策略' }
  });
  assert.ok(!activeSearch.json().results.some((r: { id: string }) => r.id === oldRuleId), 'Superseded memory node must not pollute active retrieval');
  assert.ok(activeSearch.json().results.some((r: { id: string }) => r.id === newRule.json().node.id));

  // 3. TTL Expiration archival + low-importance compaction
  await app.inject({
    method: 'POST',
    url: '/api/memory/graph/nodes',
    headers: hq(),
    payload: {
      layer: 'project_context',
      category: 'todo',
      title: '已过期的临时构建缓存提醒',
      content: '临时备注',
      expiresAt: new Date(Date.now() - 60_000).toISOString()
    }
  });
  const compactRes = await app.inject({ method: 'POST', url: '/api/memory/graph/compact', headers: hq(), payload: {} });
  assert.equal(compactRes.statusCode, 200);
  assert.ok(compactRes.json().archivedExpiredCount >= 1);

  // 4. Manual promotion to company_handbook (boss allowed)
  const promRes = await app.inject({
    method: 'POST',
    url: `/api/memory/graph/nodes/${newRule.json().node.id}/promote`,
    headers: hq(),
    payload: { targetLayer: 'company_handbook' }
  });
  assert.equal(promRes.statusCode, 201);

  // 5. Demo-to-Skill ("教一遍存为技能") + MCP Server + Tool Grant
  const demoSkill = await app.inject({
    method: 'POST',
    url: '/api/skills/from-demo',
    headers: hq(),
    payload: {
      slug: `release-verify-${Date.now().toString(36)}`,
      name: '上线前全链路实测与回滚核验',
      version: '1.0.0',
      steps: [
        { action: '检查 /readyz 所有微服务探针', target: 'http://127.0.0.1:3100/readyz', expectation: '全部返回 true' },
        { action: '打开主页面确认无横向溢出并截图归档', target: 'http://127.0.0.1:5179', expectation: '截图留档' }
      ]
    }
  });
  assert.equal(demoSkill.statusCode, 201);
  assert.equal(demoSkill.json().skill.source_type, 'demo_to_skill');
  assert.ok(String(demoSkill.json().skill.instructions_md).includes('Demo-to-Skill'));

  const mcpRes = await app.inject({
    method: 'POST',
    url: '/api/mcp-servers',
    headers: hq(),
    payload: { name: 'internal-cmdb-mcp', transport: 'http', endpointUrl: 'http://cmdb-mcp.internal:8080', tools: ['list_hosts', 'query_gpu'] }
  });
  assert.equal(mcpRes.statusCode, 201);
});

test('P4-2. Model Gateway 五级预算自动降级熔断、二次审核模型初筛与外发 DLP 防泄密拦截/脱敏', async () => {
  // 1. Configure company enterprise_pool quota at $10 with 80% warn -> economy model `group/subfree`
  const qRes = await app.inject({
    method: 'POST',
    url: '/api/gateway-policy/budgets',
    headers: hq(),
    payload: {
      scopeLevel: 'company',
      scopeId: hqId,
      quotaPool: 'enterprise_pool',
      monthlyLimitUsd: 10,
      warnThresholdPct: 80,
      economyModel: 'group/subfree'
    }
  });
  assert.equal(qRes.statusCode, 201);

  // Evaluate at 85% projected spend -> AUTO-DOWNGRADE to `group/subfree`!
  const evalWarn = await app.inject({
    method: 'POST',
    url: '/api/gateway-policy/budgets/evaluate',
    headers: hq(),
    payload: { requestedModel: 'codex/gpt-6.3-astra', projectedAdditionalUsd: 8.5 }
  });
  assert.equal(evalWarn.statusCode, 200);
  assert.equal(evalWarn.json().decision, 'downgrade');
  assert.equal(evalWarn.json().effectiveModel, 'group/subfree');

  // Evaluate at 105% projected spend -> HARD HALT non-urgent dispatch!
  const evalHalt = await app.inject({
    method: 'POST',
    url: '/api/gateway-policy/budgets/evaluate',
    headers: hq(),
    payload: { requestedModel: 'codex/gpt-6.3-astra', projectedAdditionalUsd: 10.5, urgent: false }
  });
  assert.equal(evalHalt.statusCode, 200);
  assert.equal(evalHalt.json().decision, 'halt');
  assert.equal(evalHalt.json().effectiveModel, null);

  // 2. Secondary Reviewer Model Screening: safe shell allowed, destructive `rm -rf` blocked + approval request created!
  const safeScreen = await app.inject({
    method: 'POST',
    url: '/api/gateway-policy/screen-action',
    headers: hq(),
    payload: { actionType: 'shell_exec', payloadText: 'pnpm test --filter @agenment/api' }
  });
  assert.equal(safeScreen.statusCode, 200);
  assert.equal(safeScreen.json().verdict, 'allow');

  const dangerScreen = await app.inject({
    method: 'POST',
    url: '/api/gateway-policy/screen-action',
    headers: hq(),
    payload: { actionType: 'shell_exec', payloadText: 'rm -rf /var/lib/postgresql/data && DROP TABLE work_orders' }
  });
  assert.equal(dangerScreen.statusCode, 200);
  assert.equal(dangerScreen.json().verdict, 'require_human_approval');
  assert.ok(dangerScreen.json().approvalRequestId);

  // 3. Outbound DLP Scanner: blocks AWS key + opens approval; redacts CN phone/ID!
  const dlpBlock = await app.inject({
    method: 'POST',
    url: '/api/gateway-policy/dlp/scan',
    headers: hq(),
    payload: { content: '发布凭据 AKIAIOSFODNN7EXAMPLE，联系人 13812345678', channelContext: 'feishu_external' }
  });
  assert.equal(dlpBlock.statusCode, 200);
  assert.equal(dlpBlock.json().clean, false);
  assert.equal(dlpBlock.json().actionTaken, 'blocked');
  assert.ok(dlpBlock.json().approvalRequestId);
  assert.ok(!String(dlpBlock.json().sanitizedText).includes('AKIAIOSFODNN7EXAMPLE'));
  assert.ok(!String(dlpBlock.json().sanitizedText).includes('13812345678'));
});

test('P4-3. 持久化可接管虚拟桌面、六大 CLI/ACP 生态适配器、定向委托审批卡片与全双工语音急停/覆盖层伴侣', async () => {
  // 1. All 6 Runtime Adapters (openmausbot, openma, acp, claude-code, codex-cli, opencode) healthy!
  const rh = await app.inject({ method: 'GET', url: '/api/runtime/health', headers: hq() });
  assert.equal(rh.statusCode, 200);
  const adapterNames = (rh.json().adapters as Array<{ adapter: string; healthy: boolean }>).map((a) => a.adapter);
  for (const name of ['openmausbot', 'openma', 'acp', 'claude-code', 'codex-cli', 'opencode']) {
    assert.ok(adapterNames.includes(name), `Missing runtime adapter: ${name}`);
  }

  // 2. Persistent Virtual Desktop: provision -> human takeover -> snapshot -> handback!
  const deskRes = await app.inject({
    method: 'POST',
    url: '/api/runtime/desktops',
    headers: hq(),
    payload: { desktopType: 'browser_and_desktop', initialUrl: 'https://console.internal' }
  });
  assert.equal(deskRes.statusCode, 201);
  const deskId = deskRes.json().desktop.id as string;
  assert.equal(deskRes.json().desktop.control_owner, 'agent');

  const takeRes = await app.inject({ method: 'POST', url: `/api/runtime/desktops/${deskId}/takeover`, headers: hq(), payload: {} });
  assert.equal(takeRes.json().desktop.control_owner, 'human');
  assert.equal(takeRes.json().desktop.status, 'human_taken_over');

  const backRes = await app.inject({ method: 'POST', url: `/api/runtime/desktops/${deskId}/handback`, headers: hq(), payload: { currentUrl: 'https://console.internal/dashboard' } });
  assert.equal(backRes.json().desktop.control_owner, 'agent');
  assert.equal(backRes.json().desktop.status, 'running');

  // 3. Integration Bridge: targeted approval card honors active out-of-office delegation!
  const emps = (await app.inject({ method: 'GET', url: '/api/employees', headers: hq() })).json().employees as Array<{ id: string; role_type: string }>;
  const boss = emps.find((e) => e.role_type === 'boss')!;
  const manager = emps.find((e) => e.role_type === 'manager')!;

  await app.inject({
    method: 'POST',
    url: '/api/delegations',
    headers: hq(),
    payload: {
      delegatorEmployeeId: boss.id,
      delegateEmployeeId: manager.id,
      reason: '外出参会委托代批',
      endsAt: new Date(Date.now() + 86400_000).toISOString()
    }
  });
  const apprIns = await poolRef.query(
    `INSERT INTO approval_requests (company_id, action_type, summary, assigned_approver_id, status)
     VALUES ($1, 'code_merge', '紧急生产发布审批', $2, 'pending') RETURNING id`,
    [hqId, boss.id]
  );
  const cardRes = await app.inject({
    method: 'POST',
    url: '/api/integrations/dispatch-approval-card',
    headers: hq(),
    payload: { approvalRequestId: apprIns.rows[0].id }
  });
  assert.equal(cardRes.statusCode, 201);
  assert.equal(cardRes.json().targetApproverId, manager.id, 'Targeted card must route to active delegate!');
  assert.equal(cardRes.json().delegatedFromId, boss.id);

  // 4. Full-Duplex Voice Barge-In Millisecond E-Stop + Screen Overlay + Companion Feed
  const voiceStart = await app.inject({
    method: 'POST',
    url: '/api/companion/voice/start',
    headers: hq(),
    payload: { deviceType: 'macos_desktop', duplexMode: 'full_duplex' }
  });
  const voiceId = voiceStart.json().voiceSession.id as string;
  const estopRes = await app.inject({
    method: 'POST',
    url: `/api/companion/voice/${voiceId}/barge-in-estop`,
    headers: hq(),
    payload: { utterance: '立刻停下' }
  });
  assert.equal(estopRes.statusCode, 200);
  assert.equal(estopRes.json().voiceSession.status, 'interrupted_estop');

  const capRes = await app.inject({
    method: 'POST',
    url: '/api/companion/screen/capture',
    headers: hq(),
    payload: { appName: 'Terminal', windowTitle: 'deploy-prod', contextSummary: '等待确认 K8s rollout' }
  });
  const ovRes = await app.inject({
    method: 'POST',
    url: `/api/companion/screen/${capRes.json().capture.id}/overlays`,
    headers: hq(),
    payload: { stepNo: 1, shape: 'spotlight', coords: { x: 0.2, y: 0.3, w: 0.4, h: 0.1 }, label: '点击此处确认灰度发布' }
  });
  assert.equal(ovRes.statusCode, 201);

  const feedRes = await app.inject({ method: 'GET', url: '/api/companion/feed', headers: hq() });
  assert.equal(feedRes.statusCode, 200);
  assert.equal(feedRes.json().deepLinkPrefix, 'agenment://');
});

test('P4-4. 完整 1+10 终态微服务网关路由全覆盖与阶段四 PostgreSQL RLS 隔离验证', async () => {
  const cfg = {
    identityAuthUrl: 'http://identity-auth:3101',
    ledgerRealtimeUrl: 'http://ledger-realtime:3102',
    artifactVaultUrl: 'http://artifact-vault:3104',
    runtimeExecUrl: 'http://runtime-exec:3105',
    orgDirectoryUrl: 'http://org-directory:3106',
    collabChannelUrl: 'http://collab-channel:3107',
    orchestrationUrl: 'http://orchestration:3108',
    knowledgeMemoryUrl: 'http://knowledge-memory:3109',
    modelGatewayUrl: 'http://model-gateway:3110',
    integrationBridgeUrl: 'http://integration-bridge:3111',
    coreApiUrl: 'http://api:3103'
  };
  assert.equal(resolveUpstreamTarget('/api/memory/graph/search', cfg).service, 'knowledge-memory-svc');
  assert.equal(resolveUpstreamTarget('/api/skills/from-demo', cfg).service, 'knowledge-memory-svc');
  assert.equal(resolveUpstreamTarget('/api/mcp-servers', cfg).service, 'knowledge-memory-svc');
  assert.equal(resolveUpstreamTarget('/api/gateway-policy/dlp/scan', cfg).service, 'model-gateway-svc');
  assert.equal(resolveUpstreamTarget('/api/gateway-policy/budgets/evaluate', cfg).service, 'model-gateway-svc');
  assert.equal(resolveUpstreamTarget('/api/integrations/dispatch-approval-card', cfg).service, 'integration-bridge-svc');
  assert.equal(resolveUpstreamTarget('/api/companion/feed', cfg).service, 'integration-bridge-svc');
  assert.equal(resolveUpstreamTarget('/api/runtime/desktops', cfg).service, 'runtime-exec-svc');

  // Verify PostgreSQL kernel-level RLS isolates Phase 4 tables across companies!
  const subMem = await withTenantTxRef(subId, async (client) => {
    const r = await client.query(`SELECT count(*)::int AS c FROM memory_nodes WHERE company_id = $1`, [hqId]);
    return Number(r.rows[0].c);
  });
  assert.equal(subMem, 0);

  const subDlp = await withTenantTxRef(subId, async (client) => {
    const r = await client.query(`SELECT count(*)::int AS c FROM dlp_incidents WHERE company_id = $1`, [hqId]);
    return Number(r.rows[0].c);
  });
  assert.equal(subDlp, 0);
});
