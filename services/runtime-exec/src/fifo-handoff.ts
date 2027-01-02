import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import {
  appendServiceLedgerEvent,
  assertUuid,
  createServiceInboxItem,
  resolveServiceActor
} from '@agenment/service-kit';

async function promoteNextQueuedForWorkspace(
  client: pg.PoolClient,
  companyId: string,
  workspaceKey: string
): Promise<Record<string, unknown> | null> {
  // Only promote if NO task is currently running in this workspace!
  const running = await client.query(
    `SELECT id FROM task_queues WHERE company_id = $1 AND workspace_key = $2 AND status = 'running' LIMIT 1`,
    [companyId, workspaceKey]
  );
  if (running.rowCount) return null;

  const next = await client.query(
    `SELECT * FROM task_queues
     WHERE company_id = $1 AND workspace_key = $2 AND status = 'queued'
     ORDER BY fifo_seq ASC
     LIMIT 1
     FOR UPDATE SKIP LOCKED`,
    [companyId, workspaceKey]
  );
  if (!next.rowCount) return null;
  const item = next.rows[0];
  await client.query(`UPDATE task_queues SET status = 'running', started_at = NOW() WHERE id = $1`, [item.id]);
  if (item.runtime_session_id) {
    await client.query(
      `UPDATE runtime_sessions SET status = 'running', started_at = COALESCE(started_at, NOW()), updated_at = NOW() WHERE id = $1`,
      [item.runtime_session_id]
    );
  }
  return item;
}

export async function registerFifoAndHandoffRoutes(app: FastifyInstance, pool: pg.Pool): Promise<void> {
  // 1. Inspect FIFO queues & active runtime sessions
  app.get('/api/runtime/queue', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const [queues, sessions, handoffs] = await Promise.all([
      pool.query(
        `SELECT q.*, e.name AS employee_name, e.code AS employee_code, w.code AS work_order_code, w.title AS work_order_title
         FROM task_queues q
         JOIN employees e ON e.id = q.employee_id
         LEFT JOIN work_orders w ON w.id = q.work_order_id
         WHERE q.company_id = $1
         ORDER BY q.fifo_seq ASC LIMIT 80`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT s.*, e.name AS employee_name, e.code AS employee_code, w.code AS work_order_code, w.title AS work_order_title
         FROM runtime_sessions s
         JOIN employees e ON e.id = s.employee_id
         LEFT JOIN work_orders w ON w.id = s.work_order_id
         WHERE s.company_id = $1
         ORDER BY s.updated_at DESC LIMIT 60`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT h.*, re.name AS requester_name, te.name AS target_human_name, w.code AS work_order_code
         FROM handoff_requests h
         JOIN employees re ON re.id = h.requester_employee_id
         LEFT JOIN employees te ON te.id = h.target_human_employee_id
         LEFT JOIN work_orders w ON w.id = h.work_order_id
         WHERE h.company_id = $1
         ORDER BY CASE h.status WHEN 'pending' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END, h.created_at DESC
         LIMIT 50`,
        [actor.companyId]
      )
    ]);
    return { queues: queues.rows, sessions: sessions.rows, handoffs: handoffs.rows };
  });

  // 2. Enqueue task into crash-safe per-workspace FIFO queue (different workspaces run concurrently!)
  app.post('/api/runtime/queue/enqueue', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      workspaceKey: z.string().min(1).max(100),
      employeeId: z.string().uuid().optional(),
      workOrderId: z.string().uuid().nullable().optional(),
      payload: z.record(z.unknown()).optional().default({})
    }).parse(req.body);

    const empId = body.employeeId || actor.employeeId;
    if (!empId) return reply.code(400).send({ error: 'employee_required' });
    const empCheck = await pool.query(`SELECT id FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE`, [empId, actor.companyId]);
    if (!empCheck.rowCount) return reply.code(404).send({ error: 'employee_not_found' });
    if (body.workOrderId) {
      const wCheck = await pool.query(`SELECT id FROM work_orders WHERE id = $1 AND company_id = $2`, [body.workOrderId, actor.companyId]);
      if (!wCheck.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Advisory lock per (companyId, workspaceKey) to guarantee strict FIFO serialization inside same workspace
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`${actor.companyId}:${body.workspaceKey}`]);

      const activeInWs = await client.query(
        `SELECT id FROM task_queues WHERE company_id = $1 AND workspace_key = $2 AND status = 'running' LIMIT 1`,
        [actor.companyId, body.workspaceKey]
      );
      const startsImmediately = !activeInWs.rowCount;
      const initialStatus = startsImmediately ? 'running' : 'queued';

      const sessRes = await client.query(
        `INSERT INTO runtime_sessions (company_id, employee_id, work_order_id, workspace_key, status, started_at)
         VALUES ($1,$2,$3,$4,$5,CASE WHEN $5 = 'running' THEN NOW() ELSE NULL END)
         RETURNING *`,
        [actor.companyId, empId, body.workOrderId ?? null, body.workspaceKey, initialStatus]
      );
      const qRes = await client.query(
        `INSERT INTO task_queues (company_id, workspace_key, employee_id, work_order_id, runtime_session_id, status, payload_json, started_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,CASE WHEN $6 = 'running' THEN NOW() ELSE NULL END)
         RETURNING *`,
        [actor.companyId, body.workspaceKey, empId, body.workOrderId ?? null, sessRes.rows[0].id, initialStatus, JSON.stringify(body.payload)]
      );

      await appendServiceLedgerEvent(client, {
        companyId: actor.companyId,
        eventType: startsImmediately ? 'runtime.session_started' : 'runtime.session_queued_fifo',
        actorId: empId,
        entityType: 'runtime_session',
        entityId: sessRes.rows[0].id,
        payload: { workspaceKey: body.workspaceKey, fifoSeq: qRes.rows[0].fifo_seq, status: initialStatus }
      });

      await client.query('COMMIT');
      return reply.code(201).send({
        session: sessRes.rows[0],
        queueItem: qRes.rows[0],
        startedImmediately: startsImmediately
      });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // 3. Interruptible Session Controls: Pause, Steer (new context mid-flight), Reassign, Complete, Millisecond E-Stop
  app.post('/api/runtime/sessions/:id/pause', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '执行会话 ID');
    const body = z.object({ checkpoint: z.record(z.unknown()).optional().default({}) }).parse(req.body ?? {});

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const sRes = await client.query(`SELECT * FROM runtime_sessions WHERE id = $1 AND company_id = $2 FOR UPDATE`, [id, actor.companyId]);
      if (!sRes.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'session_not_found' });
      }
      const sess = sRes.rows[0];
      const upd = await client.query(
        `UPDATE runtime_sessions SET status = 'paused', paused_at = NOW(), checkpoint_json = $2::jsonb, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [id, JSON.stringify({ ...(sess.checkpoint_json || {}), ...body.checkpoint })]
      );
      await client.query(`UPDATE task_queues SET status = 'paused' WHERE runtime_session_id = $1 AND status = 'running'`, [id]);
      await appendServiceLedgerEvent(client, {
        companyId: actor.companyId,
        eventType: 'runtime.session_paused',
        actorId: actor.employeeId,
        entityType: 'runtime_session',
        entityId: id,
        payload: { workspaceKey: sess.workspace_key }
      });
      await client.query('COMMIT');
      return { session: upd.rows[0] };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  app.post('/api/runtime/sessions/:id/steer', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '执行会话 ID');
    const body = z.object({
      instruction: z.string().min(2).max(2000),
      resumeIfPaused: z.boolean().optional().default(true)
    }).parse(req.body);

    const sRes = await pool.query(`SELECT * FROM runtime_sessions WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!sRes.rowCount) return reply.code(404).send({ error: 'session_not_found' });
    const sess = sRes.rows[0];
    if (sess.status === 'stopped_estop' || sess.status === 'completed') {
      return reply.code(400).send({ error: 'session_terminal', message: '已急停或完成的会话不可转向' });
    }
    const notes = Array.isArray(sess.steering_notes_json) ? [...sess.steering_notes_json] : [];
    notes.push({ by: actor.employeeName, instruction: body.instruction.trim(), at: new Date().toISOString() });
    const nextStatus = body.resumeIfPaused && sess.status === 'paused' ? 'running' : sess.status;

    const upd = await pool.query(
      `UPDATE runtime_sessions SET steering_notes_json = $2::jsonb, status = $3, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id, JSON.stringify(notes), nextStatus]
    );
    if (nextStatus === 'running') {
      await pool.query(`UPDATE task_queues SET status = 'running' WHERE runtime_session_id = $1 AND status = 'paused'`, [id]);
    }
    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'runtime.session_steered',
      actorId: actor.employeeId,
      entityType: 'runtime_session',
      entityId: id,
      payload: { instruction: body.instruction.trim().slice(0, 140), status: nextStatus }
    });
    return { session: upd.rows[0] };
  });

  app.post('/api/runtime/sessions/:id/reassign', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '执行会话 ID');
    const body = z.object({ newEmployeeId: z.string().uuid(), reason: z.string().max(400).optional().default('工作负载调整改派') }).parse(req.body);
    const empCheck = await pool.query(`SELECT id, name FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE`, [body.newEmployeeId, actor.companyId]);
    if (!empCheck.rowCount) return reply.code(404).send({ error: 'employee_not_found' });

    const upd = await pool.query(
      `UPDATE runtime_sessions SET employee_id = $3, updated_at = NOW()
       WHERE id = $1 AND company_id = $2 AND status NOT IN ('stopped_estop', 'completed')
       RETURNING *`,
      [id, actor.companyId, body.newEmployeeId]
    );
    if (!upd.rowCount) return reply.code(404).send({ error: 'session_not_found' });
    await pool.query(`UPDATE task_queues SET employee_id = $2 WHERE runtime_session_id = $1`, [id, body.newEmployeeId]);
    if (upd.rows[0].work_order_id) {
      await pool.query(`UPDATE work_orders SET assignee_id = $2, updated_at = NOW() WHERE id = $1 AND company_id = $3`, [upd.rows[0].work_order_id, body.newEmployeeId, actor.companyId]);
    }
    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'runtime.session_reassigned',
      actorId: actor.employeeId,
      entityType: 'runtime_session',
      entityId: id,
      payload: { newEmployeeId: body.newEmployeeId, reason: body.reason }
    });
    return { session: upd.rows[0] };
  });

  // Millisecond Emergency Stop (E-Stop): immediately halts session, reclaims compute/locks, promotes next FIFO task!
  app.post('/api/runtime/sessions/:id/estop', async (req, reply) => {
    const t0 = performance.now();
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '执行会话 ID');
    const body = z.object({ reason: z.string().max(400).optional().default('人工一键急停') }).parse(req.body ?? {});

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const sRes = await client.query(`SELECT * FROM runtime_sessions WHERE id = $1 AND company_id = $2 FOR UPDATE`, [id, actor.companyId]);
      if (!sRes.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'session_not_found' });
      }
      const sess = sRes.rows[0];
      const estopMs = Math.max(1, Math.round(performance.now() - t0));

      const upd = await client.query(
        `UPDATE runtime_sessions
         SET status = 'stopped_estop', stopped_at = NOW(),
             checkpoint_json = jsonb_set(COALESCE(checkpoint_json, '{}'::jsonb), '{estopReason}', to_jsonb($2::text)),
             updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [id, body.reason]
      );
      await client.query(`UPDATE task_queues SET status = 'cancelled', finished_at = NOW() WHERE runtime_session_id = $1 AND status IN ('queued','running','paused','handoff_suspended')`, [id]);

      // Reclaim compute leases & active locks tied to this work order
      if (sess.work_order_id) {
        await client.query(`UPDATE compute_allocations SET status = 'reclaimed', reclaimed_at = NOW() WHERE work_order_id = $1 AND company_id = $2 AND status = 'allocated'`, [sess.work_order_id, actor.companyId]);
        await client.query(`UPDATE resource_locks SET status = 'released', released_at = NOW() WHERE work_order_id = $1 AND company_id = $2 AND status = 'active'`, [sess.work_order_id, actor.companyId]);
      }

      const promoted = await promoteNextQueuedForWorkspace(client, actor.companyId, String(sess.workspace_key));

      await appendServiceLedgerEvent(client, {
        companyId: actor.companyId,
        eventType: 'runtime.estop_triggered',
        actorId: actor.employeeId,
        entityType: 'runtime_session',
        entityId: id,
        payload: { workspaceKey: sess.workspace_key, reason: body.reason, latencyMs: estopMs, promotedQueueId: promoted?.id || null }
      });

      await client.query('COMMIT');
      return { session: upd.rows[0], estopLatencyMs: estopMs, promotedNextQueue: promoted };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  app.post('/api/runtime/sessions/:id/complete', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '执行会话 ID');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const sRes = await client.query(`SELECT * FROM runtime_sessions WHERE id = $1 AND company_id = $2 FOR UPDATE`, [id, actor.companyId]);
      if (!sRes.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'session_not_found' });
      }
      const sess = sRes.rows[0];
      const upd = await client.query(`UPDATE runtime_sessions SET status = 'completed', stopped_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING *`, [id]);
      await client.query(`UPDATE task_queues SET status = 'completed', finished_at = NOW() WHERE runtime_session_id = $1`, [id]);
      const promoted = await promoteNextQueuedForWorkspace(client, actor.companyId, String(sess.workspace_key));
      await client.query('COMMIT');
      return { session: upd.rows[0], promotedNextQueue: promoted };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // 4. Non-Blocking Human-in-the-Loop Handoff Protocol:
  // Suspends ONLY this branch, releases compute, promotes NEXT queued FIFO task immediately, and resumes on human completion!
  app.post('/api/runtime/sessions/:id/handoff', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '执行会话 ID');
    const body = z.object({
      reasonType: z.enum(['external_login', 'captcha', 'sensitive_approval', 'business_decision']),
      title: z.string().min(2).max(160),
      instructions: z.string().min(2).max(2000),
      portableUrl: z.string().max(500).optional().default(''),
      targetHumanEmployeeId: z.string().uuid().optional()
    }).parse(req.body);

    if (body.portableUrl) {
      try {
        const parsed = new URL(body.portableUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return reply.code(400).send({ error: 'invalid_portable_url', message: '人机交接链接仅支持 http/https 协议' });
        }
      } catch {
        return reply.code(400).send({ error: 'invalid_portable_url', message: '人机交接链接格式无效' });
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const sRes = await client.query(`SELECT * FROM runtime_sessions WHERE id = $1 AND company_id = $2 FOR UPDATE`, [id, actor.companyId]);
      if (!sRes.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'session_not_found' });
      }
      const sess = sRes.rows[0];
      let targetHuman = body.targetHumanEmployeeId || null;
      if (targetHuman) {
        const thCheck = await client.query(`SELECT id FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE`, [targetHuman, actor.companyId]);
        if (!thCheck.rowCount) {
          await client.query('ROLLBACK');
          return reply.code(404).send({ error: 'employee_not_found', message: '交接目标真人不属于当前公司' });
        }
      } else {
        const hRes = await client.query(
          `SELECT id FROM employees WHERE company_id = $1 AND active = TRUE AND (is_human = TRUE OR role_type = 'boss') ORDER BY is_human DESC LIMIT 1`,
          [actor.companyId]
        );
        targetHuman = hRes.rows[0]?.id ?? null;
      }

      const qRes = await client.query(
        `UPDATE task_queues SET status = 'handoff_suspended' WHERE runtime_session_id = $1 AND status IN ('running', 'queued') RETURNING id`,
        [id]
      );
      await client.query(`UPDATE runtime_sessions SET status = 'handoff_waiting', paused_at = NOW(), updated_at = NOW() WHERE id = $1`, [id]);

      // Release compute while waiting on human so capacity is NOT blocked!
      if (sess.work_order_id) {
        await client.query(`UPDATE compute_allocations SET status = 'reclaimed', reclaimed_at = NOW() WHERE work_order_id = $1 AND company_id = $2 AND status = 'allocated'`, [sess.work_order_id, actor.companyId]);
      }

      const hoRes = await client.query(
        `INSERT INTO handoff_requests (company_id, runtime_session_id, task_queue_id, work_order_id, requester_employee_id, target_human_employee_id, reason_type, title, instructions, portable_url)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [actor.companyId, id, qRes.rows[0]?.id ?? null, sess.work_order_id ?? null, sess.employee_id, targetHuman, body.reasonType, body.title.trim(), body.instructions.trim(), body.portableUrl.trim()]
      );

      // Immediately promote next non-blocked task in workspace FIFO queue!
      const promoted = await promoteNextQueuedForWorkspace(client, actor.companyId, String(sess.workspace_key));

      if (targetHuman) {
        await createServiceInboxItem(client, {
          companyId: actor.companyId,
          recipientEmployeeId: String(targetHuman),
          category: 'approval',
          entityType: 'handoff_request',
          entityId: hoRes.rows[0].id,
          title: `人机交接请求：${body.title.trim()}`,
          summary: `${body.instructions.trim().slice(0, 140)}${body.portableUrl ? ` · 现场链接：${body.portableUrl}` : ''}`,
          priority: 'urgent'
        });
      }

      await appendServiceLedgerEvent(client, {
        companyId: actor.companyId,
        eventType: 'runtime.handoff_required',
        actorId: String(sess.employee_id),
        entityType: 'handoff_request',
        entityId: hoRes.rows[0].id,
        payload: { sessionId: id, reasonType: body.reasonType, promotedNextQueueId: promoted?.id || null }
      });

      await client.query('COMMIT');
      return reply.code(201).send({ handoff: hoRes.rows[0], promotedNextQueue: promoted });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // Human completes handoff -> automatically wakes suspended branch!
  app.post('/api/runtime/handoffs/:handoffId/complete', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const handoffId = assertUuid((req.params as { handoffId: string }).handoffId, '交接 ID');
    const body = z.object({ resolutionNote: z.string().min(1).max(1000).default('已完成人工验证并交回执行') }).parse(req.body ?? {});

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const hoRes = await client.query(
        `SELECT * FROM handoff_requests WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [handoffId, actor.companyId]
      );
      if (!hoRes.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'handoff_not_found' });
      }
      const ho = hoRes.rows[0];
      const updHo = await client.query(
        `UPDATE handoff_requests SET status = 'completed', human_resolution_note = $2, resolved_at = NOW() WHERE id = $1 RETURNING *`,
        [handoffId, body.resolutionNote.trim()]
      );

      const sessRes = await client.query(`SELECT * FROM runtime_sessions WHERE id = $1 FOR UPDATE`, [ho.runtime_session_id]);
      const sess = sessRes.rows[0];
      const notes = Array.isArray(sess.steering_notes_json) ? [...sess.steering_notes_json] : [];
      notes.push({ by: actor.employeeName, instruction: `[人机交接完成] ${body.resolutionNote.trim()}`, at: new Date().toISOString() });

      // If workspace is currently free, wake straight to `running`; otherwise re-enter FIFO queue front!
      const wsBusy = await client.query(
        `SELECT id FROM task_queues WHERE company_id = $1 AND workspace_key = $2 AND status = 'running' LIMIT 1`,
        [actor.companyId, sess.workspace_key]
      );
      const nextStatus = wsBusy.rowCount ? 'queued' : 'running';

      const updSess = await client.query(
        `UPDATE runtime_sessions SET status = $2, steering_notes_json = $3::jsonb, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [ho.runtime_session_id, nextStatus, JSON.stringify(notes)]
      );
      if (ho.task_queue_id) {
        await client.query(`UPDATE task_queues SET status = $2 WHERE id = $1`, [ho.task_queue_id, nextStatus]);
      }

      await appendServiceLedgerEvent(client, {
        companyId: actor.companyId,
        eventType: 'runtime.handoff_completed_resumed',
        actorId: actor.employeeId,
        entityType: 'handoff_request',
        entityId: handoffId,
        payload: { sessionId: ho.runtime_session_id, resumedStatus: nextStatus }
      });

      await client.query('COMMIT');
      return { handoff: updHo.rows[0], session: updSess.rows[0], resumedStatus: nextStatus };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });
}
