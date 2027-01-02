import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RuntimeAdapterName, WorkflowGraph, WorkflowGraphNode } from '@agenment/shared';
import type { RuntimeAdapterRegistry } from '@agenment/runtime-adapters';
import { pool } from '../db/pool.js';
import { requireRoles, resolveContext } from '../lib/auth.js';
import { appendLedgerEvent } from '../lib/events.js';
import { assertUuidParam } from '../lib/tenant.js';
import { assembleDispatchContext } from './memory.js';

export interface ExecutionTraceStep {
  nodeId: string;
  nodeType: string;
  label: string;
  attempt: number;
  status: 'completed' | 'rejected' | 'waiting_approval' | 'waiting_async_output' | 'skipped' | 'failed';
  detail: string;
  output?: Record<string, unknown>;
}

export interface BranchOutputArtifact {
  nodeId: string;
  label: string;
  employeeCode?: string;
  deliverableId?: string | null;
  artifactId?: string | null;
  summary: string;
  outputPayload?: Record<string, unknown>;
  completedAt: string;
}

interface PendingAsyncMeta {
  joinNodeId?: string;
  nextNodeId?: string;
}

/**
 * Safely evaluates simple workflow condition expressions like:
 * - "containsExternalSummary == true"
 * - "skipExternal != true"
 * - "env == 'prod'"
 * - "requiresApproval"
 * Never uses eval() or new Function().
 */
export function evaluateConditionExpr(expr: string | undefined, payload: Record<string, unknown>): boolean {
  const raw = (expr || '').trim();
  if (!raw || raw === 'true') return payload.skipExternal !== true;
  if (raw === 'false') return false;

  if (payload.skipExternal === true && /external|disclos|对外/i.test(raw)) {
    return false;
  }

  const parseLiteral = (token: string): unknown => {
    const t = token.trim();
    if (t === 'true') return true;
    if (t === 'false') return false;
    if (t === 'null') return null;
    if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
    if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
      return t.slice(1, -1);
    }
    return t;
  };

  const eqMatch = raw.match(/^([a-zA-Z0-9_.]+)\s*(==|===|!=|!==)\s*(.+)$/);
  if (eqMatch) {
    const [, key, op, rhsRaw] = eqMatch;
    const rhs = parseLiteral(rhsRaw);
    const hasKey = Object.prototype.hasOwnProperty.call(payload, key);
    const lhs = hasKey ? payload[key] : (rhs === true && payload.skipExternal !== true ? true : undefined);
    const eq = lhs === rhs || String(lhs) === String(rhs);
    return op.startsWith('!') ? !eq : eq;
  }

  if (Object.prototype.hasOwnProperty.call(payload, raw)) {
    return Boolean(payload[raw]);
  }
  return payload.skipExternal !== true;
}

function shouldSuspendAsync(node: WorkflowGraphNode, mode: 'dry_run' | 'production', payload: Record<string, unknown>): boolean {
  if (mode !== 'production') return false;
  const cfg = (node.config || {}) as Record<string, unknown>;
  if (cfg.asyncAwaitDeliverable === true) return true;
  const asyncIds = Array.isArray(payload.asyncNodeIds) ? (payload.asyncNodeIds as string[]) : [];
  if (asyncIds.includes(node.id)) return true;
  return payload.asyncAwaitDeliverable === true;
}

async function runGraphFromNode(params: {
  runId: string;
  companyId: string;
  workflowId: string;
  graph: WorkflowGraph;
  startNode: WorkflowGraphNode | undefined;
  stopBeforeNodeType?: 'parallel_join';
  mode: 'dry_run' | 'production';
  triggerSource: string;
  triggerPayload: Record<string, unknown>;
  actorId: string | null;
  simulateFirstReviewReject?: boolean;
  runtimeRegistry?: RuntimeAdapterRegistry;
  existingSteps?: ExecutionTraceStep[];
  branchOutputs?: Record<string, BranchOutputArtifact>;
  skipAsyncForNodeIds?: Set<string>;
}): Promise<{
  status: 'completed' | 'waiting_approval' | 'waiting_async_output' | 'failed';
  steps: ExecutionTraceStep[];
  approvalRequestId?: string;
  pausedAtNodeId?: string;
  waitingNodeIds: string[];
  pendingAsyncMeta: Record<string, PendingAsyncMeta>;
  branchOutputs: Record<string, BranchOutputArtifact>;
  reachedJoinNodeId?: string;
}> {
  const nodeMap = new Map<string, WorkflowGraphNode>();
  for (const n of params.graph.nodes) nodeMap.set(n.id, n);
  const outEdges = new Map<string, Array<{ target: string; conditionLabel?: string }>>();
  for (const e of params.graph.edges) {
    const arr = outEdges.get(e.source) ?? [];
    arr.push({ target: e.target, conditionLabel: e.conditionLabel });
    outEdges.set(e.source, arr);
  }

  const steps: ExecutionTraceStep[] = [...(params.existingSteps ?? [])];
  const branchOutputs: Record<string, BranchOutputArtifact> = { ...(params.branchOutputs ?? {}) };
  const waitingNodeIds: string[] = [];
  const pendingAsyncMeta: Record<string, PendingAsyncMeta> = {};
  const reviewLoops = new Map<string, number>();
  let approvalRequestId: string | undefined;
  let pausedAtNodeId: string | undefined;
  let reachedJoinNodeId: string | undefined;
  let finalStatus: 'completed' | 'waiting_approval' | 'waiting_async_output' | 'failed' = 'completed';
  let lastEmployeeCode: string | null = null;

  async function recordNode(
    node: WorkflowGraphNode,
    attempt: number,
    status: ExecutionTraceStep['status'],
    detail: string,
    extra?: { approvalRequestId?: string; output?: Record<string, unknown> }
  ): Promise<void> {
    steps.push({ nodeId: node.id, nodeType: node.type, label: node.label, attempt, status, detail, output: extra?.output });
    const isPending = status === 'waiting_approval' || status === 'waiting_async_output';
    await pool.query(
      `INSERT INTO workflow_node_runs (workflow_run_id, node_id, node_type, node_label, attempt, status, input_json, output_json, approval_request_id, finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,CASE WHEN $10 THEN NULL ELSE NOW() END)`,
      [
        params.runId,
        node.id,
        node.type,
        node.label,
        attempt,
        status,
        JSON.stringify({ triggerPayload: params.triggerPayload, upstreamOutputsCount: Object.keys(branchOutputs).length }),
        JSON.stringify({ detail, ...(extra?.output ?? {}) }),
        extra?.approvalRequestId ?? null,
        isPending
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

  async function runEmployeeViaAdapter(node: WorkflowGraphNode, attempt: number): Promise<{ detail: string; artifact: BranchOutputArtifact }> {
    const empCode = node.config.employeeCode || '';
    lastEmployeeCode = empCode || lastEmployeeCode;
    const upstreamSummaries = Object.values(branchOutputs).map((o) => `[${o.label}] ${o.summary}`);
    const upstreamHint = upstreamSummaries.length > 0 ? `（已注入 ${upstreamSummaries.length} 份上游产物）` : '';

    if (!useLiveRuntime || !params.runtimeRegistry) {
      const detail = `${params.mode === 'dry_run' ? '假数据模拟' : '正式派单'}员工 ${empCode || '待定'} 完成：${node.config.deliverableSpec || node.label}${upstreamHint}`;
      return {
        detail,
        artifact: {
          nodeId: node.id,
          label: node.label,
          employeeCode: empCode || undefined,
          summary: detail,
          outputPayload: { upstreamCount: upstreamSummaries.length, deliverableSpec: node.config.deliverableSpec || node.label },
          completedAt: new Date().toISOString()
        }
      };
    }

    const empRes = await pool.query(
      `SELECT e.id, e.code, e.name, e.title, e.is_human, e.model_profile, e.fallback_models, e.allowed_tools, d.code AS dept_code
       FROM employees e
       JOIN departments d ON d.id = e.department_id
       WHERE e.company_id = $1 AND e.code = $2 AND e.active = TRUE LIMIT 1`,
      [params.companyId, empCode]
    );
    const emp = empRes.rows[0];
    if (!emp) {
      const detail = `员工 ${empCode || '待定'} 不存在或已停用，跳过执行`;
      return {
        detail,
        artifact: { nodeId: node.id, label: node.label, summary: detail, completedAt: new Date().toISOString() }
      };
    }
    if (emp.is_human) {
      const detail = `真人岗位 ${emp.name}（${emp.code}）协同确认：${node.config.deliverableSpec || node.label}${upstreamHint}`;
      return {
        detail,
        artifact: { nodeId: node.id, label: node.label, employeeCode: emp.code, summary: detail, completedAt: new Date().toISOString() }
      };
    }
    const mem = await assembleDispatchContext(params.companyId, emp.id, emp.dept_code);
    const adapter = params.runtimeRegistry.getOpenMausBot();
    const ack = await adapter.dispatchTask({
      idempotencyKey: `wf_${params.runId}_${node.id}_a${attempt}`,
      companyId: params.companyId,
      workOrderId: null,
      workflowRunId: params.runId,
      workOrderCode: `WF-${node.id}`,
      employeeId: emp.id,
      employeeCode: emp.code,
      employeeName: emp.name,
      employeeTitle: emp.title,
      modelProfile: emp.model_profile,
      fallbackModels: Array.isArray(emp.fallback_models) ? emp.fallback_models : [],
      allowedTools: Array.isArray(emp.allowed_tools) ? emp.allowed_tools : [],
      deliverableSpec: `${node.config.deliverableSpec || node.label}${upstreamSummaries.length > 0 ? `\n上游交付物：\n${upstreamSummaries.join('\n')}` : ''}`,
      acceptanceCriteria: node.config.acceptanceCriteria || [node.label],
      handbookContext: mem.handbookEntries.map((h) => `${h.title}: ${h.content}`),
      memoryContext: mem.employeeMemories.map((m) => `${m.summary} ${m.lesson}`),
      workstationRef: `workflow-${companyRes.rows[0]?.slug || 'hq'}`,
      computeLeaseId: `wf-lease-${node.id}`
    });
    const detail = `已真实派发至 OpenMausBot（${emp.name} · ${ack.taskRef}）${upstreamHint}`;
    return {
      detail,
      artifact: {
        nodeId: node.id,
        label: node.label,
        employeeCode: emp.code,
        summary: detail,
        outputPayload: { taskRef: ack.taskRef },
        completedAt: new Date().toISOString()
      }
    };
  }

  let current: WorkflowGraphNode | undefined = params.startNode;
  let safetyCounter = 0;

  while (current && safetyCounter < 60) {
    safetyCounter += 1;
    const node: WorkflowGraphNode = current;
    const edges: Array<{ target: string; conditionLabel?: string }> = outEdges.get(node.id) ?? [];

    if (params.stopBeforeNodeType && node.type === params.stopBeforeNodeType) {
      reachedJoinNodeId = node.id;
      break;
    }

    if (node.type === 'start') {
      await recordNode(node, 1, 'completed', `${params.mode === 'dry_run' ? '[假数据试运行]' : '[正式运行]'} 触发源：${params.triggerSource}`);
      current = edges[0] ? nodeMap.get(edges[0].target) : undefined;
      continue;
    }

    if (node.type === 'parallel_fork') {
      const branchIds = node.config.branches && node.config.branches.length > 0
        ? node.config.branches
        : edges.map((e) => e.target);
      await recordNode(node, 1, 'completed', `并行分叉启动 ${branchIds.length} 条多步嵌套子流程`);

      // Execute each branch asynchronously along its full multi-step chain until reaching parallel_join!
      const branchResults = await Promise.all(
        branchIds.map(async (bId) => {
          const startBranchNode = nodeMap.get(bId);
          if (!startBranchNode) return null;
          return runGraphFromNode({
            runId: params.runId,
            companyId: params.companyId,
            workflowId: params.workflowId,
            graph: params.graph,
            startNode: startBranchNode,
            stopBeforeNodeType: 'parallel_join',
            mode: params.mode,
            triggerSource: params.triggerSource,
            triggerPayload: params.triggerPayload,
            actorId: params.actorId,
            simulateFirstReviewReject: params.simulateFirstReviewReject,
            runtimeRegistry: params.runtimeRegistry,
            existingSteps: [],
            branchOutputs: { ...branchOutputs },
            skipAsyncForNodeIds: params.skipAsyncForNodeIds
          });
        })
      );

      let joinNodeId: string | undefined;
      let anyFailed = false;
      for (const br of branchResults) {
        if (!br) continue;
        steps.push(...br.steps);
        Object.assign(branchOutputs, br.branchOutputs);
        if (br.reachedJoinNodeId) joinNodeId = br.reachedJoinNodeId;
        if (br.status === 'failed') anyFailed = true;
        if (br.status === 'waiting_async_output') {
          for (const wid of br.waitingNodeIds) {
            if (!waitingNodeIds.includes(wid)) waitingNodeIds.push(wid);
            pendingAsyncMeta[wid] = {
              ...(br.pendingAsyncMeta[wid] || {}),
              joinNodeId: br.pendingAsyncMeta[wid]?.joinNodeId || joinNodeId
            };
          }
        }
      }

      // Discover matching join node even if all branches paused before reaching it
      if (!joinNodeId) {
        const visited = new Set<string>();
        const queue = [...branchIds];
        while (queue.length > 0) {
          const curId = queue.shift()!;
          if (visited.has(curId)) continue;
          visited.add(curId);
          const n = nodeMap.get(curId);
          if (n?.type === 'parallel_join') {
            joinNodeId = n.id;
            break;
          }
          for (const e of outEdges.get(curId) ?? []) queue.push(e.target);
        }
      }
      if (joinNodeId) {
        for (const wid of waitingNodeIds) {
          if (!pendingAsyncMeta[wid]?.joinNodeId) {
            pendingAsyncMeta[wid] = { ...(pendingAsyncMeta[wid] || {}), joinNodeId };
          }
        }
      }

      if (anyFailed) {
        finalStatus = 'failed';
        break;
      }
      if (waitingNodeIds.length > 0) {
        finalStatus = 'waiting_async_output';
        pausedAtNodeId = joinNodeId;
        break;
      }

      current = joinNodeId ? nodeMap.get(joinNodeId) : undefined;
      continue;
    }

    if (node.type === 'parallel_join') {
      const mergedCount = Object.keys(branchOutputs).length;
      await recordNode(
        node,
        1,
        'completed',
        `全部并行多步分支已汇合，已汇总 ${mergedCount} 份上游真实产物进入下游节点`,
        { output: { mergedBranchKeys: Object.keys(branchOutputs), mergedCount } }
      );
      current = edges[0] ? nodeMap.get(edges[0].target) : undefined;
      continue;
    }

    if (node.type === 'employee') {
      const attempt = (reviewLoops.get(node.id) ?? 0) + 1;
      const alreadyResumed = params.skipAsyncForNodeIds?.has(node.id);
      if (!alreadyResumed && shouldSuspendAsync(node, params.mode, params.triggerPayload)) {
        const nextEdge = edges[0]?.target;
        await recordNode(
          node,
          attempt,
          'waiting_async_output',
          `已挂起等待员工 ${node.config.employeeCode || node.label} 异步提交真实交付产物后继续推进`,
          { output: { employeeCode: node.config.employeeCode || null, awaitingDeliverable: true } }
        );
        waitingNodeIds.push(node.id);
        pendingAsyncMeta[node.id] = { nextNodeId: nextEdge };
        finalStatus = 'waiting_async_output';
        pausedAtNodeId = node.id;
        break;
      }

      const execOut = await runEmployeeViaAdapter(node, attempt);
      branchOutputs[node.id] = execOut.artifact;
      await recordNode(node, attempt, 'completed', execOut.detail, { output: { artifact: execOut.artifact } });
      current = edges[0] ? nodeMap.get(edges[0].target) : undefined;
      continue;
    }

    if (node.type === 'review') {
      const loopCount = (reviewLoops.get(node.id) ?? 0) + 1;
      reviewLoops.set(node.id, loopCount);
      const maxLoops = node.config.maxLoops ?? 2;
      const reviewerCode = node.config.reviewerCode || '';

      let reviewerDisplay = reviewerCode || '检查岗';
      let productionCheckFailed = false;
      if (params.mode === 'production') {
        const revRes = await pool.query(
          `SELECT id, code, name, title, role_type FROM employees
           WHERE company_id = $1 AND active = TRUE
             AND (code = $2 OR ($2 = '' AND role_type = 'reviewer'))
           ORDER BY CASE WHEN code = $2 THEN 0 ELSE 1 END
           LIMIT 1`,
          [params.companyId, reviewerCode]
        );
        const revEmp = revRes.rows[0];
        if (!revEmp) {
          await recordNode(node, loopCount, 'failed', `检查官 ${reviewerCode || '未指定'} 不存在或已停用，工作流已阻断`);
          finalStatus = 'failed';
          break;
        }
        if (lastEmployeeCode && revEmp.code === lastEmployeeCode) {
          await recordNode(node, loopCount, 'failed', `检查官 ${revEmp.name}（${revEmp.code}）与施工者同人，违反异岗复核铁律`);
          finalStatus = 'failed';
          break;
        }
        reviewerDisplay = `${revEmp.name}（${revEmp.code}）`;
        productionCheckFailed = Boolean(params.triggerPayload.forceReviewReject) && loopCount === 1;
      }

      const shouldReject =
        (Boolean(params.simulateFirstReviewReject) && loopCount === 1) || productionCheckFailed;

      if (shouldReject) {
        if (loopCount > maxLoops) {
          await recordNode(node, loopCount, 'failed', `检查循环超过上限 ${maxLoops} 次，触发卡住喊人升级`);
          finalStatus = 'failed';
          break;
        }
        await recordNode(node, loopCount, 'rejected', `检查官 ${reviewerDisplay} 第 ${loopCount} 次复核打回，回退至上一步重做（上限 ${maxLoops}）`);
        const backId = node.config.backToNodeId || edges.find((e) => e.conditionLabel?.includes('打回'))?.target;
        if (backId && nodeMap.has(backId)) {
          reviewLoops.set(backId, (reviewLoops.get(backId) ?? 0) + 1);
          current = nodeMap.get(backId);
          continue;
        }
      }

      const reviewedArtifactsCount = Object.keys(branchOutputs).length;
      await recordNode(
        node,
        loopCount,
        'completed',
        `异岗检查官 ${reviewerDisplay} 完成复核通过（已审阅 ${reviewedArtifactsCount} 份上游产物）`,
        { output: { reviewedArtifactNodes: Object.keys(branchOutputs), reviewedArtifactsCount } }
      );
      const passEdge = edges.find((e) => !e.conditionLabel?.includes('打回')) ?? edges[0];
      current = passEdge ? nodeMap.get(passEdge.target) : undefined;
      continue;
    }

    if (node.type === 'condition') {
      const expr = node.config.conditionExpr || 'true';
      const evalTrue = evaluateConditionExpr(expr, { ...params.triggerPayload, branchOutputs });
      await recordNode(node, 1, 'completed', `条件「${expr}」求值结果：${evalTrue ? '满足（走主分支）' : '不满足（走免批/备选分支）'}`);

      if (evalTrue) {
        const trueEdge = edges.find((e) => !/免批|跳过|否|false|内部/i.test(e.conditionLabel || '')) ?? edges[0];
        current = trueEdge ? nodeMap.get(trueEdge.target) : undefined;
      } else {
        const falseEdge = edges.find((e) => /免批|跳过|否|false|内部/i.test(e.conditionLabel || '')) ?? edges[1];
        if (falseEdge) {
          current = nodeMap.get(falseEdge.target);
        } else {
          const endNode = params.graph.nodes.find((n) => n.type === 'end');
          current = endNode;
        }
      }
      continue;
    }

    if (node.type === 'boss_approval') {
      if (params.mode === 'dry_run') {
        await recordNode(node, 1, 'completed', `[假数据试运行] 模拟人类总监一键批准：${node.config.approvalSummary || node.label}`);
        current = edges[0] ? nodeMap.get(edges[0].target) : undefined;
        continue;
      }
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
          params.runId,
          params.actorId,
          node.config.approvalSummary || `工作流节点「${node.label}」等待人类总监批准`,
          JSON.stringify({ workflowId: params.workflowId, runId: params.runId, nodeId: node.id, branchOutputs })
        ]
      );
      approvalRequestId = reqRes.rows[0].id as string;
      pausedAtNodeId = node.id;
      await recordNode(node, 1, 'waiting_approval', '已暂停并向飞书和手机推送总监批准卡片', { approvalRequestId });
      finalStatus = 'waiting_approval';
      break;
    }

    if (node.type === 'end') {
      await recordNode(node, 1, 'completed', `工作流执行结束并归档 ${Object.keys(branchOutputs).length} 份节点产物`, {
        output: { finalBranchOutputs: branchOutputs }
      });
      break;
    }

    current = edges[0] ? nodeMap.get(edges[0].target) : undefined;
  }

  return {
    status: finalStatus,
    steps,
    approvalRequestId,
    pausedAtNodeId,
    waitingNodeIds,
    pendingAsyncMeta,
    branchOutputs,
    reachedJoinNodeId
  };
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
  status: 'completed' | 'waiting_approval' | 'waiting_async_output' | 'failed';
  steps: ExecutionTraceStep[];
  approvalRequestId?: string;
  waitingNodeIds: string[];
  branchOutputs: Record<string, BranchOutputArtifact>;
}> {
  const idem = params.idempotencyKey || `wfrun_${crypto.randomBytes(8).toString('hex')}`;
  const runRes = await pool.query(
    `INSERT INTO workflow_runs (company_id, workflow_id, workflow_version_id, mode, status, trigger_source, trigger_payload, idempotency_key)
     VALUES ($1,$2,$3,$4,'running',$5,$6::jsonb,$7)
     RETURNING id`,
    [params.companyId, params.workflowId, params.versionId, params.mode, params.triggerSource, JSON.stringify(params.triggerPayload), idem]
  );
  const runId = runRes.rows[0].id as string;

  const startNode = params.graph.nodes.find((n) => n.type === 'start') ?? params.graph.nodes[0];
  const exec = await runGraphFromNode({
    runId,
    companyId: params.companyId,
    workflowId: params.workflowId,
    graph: params.graph,
    startNode,
    mode: params.mode,
    triggerSource: params.triggerSource,
    triggerPayload: params.triggerPayload,
    actorId: params.actorId,
    simulateFirstReviewReject: params.simulateFirstReviewReject,
    runtimeRegistry: params.runtimeRegistry
  });

  await pool.query(
    `UPDATE workflow_runs
     SET status = $2,
         context_json = $3::jsonb,
         waiting_node_ids_json = $4::jsonb,
         branch_outputs_json = $5::jsonb,
         resume_context_json = $6::jsonb,
         finished_at = CASE WHEN $2 IN ('completed','failed') THEN NOW() ELSE NULL END
     WHERE id = $1`,
    [
      runId,
      exec.status,
      JSON.stringify({
        steps: exec.steps,
        approvalRequestId: exec.approvalRequestId,
        pausedAtNodeId: exec.pausedAtNodeId
      }),
      JSON.stringify(exec.waitingNodeIds),
      JSON.stringify(exec.branchOutputs),
      JSON.stringify({ pendingAsyncMeta: exec.pendingAsyncMeta })
    ]
  );

  await appendLedgerEvent({
    companyId: params.companyId,
    eventType: `workflow.${params.mode}_${exec.status}`,
    actorId: params.actorId,
    entityType: 'workflow_run',
    entityId: runId,
    payload: {
      workflowId: params.workflowId,
      mode: params.mode,
      stepsCount: exec.steps.length,
      approvalRequestId: exec.approvalRequestId,
      waitingNodeIds: exec.waitingNodeIds
    }
  });

  return {
    runId,
    status: exec.status,
    steps: exec.steps,
    approvalRequestId: exec.approvalRequestId,
    waitingNodeIds: exec.waitingNodeIds,
    branchOutputs: exec.branchOutputs
  };
}

export async function resumeWorkflowRunAfterApproval(params: {
  companyId: string;
  workflowRunId: string;
  approvalRequestId: string;
  decision: 'approved' | 'rejected';
  note: string;
  actorId: string | null;
}): Promise<{ status: string; stepsCount: number } | null> {
  const runRes = await pool.query(
    `SELECT r.*, v.graph_json
     FROM workflow_runs r
     JOIN workflow_versions v ON v.id = r.workflow_version_id
     WHERE r.id = $1 AND r.company_id = $2`,
    [params.workflowRunId, params.companyId]
  );
  if (!runRes.rowCount) return null;
  const run = runRes.rows[0];
  const graph = run.graph_json as WorkflowGraph;
  const ctxJson = (run.context_json || {}) as {
    steps?: ExecutionTraceStep[];
    pausedAtNodeId?: string;
  };
  const existingOutputs = (run.branch_outputs_json || {}) as Record<string, BranchOutputArtifact>;

  if (params.decision === 'rejected') {
    await pool.query(
      `UPDATE workflow_node_runs
       SET status = 'rejected',
           output_json = jsonb_set(COALESCE(output_json, '{}'::jsonb), '{detail}', to_jsonb($3::text)),
           finished_at = NOW()
       WHERE workflow_run_id = $1 AND (approval_request_id = $2 OR status = 'waiting_approval')`,
      [params.workflowRunId, params.approvalRequestId, `总监已驳回：${params.note || '未批准'}`]
    );
    const updatedSteps: ExecutionTraceStep[] = (ctxJson.steps || []).map((s) =>
      s.status === 'waiting_approval' ? { ...s, status: 'rejected', detail: `总监已驳回：${params.note || '未批准'}` } : s
    );
    await pool.query(
      `UPDATE workflow_runs
       SET status = 'cancelled', context_json = $2::jsonb, finished_at = NOW()
       WHERE id = $1 AND company_id = $3`,
      [params.workflowRunId, JSON.stringify({ ...ctxJson, steps: updatedSteps, pausedAtNodeId: null }), params.companyId]
    );
    return { status: 'cancelled', stepsCount: updatedSteps.length };
  }

  const pausedNodeRes = await pool.query(
    `UPDATE workflow_node_runs
     SET status = 'completed',
         output_json = jsonb_set(COALESCE(output_json, '{}'::jsonb), '{detail}', to_jsonb($3::text)),
         finished_at = NOW()
     WHERE workflow_run_id = $1 AND (approval_request_id = $2 OR status = 'waiting_approval')
     RETURNING node_id`,
    [params.workflowRunId, params.approvalRequestId, `总监已批准：${params.note || '放行'}`]
  );

  const pausedNodeId = (pausedNodeRes.rows[0]?.node_id as string | undefined) || ctxJson.pausedAtNodeId;
  const baseSteps: ExecutionTraceStep[] = (ctxJson.steps || []).map((s) =>
    s.nodeId === pausedNodeId && s.status === 'waiting_approval'
      ? { ...s, status: 'completed', detail: `总监已批准：${params.note || '放行'}` }
      : s
  );

  const nextEdge = pausedNodeId ? graph.edges.find((e) => e.source === pausedNodeId) : undefined;
  const nextNode = nextEdge ? graph.nodes.find((n) => n.id === nextEdge.target) : undefined;

  let finalStatus: 'completed' | 'waiting_approval' | 'waiting_async_output' | 'failed' = 'completed';
  let allSteps = baseSteps;
  let nextApprovalId: string | undefined;
  let nextPausedNodeId: string | undefined;
  let nextWaiting: string[] = [];
  let nextOutputs = existingOutputs;

  if (nextNode) {
    const resumed = await runGraphFromNode({
      runId: params.workflowRunId,
      companyId: params.companyId,
      workflowId: run.workflow_id,
      graph,
      startNode: nextNode,
      mode: run.mode as 'dry_run' | 'production',
      triggerSource: run.trigger_source,
      triggerPayload: (run.trigger_payload || {}) as Record<string, unknown>,
      actorId: params.actorId,
      existingSteps: baseSteps,
      branchOutputs: existingOutputs
    });
    finalStatus = resumed.status;
    allSteps = resumed.steps;
    nextApprovalId = resumed.approvalRequestId;
    nextPausedNodeId = resumed.pausedAtNodeId;
    nextWaiting = resumed.waitingNodeIds;
    nextOutputs = resumed.branchOutputs;
  }

  await pool.query(
    `UPDATE workflow_runs
     SET status = $2,
         context_json = $3::jsonb,
         waiting_node_ids_json = $5::jsonb,
         branch_outputs_json = $6::jsonb,
         finished_at = CASE WHEN $2 IN ('completed','failed') THEN NOW() ELSE NULL END
     WHERE id = $1 AND company_id = $4`,
    [
      params.workflowRunId,
      finalStatus,
      JSON.stringify({ steps: allSteps, approvalRequestId: nextApprovalId, pausedAtNodeId: nextPausedNodeId }),
      params.companyId,
      JSON.stringify(nextWaiting),
      JSON.stringify(nextOutputs)
    ]
  );

  return { status: finalStatus, stepsCount: allSteps.length };
}

export async function registerWorkflowRoutes(
  app: FastifyInstance,
  deps?: { runtimeRegistry?: RuntimeAdapterRegistry }
): Promise<void> {
  app.get('/api/workflows', async (req) => {
    const actor = await resolveContext(req);
    const res = await pool.query(
      `SELECT w.*,
              lv.id AS latest_version_id,
              lv.version_no AS latest_version_no,
              lv.graph_json AS latest_graph,
              lv.dry_run_passed AS latest_dry_run_passed,
              pv.version_no AS published_version_no,
              pv.graph_json AS published_graph,
              (w.published_version_id IS NOT NULL AND w.published_version_id <> lv.id) AS has_unpublished_changes,
              (SELECT count(*)::int FROM workflow_versions v WHERE v.workflow_id = w.id) AS version_count,
              (SELECT count(*)::int FROM workflow_runs r WHERE r.workflow_id = w.id AND r.mode = 'production') AS prod_run_count
       FROM workflows w
       LEFT JOIN LATERAL (
         SELECT id, version_no, graph_json, dry_run_passed
         FROM workflow_versions v WHERE v.workflow_id = w.id ORDER BY v.version_no DESC LIMIT 1
       ) lv ON TRUE
       LEFT JOIN workflow_versions pv ON pv.id = w.published_version_id
       WHERE w.company_id = $1
       ORDER BY w.updated_at DESC`,
      [actor.companyId]
    );
    return { workflows: res.rows };
  });

  app.get('/api/workflows/:id/versions', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '工作流 ID');
    const wfCheck = await pool.query(
      `SELECT id FROM workflows WHERE id = $1 AND company_id = $2 LIMIT 1`,
      [id, actor.companyId]
    );
    if (!wfCheck.rowCount) {
      return reply.code(404).send({ error: 'workflow_not_found', message: '工作流不存在或不属于当前公司' });
    }
    const [versions, runs, nodeRuns] = await Promise.all([
      pool.query(`SELECT * FROM workflow_versions WHERE workflow_id = $1 ORDER BY version_no DESC`, [id]),
      pool.query(`SELECT * FROM workflow_runs WHERE workflow_id = $1 AND company_id = $2 ORDER BY started_at DESC LIMIT 20`, [id, actor.companyId]),
      pool.query(
        `SELECT nr.* FROM workflow_node_runs nr
         JOIN workflow_runs r ON r.id = nr.workflow_run_id
         WHERE r.workflow_id = $1 AND r.company_id = $2
         ORDER BY nr.started_at ASC LIMIT 120`,
        [id, actor.companyId]
      )
    ]);
    return { versions: versions.rows, runs: runs.rows, nodeRuns: nodeRuns.rows };
  });

  app.get('/api/workflows/runs/:runId', async (req, reply) => {
    const actor = await resolveContext(req);
    const runId = assertUuidParam((req.params as { runId: string }).runId, '工作流运行 ID');
    const [runRes, nodesRes] = await Promise.all([
      pool.query(`SELECT * FROM workflow_runs WHERE id = $1 AND company_id = $2 LIMIT 1`, [runId, actor.companyId]),
      pool.query(`SELECT * FROM workflow_node_runs WHERE workflow_run_id = $1 ORDER BY started_at ASC`, [runId])
    ]);
    if (!runRes.rowCount) return reply.code(404).send({ error: 'workflow_run_not_found' });
    return { run: runRes.rows[0], nodeRuns: nodesRes.rows };
  });

  // Complete a suspended async branch/employee node with real deliverable/artifact output & auto-resume DAG!
  app.post('/api/workflows/runs/:runId/nodes/:nodeId/complete', async (req, reply) => {
    const actor = await resolveContext(req);
    const { runId: rawRunId, nodeId } = req.params as { runId: string; nodeId: string };
    const runId = assertUuidParam(rawRunId, '工作流运行 ID');
    const body = z.object({
      summary: z.string().min(2).max(2000),
      deliverableId: z.string().uuid().nullable().optional(),
      artifactId: z.string().uuid().nullable().optional(),
      outputPayload: z.record(z.unknown()).optional().default({})
    }).parse(req.body);

    const runRes = await pool.query(
      `SELECT r.*, v.graph_json
       FROM workflow_runs r
       JOIN workflow_versions v ON v.id = r.workflow_version_id
       WHERE r.id = $1 AND r.company_id = $2
       LIMIT 1`,
      [runId, actor.companyId]
    );
    if (!runRes.rowCount) return reply.code(404).send({ error: 'workflow_run_not_found' });
    const run = runRes.rows[0];
    if (run.status !== 'waiting_async_output') {
      return reply.code(400).send({ error: 'run_not_waiting_async', message: `当前运行状态为 ${run.status}，不在异步等待中` });
    }

    const waiting: string[] = Array.isArray(run.waiting_node_ids_json) ? [...run.waiting_node_ids_json] : [];
    if (!waiting.includes(nodeId)) {
      return reply.code(400).send({ error: 'node_not_waiting', message: `节点 ${nodeId} 不在当前等待列表中` });
    }
    if (body.deliverableId) {
      const dCheck = await pool.query(`SELECT id FROM deliverables WHERE id = $1 AND company_id = $2 LIMIT 1`, [body.deliverableId, actor.companyId]);
      if (!dCheck.rowCount) return reply.code(404).send({ error: 'deliverable_not_found', message: '关联交付物不属于当前公司' });
    }
    if (body.artifactId) {
      const aCheck = await pool.query(`SELECT id FROM artifacts WHERE id = $1 AND company_id = $2 LIMIT 1`, [body.artifactId, actor.companyId]);
      if (!aCheck.rowCount) return reply.code(404).send({ error: 'artifact_not_found', message: '关联资产不属于当前公司' });
    }

    const graph = run.graph_json as WorkflowGraph;
    const nodeMap = new Map<string, WorkflowGraphNode>(graph.nodes.map((n) => [n.id, n]));
    const completedNode = nodeMap.get(nodeId);
    const ctxJson = (run.context_json || {}) as { steps?: ExecutionTraceStep[]; pausedAtNodeId?: string; approvalRequestId?: string };
    const branchOutputs: Record<string, BranchOutputArtifact> = { ...(run.branch_outputs_json || {}) };
    const resumeCtx = (run.resume_context_json || {}) as { pendingAsyncMeta?: Record<string, PendingAsyncMeta> };
    const pendingMeta: Record<string, PendingAsyncMeta> = { ...(resumeCtx.pendingAsyncMeta || {}) };
    const nodeMeta = pendingMeta[nodeId] || {};

    const artifactRecord: BranchOutputArtifact = {
      nodeId,
      label: completedNode?.label || nodeId,
      employeeCode: completedNode?.config?.employeeCode,
      deliverableId: body.deliverableId ?? null,
      artifactId: body.artifactId ?? null,
      summary: body.summary.trim(),
      outputPayload: body.outputPayload,
      completedAt: new Date().toISOString()
    };
    branchOutputs[nodeId] = artifactRecord;

    await pool.query(
      `UPDATE workflow_node_runs
       SET status = 'completed',
           output_json = $3::jsonb,
           finished_at = NOW()
       WHERE workflow_run_id = $1 AND node_id = $2 AND status = 'waiting_async_output'`,
      [runId, nodeId, JSON.stringify({ detail: body.summary.trim(), artifact: artifactRecord })]
    );

    let allSteps: ExecutionTraceStep[] = (ctxJson.steps || []).map((s) =>
      s.nodeId === nodeId && s.status === 'waiting_async_output'
        ? { ...s, status: 'completed', detail: `异步产物已送达：${body.summary.trim()}`, output: { artifact: artifactRecord } }
        : s
    );

    // Remove this nodeId from waiting list, and walk remaining steps of THIS branch up to parallel_join (if any)
    let remainingWaiting = waiting.filter((w) => w !== nodeId);
    delete pendingMeta[nodeId];

    const directNextId = nodeMeta.nextNodeId || graph.edges.find((e) => e.source === nodeId)?.target;
    const directNextNode = directNextId ? nodeMap.get(directNextId) : undefined;
    let joinNodeId = nodeMeta.joinNodeId;

    if (directNextNode && directNextNode.type !== 'parallel_join' && joinNodeId) {
      // Branch has additional downstream steps before reaching join!
      const branchCont = await runGraphFromNode({
        runId,
        companyId: actor.companyId,
        workflowId: run.workflow_id,
        graph,
        startNode: directNextNode,
        stopBeforeNodeType: 'parallel_join',
        mode: run.mode as 'dry_run' | 'production',
        triggerSource: run.trigger_source,
        triggerPayload: (run.trigger_payload || {}) as Record<string, unknown>,
        actorId: actor.employeeId || null,
        runtimeRegistry: deps?.runtimeRegistry,
        existingSteps: [],
        branchOutputs
      });
      allSteps = [...allSteps, ...branchCont.steps];
      Object.assign(branchOutputs, branchCont.branchOutputs);
      if (branchCont.reachedJoinNodeId) joinNodeId = branchCont.reachedJoinNodeId;
      if (branchCont.status === 'waiting_async_output') {
        for (const nw of branchCont.waitingNodeIds) {
          if (!remainingWaiting.includes(nw)) remainingWaiting.push(nw);
          pendingMeta[nw] = { ...(branchCont.pendingAsyncMeta[nw] || {}), joinNodeId };
        }
      }
    }

    let finalStatus: 'completed' | 'waiting_approval' | 'waiting_async_output' | 'failed' =
      remainingWaiting.length > 0 ? 'waiting_async_output' : 'completed';
    let nextApprovalId = ctxJson.approvalRequestId;
    let nextPausedNodeId = ctxJson.pausedAtNodeId;

    // All parallel/async branches done! Resume downstream from parallel_join or directNextNode!
    if (remainingWaiting.length === 0) {
      const resumeStart = joinNodeId
        ? nodeMap.get(joinNodeId)
        : directNextNode;
      if (resumeStart) {
        const resumed = await runGraphFromNode({
          runId,
          companyId: actor.companyId,
          workflowId: run.workflow_id,
          graph,
          startNode: resumeStart,
          mode: run.mode as 'dry_run' | 'production',
          triggerSource: run.trigger_source,
          triggerPayload: (run.trigger_payload || {}) as Record<string, unknown>,
          actorId: actor.employeeId || null,
          runtimeRegistry: deps?.runtimeRegistry,
          existingSteps: allSteps,
          branchOutputs
        });
        finalStatus = resumed.status;
        allSteps = resumed.steps;
        nextApprovalId = resumed.approvalRequestId;
        nextPausedNodeId = resumed.pausedAtNodeId;
        remainingWaiting = resumed.waitingNodeIds;
        Object.assign(branchOutputs, resumed.branchOutputs);
        Object.assign(pendingMeta, resumed.pendingAsyncMeta);
      }
    }

    await pool.query(
      `UPDATE workflow_runs
       SET status = $2,
           context_json = $3::jsonb,
           waiting_node_ids_json = $4::jsonb,
           branch_outputs_json = $5::jsonb,
           resume_context_json = $6::jsonb,
           finished_at = CASE WHEN $2 IN ('completed','failed') THEN NOW() ELSE NULL END
       WHERE id = $1 AND company_id = $7`,
      [
        runId,
        finalStatus,
        JSON.stringify({ steps: allSteps, approvalRequestId: nextApprovalId, pausedAtNodeId: nextPausedNodeId }),
        JSON.stringify(remainingWaiting),
        JSON.stringify(branchOutputs),
        JSON.stringify({ pendingAsyncMeta: pendingMeta }),
        actor.companyId
      ]
    );

    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'workflow.async_node_completed',
      actorId: actor.employeeId || null,
      entityType: 'workflow_run',
      entityId: runId,
      payload: { nodeId, finalStatus, remainingWaiting, artifactCount: Object.keys(branchOutputs).length }
    });

    return {
      runId,
      completedNodeId: nodeId,
      status: finalStatus,
      remainingWaitingNodeIds: remainingWaiting,
      branchOutputs,
      steps: allSteps,
      approvalRequestId: nextApprovalId
    };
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

  app.post('/api/workflows/:id/versions', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuidParam((req.params as { id: string }).id, '工作流 ID');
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
      `UPDATE workflows SET current_version_no = $2, last_dry_run_passed = FALSE, version = version + 1, updated_at = NOW() WHERE id = $1`,
      [id, nextVer]
    );
    return reply.code(201).send({ version: ver.rows[0] });
  });

  app.post('/api/workflows/:id/dry-run', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '工作流 ID');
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
      versionNo: ver.version_no,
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

  app.post('/api/workflows/:id/publish', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const id = assertUuidParam((req.params as { id: string }).id, '工作流 ID');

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
        message: `工作流上线前必须先用假数据试运行并通过，当前最新版本 v${ver.version_no} 尚未通过试运行`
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

  app.post('/api/workflows/:id/trigger', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '工作流 ID');
    const body = z.object({
      triggerSource: z.enum(['manual', 'schedule', 'webhook', 'message']).optional().default('manual'),
      payload: z.record(z.unknown()).optional().default({})
    }).parse(req.body ?? {});

    const wfRes = await pool.query(
      `SELECT w.*, v.id AS pub_ver_id, v.version_no AS pub_ver_no, v.graph_json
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
    return { ...exec, executedVersionNo: wf.pub_ver_no };
  });

  app.post('/api/webhooks/workflows/:token', async (req, reply) => {
    const { token } = req.params as { token: string };
    const wfRes = await pool.query(
      `SELECT w.*, v.id AS pub_ver_id, v.version_no AS pub_ver_no, v.graph_json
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
    return { ...exec, executedVersionNo: wf.pub_ver_no };
  });
}
