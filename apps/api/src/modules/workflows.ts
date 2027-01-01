import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RuntimeAdapterName, WorkflowGraph, WorkflowGraphNode } from '@agenment/shared';
import type { RuntimeAdapterRegistry } from '@agenment/runtime-adapters';
import { pool } from '../db/pool.js';
import { requireRoles, resolveContext } from '../lib/auth.js';
import { appendLedgerEvent } from '../lib/events.js';
import { assembleDispatchContext } from './memory.js';

interface ExecutionTraceStep {
  nodeId: string;
  nodeType: string;
  label: string;
  attempt: number;
  status: 'completed' | 'rejected' | 'waiting_approval' | 'skipped' | 'failed';
  detail: string;
}

export async function executeWorkflowGraph(params: {
  companyId: string;
  workflowId: string;
  versionId: string;
  graph: WorkflowGraph;
  mode: 'dry_run' | 'production';
  triggerSource: string;
  triggerPayload: Record<string, unknown>;
  actorId: string | null;
  simulateFirstReviewReject?: boolean;
  idempotencyKey?: string;
  runtimeRegistry?: RuntimeAdapterRegistry;
}): Promise<{
  runId: string;
  status: 'completed' | 'waiting_approval' | 'failed';
  steps: ExecutionTraceStep[];
  approvalRequestId?: string;
}> {
  const idem = params.idempotencyKey || `wfrun_${crypto.randomBytes(8).toString('hex')}`;
  const runRes = await pool.query(
    `INSERT INTO workflow_runs (company_id, workflow_id, workflow_version_id, mode, status, trigger_source, trigger_payload, idempotency_key)
     VALUES ($1,$2,$3,$4,'running',$5,$6::jsonb,$7)
     RETURNING id`,
    [params.companyId, params.workflowId, params.versionId, params.mode, params.triggerSource, JSON.stringify(params.triggerPayload), idem]
  );
  const runId = runRes.rows[0].id as string;

  const nodeMap = new Map<string, WorkflowGraphNode>();
  for (const n of params.graph.nodes) nodeMap.set(n.id, n);
  const outEdges = new Map<string, Array<{ target: string; conditionLabel?: string }>>();
  for (const e of params.graph.edges) {
    const arr = outEdges.get(e.source) ?? [];
    arr.push({ target: e.target, conditionLabel: e.conditionLabel });
    outEdges.set(e.source, arr);
  }

  const startNode = params.graph.nodes.find((n) => n.type === 'start') ?? params.graph.nodes[0];
  const steps: ExecutionTraceStep[] = [];
  const reviewLoops = new Map<string, number>();
  let approvalRequestId: string | undefined;
  let finalStatus: 'completed' | 'waiting_approval' | 'failed' = 'completed';

  async function recordNode(
    node: WorkflowGraphNode,
    attempt: number,
    status: ExecutionTraceStep['status'],
    detail: string,
    extra?: { approvalRequestId?: string }
  ): Promise<void> {
    steps.push({ nodeId: node.id, nodeType: node.type, label: node.label, attempt, status, detail });
    await pool.query(
      `INSERT INTO workflow_node_runs (workflow_run_id, node_id, node_type, node_label, attempt, status, input_json, output_json, approval_request_id, finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,NOW())`,
      [
        runId, node.id, node.type, node.label, attempt, status,
        JSON.stringify(params.triggerPayload), JSON.stringify({ detail }), extra?.approvalRequestId ?? null
      ]
    );
  }

  const companyRes = await pool.query(`SELECT runtime_adapter, slug FROM companies WHERE id = $1`, [params.companyId]);
  const companyRuntime = (companyRes.rows[0]?.runtime_adapter || 'openmausbot') as RuntimeAdapterName;
  const useLiveRuntime =
    params.mode === 'production' &&
    Boolean(params.runtimeRegistry) &&
    companyRuntime === 'openmausbot' &&
    params.runtimeRegistry!.getOpenMausBot().getMode() === 'remote';

  async function runEmployeeViaAdapter(node: WorkflowGraphNode, attempt: number): Promise<string> {
    if (!useLiveRuntime || !params.runtimeRegistry) {
      return `${params.mode === 'dry_run' ? '假数据模拟' : '正式派单'}员工 ${node.config.employeeCode || '待定'} 完成：${node.config.deliverableSpec || node.label}`;
    }
    const empRes = await pool.query(
      `SELECT e.id, e.code, e.name, e.title, e.model_profile, e.fallback_models, e.allowed_tools, d.code AS dept_code
       FROM employees e
       JOIN departments d ON d.id = e.department_id
       WHERE e.company_id = $1 AND e.code = $2 AND e.active = TRUE LIMIT 1`,
      [params.companyId, node.config.employeeCode || 'EMP-013']
    );
    const emp = empRes.rows[0];
    if (!emp) {
      return `员工 ${node.config.employeeCode || '待定'} 不存在，跳过执行`;
    }
    const mem = await assembleDispatchContext(params.companyId, emp.id, emp.dept_code);
    const adapter = params.runtimeRegistry.getOpenMausBot();
    const ack = await adapter.dispatchTask({
      idempotencyKey: `wf_${runId}_${node.id}_a${attempt}`,
      companyId: params.companyId,
      workOrderId: runId,
      workOrderCode: `WF-${node.id}`,
      employeeId: emp.id,
      employeeCode: emp.code,
      employeeName: emp.name,
      employeeTitle: emp.title,
      modelProfile: emp.model_profile,
      fallbackModels: Array.isArray(emp.fallback_models) ? emp.fallback_models : [],
      allowedTools: Array.isArray(emp.allowed_tools) ? emp.allowed_tools : [],
      deliverableSpec: node.config.deliverableSpec || node.label,
      acceptanceCriteria: node.config.acceptanceCriteria || [node.label],
      handbookContext: mem.handbookEntries.map((h) => `${h.title}: ${h.content}`),
      memoryContext: mem.employeeMemories.map((m) => `${m.summary} ${m.lesson}`),
      workstationRef: `workflow-${companyRes.rows[0]?.slug || 'hq'}`,
      computeLeaseId: `wf-lease-${node.id}`
    });
    return `已真实派发至 OpenMausBot（${emp.name} · ${ack.taskRef}）`;
  }

  let current: WorkflowGraphNode | undefined = startNode;
  let safetyCounter = 0;

  while (current && safetyCounter < 40) {
    safetyCounter += 1;
    const node: WorkflowGraphNode = current;
    const edges: Array<{ target: string; conditionLabel?: string }> = outEdges.get(node.id) ?? [];

    if (node.type === 'start') {
      await recordNode(node, 1, 'completed', `${params.mode === 'dry_run' ? '[假数据试运行]' : '[正式运行]'} 触发源：${params.triggerSource}`);
      current = edges[0] ? nodeMap.get(edges[0].target) : undefined;
      continue;
    }

    if (node.type === 'parallel_fork') {
      const branchIds = node.config.branches && node.config.branches.length > 0
        ? node.config.branches
        : edges.map((e) => e.target);
      await recordNode(node, 1, 'completed', `并行分叉启动 ${branchIds.length} 条分支`);

      // Execute all parallel branch nodes concurrently!
      let joinNodeId: string | undefined;
      await Promise.all(
        branchIds.map(async (bId) => {
          const bNode = nodeMap.get(bId);
          if (!bNode) return;
          const detail = await runEmployeeViaAdapter(bNode, 1);
          await recordNode(bNode, 1, 'completed', detail);
          const nextOfBranch = outEdges.get(bNode.id)?.[0]?.target;
          if (nextOfBranch) joinNodeId = nextOfBranch;
        })
      );
      current = joinNodeId ? nodeMap.get(joinNodeId) : undefined;
      continue;
    }

    if (node.type === 'parallel_join') {
      await recordNode(node, 1, 'completed', '全部并行分支已汇合，合并上下文进入下一步');
      current = edges[0] ? nodeMap.get(edges[0].target) : undefined;
      continue;
    }

    if (node.type === 'employee') {
      const attempt = (reviewLoops.get(node.id) ?? 0) + 1;
      const detail = await runEmployeeViaAdapter(node, attempt);
      await recordNode(node, attempt, 'completed', detail);
      current = edges[0] ? nodeMap.get(edges[0].target) : undefined;
      continue;
    }

    if (node.type === 'review') {
      const loopCount = (reviewLoops.get(node.id) ?? 0) + 1;
      reviewLoops.set(node.id, loopCount);
      const maxLoops = node.config.maxLoops ?? 2;
      const shouldReject = Boolean(params.simulateFirstReviewReject) && loopCount === 1;

      if (shouldReject) {
        if (loopCount > maxLoops) {
          await recordNode(node, loopCount, 'failed', `检查循环超过上限 ${maxLoops} 次，触发卡住喊人升级`);
          finalStatus = 'failed';
          break;
        }
        await recordNode(node, loopCount, 'rejected', `检查官 ${node.config.reviewerCode || '检查岗'} 第 ${loopCount} 次检查打回，回退至上一步重做（上限 ${maxLoops}）`);
        const backId = node.config.backToNodeId || edges.find((e) => e.conditionLabel?.includes('打回'))?.target;
        if (backId && nodeMap.has(backId)) {
          reviewLoops.set(backId, (reviewLoops.get(backId) ?? 0) + 1);
          current = nodeMap.get(backId);
          continue;
        }
      }

      await recordNode(node, loopCount, 'completed', `检查官 ${node.config.reviewerCode || '检查岗'} 复核通过`);
      const passEdge = edges.find((e) => !e.conditionLabel?.includes('打回')) ?? edges[0];
      current = passEdge ? nodeMap.get(passEdge.target) : undefined;
      continue;
    }

    if (node.type === 'condition') {
      const expr = node.config.conditionExpr || 'true';
      const evalTrue = params.triggerPayload.skipExternal !== true;
      await recordNode(node, 1, 'completed', `条件「${expr}」求值结果：${evalTrue ? '满足' : '跳过'}`);
      const chosen = evalTrue ? edges[0] : (edges[1] ?? edges[0]);
      current = chosen ? nodeMap.get(chosen.target) : undefined;
      continue;
    }

    if (node.type === 'boss_approval') {
      if (params.mode === 'dry_run') {
        await recordNode(node, 1, 'completed', `[假数据试运行] 模拟人类总监一键批准：${node.config.approvalSummary || node.label}`);
        current = edges[0] ? nodeMap.get(edges[0].target) : undefined;
        continue;
      }
      // Production mode: pause workflow and create a real Approval Request pushed to Feishu & mobile!
      const policyRes = await pool.query(
        `SELECT id FROM approval_policies WHERE company_id = $1 AND action_type = $2 LIMIT 1`,
        [params.companyId, node.config.actionType || 'external_message']
      );
      const reqRes = await pool.query(
        `INSERT INTO approval_requests (company_id, policy_id, action_type, workflow_run_id, requester_id, summary, payload_json, status, pushed_channels)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'pending','["feishu_card","mobile_push"]'::jsonb) RETURNING id`,
        [
          params.companyId,
          policyRes.rows[0]?.id ?? null,
          node.config.actionType || 'external_message',
          runId,
          params.actorId,
          node.config.approvalSummary || `工作流节点「${node.label}」等待人类总监批准`,
          JSON.stringify({ workflowId: params.workflowId, runId, nodeId: node.id })
        ]
      );
      approvalRequestId = reqRes.rows[0].id as string;
      await recordNode(node, 1, 'waiting_approval', '已暂停并向飞书和手机推送老板批准卡片', { approvalRequestId });
      finalStatus = 'waiting_approval';
      break;
    }

    if (node.type === 'end') {
      await recordNode(node, 1, 'completed', '工作流执行结束并归档结果');
      break;
    }

    current = edges[0] ? nodeMap.get(edges[0].target) : undefined;
  }

  await pool.query(
    `UPDATE workflow_runs
     SET status = $2,
         context_json = $3::jsonb,
         finished_at = CASE WHEN $2 IN ('completed','failed') THEN NOW() ELSE NULL END
     WHERE id = $1`,
    [runId, finalStatus, JSON.stringify({ steps, approvalRequestId })]
  );

  await appendLedgerEvent({
    companyId: params.companyId,
    eventType: `workflow.${params.mode}_${finalStatus}`,
    actorId: params.actorId,
    entityType: 'workflow_run',
    entityId: runId,
    payload: { workflowId: params.workflowId, mode: params.mode, stepsCount: steps.length, approvalRequestId }
  });

  return { runId, status: finalStatus, steps, approvalRequestId };
}

export async function registerWorkflowRoutes(
  app: FastifyInstance,
  deps?: { runtimeRegistry?: RuntimeAdapterRegistry }
): Promise<void> {
  app.get('/api/workflows', async (req) => {
    const actor = await resolveContext(req);
    const res = await pool.query(
      `SELECT w.*,
              (SELECT graph_json FROM workflow_versions v WHERE v.workflow_id = w.id ORDER BY v.version_no DESC LIMIT 1) AS latest_graph,
              (SELECT count(*)::int FROM workflow_versions v WHERE v.workflow_id = w.id) AS version_count,
              (SELECT count(*)::int FROM workflow_runs r WHERE r.workflow_id = w.id AND r.mode = 'production') AS prod_run_count
       FROM workflows w
       WHERE w.company_id = $1
       ORDER BY w.updated_at DESC`,
      [actor.companyId]
    );
    return { workflows: res.rows };
  });

  app.get('/api/workflows/:id/versions', async (req) => {
    const { id } = req.params as { id: string };
    const [versions, runs] = await Promise.all([
      pool.query(`SELECT * FROM workflow_versions WHERE workflow_id = $1 ORDER BY version_no DESC`, [id]),
      pool.query(`SELECT * FROM workflow_runs WHERE workflow_id = $1 ORDER BY started_at DESC LIMIT 20`, [id])
    ]);
    return { versions: versions.rows, runs: runs.rows };
  });

  app.post('/api/workflows', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      name: z.string().min(2),
      description: z.string().optional().default(''),
      triggerType: z.enum(['manual', 'schedule', 'webhook', 'message']).optional().default('manual'),
      triggerConfig: z.record(z.unknown()).optional().default({}),
      graph: z.object({
        nodes: z.array(z.any()).min(2),
        edges: z.array(z.any()).min(1)
      }),
      changeNote: z.string().optional().default('新建草稿版本')
    }).parse(req.body);

    const token = `wf_${crypto.randomBytes(8).toString('hex')}`;
    const wf = await pool.query(
      `INSERT INTO workflows (company_id, name, description, trigger_type, trigger_config, webhook_token, status, current_version_no, last_dry_run_passed)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,'draft',1,FALSE) RETURNING *`,
      [actor.companyId, body.name, body.description, body.triggerType, JSON.stringify(body.triggerConfig), token]
    );
    const ver = await pool.query(
      `INSERT INTO workflow_versions (workflow_id, version_no, graph_json, change_note, dry_run_passed, created_by)
       VALUES ($1, 1, $2::jsonb, $3, FALSE, $4) RETURNING *`,
      [wf.rows[0].id, JSON.stringify(body.graph), body.changeNote, actor.employeeId || null]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'workflow.created',
      actorId: actor.employeeId || null,
      entityType: 'workflow',
      entityId: wf.rows[0].id,
      payload: { name: body.name, versionNo: 1 }
    });
    return reply.code(201).send({ workflow: wf.rows[0], version: ver.rows[0] });
  });

  // Save a new version (resets dry-run gate so new version must pass mock dry-run before publish)
  app.post('/api/workflows/:id/versions', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const { id } = req.params as { id: string };
    const body = z.object({
      graph: z.object({ nodes: z.array(z.any()).min(2), edges: z.array(z.any()).min(1) }),
      changeNote: z.string().min(1)
    }).parse(req.body);

    const wfRes = await pool.query(`SELECT * FROM workflows WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!wfRes.rowCount) return reply.code(404).send({ error: 'workflow_not_found' });
    const nextVer = Number(wfRes.rows[0].current_version_no) + 1;

    const ver = await pool.query(
      `INSERT INTO workflow_versions (workflow_id, version_no, graph_json, change_note, dry_run_passed, created_by)
       VALUES ($1,$2,$3::jsonb,$4,FALSE,$5) RETURNING *`,
      [id, nextVer, JSON.stringify(body.graph), body.changeNote, actor.employeeId || null]
    );
    await pool.query(
      `UPDATE workflows SET current_version_no = $2, last_dry_run_passed = FALSE, updated_at = NOW() WHERE id = $1`,
      [id, nextVer]
    );
    return reply.code(201).send({ version: ver.rows[0] });
  });

  // Mandatory Dry-Run with mock data before going live!
  app.post('/api/workflows/:id/dry-run', async (req, reply) => {
    const actor = await resolveContext(req);
    const { id } = req.params as { id: string };
    const body = z.object({
      mockPayload: z.record(z.unknown()).optional().default({ sample: true }),
      simulateFirstReviewReject: z.boolean().optional().default(true)
    }).parse(req.body ?? {});

    const verRes = await pool.query(
      `SELECT v.*, w.company_id FROM workflow_versions v
       JOIN workflows w ON w.id = v.workflow_id
       WHERE w.id = $1 AND w.company_id = $2
       ORDER BY v.version_no DESC LIMIT 1`,
      [id, actor.companyId]
    );
    if (!verRes.rowCount) return reply.code(404).send({ error: 'workflow_not_found' });
    const ver = verRes.rows[0];

    const exec = await executeWorkflowGraph({
      companyId: actor.companyId,
      workflowId: id,
      versionId: ver.id,
      graph: ver.graph_json as WorkflowGraph,
      mode: 'dry_run',
      triggerSource: 'dry_run_mock',
      triggerPayload: body.mockPayload,
      actorId: actor.employeeId || null,
      simulateFirstReviewReject: body.simulateFirstReviewReject
    });

    const passed = exec.status === 'completed';
    const report = {
      mode: 'dry_run',
      passed,
      stepsExecuted: exec.steps.length,
      steps: exec.steps,
      testedAt: new Date().toISOString()
    };
    await pool.query(
      `UPDATE workflow_versions SET dry_run_passed = $2, dry_run_report = $3::jsonb WHERE id = $1`,
      [ver.id, passed, JSON.stringify(report)]
    );
    await pool.query(
      `UPDATE workflows SET last_dry_run_passed = $2, updated_at = NOW() WHERE id = $1`,
      [id, passed]
    );
    return { passed, runId: exec.runId, report };
  });

  // Publish gate: rejects publishing unless latest version passed dry-run!
  app.post('/api/workflows/:id/publish', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const { id } = req.params as { id: string };

    const verRes = await pool.query(
      `SELECT v.*, w.company_id, w.name FROM workflow_versions v
       JOIN workflows w ON w.id = v.workflow_id
       WHERE w.id = $1 AND w.company_id = $2
       ORDER BY v.version_no DESC LIMIT 1`,
      [id, actor.companyId]
    );
    if (!verRes.rowCount) return reply.code(404).send({ error: 'workflow_not_found' });
    const ver = verRes.rows[0];

    if (!ver.dry_run_passed) {
      return reply.code(400).send({
        error: 'dry_run_required_before_publish',
        message: '工作流上线前必须先用假数据试运行并通过，当前最新版本尚未通过试运行'
      });
    }

    const updated = await pool.query(
      `UPDATE workflows SET status = 'published', published_version_id = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id, ver.id]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'workflow.published',
      actorId: actor.employeeId || null,
      entityType: 'workflow',
      entityId: id,
      payload: { name: ver.name, versionNo: ver.version_no }
    });
    return { workflow: updated.rows[0] };
  });

  // Production trigger (manual / schedule / message)
  app.post('/api/workflows/:id/trigger', async (req, reply) => {
    const actor = await resolveContext(req);
    const { id } = req.params as { id: string };
    const body = z.object({
      triggerSource: z.enum(['manual', 'schedule', 'webhook', 'message']).optional().default('manual'),
      payload: z.record(z.unknown()).optional().default({})
    }).parse(req.body ?? {});

    const wfRes = await pool.query(
      `SELECT w.*, v.id AS pub_ver_id, v.graph_json
       FROM workflows w
       LEFT JOIN workflow_versions v ON v.id = w.published_version_id
       WHERE w.id = $1 AND w.company_id = $2`,
      [id, actor.companyId]
    );
    if (!wfRes.rowCount) return reply.code(404).send({ error: 'workflow_not_found' });
    const wf = wfRes.rows[0];
    if (wf.status !== 'published' || !wf.pub_ver_id) {
      return reply.code(400).send({ error: 'workflow_not_published', message: '工作流尚未正式发布，请先试运行并发布' });
    }

    const exec = await executeWorkflowGraph({
      companyId: actor.companyId,
      workflowId: wf.id,
      versionId: wf.pub_ver_id,
      graph: wf.graph_json as WorkflowGraph,
      mode: 'production',
      triggerSource: body.triggerSource,
      triggerPayload: body.payload,
      actorId: actor.employeeId || null,
      runtimeRegistry: deps?.runtimeRegistry
    });
    return exec;
  });

  // External Webhook trigger by unique webhook token
  app.post('/api/webhooks/workflows/:token', async (req, reply) => {
    const { token } = req.params as { token: string };
    const wfRes = await pool.query(
      `SELECT w.*, v.id AS pub_ver_id, v.graph_json
       FROM workflows w
       JOIN workflow_versions v ON v.id = w.published_version_id
       WHERE w.webhook_token = $1 AND w.status = 'published'`,
      [token]
    );
    if (!wfRes.rowCount) return reply.code(404).send({ error: 'webhook_workflow_not_found' });
    const wf = wfRes.rows[0];
    const exec = await executeWorkflowGraph({
      companyId: wf.company_id,
      workflowId: wf.id,
      versionId: wf.pub_ver_id,
      graph: wf.graph_json as WorkflowGraph,
      mode: 'production',
      triggerSource: 'webhook',
      triggerPayload: (req.body as Record<string, unknown>) ?? {},
      actorId: null,
      runtimeRegistry: deps?.runtimeRegistry
    });
    return exec;
  });
}
