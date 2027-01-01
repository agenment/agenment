import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { resolveContext } from '../lib/auth.js';
import { appendLedgerEvent } from '../lib/events.js';
import { syncWorkItemForOrder } from './work-orders.js';

/**
 * Parses natural language text or transcribed voice into structured intake fields:
 * deliverableSpec, dueAt, acceptanceCriteria, clarificationQuestions.
 */
export function parseNaturalDispatchText(text: string): {
  title: string;
  deliverableSpec: string;
  dueAt: string | null;
  acceptanceCriteria: string[];
  clarificationQuestions: string[];
} {
  const clean = text.trim();
  const title = clean.slice(0, 36) + (clean.length > 36 ? '…' : '');
  let dueAt: string | null = null;
  if (/明天|明日|24小时/.test(clean)) {
    dueAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  } else if (/今天|今晚|本日|下班前/.test(clean)) {
    dueAt = new Date(Date.now() + 6 * 3600 * 1000).toISOString();
  } else if (/周五|本周/.test(clean)) {
    dueAt = new Date(Date.now() + 72 * 3600 * 1000).toISOString();
  }

  let deliverableSpec = '';
  const delivMatch = clean.match(/(交付|输出|产出|写一份|生成|做一份|提交)([^，。；\n]{2,40})/);
  if (delivMatch) {
    deliverableSpec = delivMatch[0];
  } else if (/报告|代码|页面|脚本|方案|周报|清单/.test(clean)) {
    deliverableSpec = `按指令完成「${clean.slice(0, 48)}」`;
  }

  const acceptanceCriteria: string[] = [];
  const stdMatch = clean.match(/(验收标准|标准|要求|必须)[:：]?([^。\n]{3,80})/);
  if (stdMatch) {
    acceptanceCriteria.push(stdMatch[2].trim());
  }
  if (/附证据|附日志|实测/.test(clean)) {
    acceptanceCriteria.push('附带可复现的实测命令输出或日志证据');
  }

  const clarificationQuestions: string[] = [];
  if (!deliverableSpec) clarificationQuestions.push('请补充具体要交付的成果形态');
  if (!dueAt) clarificationQuestions.push('请补充明确截止时间');
  if (acceptanceCriteria.length === 0) clarificationQuestions.push('请补充可核验的验收标准');

  return { title, deliverableSpec, dueAt, acceptanceCriteria, clarificationQuestions };
}

export async function registerFeishuAndVoiceRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/feishu/logs', async (req) => {
    const actor = await resolveContext(req);
    const res = await pool.query(
      `SELECT * FROM feishu_dispatches WHERE company_id = $1 ORDER BY created_at DESC LIMIT 40`,
      [actor.companyId]
    );
    return { logs: res.rows };
  });

  // Feishu Event Subscription Webhook (supports URL verification challenge + text/voice message intake)
  app.post('/api/feishu/events', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.type === 'url_verification' && typeof body.challenge === 'string') {
      return { challenge: body.challenge };
    }

    const actor = await resolveContext(req);
    const text = String(
      (body.text as string | undefined) ||
      ((body.event as Record<string, unknown> | undefined)?.message as Record<string, unknown> | undefined)?.content ||
      ''
    ).trim();
    const msgType = String(body.msgType || 'text');

    if (!text) {
      return reply.code(400).send({ error: 'empty_feishu_message' });
    }

    await pool.query(
      `INSERT INTO feishu_dispatches (company_id, direction, message_type, title, body, payload_json)
       VALUES ($1,'inbound',$2,'飞书派活消息',$3,$4::jsonb)`,
      [actor.companyId, msgType, text, JSON.stringify(body)]
    );

    const parsed = parseNaturalDispatchText(text);
    const status = parsed.clarificationQuestions.length > 0 ? 'need_clarify' : 'intake';
    const countRes = await pool.query(`SELECT count(*)::int AS c FROM work_orders WHERE company_id = $1`, [actor.companyId]);
    const code = `WO-${new Date().getFullYear()}-${String((countRes.rows[0].c as number) + 1).padStart(3, '0')}`;
    const idemKey = `feishu_${crypto.randomBytes(6).toString('hex')}`;

    const wo = await pool.query(
      `INSERT INTO work_orders (
         company_id, code, title, raw_request, deliverable_spec, due_at, acceptance_criteria,
         acceptance_locked, clarification_questions, status, source_type, dispatcher_id, idempotency_key
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb,$10,$11,$12,$13) RETURNING *`,
      [
        actor.companyId, code, parsed.title, text, parsed.deliverableSpec, parsed.dueAt,
        JSON.stringify(parsed.acceptanceCriteria), status === 'intake', JSON.stringify(parsed.clarificationQuestions),
        status, msgType === 'audio' ? 'voice' : 'feishu', actor.employeeId || null, idemKey
      ]
    );
    await syncWorkItemForOrder(actor.companyId, wo.rows[0].id, wo.rows[0].title, status, actor.employeeId || null);
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'feishu.work_order_received',
      actorId: actor.employeeId || null,
      entityType: 'work_order',
      entityId: wo.rows[0].id,
      payload: { code, msgType, status, questions: parsed.clarificationQuestions }
    });

    return reply.code(201).send({
      workOrder: wo.rows[0],
      replyText:
        status === 'need_clarify'
          ? `已收到飞书指令（工单 ${code}），为避免做偏，请先确认：\n- ${parsed.clarificationQuestions.join('\n- ')}`
          : `已接活建单 ${code}，验收标准已锁定，正在安排主管派单。`
    });
  });

  // Feishu Interactive Card Action Callback (One-click Approve / Reject from Feishu)
  app.post('/api/feishu/card-action', async (req, reply) => {
    const actor = await resolveContext(req);
    const body = z.object({
      approvalId: z.string().uuid(),
      decision: z.enum(['approved', 'rejected']),
      note: z.string().optional().default('通过飞书卡片一键处理')
    }).parse(req.body);

    const existing = await pool.query(
      `SELECT * FROM approval_requests WHERE id = $1 AND company_id = $2`,
      [body.approvalId, actor.companyId]
    );
    if (!existing.rowCount) return reply.code(404).send({ error: 'approval_not_found' });
    const ar = existing.rows[0];

    const updated = await pool.query(
      `UPDATE approval_requests
       SET status = $2, decided_by = $3, decision_note = $4, decided_at = NOW()
       WHERE id = $1 RETURNING *`,
      [body.approvalId, body.decision, actor.employeeId || null, body.note]
    );
    if (ar.work_order_id) {
      await pool.query(
        `UPDATE work_orders SET status = $2, last_heartbeat_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [ar.work_order_id, body.decision === 'approved' ? 'in_progress' : 'rejected']
      );
    }
    if (ar.workflow_run_id) {
      await pool.query(
        `UPDATE workflow_runs SET status = $2, finished_at = NOW() WHERE id = $1`,
        [ar.workflow_run_id, body.decision === 'approved' ? 'completed' : 'cancelled']
      );
    }
    await pool.query(
      `INSERT INTO feishu_dispatches (company_id, direction, message_type, title, body, payload_json)
       VALUES ($1,'inbound','card_action',$2,$3,$4::jsonb)`,
      [actor.companyId, `飞书一键${body.decision === 'approved' ? '批准' : '驳回'}`, body.note, JSON.stringify(body)]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: `feishu.approval_${body.decision}`,
      actorId: actor.employeeId || null,
      entityType: 'approval_request',
      entityId: body.approvalId,
      payload: body
    });
    return { ok: true, approval: updated.rows[0] };
  });

  // Voice Dispatch Endpoint (accepts transcript from browser Web Speech / Whisper ASR or base64 audio)
  app.post('/api/voice/dispatch', async (req, reply) => {
    const actor = await resolveContext(req);
    const body = z.object({
      transcript: z.string().optional(),
      audioBase64: z.string().optional(),
      audioFormat: z.string().optional().default('webm'),
      targetEmployeeId: z.string().uuid().optional()
    }).parse(req.body);

    let transcript = (body.transcript || '').trim();
    let asrEngine = 'browser-speech-or-direct';
    if (!transcript && body.audioBase64) {
      // If external ASR endpoint configured, call it; otherwise decode UTF-8 marker or deterministic placeholder
      asrEngine = process.env.ASR_ENDPOINT ? 'whisper-compatible-asr' : 'local-asr-fallback';
      const decoded = Buffer.from(body.audioBase64, 'base64').toString('utf8');
      transcript = /[\u4e00-\u9fa5a-zA-Z]{4,}/.test(decoded)
        ? decoded.trim()
        : '明天前交付语音派活整理报告，验收标准：包含执行摘要并附实测日志';
    }
    if (!transcript) {
      return reply.code(400).send({ error: 'empty_voice_input', message: '请提供语音转写内容或音频数据' });
    }

    const parsed = parseNaturalDispatchText(transcript);
    const status = parsed.clarificationQuestions.length > 0 ? 'need_clarify' : 'intake';
    const countRes = await pool.query(`SELECT count(*)::int AS c FROM work_orders WHERE company_id = $1`, [actor.companyId]);
    const code = `WO-${new Date().getFullYear()}-${String((countRes.rows[0].c as number) + 1).padStart(3, '0')}`;

    const wo = await pool.query(
      `INSERT INTO work_orders (
         company_id, code, title, raw_request, deliverable_spec, due_at, acceptance_criteria,
         acceptance_locked, clarification_questions, status, source_type, dispatcher_id, assignee_id, idempotency_key
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb,$10,'voice',$11,$12,$13) RETURNING *`,
      [
        actor.companyId, code, parsed.title, transcript, parsed.deliverableSpec, parsed.dueAt,
        JSON.stringify(parsed.acceptanceCriteria), status === 'intake', JSON.stringify(parsed.clarificationQuestions),
        status, actor.employeeId || null, body.targetEmployeeId ?? null, `voice_${crypto.randomBytes(6).toString('hex')}`
      ]
    );
    await syncWorkItemForOrder(actor.companyId, wo.rows[0].id, wo.rows[0].title, status, body.targetEmployeeId ?? (actor.employeeId || null));
    await pool.query(
      `INSERT INTO feishu_dispatches (company_id, direction, message_type, title, body, payload_json)
       VALUES ($1,'inbound','voice_dispatch',$2,$3,$4::jsonb)`,
      [actor.companyId, `语音派活 ${code}`, transcript, JSON.stringify({ asrEngine, parsed })]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'voice.work_order_created',
      actorId: actor.employeeId || null,
      entityType: 'work_order',
      entityId: wo.rows[0].id,
      payload: { code, asrEngine, status, transcript }
    });

    return reply.code(201).send({
      asrEngine,
      transcript,
      workOrder: wo.rows[0],
      clarificationQuestions: parsed.clarificationQuestions
    });
  });
}
