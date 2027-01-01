import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveFloorSpaceRole, resolveMeetingFloor } from '@agenment/shared';
import { pool, withTx } from '../db/pool.js';
import { resolveContext } from '../lib/auth.js';
import { sha256Hex } from '../lib/crypto.js';
import { appendLedgerEvent } from '../lib/events.js';
import {
  assertProjectInCompany,
  assertUuidParam,
  assertWorkOrderInCompany
} from '../lib/tenant.js';
import { invokeModelGateway } from './model-gateway.js';

export async function registerMeetingRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/building/meetings', async (req) => {
    const actor = await resolveContext(req);
    const res = await pool.query(
      `SELECT m.*, h.name AS host_name, h.code AS host_code, h.title AS host_title
       FROM employee_meetings m
       LEFT JOIN employees h ON h.id = m.host_employee_id
       WHERE m.company_id = $1
       ORDER BY CASE m.status WHEN 'active' THEN 0 ELSE 1 END, m.started_at DESC
       LIMIT 25`,
      [actor.companyId]
    );
    return { meetings: res.rows };
  });

  app.post('/api/building/meetings', async (req, reply) => {
    const actor = await resolveContext(req);
    const body = z.object({
      topic: z.string().min(2).max(160),
      floorNo: z.number().int().min(1).max(12).optional(),
      hostEmployeeId: z.string().uuid().optional(),
      workOrderId: z.string().uuid().optional(),
      projectId: z.string().uuid().optional(),
      participantIds: z.array(z.string().uuid()).min(2).max(10)
    }).parse(req.body);

    const companyDeptsRes = await pool.query(
      `SELECT id, code, name, floor_no FROM departments WHERE company_id = $1 ORDER BY floor_no ASC`,
      [actor.companyId]
    );
    const companyFloors = companyDeptsRes.rows.map((d) => ({
      floorNo: Number(d.floor_no),
      departmentCode: String(d.code),
      departmentName: String(d.name),
      spaceRole: resolveFloorSpaceRole(String(d.code), String(d.name))
    }));
    if (companyFloors.length === 0) {
      return reply.code(400).send({ error: 'no_departments', message: '当前公司尚未配置任何楼层部门' });
    }

    let resolvedFloorNo: number;
    if (body.floorNo != null) {
      const exists = companyFloors.some((f) => f.floorNo === body.floorNo);
      if (!exists) {
        const available = companyFloors.map((f) => `${f.floorNo}F`).join('、');
        return reply.code(400).send({
          error: 'invalid_meeting_floor',
          message: `当前公司不存在 ${body.floorNo}F，可用楼层为：${available}`
        });
      }
      resolvedFloorNo = body.floorNo;
    } else {
      const picked = resolveMeetingFloor(companyFloors, body.workOrderId ? 'workorder' : 'executive');
      resolvedFloorNo = picked?.floorNo ?? companyFloors[companyFloors.length - 1].floorNo;
    }

    let linkedWorkOrderId: string | null = null;
    let linkedProjectId: string | null = null;
    if (body.workOrderId) {
      const wo = await assertWorkOrderInCompany(actor.companyId, body.workOrderId);
      linkedWorkOrderId = wo.id;
      if (wo.project_id) linkedProjectId = wo.project_id;
    }
    if (body.projectId) {
      const prj = await assertProjectInCompany(actor.companyId, body.projectId);
      linkedProjectId = prj.id;
    }

    const uniqueIds = Array.from(new Set(body.participantIds));
    const empsRes = await pool.query(
      `SELECT id, code, name, title, is_human, department_id, model_profile, fallback_models
       FROM employees
       WHERE company_id = $1 AND id = ANY($2::uuid[]) AND active = TRUE`,
      [actor.companyId, uniqueIds]
    );
    if ((empsRes.rowCount ?? 0) < 2) {
      return reply.code(400).send({ error: 'participants_required', message: '组织会议至少需要 2 名当前公司在编员工' });
    }
    const participants = empsRes.rows;
    const host = participants.find((p) => p.id === body.hostEmployeeId) || participants[0];

    const transcript: Array<{ speakerId: string; speakerCode: string; speakerName: string; speakerTitle: string; message: string; at: string }> = [];
    let minutesSummary = '';

    // Only invoke AI gateway using an AI participant (never a human director!)
    const aiSpeaker = participants.find((p) => !p.is_human && p.model_profile !== 'human/director') || null;
    try {
      const deptCountRes = await pool.query(
        `SELECT d.floor_no, d.name,
                count(*) FILTER (WHERE NOT e.is_human)::int AS ai_count,
                count(*) FILTER (WHERE e.is_human)::int AS human_count
         FROM departments d
         LEFT JOIN employees e ON e.department_id = d.id AND e.active = TRUE AND e.code NOT LIKE 'EMP-CLONE-%'
         WHERE d.company_id = $1
         GROUP BY d.id, d.floor_no, d.name
         ORDER BY d.floor_no DESC`,
        [actor.companyId]
      );
      const rosterSummary = deptCountRes.rows
        .map((r) => `${r.floor_no}F ${r.name}: ${r.ai_count} AI${r.human_count > 0 ? ` + ${r.human_count} 人类` : ''}`)
        .join('、');

      let woContext = '';
      if (!linkedWorkOrderId) {
        const codeMatch = body.topic.match(/WO-\d{4}-\d{3,}/);
        if (codeMatch) {
          const byCode = await pool.query(
            `SELECT id, project_id FROM work_orders WHERE company_id = $1 AND code = $2 LIMIT 1`,
            [actor.companyId, codeMatch[0]]
          );
          if (byCode.rows[0]?.id) {
            linkedWorkOrderId = byCode.rows[0].id;
            if (!linkedProjectId && byCode.rows[0].project_id) linkedProjectId = byCode.rows[0].project_id;
          }
        }
      }
      if (linkedWorkOrderId) {
        const woRes = await pool.query(
          `SELECT code, title, deliverable_spec, acceptance_criteria FROM work_orders WHERE id = $1 AND company_id = $2`,
          [linkedWorkOrderId, actor.companyId]
        );
        const w = woRes.rows[0];
        if (w) {
          woContext = `关联工单：${w.code}「${w.title}」\n交付要求：${w.deliverable_spec}\n锁定验收标准：${JSON.stringify(w.acceptance_criteria)}`;
        }
      }

      if (aiSpeaker) {
        const prompt = [
          `你是真实虚拟公司会议助手，正在记录一场会议，议题：「${body.topic}」，地点：${resolvedFloorNo}F 会议区。`,
          `公司真实编制（严禁编造人数）：${rosterSummary}。`,
          `公司标准四道质量闸门（严禁改名编造）：1.单元测试 → 2.Lint → 3.类型检查 → 4.Diff审查。`,
          woContext,
          `参会成员：${participants.map((p) => `${p.name}（${p.title}，${p.code}）`).join('、')}。`,
          '请紧扣关联工单与真实编制返回 JSON，包含字段：',
          '1. turns: 数组，每个元素含 speakerName、message（每人 1 句务实专业意见，共 3 到 5 条，严禁臆造未提及的业务指标）',
          '2. minutesSummary: 100 字以内的会议纪要与明确行动项。',
          '仅输出纯 JSON，不要代码块标记。'
        ].filter(Boolean).join('\n');

        const gw = await invokeModelGateway({
          companyId: actor.companyId,
          employeeId: aiSpeaker.id,
          departmentId: aiSpeaker.department_id,
          workOrderId: linkedWorkOrderId,
          prompt,
          modelProfile: aiSpeaker.model_profile,
          fallbackModels: Array.isArray(aiSpeaker.fallback_models) && aiSpeaker.fallback_models.length > 0
            ? aiSpeaker.fallback_models
            : ['group/moa', 'group/subagent']
        });

        const cleaned = gw.outputText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
        const parsed = JSON.parse(cleaned) as {
          turns?: Array<{ speakerName: string; message: string }>;
          minutesSummary?: string;
        };
        if (Array.isArray(parsed.turns) && parsed.turns.length > 0) {
          for (const t of parsed.turns) {
            const matched = participants.find((p) => t.speakerName?.includes(p.name)) || participants[transcript.length % participants.length];
            transcript.push({
              speakerId: matched.id,
              speakerCode: matched.code,
              speakerName: matched.name,
              speakerTitle: matched.title,
              message: String(t.message || '').trim(),
              at: new Date().toISOString()
            });
          }
          minutesSummary = parsed.minutesSummary || `会议「${body.topic}」已达成共识并进入执行跟踪。`;
        }
      }
    } catch {
      // Deterministic fallback if JSON parsing or offline mode returns plain text
    }

    if (transcript.length === 0) {
      for (const p of participants.slice(0, 4)) {
        transcript.push({
          speakerId: p.id,
          speakerCode: p.code,
          speakerName: p.name,
          speakerTitle: p.title,
          message: `围绕「${body.topic}」，${p.title}已完成当前状态同步并提出下一步验收口径建议。`,
          at: new Date().toISOString()
        });
      }
      minutesSummary = `由 ${host.name} 主持的「${body.topic}」会议已召开，共 ${participants.length} 人参会并明确了分工与检查节点。`;
    }

    const created = await pool.query(
      `INSERT INTO employee_meetings (company_id, topic, floor_no, host_employee_id, work_order_id, project_id, participant_ids, status, transcript_json, minutes_summary)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'active',$8::jsonb,$9)
       RETURNING *`,
      [
        actor.companyId,
        body.topic,
        resolvedFloorNo,
        host.id,
        linkedWorkOrderId,
        linkedProjectId,
        JSON.stringify(participants.map((p) => p.id)),
        JSON.stringify(transcript),
        minutesSummary
      ]
    );
    const meeting = created.rows[0];

    for (const p of participants) {
      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'meeting.joined',
        actorId: p.id,
        entityType: 'employee_meeting',
        entityId: meeting.id,
        payload: { topic: body.topic, floorNo: resolvedFloorNo, role: p.id === host.id ? 'host' : 'participant' }
      });
    }

    return reply.code(201).send({ meeting, participants });
  });

  // Idempotent end-meeting: locks row, prevents duplicate minutes deliverables, preserves work_order_id & project_id!
  app.post('/api/building/meetings/:id/end', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '会议 ID');

    const outcome = await withTx(async (client) => {
      const existing = await client.query(
        `SELECT * FROM employee_meetings WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, actor.companyId]
      );
      if (!existing.rowCount) return null;
      const m = existing.rows[0];

      // Idempotent guard: already ended meeting never generates a duplicate deliverable!
      if (m.status !== 'active') {
        return { meeting: m, deliverableId: m.deliverable_id, idempotentReplay: true };
      }

      const uri = `deliverables://${actor.companyId}/meetings/${id}.md`;
      const fullMinutes = [
        `# 会议纪要 · ${m.topic}`,
        '',
        `- 会议地点：${m.floor_no}F 会议区`,
        `- 纪要结论：${m.minutes_summary}`,
        '',
        '## 会议讨论记录',
        ...((Array.isArray(m.transcript_json) ? m.transcript_json : []) as Array<{ speakerName?: string; speakerTitle?: string; message?: string }>)
          .map((t) => `- ${t.speakerName || '参会人'}（${t.speakerTitle || ''}）：${t.message || ''}`)
      ].join('\n');

      const deliv = await client.query(
        `INSERT INTO deliverables (company_id, work_order_id, project_id, producer_id, title, artifact_type, version, storage_uri, content_preview, checksum_sha256, reviewed)
         VALUES ($1,$2,$3,$4,$5,'report',1,$6,$7,$8,TRUE) RETURNING id`,
        [
          actor.companyId,
          m.work_order_id ?? null,
          m.project_id ?? null,
          m.host_employee_id || actor.employeeId || null,
          `会议纪要 · ${m.topic}`,
          uri,
          fullMinutes,
          sha256Hex(`${uri}:${fullMinutes}`)
        ]
      );

      const updated = await client.query(
        `UPDATE employee_meetings
         SET status = 'ended', ended_at = NOW(), deliverable_id = $2
         WHERE id = $1 AND company_id = $3 RETURNING *`,
        [id, deliv.rows[0].id, actor.companyId]
      );

      const pIds: string[] = Array.isArray(m.participant_ids) ? m.participant_ids : [];
      for (const pid of pIds) {
        await appendLedgerEvent({
          companyId: actor.companyId,
          eventType: 'meeting.ended',
          actorId: pid,
          entityType: 'employee_meeting',
          entityId: id,
          payload: { topic: m.topic, deliverableId: deliv.rows[0].id, projectId: m.project_id ?? null }
        }, client);
      }

      return { meeting: updated.rows[0], deliverableId: deliv.rows[0].id, idempotentReplay: false };
    });

    if (!outcome) return reply.code(404).send({ error: 'meeting_not_found' });
    return outcome;
  });

  app.get('/api/building/interactions', async (req) => {
    const actor = await resolveContext(req);
    const res = await pool.query(
      `SELECT i.*,
              fe.name AS from_name, fe.code AS from_code, fe.title AS from_title,
              te.name AS to_name, te.code AS to_code, te.title AS to_title
       FROM employee_interactions i
       JOIN employees fe ON fe.id = i.from_employee_id
       JOIN employees te ON te.id = i.to_employee_id
       WHERE i.company_id = $1
       ORDER BY CASE i.status WHEN 'active' THEN 0 ELSE 1 END, i.created_at DESC
       LIMIT 30`,
      [actor.companyId]
    );
    return { interactions: res.rows };
  });

  app.post('/api/building/interactions', async (req, reply) => {
    const actor = await resolveContext(req);
    const body = z.object({
      fromEmployeeId: z.string().uuid(),
      toEmployeeId: z.string().uuid(),
      interactionType: z.enum(['peer_chat', 'review_sync', 'handoff']).optional().default('peer_chat'),
      topic: z.string().optional().default('协作同步'),
      message: z.string().min(2).max(500)
    }).parse(req.body);

    if (body.fromEmployeeId === body.toEmployeeId) {
      return reply.code(400).send({ error: 'same_employee', message: '请选择另一位同事进行走动交流' });
    }

    const staffRes = await pool.query(
      `SELECT id, code, name, title, is_human, department_id, model_profile, fallback_models
       FROM employees WHERE company_id = $1 AND id IN ($2, $3) AND active = TRUE`,
      [actor.companyId, body.fromEmployeeId, body.toEmployeeId]
    );
    const fromEmp = staffRes.rows.find((e) => e.id === body.fromEmployeeId);
    const toEmp = staffRes.rows.find((e) => e.id === body.toEmployeeId);
    if (!fromEmp || !toEmp) return reply.code(404).send({ error: 'employee_not_found' });

    let replyText = `收到，${toEmp.name}（${toEmp.title}）已同步该事项并按公司手册口径配合推进。`;
    try {
      const responder = !toEmp.is_human && toEmp.model_profile !== 'human/director'
        ? toEmp
        : !fromEmp.is_human && fromEmp.model_profile !== 'human/director'
          ? fromEmp
          : null;
      if (responder) {
        const gw = await invokeModelGateway({
          companyId: actor.companyId,
          employeeId: responder.id,
          departmentId: responder.department_id,
          prompt: `你是虚拟公司员工 ${toEmp.name}（${toEmp.title}）。同事 ${fromEmp.name}（${fromEmp.title}）走到你工位前交流「${body.topic}」，说：「${body.message}」。请用 1-2 句务实干练的中文直接答复。`,
          modelProfile: responder.model_profile,
          fallbackModels: Array.isArray(responder.fallback_models) && responder.fallback_models.length > 0
            ? responder.fallback_models
            : ['group/moa']
        });
        if (gw.outputText?.trim()) replyText = gw.outputText.trim().slice(0, 320);
      }
    } catch {
      // keep concise fallback
    }

    const created = await pool.query(
      `INSERT INTO employee_interactions (company_id, from_employee_id, to_employee_id, interaction_type, topic, message, reply, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'active') RETURNING *`,
      [actor.companyId, fromEmp.id, toEmp.id, body.interactionType, body.topic, body.message, replyText]
    );

    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'employee.moved_to_collaborate',
      actorId: fromEmp.id,
      entityType: 'employee_interaction',
      entityId: created.rows[0].id,
      payload: { fromCode: fromEmp.code, toCode: toEmp.code, topic: body.topic }
    });
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'employee.peer_replied',
      actorId: toEmp.id,
      entityType: 'employee_interaction',
      entityId: created.rows[0].id,
      payload: { fromCode: fromEmp.code, toCode: toEmp.code, replyPreview: replyText.slice(0, 80) }
    });

    return reply.code(201).send({ interaction: created.rows[0] });
  });

  app.post('/api/building/interactions/:id/complete', async (req, reply) => {
    const actor = await resolveContext(req);
    const id = assertUuidParam((req.params as { id: string }).id, '交流记录 ID');
    const res = await pool.query(
      `UPDATE employee_interactions SET status = 'completed', completed_at = NOW()
       WHERE id = $1 AND company_id = $2 RETURNING *`,
      [id, actor.companyId]
    );
    if (!res.rowCount) return reply.code(404).send({ error: 'interaction_not_found' });
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'employee.returned_to_desk',
      actorId: res.rows[0].from_employee_id,
      entityType: 'employee_interaction',
      entityId: id,
      payload: { topic: res.rows[0].topic }
    });
    return { interaction: res.rows[0] };
  });
}
