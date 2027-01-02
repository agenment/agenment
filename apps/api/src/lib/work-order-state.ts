import type pg from 'pg';
import {
  QUALITY_GATE_DEFS,
  canTransitionWorkOrder,
  formatWorkOrderStatus,
  type WorkItemStatus,
  type WorkOrderStatus
} from '@agenment/shared';
import { pool } from '../db/pool.js';

type Queryable = pg.Pool | pg.PoolClient;

export function workOrderStatusToItemStatus(status: WorkOrderStatus): WorkItemStatus {
  switch (status) {
    case 'intake':
    case 'need_clarify':
    case 'dispatched':
      return 'backlog';
    case 'in_progress':
      return 'in_progress';
    case 'in_review':
      return 'in_review';
    case 'waiting_approval':
    case 'escalated':
    case 'rejected':
    case 'on_hold':
      return 'blocked';
    case 'delivered':
    case 'cancelled':
      return 'done';
  }
}

export async function syncWorkItemForOrder(
  companyId: string,
  workOrderId: string,
  title: string,
  status: WorkOrderStatus,
  ownerId: string | null,
  projectId?: string | null,
  db: Queryable = pool
): Promise<void> {
  const itemStatus = workOrderStatusToItemStatus(status);
  const existing = await db.query(
    `SELECT id FROM work_items WHERE company_id = $1 AND work_order_id = $2 LIMIT 1`,
    [companyId, workOrderId]
  );
  if (existing.rowCount) {
    await db.query(
      `UPDATE work_items
       SET status = $2,
           owner_id = COALESCE($3, owner_id),
           project_id = COALESCE($4, project_id),
           updated_at = NOW()
       WHERE id = $1 AND company_id = $5`,
      [existing.rows[0].id, itemStatus, ownerId, projectId ?? null, companyId]
    );
  } else {
    await db.query(
      `INSERT INTO work_items (company_id, item_type, title, description, status, priority, owner_id, work_order_id, project_id)
       VALUES ($1, 'work_order', $2, '与工单状态机双向联动', $3, 'high', $4, $5, $6)`,
      [companyId, title, itemStatus, ownerId, workOrderId, projectId ?? null]
    );
  }
}

export async function ensureWorkOrderGates(
  companyId: string,
  workOrderId: string,
  reset = false,
  db: Queryable = pool
): Promise<void> {
  if (reset) {
    await db.query(
      `UPDATE work_order_gates
       SET status = 'pending', summary = '', output_excerpt = '', checked_by = NULL, checked_at = NULL
       WHERE work_order_id = $1 AND company_id = $2`,
      [workOrderId, companyId]
    );
  }
  for (const g of QUALITY_GATE_DEFS) {
    await db.query(
      `INSERT INTO work_order_gates (company_id, work_order_id, gate_order, gate_key, label, status)
       VALUES ($1,$2,$3,$4,$5,'pending')
       ON CONFLICT (work_order_id, gate_key) DO NOTHING`,
      [companyId, workOrderId, g.order, g.key, g.label]
    );
  }
}

export async function verifyReadyForReview(
  companyId: string,
  wo: { id: string; code: string; assignee_id: string | null; reviewer_id: string | null; status: string },
  db: Queryable = pool
): Promise<{ ok: true; evidenceCount: number } | { ok: false; code: string; message: string; gate?: unknown }> {
  if (wo.status === 'delivered') {
    return {
      ok: false,
      code: 'terminal_state_locked',
      message: '已交付工单为终态，禁止倒退回检查状态'
    };
  }
  if (!canTransitionWorkOrder(wo.status as WorkOrderStatus, 'in_review')) {
    return {
      ok: false,
      code: 'invalid_transition',
      message: `工单当前状态为「${formatWorkOrderStatus(wo.status)}」，不能直接进入检查`
    };
  }

  const evCount = await db.query(
    `SELECT count(*)::int AS c FROM work_order_evidences WHERE work_order_id = $1 AND company_id = $2`,
    [wo.id, companyId]
  );
  const count = Number(evCount.rows[0]?.c || 0);
  if (count < 1) {
    return {
      ok: false,
      code: 'evidence_required',
      message: '完成必须附证据（测试输出、文件、链接或数据出处），无证据禁止进入检查'
    };
  }
  if (!wo.reviewer_id || wo.reviewer_id === wo.assignee_id) {
    return {
      ok: false,
      code: 'distinct_reviewer_required',
      message: '必须指定与施工者不同岗位的检查者'
    };
  }

  await ensureWorkOrderGates(companyId, wo.id, false, db);
  const gatesRes = await db.query(
    `SELECT gate_order, gate_key, label, status, summary
     FROM work_order_gates
     WHERE work_order_id = $1 AND company_id = $2
     ORDER BY gate_order ASC`,
    [wo.id, companyId]
  );
  const blockedGate = gatesRes.rows.find((g) => g.status === 'blocked');
  if (blockedGate) {
    return {
      ok: false,
      code: 'quality_gate_blocked',
      message: `质量闸门「${blockedGate.label}」未通过（${blockedGate.summary || '已阻断'}），修复重跑通过前禁止提交检查`,
      gate: blockedGate
    };
  }
  const incompleteGate = gatesRes.rows.find((g) => g.status !== 'passed');
  if (gatesRes.rows.length < QUALITY_GATE_DEFS.length || incompleteGate) {
    return {
      ok: false,
      code: 'quality_gates_incomplete',
      message: `质量闸门「${incompleteGate?.label || '四道闸门'}」尚未通过，须先运行四道质量闸门并全部通过后方可提交检查`,
      gate: incompleteGate
    };
  }

  return { ok: true, evidenceCount: count };
}

/**
 * Transitions a work order and its synchronized work_item inside the same DB transaction,
 * enforcing tenant ownership, terminal state protection, and legal state-machine transitions.
 */
export async function transitionWorkOrder(
  client: pg.PoolClient,
  opts: {
    companyId: string;
    workOrderId: string;
    toStatus: WorkOrderStatus;
    ownerId?: string | null;
    allowSameState?: boolean;
  }
): Promise<Record<string, unknown>> {
  const woRes = await client.query(
    `SELECT * FROM work_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`,
    [opts.workOrderId, opts.companyId]
  );
  if (!woRes.rowCount) {
    throw Object.assign(new Error('所选工单不属于当前公司或不存在'), {
      statusCode: 404,
      code: 'work_order_not_found'
    });
  }
  const wo = woRes.rows[0];
  const fromStatus = wo.status as WorkOrderStatus;

  if (fromStatus === 'delivered') {
    throw Object.assign(new Error('已交付工单为终态，禁止修改或回退状态'), {
      statusCode: 400,
      code: 'terminal_state_locked'
    });
  }

  if (fromStatus !== opts.toStatus) {
    if (!canTransitionWorkOrder(fromStatus, opts.toStatus)) {
      throw Object.assign(
        new Error(`工单当前状态为「${formatWorkOrderStatus(fromStatus)}」，不允许流转至「${formatWorkOrderStatus(opts.toStatus)}」`),
        { statusCode: 400, code: 'invalid_transition' }
      );
    }
  } else if (!opts.allowSameState) {
    throw Object.assign(
      new Error(`工单已处于「${formatWorkOrderStatus(fromStatus)}」状态`),
      { statusCode: 400, code: 'invalid_transition' }
    );
  }

  const updated = await client.query(
    `UPDATE work_orders
     SET status = $3,
         completed_at = CASE WHEN $3 = 'delivered' THEN COALESCE(completed_at, NOW()) ELSE completed_at END,
         last_heartbeat_at = NOW(),
         updated_at = NOW()
     WHERE id = $1 AND company_id = $2
     RETURNING *`,
    [opts.workOrderId, opts.companyId, opts.toStatus]
  );

  const nextOwner =
    opts.ownerId !== undefined
      ? opts.ownerId
      : opts.toStatus === 'in_review'
        ? (wo.reviewer_id as string | null)
        : (wo.assignee_id as string | null);

  await syncWorkItemForOrder(
    opts.companyId,
    opts.workOrderId,
    String(wo.title),
    opts.toStatus,
    nextOwner,
    (wo.project_id as string | null) ?? null,
    client
  );

  return updated.rows[0];
}

/**
 * Reconciles whether a blocked work order (waiting_approval / escalated) can resume `in_progress`.
 * Only unlocks when BOTH remaining pending approvals AND remaining open escalations are zero!
 */
export async function reconcileWorkOrderBlockers(
  client: pg.PoolClient,
  companyId: string,
  workOrderId: string
): Promise<{ status: WorkOrderStatus; remainingApprovals: number; remainingEscalations: number } | null> {
  const woRes = await client.query(
    `SELECT id, title, status, assignee_id, project_id
     FROM work_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`,
    [workOrderId, companyId]
  );
  if (!woRes.rowCount) return null;
  const wo = woRes.rows[0];
  if (wo.status === 'delivered') {
    return { status: 'delivered', remainingApprovals: 0, remainingEscalations: 0 };
  }

  const [apprCnt, escCnt] = await Promise.all([
    client.query(
      `SELECT count(*)::int AS c FROM approval_requests
       WHERE company_id = $1 AND work_order_id = $2 AND status = 'pending'`,
      [companyId, workOrderId]
    ),
    client.query(
      `SELECT count(*)::int AS c FROM escalations
       WHERE company_id = $1 AND work_order_id = $2 AND status IN ('open', 'acknowledged')`,
      [companyId, workOrderId]
    )
  ]);

  const remainingApprovals = Number(apprCnt.rows[0]?.c || 0);
  const remainingEscalations = Number(escCnt.rows[0]?.c || 0);

  let nextStatus: WorkOrderStatus = wo.status as WorkOrderStatus;
  if (remainingApprovals > 0) {
    nextStatus = 'waiting_approval';
  } else if (remainingEscalations > 0) {
    nextStatus = 'escalated';
  } else if (wo.status === 'waiting_approval' || wo.status === 'escalated') {
    nextStatus = 'in_progress';
  }

  await client.query(
    `UPDATE work_orders SET status = $3, last_heartbeat_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND company_id = $2`,
    [workOrderId, companyId, nextStatus]
  );
  await syncWorkItemForOrder(
    companyId,
    workOrderId,
    String(wo.title),
    nextStatus,
    (wo.assignee_id as string | null) ?? null,
    (wo.project_id as string | null) ?? null,
    client
  );

  return { status: nextStatus, remainingApprovals, remainingEscalations };
}
