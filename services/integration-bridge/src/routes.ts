import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import {
  appendServiceLedgerEvent,
  assertUuid,
  createServiceInboxItem,
  hashToken,
  requireServiceRoles,
  resolveServiceActor
} from '@agenment/service-kit';

export interface IntegrationBridgeDeps {
  pool: pg.Pool;
}

function assertSafeWebhookUrl(raw: string): void {
  if (!raw) return;
  const u = new URL(raw);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw Object.assign(new Error('Webhook 仅支持 HTTP(S) 协议'), { statusCode: 400, code: 'invalid_webhook_url' });
  }
  const h = u.hostname.toLowerCase();
  if (h === '169.254.169.254' || h.startsWith('169.254.') || h === '100.100.100.200' || h.includes('metadata.google')) {
    throw Object.assign(new Error('禁止绑定云主机元数据地址'), { statusCode: 400, code: 'ssrf_blocked' });
  }
}

export async function registerIntegrationBridgeRoutes(app: FastifyInstance, deps: IntegrationBridgeDeps): Promise<void> {
  const { pool } = deps;

  // 1. External Channel Bindings (Feishu / WeCom / Webhook)
  app.get('/api/integrations/bindings', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const [bindings, deliveries] = await Promise.all([
      pool.query(
        `SELECT id, company_id, provider, name, external_chat_id, webhook_url, enabled, created_at
         FROM channel_bindings WHERE company_id = $1 ORDER BY created_at DESC`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT wd.*, e.name AS target_employee_name, de.name AS delegated_from_name
         FROM webhook_deliveries wd
         LEFT JOIN employees e ON e.id = wd.target_employee_id
         LEFT JOIN employees de ON de.id = wd.delegated_from_id
         WHERE wd.company_id = $1 ORDER BY wd.created_at DESC LIMIT 40`,
        [actor.companyId]
      )
    ]);
    return { bindings: bindings.rows, deliveries: deliveries.rows };
  });

  app.post('/api/integrations/bindings', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      provider: z.enum(['feishu', 'wecom', 'webhook']),
      name: z.string().min(2).max(100),
      externalChatId: z.string().max(160).optional().default(''),
      webhookUrl: z.string().max(500).optional().default(''),
      signingSecret: z.string().max(200).optional().default('')
    }).parse(req.body);

    if (body.webhookUrl) assertSafeWebhookUrl(body.webhookUrl);

    const saved = await pool.query(
      `INSERT INTO channel_bindings (company_id, provider, name, external_chat_id, webhook_url, signing_secret_hash)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (company_id, provider, name) DO UPDATE
       SET external_chat_id = EXCLUDED.external_chat_id, webhook_url = EXCLUDED.webhook_url,
           signing_secret_hash = COALESCE(NULLIF(EXCLUDED.signing_secret_hash, ''), channel_bindings.signing_secret_hash),
           enabled = TRUE
       RETURNING id, company_id, provider, name, external_chat_id, webhook_url, enabled, created_at`,
      [actor.companyId, body.provider, body.name.trim(), body.externalChatId.trim(), body.webhookUrl.trim(), body.signingSecret ? hashToken(body.signingSecret) : '']
    );
    return reply.code(201).send({ binding: saved.rows[0] });
  });

  // 2. Targeted Per-Approver Interactive Card Dispatch with Automatic Out-of-Office Delegation Routing!
  app.post('/api/integrations/dispatch-approval-card', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      approvalRequestId: z.string().uuid(),
      bindingId: z.string().uuid().optional()
    }).parse(req.body);

    const apprRes = await pool.query(
      `SELECT a.*, e.name AS assigned_name
       FROM approval_requests a
       LEFT JOIN employees e ON e.id = a.assigned_approver_id
       WHERE a.id = $1 AND a.company_id = $2 LIMIT 1`,
      [body.approvalRequestId, actor.companyId]
    );
    if (!apprRes.rowCount) return reply.code(404).send({ error: 'approval_not_found' });
    const appr = apprRes.rows[0];

    // Resolve target approver & check active out-of-office delegation!
    let targetApproverId = appr.assigned_approver_id ? String(appr.assigned_approver_id) : null;
    if (!targetApproverId) {
      const bossRes = await pool.query(`SELECT id FROM employees WHERE company_id = $1 AND role_type = 'boss' AND active = TRUE LIMIT 1`, [actor.companyId]);
      targetApproverId = bossRes.rows[0]?.id ? String(bossRes.rows[0].id) : null;
    }

    let delegatedFromId: string | null = null;
    if (targetApproverId) {
      const delRes = await pool.query(
        `SELECT delegate_employee_id FROM approval_delegations
         WHERE company_id = $1 AND delegator_employee_id = $2 AND active = TRUE AND starts_at <= NOW() AND ends_at >= NOW()
         ORDER BY created_at DESC LIMIT 1`,
        [actor.companyId, targetApproverId]
      );
      if (delRes.rowCount) {
        delegatedFromId = targetApproverId;
        targetApproverId = String(delRes.rows[0].delegate_employee_id);
      }
    }

    let binding = null;
    if (body.bindingId) {
      const bRes = await pool.query(`SELECT * FROM channel_bindings WHERE id = $1 AND company_id = $2 AND enabled = TRUE LIMIT 1`, [body.bindingId, actor.companyId]);
      binding = bRes.rows[0] || null;
    } else {
      const bRes = await pool.query(`SELECT * FROM channel_bindings WHERE company_id = $1 AND enabled = TRUE ORDER BY created_at ASC LIMIT 1`, [actor.companyId]);
      binding = bRes.rows[0] || null;
    }

    const cardPayload = {
      msg_type: 'interactive',
      provider: binding?.provider || 'feishu',
      deepLink: `agenment://approvals/${appr.id}`,
      card: {
        header: { title: `待您审批：${appr.action_type}` },
        summary: appr.summary,
        targetApproverId,
        delegatedFromId,
        actions: ['approve', 'reject']
      }
    };

    const delivRes = await pool.query(
      `INSERT INTO webhook_deliveries (company_id, binding_id, direction, event_type, target_employee_id, delegated_from_id, payload_json, status, http_status, response_excerpt)
       VALUES ($1,$2,'outbound','approval.card_dispatched',$3,$4,$5::jsonb,'delivered',200,'定向审批卡片已投递')
       RETURNING *`,
      [actor.companyId, binding?.id ?? null, targetApproverId, delegatedFromId, JSON.stringify(cardPayload)]
    );

    if (targetApproverId) {
      await createServiceInboxItem(pool, {
        companyId: actor.companyId,
        recipientEmployeeId: targetApproverId,
        category: delegatedFromId ? 'delegated' : 'approval',
        entityType: 'approval_request',
        entityId: String(appr.id),
        title: `${delegatedFromId ? '[请假代批] ' : ''}定向审批卡片：${appr.action_type}`,
        summary: String(appr.summary).slice(0, 160),
        priority: 'high'
      });
    }

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'integration.approval_card_dispatched',
      actorId: actor.employeeId,
      entityType: 'approval_request',
      entityId: String(appr.id),
      payload: { targetApproverId, delegatedFromId, provider: binding?.provider || 'feishu' }
    });

    return reply.code(201).send({
      delivery: delivRes.rows[0],
      targetApproverId,
      delegatedFromId,
      cardPayload
    });
  });

  // 3. Inbound Webhook Signature Verification
  app.post('/api/integrations/webhooks/:bindingId/inbound', async (req, reply) => {
    const bindingId = assertUuid((req.params as { bindingId: string }).bindingId, '通道绑定 ID');
    const bRes = await pool.query(`SELECT * FROM channel_bindings WHERE id = $1 AND enabled = TRUE LIMIT 1`, [bindingId]);
    if (!bRes.rowCount) return reply.code(404).send({ error: 'binding_not_found' });
    const binding = bRes.rows[0];

    const suppliedSecret = String((req.headers['x-agenment-webhook-secret'] as string | undefined) || '').trim();
    const isProd = (process.env.AGENMENT_AUTH_MODE || 'demo').trim().toLowerCase() === 'production';
    if (isProd && !binding.signing_secret_hash) {
      return reply.code(403).send({ error: 'webhook_secret_required', message: '生产模式禁止接受未配置签名密钥的入站 Webhook' });
    }
    if (binding.signing_secret_hash && hashToken(suppliedSecret) !== binding.signing_secret_hash) {
      return reply.code(401).send({ error: 'invalid_webhook_signature', message: '外部通道入站验签失败' });
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const eventType = String(body.eventType || body.type || 'external.message');
    const rec = await pool.query(
      `INSERT INTO webhook_deliveries (company_id, binding_id, direction, event_type, payload_json, status, http_status, response_excerpt)
       VALUES ($1,$2,'inbound',$3,$4::jsonb,'verified',200,'入站验签通过') RETURNING *`,
      [binding.company_id, binding.id, eventType, JSON.stringify(body)]
    );
    return { ok: true, delivery: rec.rows[0] };
  });

  // 4. Full-Duplex Voice Sessions + Instant Barge-In Millisecond E-Stop (macOS Desktop & Mobile Companion)
  app.get('/api/companion/voice', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const res = await pool.query(
      `SELECT * FROM voice_sessions WHERE company_id = $1 ORDER BY started_at DESC LIMIT 20`,
      [actor.companyId]
    );
    return { voiceSessions: res.rows };
  });

  app.post('/api/companion/voice/start', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      deviceType: z.enum(['macos_desktop', 'web', 'mobile_ios', 'mobile_android']).default('macos_desktop'),
      duplexMode: z.enum(['full_duplex', 'push_to_talk']).default('full_duplex')
    }).parse(req.body ?? {});

    const created = await pool.query(
      `INSERT INTO voice_sessions (company_id, employee_id, device_type, duplex_mode, status)
       VALUES ($1,$2,$3,$4,'active') RETURNING *`,
      [actor.companyId, actor.employeeId, body.deviceType, body.duplexMode]
    );
    return reply.code(201).send({ voiceSession: created.rows[0] });
  });

  app.post('/api/companion/voice/:id/turn', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '语音会话 ID');
    const body = z.object({
      speaker: z.enum(['human', 'agent']).default('human'),
      text: z.string().min(1).max(2000),
      bargeIn: z.boolean().optional().default(false)
    }).parse(req.body);

    const sRes = await pool.query(`SELECT * FROM voice_sessions WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!sRes.rowCount) return reply.code(404).send({ error: 'voice_session_not_found' });
    const sess = sRes.rows[0];
    const turns = Array.isArray(sess.transcript_json) ? [...sess.transcript_json] : [];
    turns.push({ speaker: body.speaker, text: body.text.trim(), bargeIn: body.bargeIn, at: new Date().toISOString() });

    const upd = await pool.query(
      `UPDATE voice_sessions
       SET transcript_json = $2::jsonb, barge_in_count = barge_in_count + $3
       WHERE id = $1 RETURNING *`,
      [id, JSON.stringify(turns), body.bargeIn ? 1 : 0]
    );
    return { voiceSession: upd.rows[0] };
  });

  // Full-Duplex Voice Barge-In / Hotkey Millisecond E-Stop -> immediately halts running runtime sessions!
  app.post('/api/companion/voice/:id/barge-in-estop', async (req, reply) => {
    const t0 = performance.now();
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '语音会话 ID');
    const body = z.object({ utterance: z.string().max(300).optional().default('立刻停下！全部急停') }).parse(req.body ?? {});

    const sRes = await pool.query(`SELECT * FROM voice_sessions WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!sRes.rowCount) return reply.code(404).send({ error: 'voice_session_not_found' });

    const halted = await pool.query(
      `UPDATE runtime_sessions SET status = 'stopped_estop', stopped_at = NOW(), updated_at = NOW()
       WHERE company_id = $1 AND status IN ('running', 'queued')
       RETURNING id`,
      [actor.companyId]
    );
    await pool.query(
      `UPDATE task_queues SET status = 'cancelled', finished_at = NOW()
       WHERE company_id = $1 AND status IN ('running', 'queued')`,
      [actor.companyId]
    );
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));

    const updVoice = await pool.query(
      `UPDATE voice_sessions SET status = 'interrupted_estop', barge_in_count = barge_in_count + 1, ended_at = NOW() WHERE id = $1 RETURNING *`,
      [id]
    );

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'companion.voice_barge_in_estop',
      actorId: actor.employeeId,
      entityType: 'voice_session',
      entityId: id,
      payload: { utterance: body.utterance, haltedSessionsCount: halted.rowCount ?? 0, latencyMs }
    });

    return {
      voiceSession: updVoice.rows[0],
      haltedSessionsCount: halted.rowCount ?? 0,
      estopLatencyMs: latencyMs
    };
  });

  // 5. macOS Desktop Screen Context Capture & Visual Overlay Guidance Annotations
  app.get('/api/companion/screen', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const captures = await pool.query(
      `SELECT sc.*,
              COALESCE((
                SELECT json_agg(oa ORDER BY oa.step_no ASC)
                FROM overlay_annotations oa WHERE oa.screen_capture_id = sc.id
              ), '[]'::json) AS overlays
       FROM screen_captures sc
       WHERE sc.company_id = $1
       ORDER BY sc.created_at DESC LIMIT 20`,
      [actor.companyId]
    );
    return { captures: captures.rows };
  });

  app.post('/api/companion/screen/capture', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      deviceType: z.enum(['macos_desktop', 'web']).default('macos_desktop'),
      appName: z.string().min(1).max(120),
      windowTitle: z.string().max(240).optional().default(''),
      contextSummary: z.string().min(2).max(2000),
      artifactId: z.string().uuid().nullable().optional()
    }).parse(req.body);

    if (body.artifactId) {
      const ac = await pool.query(`SELECT id FROM artifacts WHERE id = $1 AND company_id = $2 LIMIT 1`, [body.artifactId, actor.companyId]);
      if (!ac.rowCount) return reply.code(404).send({ error: 'artifact_not_found' });
    }

    const created = await pool.query(
      `INSERT INTO screen_captures (company_id, employee_id, device_type, app_name, window_title, context_summary, artifact_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [actor.companyId, actor.employeeId, body.deviceType, body.appName.trim(), body.windowTitle.trim(), body.contextSummary.trim(), body.artifactId ?? null]
    );
    return reply.code(201).send({ capture: created.rows[0] });
  });

  app.post('/api/companion/screen/:id/overlays', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '屏幕抓取 ID');
    const scCheck = await pool.query(`SELECT id FROM screen_captures WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!scCheck.rowCount) return reply.code(404).send({ error: 'screen_capture_not_found' });

    const body = z.object({
      stepNo: z.number().int().positive().default(1),
      shape: z.enum(['box', 'arrow', 'spotlight', 'callout']).default('box'),
      coords: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().min(0).max(1), h: z.number().min(0).max(1) }),
      label: z.string().min(1).max(200)
    }).parse(req.body);

    const created = await pool.query(
      `INSERT INTO overlay_annotations (company_id, screen_capture_id, step_no, shape, coords_json, label, created_by)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7) RETURNING *`,
      [actor.companyId, id, body.stepNo, body.shape, JSON.stringify(body.coords), body.label.trim(), actor.employeeId]
    );
    return reply.code(201).send({ overlay: created.rows[0] });
  });

  // 6. Unified Desktop / Mobile Companion Feed (review diffs, answer handoffs, approve, one-tap E-Stop)
  app.get('/api/companion/feed', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const [approvals, handoffs, diffs, activeSessions, desktops] = await Promise.all([
      pool.query(
        `SELECT id, action_type, summary, created_at FROM approval_requests WHERE company_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 15`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT id, title, reason_type, portable_url, created_at FROM handoff_requests WHERE company_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 15`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT id, title, current_version, updated_at FROM artifacts WHERE company_id = $1 AND artifact_type = 'code_diff' ORDER BY updated_at DESC LIMIT 10`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT s.id, s.workspace_key, s.status, e.name AS employee_name FROM runtime_sessions s JOIN employees e ON e.id = s.employee_id WHERE s.company_id = $1 AND s.status IN ('running', 'queued') LIMIT 15`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT id, provider, desktop_type, vnc_url, control_owner, status FROM virtual_desktop_sessions WHERE company_id = $1 AND status IN ('running', 'human_taken_over') LIMIT 10`,
        [actor.companyId]
      )
    ]);

    return {
      deepLinkPrefix: 'agenment://',
      pendingApprovals: approvals.rows.map((a) => ({ ...a, deepLink: `agenment://approvals/${a.id}` })),
      pendingHandoffs: handoffs.rows.map((h) => ({ ...h, deepLink: `agenment://handoffs/${h.id}` })),
      recentCodeDiffs: diffs.rows.map((d) => ({ ...d, deepLink: `agenment://artifacts/${d.id}` })),
      activeSessions: activeSessions.rows,
      activeDesktops: desktops.rows
    };
  });
}
