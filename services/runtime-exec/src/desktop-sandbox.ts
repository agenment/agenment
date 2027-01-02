import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import {
  appendServiceLedgerEvent,
  assertUuid,
  resolveServiceActor
} from '@agenment/service-kit';

/**
 * Persistent observable & human-takeover-able virtual desktop & browser sandboxes (PVE / Docker / Local Sandbox).
 */
export async function registerVirtualDesktopRoutes(app: FastifyInstance, pool: pg.Pool): Promise<void> {
  app.get('/api/runtime/desktops', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const res = await pool.query(
      `SELECT d.*, e.name AS employee_name, e.code AS employee_code, te.name AS taken_over_by_name,
              w.code AS work_order_code
       FROM virtual_desktop_sessions d
       LEFT JOIN employees e ON e.id = d.employee_id
       LEFT JOIN employees te ON te.id = d.taken_over_by
       LEFT JOIN work_orders w ON w.id = d.work_order_id
       WHERE d.company_id = $1
       ORDER BY CASE d.status WHEN 'human_taken_over' THEN 0 WHEN 'running' THEN 1 ELSE 2 END, d.updated_at DESC
       LIMIT 40`,
      [actor.companyId]
    );
    return { desktops: res.rows };
  });

  app.post('/api/runtime/desktops', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      provider: z.enum(['pve', 'docker', 'local-sandbox']).optional(),
      desktopType: z.enum(['browser', 'desktop', 'browser_and_desktop']).default('browser_and_desktop'),
      employeeId: z.string().uuid().optional(),
      workOrderId: z.string().uuid().nullable().optional(),
      initialUrl: z.string().max(400).optional().default('about:blank')
    }).parse(req.body ?? {});

    if (body.employeeId) {
      const ec = await pool.query(`SELECT id FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE`, [body.employeeId, actor.companyId]);
      if (!ec.rowCount) return reply.code(404).send({ error: 'employee_not_found' });
    }
    if (body.workOrderId) {
      const wc = await pool.query(`SELECT id FROM work_orders WHERE id = $1 AND company_id = $2`, [body.workOrderId, actor.companyId]);
      if (!wc.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    }

    const compRes = await pool.query(`SELECT slug, workstation_provider FROM companies WHERE id = $1`, [actor.companyId]);
    const provider = body.provider || (compRes.rows[0]?.workstation_provider || 'docker');
    const slug = String(compRes.rows[0]?.slug || 'hq');
    const sessionCode = crypto.randomBytes(4).toString('hex');
    const vncUrl = provider === 'pve'
      ? `https://pve.internal/novnc/?console=lxc&vm=${slug}-${sessionCode}`
      : `http://127.0.0.1:6080/vnc.html?session=${slug}-${sessionCode}`;
    const cdpUrl = `ws://sandbox-${slug}-${sessionCode}.internal:9222/devtools/browser`;

    const created = await pool.query(
      `INSERT INTO virtual_desktop_sessions (company_id, employee_id, work_order_id, provider, desktop_type, vnc_url, cdp_url, current_url, control_owner, status, last_snapshot_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'agent','running',$9::jsonb)
       RETURNING *`,
      [
        actor.companyId,
        body.employeeId ?? actor.employeeId,
        body.workOrderId ?? null,
        provider,
        body.desktopType,
        vncUrl,
        cdpUrl,
        body.initialUrl,
        JSON.stringify({ viewport: '1440x900', capturedAt: new Date().toISOString(), status: 'persistent_ready' })
      ]
    );

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'workstation.virtual_desktop_provisioned',
      actorId: actor.employeeId,
      entityType: 'virtual_desktop_session',
      entityId: created.rows[0].id,
      payload: { provider, desktopType: body.desktopType, vncUrl }
    });
    return reply.code(201).send({ desktop: created.rows[0] });
  });

  // Human takes over live virtual desktop / browser immediately (pauses agent input)
  app.post('/api/runtime/desktops/:id/takeover', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '虚拟桌面 ID');
    const body = z.object({ reason: z.string().max(300).optional().default('真人接管虚拟桌面处理敏感操作或登录') }).parse(req.body ?? {});

    const upd = await pool.query(
      `UPDATE virtual_desktop_sessions
       SET control_owner = 'human', taken_over_by = $3, status = 'human_taken_over', updated_at = NOW()
       WHERE id = $1 AND company_id = $2 AND status <> 'terminated'
       RETURNING *`,
      [id, actor.companyId, actor.employeeId]
    );
    if (!upd.rowCount) return reply.code(404).send({ error: 'desktop_not_found' });

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'workstation.desktop_human_takeover',
      actorId: actor.employeeId,
      entityType: 'virtual_desktop_session',
      entityId: id,
      payload: { reason: body.reason }
    });
    return { desktop: upd.rows[0], message: '已切换为真人控制，数字员工键鼠输入已自动暂停' };
  });

  // Human returns control back to digital employee (wakes agent on persistent desktop state!)
  app.post('/api/runtime/desktops/:id/handback', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '虚拟桌面 ID');
    const body = z.object({
      note: z.string().max(500).optional().default('人工操作完毕，交回数字员工继续执行'),
      currentUrl: z.string().max(400).optional()
    }).parse(req.body ?? {});

    const upd = await pool.query(
      `UPDATE virtual_desktop_sessions
       SET control_owner = 'agent', taken_over_by = NULL, status = 'running',
           current_url = COALESCE($3, current_url), updated_at = NOW()
       WHERE id = $1 AND company_id = $2 AND status <> 'terminated'
       RETURNING *`,
      [id, actor.companyId, body.currentUrl ?? null]
    );
    if (!upd.rowCount) return reply.code(404).send({ error: 'desktop_not_found' });

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'workstation.desktop_handed_back',
      actorId: actor.employeeId,
      entityType: 'virtual_desktop_session',
      entityId: id,
      payload: { note: body.note }
    });
    return { desktop: upd.rows[0], message: '控制权已交回数字员工，持久化登录态与桌面现场已保留' };
  });

  app.post('/api/runtime/desktops/:id/snapshot', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '虚拟桌面 ID');
    const body = z.object({
      currentUrl: z.string().max(400).optional(),
      windowTitle: z.string().max(200).optional().default('Virtual Desktop'),
      viewport: z.string().max(40).optional().default('1440x900')
    }).parse(req.body ?? {});

    const snap = {
      windowTitle: body.windowTitle,
      viewport: body.viewport,
      capturedAt: new Date().toISOString()
    };
    const upd = await pool.query(
      `UPDATE virtual_desktop_sessions
       SET current_url = COALESCE($3, current_url), last_snapshot_json = $4::jsonb, updated_at = NOW()
       WHERE id = $1 AND company_id = $2 RETURNING *`,
      [id, actor.companyId, body.currentUrl ?? null, JSON.stringify(snap)]
    );
    if (!upd.rowCount) return reply.code(404).send({ error: 'desktop_not_found' });
    return { desktop: upd.rows[0], snapshot: snap };
  });
}
