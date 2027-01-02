import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import {
  hashToken,
  verifyGatewayAssertion,
  type PlatformEventBus,
  type PlatformEventEnvelope,
  type ProjectionCache
} from '@agenment/service-kit';
import {
  formatEscalationReason,
  resolveFloorSpaceRole,
  type VisualDeskState
} from '@agenment/shared';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COOKIE_NAME = 'agenment_session';

export interface RealtimeRouteDeps {
  pool: pg.Pool;
  bus: PlatformEventBus;
  cache: ProjectionCache;
  wsBatchWindowMs?: number;
}

interface ResolvedRealtimeActor {
  companyId: string;
  userId: string | null;
  employeeId: string | null;
  departmentId: string | null;
  roleType: string;
  orgRole: string;
  isPlatformAdmin: boolean;
  allowedDocScopes: string[];
  authenticated: boolean;
}

function getAuthMode(): 'demo' | 'production' {
  const raw = (process.env.AGENMENT_AUTH_MODE || 'demo').trim().toLowerCase();
  return raw === 'production' || raw === 'strict' ? 'production' : 'demo';
}

function extractToken(req: FastifyRequest): string | null {
  const auth = (req.headers.authorization || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) {
    const t = auth.slice(7).trim();
    if (t) return t;
  }
  const q = ((req.query as Record<string, string | undefined>)?.token || '').trim();
  if (q) return q;
  const cookieHeader = req.headers.cookie || '';
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === COOKIE_NAME) {
      const v = decodeURIComponent(part.slice(idx + 1).trim());
      if (v) return v;
    }
  }
  return null;
}

async function resolveRealtimeActor(
  pool: pg.Pool,
  req: FastifyRequest
): Promise<ResolvedRealtimeActor> {
  const asserted = verifyGatewayAssertion(req.headers);
  const queryCompanyId = (((req.query as Record<string, string | undefined>)?.companyId) || '').trim();
  const headerCompanyId = ((req.headers['x-company-id'] as string | undefined) || '').trim();
  const requestedCompany = headerCompanyId || queryCompanyId || asserted?.companyId || '';

  let companyId = '';
  if (requestedCompany) {
    if (!UUID_RE.test(requestedCompany)) {
      throw Object.assign(new Error('公司标识格式无效'), { statusCode: 400, code: 'invalid_company_id' });
    }
    const cRes = await pool.query(`SELECT id FROM companies WHERE id = $1 LIMIT 1`, [requestedCompany]);
    if (!cRes.rowCount) {
      throw Object.assign(new Error('所选公司不存在'), { statusCode: 404, code: 'company_not_found' });
    }
    companyId = requestedCompany;
  } else {
    const first = await pool.query(
      `SELECT c.id FROM companies c
       ORDER BY (SELECT count(*) FROM employees e WHERE e.company_id = c.id AND e.active = TRUE) DESC, c.created_at ASC
       LIMIT 1`
    );
    if (!first.rowCount) {
      throw Object.assign(new Error('尚未初始化公司'), { statusCode: 404, code: 'company_not_found' });
    }
    companyId = first.rows[0].id;
  }

  // 1. Trust gateway-signed assertion when present (non-demo or session)
  if (asserted && asserted.authSource === 'session') {
    const empRow = asserted.employeeId
      ? (await pool.query(`SELECT id, department_id, role_type, allowed_doc_scopes FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE LIMIT 1`, [asserted.employeeId, companyId])).rows[0]
      : null;
    return {
      companyId,
      userId: asserted.userId || null,
      employeeId: empRow?.id || asserted.employeeId || null,
      departmentId: empRow?.department_id || null,
      roleType: empRow?.role_type || asserted.roleType || 'worker',
      orgRole: asserted.orgRole || 'member',
      isPlatformAdmin: Boolean(asserted.isPlatformAdmin),
      allowedDocScopes: Array.isArray(empRow?.allowed_doc_scopes) ? empRow.allowed_doc_scopes : ['company_handbook'],
      authenticated: true
    };
  }

  // 2. Direct session token check (agm_...)
  const rawToken = extractToken(req);
  if (rawToken && rawToken.startsWith('agm_')) {
    const sRes = await pool.query(
      `SELECT s.user_id, u.is_platform_admin, m.employee_id, m.org_role
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN company_memberships m ON m.user_id = s.user_id AND m.company_id = $2 AND m.status = 'active'
       WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > NOW() AND u.status = 'active'
       LIMIT 1`,
      [hashToken(rawToken), companyId]
    );
    if (!sRes.rowCount) {
      throw Object.assign(new Error('会话无效或已过期'), { statusCode: 401, code: 'unauthorized' });
    }
    const row = sRes.rows[0];
    if (!row.org_role && !row.is_platform_admin) {
      throw Object.assign(new Error('当前账号不属于该公司，拒绝访问'), { statusCode: 403, code: 'company_membership_required' });
    }
    const empRow = row.employee_id
      ? (await pool.query(`SELECT id, department_id, role_type, allowed_doc_scopes FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE LIMIT 1`, [row.employee_id, companyId])).rows[0]
      : null;
    return {
      companyId,
      userId: row.user_id,
      employeeId: empRow?.id || null,
      departmentId: empRow?.department_id || null,
      roleType: empRow?.role_type || (row.org_role === 'owner' || row.org_role === 'admin' ? 'boss' : row.org_role === 'dept_manager' || row.org_role === 'project_lead' ? 'manager' : row.org_role === 'auditor' ? 'reviewer' : 'worker'),
      orgRole: row.org_role || 'owner',
      isPlatformAdmin: Boolean(row.is_platform_admin),
      allowedDocScopes: Array.isArray(empRow?.allowed_doc_scopes) ? empRow.allowed_doc_scopes : ['company_handbook'],
      authenticated: true
    };
  }

  // 3. Production static service token check
  if (getAuthMode() === 'production') {
    const expectedToken = process.env.AGENMENT_API_TOKEN?.trim();
    const [tokenPart, boundActor] = (rawToken || '').split(':');
    if (!expectedToken || !tokenPart || tokenPart !== expectedToken) {
      throw Object.assign(new Error('生产模式下必须携带有效会话令牌或服务访问令牌'), { statusCode: 401, code: 'unauthorized' });
    }
    const empRes = boundActor
      ? await pool.query(`SELECT id, department_id, role_type, allowed_doc_scopes FROM employees WHERE company_id = $1 AND (id::text = $2 OR code = $2) AND active = TRUE LIMIT 1`, [companyId, boundActor])
      : await pool.query(`SELECT id, department_id, role_type, allowed_doc_scopes FROM employees WHERE company_id = $1 AND role_type = 'boss' AND active = TRUE LIMIT 1`, [companyId]);
    if (boundActor && !empRes.rowCount) {
      throw Object.assign(new Error('指定身份不属于当前公司'), { statusCode: 401, code: 'invalid_actor' });
    }
    const emp = empRes.rows[0];
    return {
      companyId,
      userId: null,
      employeeId: emp?.id || null,
      departmentId: emp?.department_id || null,
      roleType: emp?.role_type || 'boss',
      orgRole: emp?.role_type === 'boss' ? 'owner' : 'member',
      isPlatformAdmin: emp?.role_type === 'boss',
      allowedDocScopes: Array.isArray(emp?.allowed_doc_scopes) ? emp.allowed_doc_scopes : ['*'],
      authenticated: true
    };
  }

  // 4. Demo mode fallback (respects x-actor-id)
  const headerActorId = ((req.headers['x-actor-id'] as string | undefined) || '').trim();
  const empRes = headerActorId
    ? await pool.query(`SELECT id, department_id, role_type, allowed_doc_scopes FROM employees WHERE company_id = $1 AND (id::text = $2 OR code = $2) AND active = TRUE LIMIT 1`, [companyId, headerActorId])
    : await pool.query(`SELECT id, department_id, role_type, allowed_doc_scopes FROM employees WHERE company_id = $1 AND active = TRUE ORDER BY CASE role_type WHEN 'boss' THEN 1 WHEN 'manager' THEN 2 ELSE 3 END, created_at ASC LIMIT 1`, [companyId]);
  if (headerActorId && !empRes.rowCount) {
    throw Object.assign(new Error('当前身份在所选公司不存在'), { statusCode: 401, code: 'invalid_actor' });
  }
  const emp = empRes.rows[0];
  return {
    companyId,
    userId: null,
    employeeId: emp?.id || null,
    departmentId: emp?.department_id || null,
    roleType: emp?.role_type || 'boss',
    orgRole: emp?.role_type === 'boss' ? 'owner' : emp?.role_type === 'manager' ? 'dept_manager' : emp?.role_type === 'reviewer' ? 'auditor' : 'member',
    isPlatformAdmin: emp?.role_type === 'boss',
    allowedDocScopes: Array.isArray(emp?.allowed_doc_scopes) ? emp.allowed_doc_scopes : ['*'],
    authenticated: false
  };
}

export async function computeBuildingSnapshot(pool: pg.Pool, companyId: string): Promise<Record<string, unknown>> {
  const companyRes = await pool.query(`SELECT * FROM companies WHERE id = $1`, [companyId]);
  const company = companyRes.rows[0];
  const staleThresholdSec = Number(company?.stale_threshold_sec || 1800);

  const [depts, emps, latestEvents, allCompanyOrders, openEscalations, pendingApprovals, activeMeetings, activeInteractions, projRes, delivRes, wiRes] = await Promise.all([
    pool.query(`SELECT id, code, name, floor_no FROM departments WHERE company_id = $1 ORDER BY floor_no DESC`, [companyId]),
    pool.query(
      `SELECT e.id, e.code, e.name, e.title, e.role_type, e.is_human, e.department_id,
              e.model_profile, e.desk_slot, e.monthly_budget_usd::float, e.sensitive_isolated,
              d.floor_no, d.code AS department_code, d.name AS department_name
       FROM employees e
       JOIN departments d ON d.id = e.department_id
       WHERE e.company_id = $1 AND e.active = TRUE
       ORDER BY d.floor_no DESC, e.code ASC`,
      [companyId]
    ),
    pool.query(
      `SELECT DISTINCT ON (actor_id)
              actor_id, seq::int, event_type, entity_type, entity_id, payload_json, created_at
       FROM event_ledger
       WHERE company_id = $1 AND actor_id IS NOT NULL
       ORDER BY actor_id, seq DESC`,
      [companyId]
    ),
    pool.query(
      `SELECT w.id, w.code, w.title, w.status, w.assignee_id, w.reviewer_id, w.dispatcher_id,
              COALESCE(w.cost_usd, 0)::float AS cost_usd,
              w.project_id, p.code AS project_code, p.name AS project_name, p.accent_color AS project_color
       FROM work_orders w
       LEFT JOIN projects p ON p.id = w.project_id
       WHERE w.company_id = $1`,
      [companyId]
    ),
    pool.query(`SELECT id, employee_id, reason_type, message, created_at FROM escalations WHERE company_id = $1 AND status = 'open'`, [companyId]),
    pool.query(`SELECT id, requester_id, action_type, summary, created_at FROM approval_requests WHERE company_id = $1 AND status = 'pending'`, [companyId]),
    pool.query(`SELECT id, topic, floor_no, host_employee_id, participant_ids, transcript_json, minutes_summary, started_at FROM employee_meetings WHERE company_id = $1 AND status = 'active' ORDER BY started_at DESC`, [companyId]),
    pool.query(`SELECT id, from_employee_id, to_employee_id, interaction_type, topic, message, reply, created_at FROM employee_interactions WHERE company_id = $1 AND status = 'active' ORDER BY created_at DESC`, [companyId]),
    pool.query(
      `SELECT p.*, le.name AS lead_name, le.title AS lead_title, ld.floor_no AS lead_floor_no
       FROM projects p
       LEFT JOIN employees le ON le.id = p.lead_employee_id AND le.active = TRUE
       LEFT JOIN departments ld ON ld.id = le.department_id
       WHERE p.company_id = $1
       ORDER BY CASE p.status WHEN 'active' THEN 0 WHEN 'planning' THEN 1 WHEN 'on_hold' THEN 2 ELSE 3 END, p.code ASC`,
      [companyId]
    ),
    pool.query(
      `SELECT COALESCE(d.project_id, w.project_id) AS resolved_project_id, count(*)::int AS cnt
       FROM deliverables d LEFT JOIN work_orders w ON w.id = d.work_order_id
       WHERE d.company_id = $1 AND COALESCE(d.project_id, w.project_id) IS NOT NULL
       GROUP BY COALESCE(d.project_id, w.project_id)`,
      [companyId]
    ),
    pool.query(
      `SELECT COALESCE(wi.project_id, w.project_id) AS resolved_project_id, wi.owner_id
       FROM work_items wi LEFT JOIN work_orders w ON w.id = wi.work_order_id
       WHERE wi.company_id = $1 AND COALESCE(wi.project_id, w.project_id) IS NOT NULL AND wi.owner_id IS NOT NULL`,
      [companyId]
    )
  ]);

  const empMap = new Map(emps.rows.map((e) => [e.id, e]));
  const delivCountByProj = new Map<string, number>(delivRes.rows.map((r) => [r.resolved_project_id, Number(r.cnt)]));

  const projects = projRes.rows.map((p) => {
    const orders = allCompanyOrders.rows.filter((w) => w.project_id === p.id);
    const memberSet = new Set<string>();
    const activeLeadId = p.lead_employee_id && empMap.has(p.lead_employee_id) ? p.lead_employee_id : null;
    if (activeLeadId) memberSet.add(activeLeadId);
    for (const w of orders) {
      if (w.assignee_id && empMap.has(w.assignee_id)) memberSet.add(w.assignee_id);
      if (w.reviewer_id && empMap.has(w.reviewer_id)) memberSet.add(w.reviewer_id);
      if (w.dispatcher_id && empMap.has(w.dispatcher_id)) memberSet.add(w.dispatcher_id);
    }
    for (const wi of wiRes.rows) {
      if (wi.resolved_project_id === p.id && wi.owner_id && empMap.has(wi.owner_id)) memberSet.add(wi.owner_id);
    }
    const totalOrders = orders.length;
    const deliveredOrders = orders.filter((w) => w.status === 'delivered').length;
    const inProgressOrders = orders.filter((w) => w.status === 'in_progress').length;
    const inReviewOrders = orders.filter((w) => w.status === 'in_review').length;
    const blockedOrders = orders.filter((w) => ['waiting_approval', 'escalated', 'rejected', 'need_clarify'].includes(w.status)).length;
    const progressPct = p.status === 'completed' || (totalOrders > 0 && deliveredOrders === totalOrders)
      ? 100
      : totalOrders > 0
        ? Math.min(98, Math.round((deliveredOrders * 100 + inReviewOrders * 78 + inProgressOrders * 48 + blockedOrders * 25) / totalOrders))
        : 0;
    const memberIds = Array.from(memberSet);
    return {
      id: p.id,
      code: p.code,
      name: p.name,
      summary: p.summary,
      status: p.status,
      accent_color: p.accent_color,
      lead_employee_id: activeLeadId,
      lead_name: activeLeadId ? p.lead_name : null,
      lead_title: activeLeadId ? p.lead_title : null,
      lead_floor_no: activeLeadId && p.lead_floor_no != null ? Number(p.lead_floor_no) : null,
      target_date: p.target_date,
      total_work_orders: totalOrders,
      delivered_work_orders: deliveredOrders,
      in_progress_work_orders: inProgressOrders,
      in_review_work_orders: inReviewOrders,
      blocked_work_orders: blockedOrders,
      deliverable_count: delivCountByProj.get(p.id) || 0,
      total_cost_usd: Number(orders.reduce((a, w) => a + Number(w.cost_usd || 0), 0).toFixed(4)),
      progress_pct: progressPct,
      member_ids: memberIds,
      members: memberIds
        .map((id) => {
          const e = empMap.get(id)!;
          return { employeeId: e.id, code: e.code, name: e.name, title: e.title, floorNo: Number(e.floor_no), departmentName: e.department_name };
        })
        .sort((a, b) => b.floorNo - a.floorNo || a.code.localeCompare(b.code)),
      work_orders: orders.slice(0, 8).map((w) => ({
        id: w.id,
        code: w.code,
        title: w.title,
        status: w.status,
        assignee_name: empMap.get(w.assignee_id)?.name ?? null,
        reviewer_name: empMap.get(w.reviewer_id)?.name ?? null
      }))
    };
  });

  const activeOrders = allCompanyOrders.rows.filter((w) =>
    ['in_progress', 'in_review', 'waiting_approval', 'escalated'].includes(w.status)
  );
  const summarizeOrders = (orders: typeof allCompanyOrders.rows) => ({
    total: orders.length,
    backlog: orders.filter((w) => ['intake', 'need_clarify', 'dispatched'].includes(w.status)).length,
    inProgress: orders.filter((w) => w.status === 'in_progress').length,
    inReview: orders.filter((w) => w.status === 'in_review').length,
    blocked: orders.filter((w) => ['waiting_approval', 'escalated', 'rejected'].includes(w.status)).length,
    delivered: orders.filter((w) => w.status === 'delivered').length
  });

  const eventByActor = new Map<string, (typeof latestEvents.rows)[number]>();
  for (const ev of latestEvents.rows) eventByActor.set(ev.actor_id, ev);

  const nowMs = Date.now();
  const desks = emps.rows.map((emp) => {
    const lastEv = eventByActor.get(emp.id) || null;
    const ageSec = lastEv ? Math.max(0, Math.round((nowMs - new Date(lastEv.created_at).getTime()) / 1000)) : null;
    const isStale = !lastEv || ageSec === null || ageSec > staleThresholdSec;

    const empEsc = openEscalations.rows.find((es) => es.employee_id === emp.id);
    const empAppr = pendingApprovals.rows.find((ap) => ap.requester_id === emp.id);
    const empReview = activeOrders.find((w) => w.status === 'in_review' && w.reviewer_id === emp.id);
    const empWorking = activeOrders.find((w) => w.status === 'in_progress' && w.assignee_id === emp.id);

    let visualState: VisualDeskState;
    let statusLabel: string;
    if (empEsc) {
      visualState = 'stuck_escalated';
      statusLabel = `卡住喊人：${formatEscalationReason(String(empEsc.reason_type))}${isStale ? ' · 心跳超期' : ''}`;
    } else if (empAppr) {
      visualState = 'waiting_approval';
      statusLabel = `等待审批${isStale ? ' · 心跳超期' : ''}`;
    } else if (isStale) {
      visualState = 'unknown_stale';
      statusLabel = ageSec === null ? '状态未知（无历史事件）' : `状态未知（已 ${Math.round(ageSec / 60)} 分钟未上报）`;
    } else if (empReview) {
      visualState = 'in_review';
      statusLabel = `检查中：${empReview.code}`;
    } else if (empWorking) {
      visualState = 'working';
      statusLabel = `施工中：${empWorking.code}`;
    } else {
      visualState = 'idle';
      statusLabel = '工位待命';
    }

    const empProjects = projects
      .filter((p) => p.member_ids.includes(emp.id))
      .map((p) => ({ id: p.id, code: p.code, name: p.name, color: p.accent_color, progressPct: p.progress_pct }));

    return {
      employeeId: emp.id,
      code: emp.code,
      name: emp.name,
      title: emp.title,
      roleType: emp.role_type,
      isHuman: emp.is_human,
      floorNo: emp.floor_no,
      departmentId: emp.department_id,
      departmentCode: emp.department_code,
      departmentName: emp.department_name,
      deskSlot: emp.desk_slot,
      modelProfile: emp.model_profile,
      sensitiveIsolated: emp.sensitive_isolated,
      visualState,
      statusLabel,
      isStale,
      ageSec,
      activeWorkOrderCode: empWorking?.code || empReview?.code || null,
      activeWorkOrderTitle: empWorking?.title || empReview?.title || null,
      activeProjectId: empWorking?.project_id || empReview?.project_id || empProjects[0]?.id || null,
      activeProjectCode: empWorking?.project_code || empReview?.project_code || empProjects[0]?.code || null,
      activeProjectName: empWorking?.project_name || empReview?.project_name || empProjects[0]?.name || null,
      activeProjectColor: empWorking?.project_color || empReview?.project_color || empProjects[0]?.color || null,
      projects: empProjects,
      lastLedgerEvent: lastEv
        ? { seq: lastEv.seq, eventType: lastEv.event_type, entityType: lastEv.entity_type, entityId: lastEv.entity_id, createdAt: lastEv.created_at }
        : null
    };
  });

  const floors = depts.rows.map((d) => {
    const floorDesks = desks.filter((x) => x.departmentId === d.id);
    const floorEmpIds = new Set(floorDesks.map((x) => x.employeeId));
    const spaceRole = resolveFloorSpaceRole(String(d.code), String(d.name));
    const floorOrders =
      spaceRole === 'executive' || spaceRole === 'qa'
        ? allCompanyOrders.rows
        : allCompanyOrders.rows.filter(
            (w) => (w.assignee_id && floorEmpIds.has(w.assignee_id)) || (w.reviewer_id && floorEmpIds.has(w.reviewer_id))
          );
    return {
      floorNo: Number(d.floor_no),
      departmentId: d.id,
      departmentCode: d.code,
      departmentName: d.name,
      spaceRole,
      projects: projects
        .filter((p) => p.member_ids.some((id) => floorEmpIds.has(id)))
        .map((p) => ({
          id: p.id,
          code: p.code,
          name: p.name,
          color: p.accent_color,
          progressPct: p.progress_pct,
          totalWorkOrders: p.total_work_orders,
          deliveredWorkOrders: p.delivered_work_orders
        })),
      workOrderStats: summarizeOrders(floorOrders),
      desks: floorDesks
    };
  });

  return {
    company: {
      id: company.id,
      slug: company.slug,
      name: company.name,
      staleThresholdSec,
      runtimeAdapter: company.runtime_adapter,
      workstationProvider: company.workstation_provider
    },
    generatedAt: new Date().toISOString(),
    summary: {
      floorCount: floors.length,
      totalEmployees: desks.length,
      humanEmployees: desks.filter((d) => d.isHuman).length,
      aiEmployees: desks.filter((d) => !d.isHuman).length,
      working: desks.filter((d) => d.visualState === 'working').length,
      inReview: desks.filter((d) => d.visualState === 'in_review').length,
      waitingApproval: desks.filter((d) => d.visualState === 'waiting_approval').length,
      stuckEscalated: desks.filter((d) => d.visualState === 'stuck_escalated').length,
      unknownStale: desks.filter((d) => d.visualState === 'unknown_stale').length,
      staleCount: desks.filter((d) => d.isStale).length,
      idle: desks.filter((d) => d.visualState === 'idle').length,
      activeMeetings: activeMeetings.rowCount ?? 0,
      activeInteractions: activeInteractions.rowCount ?? 0,
      activeProjects: projects.filter((p) => p.status === 'active').length,
      workOrderStats: summarizeOrders(allCompanyOrders.rows)
    },
    projects,
    floors,
    activeMeetings: activeMeetings.rows,
    activeInteractions: activeInteractions.rows
  };
}

export async function registerLedgerRealtimeRoutes(
  app: FastifyInstance,
  deps: RealtimeRouteDeps
): Promise<void> {
  const { pool, bus, cache } = deps;
  const batchWindowMs = deps.wsBatchWindowMs ?? Number(process.env.WS_BATCH_WINDOW_MS || 300);

  // Invalidate cached building snapshot immediately whenever any ledger event lands on the event bus
  await bus.subscribe('agenment.>', (env: PlatformEventEnvelope) => {
    if (env.companyId) {
      cache.del(`agenment:proj:snapshot:${env.companyId}`).catch(() => undefined);
    }
  });

  // 1. Authenticated WebSocket stream with cross-replica NATS/Redis fan-out & 300ms batch coalescing
  app.get('/ws/events', { websocket: true }, async (socket, req) => {
    let actor: ResolvedRealtimeActor;
    try {
      actor = await resolveRealtimeActor(pool, req);
    } catch (err) {
      const typed = err as { statusCode?: number; code?: string };
      const code = typed.statusCode === 403 ? 4403 : typed.statusCode === 401 ? 4401 : 1008;
      socket.send(JSON.stringify({
        type: 'error',
        error: typed.code || 'unauthorized',
        message: err instanceof Error ? err.message : '实时通道鉴权失败'
      }));
      socket.close(code, typed.code || 'unauthorized');
      return;
    }

    const companyId = actor.companyId;
    let pending: PlatformEventEnvelope[] = [];
    let flushTimer: NodeJS.Timeout | null = null;

    const flush = () => {
      flushTimer = null;
      if (pending.length === 0 || socket.readyState !== 1) {
        pending = [];
        return;
      }
      const batch = pending;
      pending = [];
      const latest = batch[batch.length - 1];
      socket.send(JSON.stringify({
        type: 'ledger.batch',
        companyId,
        count: batch.length,
        events: batch.map((e) => ({
          event_type: e.eventType,
          company_id: e.companyId,
          payload_json: e.payload,
          published_at: e.publishedAt
        }))
      }));
      // Backward-compatible single-event signal with latest event
      socket.send(JSON.stringify({
        type: 'ledger.event',
        event: {
          company_id: latest.companyId,
          event_type: latest.eventType,
          payload_json: latest.payload,
          created_at: latest.publishedAt
        }
      }));
    };

    const unsubscribe = await bus.subscribe(`agenment.${companyId}.>`, (env) => {
      if (env.companyId !== companyId) return;
      pending.push(env);
      if (!flushTimer) {
        flushTimer = setTimeout(flush, batchWindowMs);
      }
    });

    socket.send(JSON.stringify({
      type: 'connected',
      companyId,
      busDriver: bus.driver,
      batchWindowMs,
      authenticated: actor.authenticated,
      message: 'Agenment 事件账本实时通道已连接（已按租户鉴权隔离与批量节流）'
    }));

    socket.on('close', () => {
      if (flushTimer) clearTimeout(flushTimer);
      unsubscribe();
    });
  });

  // 2. Cached 3D Building Snapshot Projection
  app.get('/api/building/snapshot', async (req, reply) => {
    const actor = await resolveRealtimeActor(pool, req);
    const cacheKey = `agenment:proj:snapshot:${actor.companyId}`;
    const bypass = (req.query as Record<string, string | undefined>)?.fresh === '1';

    if (!bypass) {
      const cached = await cache.get<Record<string, unknown>>(cacheKey);
      if (cached) {
        reply.header('x-projection-cache', 'HIT');
        reply.header('x-projection-driver', cache.driver);
        return cached;
      }
    }

    const snapshot = await computeBuildingSnapshot(pool, actor.companyId);
    await cache.set(cacheKey, snapshot, 15);
    reply.header('x-projection-cache', 'MISS');
    reply.header('x-projection-driver', cache.driver);
    return snapshot;
  });

  // 3. Personal "与我相关" Inbox (live actionable items + delegated approvals + notifications)
  app.get('/api/inbox', async (req) => {
    const actor = await resolveRealtimeActor(pool, req);
    const empId = actor.employeeId;
    if (!empId) {
      return {
        employeeId: null,
        summary: { pendingApprovals: 0, pendingReviews: 0, assignedOrders: 0, openEscalations: 0, unreadNotifications: 0, totalActionable: 0 },
        pendingApprovals: [],
        pendingReviews: [],
        assignedOrders: [],
        openEscalations: [],
        notifications: []
      };
    }

    // Find active delegators whose approvals this employee can currently act on
    const delegRes = await pool.query(
      `SELECT delegator_employee_id FROM approval_delegations
       WHERE company_id = $1 AND delegate_employee_id = $2
         AND active = TRUE AND starts_at <= NOW() AND ends_at >= NOW()`,
      [actor.companyId, empId]
    );
    const actAsIds = [empId, ...delegRes.rows.map((r) => String(r.delegator_employee_id))];
    const isBossOrAdmin = actor.roleType === 'boss' || actor.orgRole === 'owner' || actor.orgRole === 'admin';

    const [approvalsRes, reviewsRes, assignedRes, escalationsRes, notifRes] = await Promise.all([
      pool.query(
        `SELECT ar.*, p.display_name AS policy_name,
                req_emp.name AS requester_name, req_emp.code AS requester_code, req_emp.title AS requester_title,
                w.code AS work_order_code, w.title AS work_order_title,
                st.step_order AS active_step_order, st.label AS active_step_label,
                st.assigned_approver_id AS step_approver_id,
                (st.assigned_approver_id IS NOT NULL AND st.assigned_approver_id <> $2) AS is_delegated
         FROM approval_requests ar
         LEFT JOIN approval_policies p ON p.id = ar.policy_id
         LEFT JOIN employees req_emp ON req_emp.id = ar.requester_id
         LEFT JOIN work_orders w ON w.id = ar.work_order_id
         LEFT JOIN approval_request_steps st ON st.approval_request_id = ar.id AND st.status = 'pending'
         WHERE ar.company_id = $1 AND ar.status = 'pending'
           AND (
             st.assigned_approver_id = ANY($3::uuid[])
             OR ar.assigned_approver_id = ANY($3::uuid[])
             OR ($4::boolean = TRUE AND st.assigned_approver_id IS NULL AND ar.assigned_approver_id IS NULL)
           )
         ORDER BY ar.created_at DESC LIMIT 40`,
        [actor.companyId, empId, actAsIds, isBossOrAdmin]
      ),
      pool.query(
        `SELECT w.id, w.code, w.title, w.status, w.deliverable_spec, w.due_at, w.updated_at,
                a.name AS assignee_name, a.code AS assignee_code,
                p.code AS project_code, p.name AS project_name
         FROM work_orders w
         LEFT JOIN employees a ON a.id = w.assignee_id
         LEFT JOIN projects p ON p.id = w.project_id
         WHERE w.company_id = $1 AND w.status = 'in_review' AND w.reviewer_id = $2
         ORDER BY w.updated_at DESC LIMIT 30`,
        [actor.companyId, empId]
      ),
      pool.query(
        `SELECT w.id, w.code, w.title, w.status, w.deliverable_spec, w.due_at, w.updated_at, w.version,
                r.name AS reviewer_name, p.code AS project_code, p.name AS project_name
         FROM work_orders w
         LEFT JOIN employees r ON r.id = w.reviewer_id
         LEFT JOIN projects p ON p.id = w.project_id
         WHERE w.company_id = $1 AND w.assignee_id = $2
           AND w.status IN ('dispatched', 'in_progress', 'rejected', 'waiting_approval', 'escalated')
         ORDER BY w.updated_at DESC LIMIT 40`,
        [actor.companyId, empId]
      ),
      pool.query(
        `SELECT es.*, e.name AS employee_name, e.code AS employee_code, e.department_id,
                w.code AS work_order_code, w.title AS work_order_title
         FROM escalations es
         JOIN employees e ON e.id = es.employee_id
         LEFT JOIN work_orders w ON w.id = es.work_order_id
         WHERE es.company_id = $1 AND es.status = 'open'
           AND (
             $3::boolean = TRUE
             OR es.employee_id = $2
             OR ($4::text = 'manager' AND e.department_id = $5::uuid)
           )
         ORDER BY es.created_at DESC LIMIT 30`,
        [actor.companyId, empId, isBossOrAdmin, actor.roleType, actor.departmentId]
      ),
      pool.query(
        `SELECT * FROM inbox_items
         WHERE company_id = $1 AND recipient_employee_id = $2
         ORDER BY is_read ASC, created_at DESC LIMIT 50`,
        [actor.companyId, empId]
      )
    ]);

    const unreadNotifications = notifRes.rows.filter((n) => !n.is_read).length;
    const summary = {
      pendingApprovals: approvalsRes.rowCount ?? 0,
      pendingReviews: reviewsRes.rowCount ?? 0,
      assignedOrders: assignedRes.rowCount ?? 0,
      openEscalations: escalationsRes.rowCount ?? 0,
      unreadNotifications,
      totalActionable:
        (approvalsRes.rowCount ?? 0) +
        (reviewsRes.rowCount ?? 0) +
        (assignedRes.rowCount ?? 0) +
        (escalationsRes.rowCount ?? 0)
    };

    return {
      employeeId: empId,
      delegatingForCount: delegRes.rowCount ?? 0,
      summary,
      pendingApprovals: approvalsRes.rows,
      pendingReviews: reviewsRes.rows,
      assignedOrders: assignedRes.rows,
      openEscalations: escalationsRes.rows,
      notifications: notifRes.rows
    };
  });

  app.get('/api/inbox/summary', async (req) => {
    const actor = await resolveRealtimeActor(pool, req);
    if (!actor.employeeId) {
      return { pendingApprovals: 0, pendingReviews: 0, assignedOrders: 0, openEscalations: 0, unreadNotifications: 0, totalActionable: 0 };
    }
    const isBossOrAdmin = actor.roleType === 'boss' || actor.orgRole === 'owner' || actor.orgRole === 'admin';
    const [aCnt, rCnt, wCnt, eCnt, uCnt] = await Promise.all([
      pool.query(
        `SELECT count(DISTINCT ar.id)::int AS c FROM approval_requests ar
         LEFT JOIN approval_request_steps st ON st.approval_request_id = ar.id AND st.status = 'pending'
         WHERE ar.company_id = $1 AND ar.status = 'pending'
           AND (
             st.assigned_approver_id = $2 OR ar.assigned_approver_id = $2
             OR st.assigned_approver_id IN (
               SELECT delegator_employee_id FROM approval_delegations
               WHERE company_id = $1 AND delegate_employee_id = $2 AND active = TRUE AND starts_at <= NOW() AND ends_at >= NOW()
             )
             OR ($3::boolean = TRUE AND st.assigned_approver_id IS NULL AND ar.assigned_approver_id IS NULL)
           )`,
        [actor.companyId, actor.employeeId, isBossOrAdmin]
      ),
      pool.query(`SELECT count(*)::int AS c FROM work_orders WHERE company_id = $1 AND status = 'in_review' AND reviewer_id = $2`, [actor.companyId, actor.employeeId]),
      pool.query(`SELECT count(*)::int AS c FROM work_orders WHERE company_id = $1 AND assignee_id = $2 AND status IN ('dispatched','in_progress','rejected','waiting_approval','escalated')`, [actor.companyId, actor.employeeId]),
      pool.query(
        `SELECT count(*)::int AS c FROM escalations es JOIN employees e ON e.id = es.employee_id
         WHERE es.company_id = $1 AND es.status = 'open'
           AND ($3::boolean = TRUE OR es.employee_id = $2 OR ($4::text = 'manager' AND e.department_id = $5::uuid))`,
        [actor.companyId, actor.employeeId, isBossOrAdmin, actor.roleType, actor.departmentId]
      ),
      pool.query(`SELECT count(*)::int AS c FROM inbox_items WHERE company_id = $1 AND recipient_employee_id = $2 AND is_read = FALSE`, [actor.companyId, actor.employeeId])
    ]);
    const pendingApprovals = Number(aCnt.rows[0]?.c || 0);
    const pendingReviews = Number(rCnt.rows[0]?.c || 0);
    const assignedOrders = Number(wCnt.rows[0]?.c || 0);
    const openEscalations = Number(eCnt.rows[0]?.c || 0);
    const unreadNotifications = Number(uCnt.rows[0]?.c || 0);
    return {
      pendingApprovals,
      pendingReviews,
      assignedOrders,
      openEscalations,
      unreadNotifications,
      totalActionable: pendingApprovals + pendingReviews + assignedOrders + openEscalations
    };
  });

  app.patch('/api/inbox/:id/read', async (req, reply) => {
    const actor = await resolveRealtimeActor(pool, req);
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(400).send({ error: 'invalid_id' });
    const upd = await pool.query(
      `UPDATE inbox_items SET is_read = TRUE, read_at = NOW()
       WHERE id = $1 AND company_id = $2 AND recipient_employee_id = $3
       RETURNING *`,
      [id, actor.companyId, actor.employeeId]
    );
    if (!upd.rowCount) return reply.code(404).send({ error: 'inbox_item_not_found' });
    return { item: upd.rows[0] };
  });

  app.post('/api/inbox/read-all', async (req) => {
    const actor = await resolveRealtimeActor(pool, req);
    if (!actor.employeeId) return { ok: true, updatedCount: 0 };
    const upd = await pool.query(
      `UPDATE inbox_items SET is_read = TRUE, read_at = NOW()
       WHERE company_id = $1 AND recipient_employee_id = $2 AND is_read = FALSE
       RETURNING id`,
      [actor.companyId, actor.employeeId]
    );
    return { ok: true, updatedCount: upd.rowCount ?? 0 };
  });

  // 4. Notification Noise-Reduction Preferences
  app.get('/api/notifications/preferences', async (req) => {
    const actor = await resolveRealtimeActor(pool, req);
    if (!actor.employeeId) return { preferences: [] };
    const res = await pool.query(
      `SELECT * FROM notification_preferences WHERE company_id = $1 AND employee_id = $2 ORDER BY scope_type ASC`,
      [actor.companyId, actor.employeeId]
    );
    return { preferences: res.rows };
  });

  app.put('/api/notifications/preferences', async (req, reply) => {
    const actor = await resolveRealtimeActor(pool, req);
    if (!actor.employeeId) return reply.code(400).send({ error: 'employee_required' });
    const body = z.object({
      scopeType: z.enum(['global', 'project', 'department']).default('global'),
      scopeId: z.string().min(1).max(64).default('all'),
      mode: z.enum(['all', 'mentions_only', 'muted'])
    }).parse(req.body);

    const res = await pool.query(
      `INSERT INTO notification_preferences (company_id, employee_id, scope_type, scope_id, mode, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (company_id, employee_id, scope_type, scope_id)
       DO UPDATE SET mode = EXCLUDED.mode, updated_at = NOW()
       RETURNING *`,
      [actor.companyId, actor.employeeId, body.scopeType, body.scopeId, body.mode]
    );
    return { preference: res.rows[0] };
  });

  // 5. Row-level filtered Audit Ledger read & export
  app.get('/api/ledger', async (req) => {
    const actor = await resolveRealtimeActor(pool, req);
    const q = (req.query as { eventType?: string; excludeEventType?: string; entityType?: string; limit?: string }) || {};
    const limit = Math.min(200, Math.max(1, Number(q.limit) || 60));
    const canSeeAll =
      actor.roleType === 'boss' ||
      actor.orgRole === 'owner' ||
      actor.orgRole === 'admin' ||
      actor.orgRole === 'auditor' ||
      actor.allowedDocScopes.includes('*') ||
      actor.allowedDocScopes.includes('security');

    const params: unknown[] = [actor.companyId];
    let sql = `
      SELECT l.seq::int, l.id, l.company_id, l.event_type, l.actor_id, l.entity_type, l.entity_id,
             l.payload_json, l.idempotency_key, l.created_at,
             e.name AS actor_name, e.code AS actor_code, e.title AS actor_title
      FROM event_ledger l
      LEFT JOIN employees e ON e.id = l.actor_id
      WHERE l.company_id = $1
    `;
    if (!canSeeAll && actor.employeeId) {
      params.push(actor.employeeId);
      const empIdx = params.length;
      params.push(actor.departmentId);
      const deptIdx = params.length;
      sql += ` AND (l.actor_id = $${empIdx} OR e.department_id = $${deptIdx} OR l.event_type LIKE 'company.%' OR l.event_type LIKE 'project.%')`;
    }
    if (q.eventType) {
      params.push(q.eventType);
      sql += ` AND l.event_type = $${params.length}`;
    }
    if (q.excludeEventType) {
      params.push(q.excludeEventType);
      sql += ` AND l.event_type <> $${params.length}`;
    }
    if (q.entityType) {
      params.push(q.entityType);
      sql += ` AND l.entity_type = $${params.length}`;
    }
    params.push(limit);
    sql += ` ORDER BY l.seq DESC LIMIT $${params.length}`;
    const res = await pool.query(sql, params);
    return { events: res.rows };
  });

  app.get('/api/ledger/export', async (req, reply) => {
    const actor = await resolveRealtimeActor(pool, req);
    const canExport =
      actor.roleType === 'boss' ||
      actor.roleType === 'manager' ||
      actor.orgRole === 'owner' ||
      actor.orgRole === 'admin' ||
      actor.orgRole === 'auditor';
    if (!canExport) {
      return reply.code(403).send({ error: 'forbidden_role', message: '仅负责人、主管或审计角色可导出全量审计账本' });
    }
    const format = ((req.query as { format?: string })?.format || 'json').toLowerCase();
    const res = await pool.query(
      `SELECT l.seq::int, l.event_type, COALESCE(e.code, 'SYSTEM') AS actor_code,
              COALESCE(e.name, '系统') AS actor_name, l.entity_type, l.entity_id,
              l.payload_json, l.created_at
       FROM event_ledger l
       LEFT JOIN employees e ON e.id = l.actor_id
       WHERE l.company_id = $1
       ORDER BY l.seq ASC`,
      [actor.companyId]
    );
    if (format === 'csv') {
      const header = 'seq,created_at,event_type,actor_code,actor_name,entity_type,entity_id,payload\n';
      const lines = res.rows.map((r) => {
        const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
        return [r.seq, r.created_at, r.event_type, r.actor_code, r.actor_name, r.entity_type, r.entity_id, JSON.stringify(r.payload_json)]
          .map(esc)
          .join(',');
      });
      reply.header('content-type', 'text/csv; charset=utf-8');
      reply.header('content-disposition', 'attachment; filename="agenment-audit-ledger.csv"');
      return header + lines.join('\n');
    }
    return { exportedAt: new Date().toISOString(), count: res.rowCount ?? 0, events: res.rows };
  });
}
