import type { FastifyInstance } from 'fastify';
import {
  formatEscalationReason,
  resolveFloorSpaceRole,
  type VisualDeskState
} from '@agenment/shared';
import { pool } from '../db/pool.js';
import { resolveContext } from '../lib/auth.js';
import { fetchCompanyProjects } from './projects.js';

export async function registerLedgerAndBuildingRoutes(app: FastifyInstance): Promise<void> {
  // Append-only audit ledger search (supports optional excludeEventType for hiding high-frequency heartbeats)
  app.get('/api/ledger', async (req) => {
    const actor = await resolveContext(req);
    const q = (req.query as { eventType?: string; excludeEventType?: string; entityType?: string; limit?: string }) || {};
    const limit = Math.min(200, Math.max(1, Number(q.limit) || 60));
    const params: unknown[] = [actor.companyId];
    let sql = `
      SELECT l.seq::int, l.id, l.company_id, l.event_type, l.actor_id, l.entity_type, l.entity_id,
             l.payload_json, l.idempotency_key, l.created_at,
             e.name AS actor_name, e.code AS actor_code, e.title AS actor_title
      FROM event_ledger l
      LEFT JOIN employees e ON e.id = l.actor_id
      WHERE l.company_id = $1
    `;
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
    const actor = await resolveContext(req);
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

  // 3D Building real-time snapshot:
  // Unresolved escalations & pending approvals ALWAYS take precedence over stale heartbeats so red/amber alerts are never masked!
  app.get('/api/building/snapshot', async (req) => {
    const actor = await resolveContext(req);
    const companyRes = await pool.query(`SELECT * FROM companies WHERE id = $1`, [actor.companyId]);
    const company = companyRes.rows[0];
    const staleThresholdSec = Number(company?.stale_threshold_sec || 1800);

    const [depts, emps, latestEvents, allCompanyOrders, openEscalations, pendingApprovals, activeMeetings, activeInteractions, projects] = await Promise.all([
      pool.query(
        `SELECT id, code, name, floor_no FROM departments WHERE company_id = $1 ORDER BY floor_no DESC`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT e.id, e.code, e.name, e.title, e.role_type, e.is_human, e.department_id,
                e.model_profile, e.desk_slot, e.monthly_budget_usd::float, e.sensitive_isolated,
                d.floor_no, d.code AS department_code, d.name AS department_name
         FROM employees e
         JOIN departments d ON d.id = e.department_id
         WHERE e.company_id = $1 AND e.active = TRUE
         ORDER BY d.floor_no DESC, e.code ASC`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT DISTINCT ON (actor_id)
                actor_id, seq::int, event_type, entity_type, entity_id, payload_json, created_at
         FROM event_ledger
         WHERE company_id = $1 AND actor_id IS NOT NULL
         ORDER BY actor_id, seq DESC`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT w.id, w.code, w.title, w.status, w.assignee_id, w.reviewer_id,
                w.project_id, p.code AS project_code, p.name AS project_name, p.accent_color AS project_color
         FROM work_orders w
         LEFT JOIN projects p ON p.id = w.project_id
         WHERE w.company_id = $1`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT id, employee_id, reason_type, message, created_at
         FROM escalations
         WHERE company_id = $1 AND status = 'open'`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT id, requester_id, action_type, summary, created_at
         FROM approval_requests
         WHERE company_id = $1 AND status = 'pending'`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT id, topic, floor_no, host_employee_id, participant_ids, transcript_json, minutes_summary, started_at
         FROM employee_meetings
         WHERE company_id = $1 AND status = 'active'
         ORDER BY started_at DESC`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT id, from_employee_id, to_employee_id, interaction_type, topic, message, reply, created_at
         FROM employee_interactions
         WHERE company_id = $1 AND status = 'active'
         ORDER BY created_at DESC`,
        [actor.companyId]
      ),
      fetchCompanyProjects(actor.companyId)
    ]);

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

      // Critical blockers (escalations & pending boss approvals) ALWAYS surface even if heartbeat went stale!
      if (empEsc) {
        visualState = 'stuck_escalated';
        statusLabel = `卡住喊人：${formatEscalationReason(String(empEsc.reason_type))}${isStale ? ' · 心跳超期' : ''}`;
      } else if (empAppr) {
        visualState = 'waiting_approval';
        statusLabel = `等待总监批准${isStale ? ' · 心跳超期' : ''}`;
      } else if (isStale) {
        visualState = 'unknown_stale';
        statusLabel = lastEv ? `状态未知（已超期 ${Math.round((ageSec ?? 0) / 60)} 分钟）` : '状态未知（无账本事件）';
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

      const activeMeeting = activeMeetings.rows.find(
        (m) => Array.isArray(m.participant_ids) && m.participant_ids.includes(emp.id)
      );
      const activeInteraction = activeInteractions.rows.find(
        (i) => i.from_employee_id === emp.id || i.to_employee_id === emp.id
      );
      const locationMode = activeMeeting
        ? 'in_meeting'
        : activeInteraction && activeInteraction.from_employee_id === emp.id
          ? 'visiting_colleague'
          : 'desk';

      const empProjects = projects
        .filter((p) => p.member_ids.includes(emp.id))
        .map((p) => ({
          id: p.id,
          code: p.code,
          name: p.name,
          color: p.accent_color,
          progressPct: p.progress_pct
        }));

      return {
        employeeId: emp.id,
        code: emp.code,
        name: emp.name,
        title: emp.title,
        roleType: emp.role_type,
        isHuman: emp.is_human,
        departmentId: emp.department_id,
        departmentCode: emp.department_code,
        departmentName: emp.department_name,
        spaceRole: resolveFloorSpaceRole(String(emp.department_code), String(emp.department_name)),
        floorNo: Number(emp.floor_no),
        deskSlot: emp.desk_slot,
        modelProfile: emp.model_profile,
        sensitiveIsolated: emp.sensitive_isolated,
        visualState,
        statusLabel,
        isStale,
        ageSec,
        locationMode,
        activeMeetingId: activeMeeting?.id ?? null,
        visitingEmployeeId: activeInteraction?.from_employee_id === emp.id ? activeInteraction.to_employee_id : null,
        projects: empProjects,
        latestLedgerEvent: lastEv
          ? {
              seq: lastEv.seq,
              eventType: lastEv.event_type,
              createdAt: lastEv.created_at
            }
          : null,
        activeWorkOrder: empWorking || empReview || null
      };
    });

    const companyWorkOrderStats = summarizeOrders(allCompanyOrders.rows);

    const floors = depts.rows.map((d) => {
      const floorDesks = desks.filter((dk) => dk.departmentId === d.id);
      const floorEmpIds = new Set(floorDesks.map((dk) => dk.employeeId));
      const floorProjects = projects
        .filter((p) => p.member_ids.some((id) => floorEmpIds.has(id)))
        .map((p) => ({
          id: p.id,
          code: p.code,
          name: p.name,
          color: p.accent_color,
          progressPct: p.progress_pct,
          totalWorkOrders: p.total_work_orders,
          deliveredWorkOrders: p.delivered_work_orders
        }));
      const spaceRole = resolveFloorSpaceRole(String(d.code), String(d.name));
      const floorOrders =
        spaceRole === 'executive' || spaceRole === 'delivery'
          ? allCompanyOrders.rows
          : allCompanyOrders.rows.filter(
              (w) =>
                (w.assignee_id && floorEmpIds.has(w.assignee_id)) ||
                (w.reviewer_id && floorEmpIds.has(w.reviewer_id))
            );
      return {
        floorNo: Number(d.floor_no),
        departmentId: d.id,
        departmentCode: d.code,
        departmentName: d.name,
        spaceRole,
        projects: floorProjects,
        workOrderStats: summarizeOrders(floorOrders),
        desks: floorDesks
      };
    });

    return {
      company: {
        id: company.id,
        name: company.name,
        runtimeAdapter: company.runtime_adapter,
        workstationProvider: company.workstation_provider,
        staleThresholdSec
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
        workOrderStats: companyWorkOrderStats
      },
      projects,
      activeMeetings: activeMeetings.rows,
      activeInteractions: activeInteractions.rows,
      floors
    };
  });
}
