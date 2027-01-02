import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import {
  appendServiceLedgerEvent,
  assertUuid,
  createServiceInboxItem,
  resolveServiceActor
} from '@agenment/service-kit';
import {
  buildGroundedTurnContent,
  computeRepetitionScore,
  nextDiscussionStage,
  runReadOnlyEvidenceTools,
  type DiscussionStage
} from './discussion-engine.js';

export interface CollabChannelDeps {
  pool: pg.Pool;
}

export async function registerCollabChannelRoutes(app: FastifyInstance, deps: CollabChannelDeps): Promise<void> {
  const { pool } = deps;

  // 1. Channels list & create (auto-provisions #general company channel if empty)
  app.get('/api/channels', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    let res = await pool.query(
      `SELECT c.*,
              (SELECT count(*)::int FROM channel_messages m WHERE m.channel_id = c.id) AS message_count,
              (SELECT max(m.created_at) FROM channel_messages m WHERE m.channel_id = c.id) AS last_message_at
       FROM channels c
       WHERE c.company_id = $1
       ORDER BY CASE c.channel_type WHEN 'company' THEN 0 WHEN 'project' THEN 1 WHEN 'department' THEN 2 ELSE 3 END, c.created_at ASC`,
      [actor.companyId]
    );
    if (!res.rowCount) {
      await pool.query(
        `INSERT INTO channels (company_id, channel_type, slug, name, description, created_by)
         VALUES ($1, 'company', 'general', '全员协作大厅', '公司级公告、跨部门讨论与行动项汇聚频道', $2)
         ON CONFLICT (company_id, slug) DO NOTHING`,
        [actor.companyId, actor.employeeId]
      );
      res = await pool.query(
        `SELECT c.*, 0::int AS message_count, NULL::timestamptz AS last_message_at
         FROM channels c WHERE c.company_id = $1 ORDER BY c.created_at ASC`,
        [actor.companyId]
      );
    }
    return { channels: res.rows };
  });

  app.post('/api/channels', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      channelType: z.enum(['company', 'department', 'project', 'dm', 'work_order']).default('project'),
      slug: z.string().min(2).max(64).regex(/^[a-z0-9-]+$/),
      name: z.string().min(2).max(100),
      description: z.string().max(400).optional().default(''),
      departmentId: z.string().uuid().nullable().optional(),
      projectId: z.string().uuid().nullable().optional(),
      workOrderId: z.string().uuid().nullable().optional()
    }).parse(req.body);

    if (body.departmentId) {
      const dCheck = await pool.query(`SELECT id FROM departments WHERE id = $1 AND company_id = $2`, [body.departmentId, actor.companyId]);
      if (!dCheck.rowCount) return reply.code(404).send({ error: 'department_not_found' });
    }
    if (body.projectId) {
      const pCheck = await pool.query(`SELECT id FROM projects WHERE id = $1 AND company_id = $2`, [body.projectId, actor.companyId]);
      if (!pCheck.rowCount) return reply.code(404).send({ error: 'project_not_found' });
    }
    if (body.workOrderId) {
      const wCheck = await pool.query(`SELECT id FROM work_orders WHERE id = $1 AND company_id = $2`, [body.workOrderId, actor.companyId]);
      if (!wCheck.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    }

    const created = await pool.query(
      `INSERT INTO channels (company_id, channel_type, slug, name, description, department_id, project_id, work_order_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (company_id, slug) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description
       RETURNING *`,
      [actor.companyId, body.channelType, body.slug, body.name.trim(), body.description.trim(), body.departmentId ?? null, body.projectId ?? null, body.workOrderId ?? null, actor.employeeId]
    );
    return reply.code(201).send({ channel: created.rows[0] });
  });

  // 2. Channel messages, threads & semantic reactions
  app.get('/api/channels/:id/messages', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '频道 ID');
    const cCheck = await pool.query(`SELECT id FROM channels WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!cCheck.rowCount) return reply.code(404).send({ error: 'channel_not_found' });

    const threadRootId = (req.query as { threadRootId?: string })?.threadRootId;
    const params: unknown[] = [actor.companyId, id];
    let threadSql = '';
    if (threadRootId) {
      assertUuid(threadRootId, '话题根消息 ID');
      params.push(threadRootId);
      threadSql = ` AND (m.id = $3 OR m.thread_root_id = $3)`;
    }

    const res = await pool.query(
      `SELECT m.*,
              COALESCE((
                SELECT json_agg(json_build_object('signal', r.signal, 'employeeId', r.employee_id, 'note', r.note, 'createdAt', r.created_at))
                FROM message_reactions r WHERE r.message_id = m.id
              ), '[]'::json) AS reactions
       FROM channel_messages m
       WHERE m.company_id = $1 AND m.channel_id = $2 ${threadSql}
       ORDER BY m.created_at ASC
       LIMIT 150`,
      params
    );
    return { messages: res.rows };
  });

  app.post('/api/channels/:id/messages', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '频道 ID');
    const body = z.object({
      content: z.string().min(1).max(4000),
      threadRootId: z.string().uuid().nullable().optional(),
      workOrderId: z.string().uuid().nullable().optional(),
      messageType: z.enum(['text', 'system', 'intervention', 'decision', 'action_extract']).optional().default('text'),
      mentionEmployeeIds: z.array(z.string().uuid()).optional().default([])
    }).parse(req.body);

    const cCheck = await pool.query(`SELECT id, name FROM channels WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!cCheck.rowCount) return reply.code(404).send({ error: 'channel_not_found' });
    if (body.threadRootId) {
      const trCheck = await pool.query(`SELECT id FROM channel_messages WHERE id = $1 AND channel_id = $2 AND company_id = $3`, [body.threadRootId, id, actor.companyId]);
      if (!trCheck.rowCount) return reply.code(404).send({ error: 'thread_root_not_found' });
    }
    if (body.workOrderId) {
      const woCheck = await pool.query(`SELECT id FROM work_orders WHERE id = $1 AND company_id = $2`, [body.workOrderId, actor.companyId]);
      if (!woCheck.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    }

    const created = await pool.query(
      `INSERT INTO channel_messages (company_id, channel_id, thread_root_id, work_order_id, sender_employee_id, sender_name, sender_role, message_type, content)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING *`,
      [actor.companyId, id, body.threadRootId ?? null, body.workOrderId ?? null, actor.employeeId, actor.employeeName, actor.roleType, body.messageType, body.content.trim()]
    );

    if (body.mentionEmployeeIds.length > 0) {
      const validMentions = await pool.query(
        `SELECT id FROM employees WHERE company_id = $1 AND active = TRUE AND id = ANY($2::uuid[])`,
        [actor.companyId, body.mentionEmployeeIds]
      );
      for (const row of validMentions.rows) {
        await createServiceInboxItem(pool, {
          companyId: actor.companyId,
          recipientEmployeeId: String(row.id),
          category: 'mention',
          entityType: 'channel',
          entityId: id,
          title: `频道 #${cCheck.rows[0].name} 提及了你`,
          summary: `${actor.employeeName}：${body.content.trim().slice(0, 140)}`,
          priority: 'normal'
        });
      }
    }

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'collab.thread_posted',
      actorId: actor.employeeId,
      entityType: 'channel',
      entityId: id,
      payload: { messageId: created.rows[0].id, threadRootId: body.threadRootId ?? null }
    });
    return reply.code(201).send({ message: created.rows[0] });
  });

  app.post('/api/channels/messages/:id/react', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '消息 ID');
    const body = z.object({
      signal: z.enum(['agree', 'veto', 'pause', 'redirect', 'ack']),
      note: z.string().max(300).optional().default('')
    }).parse(req.body);

    const mCheck = await pool.query(`SELECT id, channel_id FROM channel_messages WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!mCheck.rowCount) return reply.code(404).send({ error: 'message_not_found' });

    const r = await pool.query(
      `INSERT INTO message_reactions (company_id, message_id, employee_id, signal, note)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (message_id, employee_id, signal) DO UPDATE SET note = EXCLUDED.note
       RETURNING *`,
      [actor.companyId, id, actor.employeeId, body.signal, body.note.trim()]
    );
    return reply.code(201).send({ reaction: r.rows[0] });
  });

  // 3. Work-Order inline comment stream
  app.get('/api/work-orders/:id/comments', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const woId = assertUuid((req.params as { id: string }).id, '工单 ID');
    const woCheck = await pool.query(`SELECT id, code FROM work_orders WHERE id = $1 AND company_id = $2`, [woId, actor.companyId]);
    if (!woCheck.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });

    const res = await pool.query(
      `SELECT m.* FROM channel_messages m
       WHERE m.company_id = $1 AND m.work_order_id = $2
       ORDER BY m.created_at ASC LIMIT 120`,
      [actor.companyId, woId]
    );
    return { comments: res.rows };
  });

  app.post('/api/work-orders/:id/comments', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const woId = assertUuid((req.params as { id: string }).id, '工单 ID');
    const body = z.object({ content: z.string().min(1).max(3000) }).parse(req.body);
    const woCheck = await pool.query(`SELECT id, code, title, assignee_id FROM work_orders WHERE id = $1 AND company_id = $2`, [woId, actor.companyId]);
    if (!woCheck.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    const wo = woCheck.rows[0];

    const slug = `wo-${String(wo.code).toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
    const chRes = await pool.query(
      `INSERT INTO channels (company_id, channel_type, slug, name, description, work_order_id, created_by)
       VALUES ($1, 'work_order', $2, $3, $4, $5, $6)
       ON CONFLICT (company_id, slug) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [actor.companyId, slug, `工单 ${wo.code} 评论流`, String(wo.title), woId, actor.employeeId]
    );
    const msgRes = await pool.query(
      `INSERT INTO channel_messages (company_id, channel_id, work_order_id, sender_employee_id, sender_name, sender_role, message_type, content)
       VALUES ($1,$2,$3,$4,$5,$6,'text',$7)
       RETURNING *`,
      [actor.companyId, chRes.rows[0].id, woId, actor.employeeId, actor.employeeName, actor.roleType, body.content.trim()]
    );
    if (wo.assignee_id && wo.assignee_id !== actor.employeeId) {
      await createServiceInboxItem(pool, {
        companyId: actor.companyId,
        recipientEmployeeId: String(wo.assignee_id),
        category: 'mention',
        entityType: 'work_order',
        entityId: woId,
        title: `工单 ${wo.code} 收到新评论`,
        summary: `${actor.employeeName}：${body.content.trim().slice(0, 140)}`,
        priority: 'normal'
      });
    }
    return reply.code(201).send({ comment: msgRes.rows[0] });
  });

  // 4. Multi-Agent Independent Discussion Sessions (5-step convergence + real read-only tools + guardrails)
  app.get('/api/discussions', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const res = await pool.query(
      `SELECT d.*, h.name AS host_name, h.title AS host_title,
              (SELECT count(*)::int FROM discussion_turns t WHERE t.session_id = d.id) AS turn_count
       FROM discussion_sessions d
       LEFT JOIN employees h ON h.id = d.host_employee_id
       WHERE d.company_id = $1
       ORDER BY CASE d.status WHEN 'active' THEN 0 WHEN 'escalated' THEN 1 ELSE 2 END, d.updated_at DESC
       LIMIT 40`,
      [actor.companyId]
    );
    return { discussions: res.rows };
  });

  app.get('/api/discussions/:id', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '讨论 ID');
    const [sRes, tRes] = await Promise.all([
      pool.query(
        `SELECT d.*, h.name AS host_name, h.title AS host_title
         FROM discussion_sessions d
         LEFT JOIN employees h ON h.id = d.host_employee_id
         WHERE d.id = $1 AND d.company_id = $2 LIMIT 1`,
        [id, actor.companyId]
      ),
      pool.query(
        `SELECT * FROM discussion_turns WHERE session_id = $1 AND company_id = $2 ORDER BY created_at ASC`,
        [id, actor.companyId]
      )
    ]);
    if (!sRes.rowCount) return reply.code(404).send({ error: 'discussion_not_found' });
    return { discussion: sRes.rows[0], turns: tRes.rows };
  });

  app.post('/api/discussions', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      topic: z.string().min(3).max(200),
      triggerSource: z.enum(['ambiguous_requirement', 'cross_dept_review', 'stuck_work_order', 'standup', 'human_topic']).optional().default('human_topic'),
      channelId: z.string().uuid().nullable().optional(),
      workOrderId: z.string().uuid().nullable().optional(),
      projectId: z.string().uuid().nullable().optional(),
      hostEmployeeId: z.string().uuid().optional(),
      participantIds: z.array(z.string().uuid()).min(2).max(8),
      maxRounds: z.number().int().min(1).max(12).optional().default(5),
      budgetCapUsd: z.number().positive().max(20).optional().default(0.5)
    }).parse(req.body);

    const uniqueIds = Array.from(new Set(body.participantIds));
    const empsRes = await pool.query(
      `SELECT id, code, name, title, is_human FROM employees
       WHERE company_id = $1 AND id = ANY($2::uuid[]) AND active = TRUE`,
      [actor.companyId, uniqueIds]
    );
    if ((empsRes.rowCount ?? 0) < 2) {
      return reply.code(400).send({ error: 'participants_required', message: '独立讨论至少需要 2 名当前公司在编员工' });
    }
    const hostId = empsRes.rows.some((e) => e.id === body.hostEmployeeId)
      ? body.hostEmployeeId!
      : String(empsRes.rows[0].id);

    if (body.channelId) {
      const chCheck = await pool.query(`SELECT id FROM channels WHERE id = $1 AND company_id = $2`, [body.channelId, actor.companyId]);
      if (!chCheck.rowCount) return reply.code(404).send({ error: 'channel_not_found' });
    }
    if (body.workOrderId) {
      const wc = await pool.query(`SELECT id FROM work_orders WHERE id = $1 AND company_id = $2`, [body.workOrderId, actor.companyId]);
      if (!wc.rowCount) return reply.code(404).send({ error: 'work_order_not_found' });
    }
    if (body.projectId) {
      const pc = await pool.query(`SELECT id FROM projects WHERE id = $1 AND company_id = $2`, [body.projectId, actor.companyId]);
      if (!pc.rowCount) return reply.code(404).send({ error: 'project_not_found' });
    }

    const created = await pool.query(
      `INSERT INTO discussion_sessions (
         company_id, channel_id, work_order_id, project_id, trigger_source, topic,
         host_employee_id, participant_ids_json, current_stage, max_rounds, budget_cap_usd, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'clarify',$9,$10,'active')
       RETURNING *`,
      [
        actor.companyId,
        body.channelId ?? null,
        body.workOrderId ?? null,
        body.projectId ?? null,
        body.triggerSource,
        body.topic.trim(),
        hostId,
        JSON.stringify(empsRes.rows.map((e) => e.id)),
        body.maxRounds,
        body.budgetCapUsd
      ]
    );

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'collab.discussion_started',
      actorId: actor.employeeId,
      entityType: 'discussion_session',
      entityId: created.rows[0].id,
      payload: { topic: body.topic, triggerSource: body.triggerSource, participantCount: empsRes.rows.length }
    });

    return reply.code(201).send({ discussion: created.rows[0], participants: empsRes.rows });
  });

  // Advance one independent multi-agent round (each agent queries read-only tools independently!)
  app.post('/api/discussions/:id/step', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '讨论 ID');
    const body = z.object({
      simulateCostUsd: z.number().nonnegative().max(10).optional(),
      forceRepeatText: z.string().max(400).optional()
    }).parse(req.body ?? {});

    const sRes = await pool.query(
      `SELECT * FROM discussion_sessions WHERE id = $1 AND company_id = $2 LIMIT 1`,
      [id, actor.companyId]
    );
    if (!sRes.rowCount) return reply.code(404).send({ error: 'discussion_not_found' });
    const session = sRes.rows[0];
    if (session.status !== 'active') {
      return reply.code(400).send({ error: 'discussion_not_active', message: `讨论当前状态为 ${session.status}，无法继续推进轮次` });
    }

    const nextRound = Number(session.round_count) + 1;
    const maxRounds = Number(session.max_rounds);
    const budgetCap = Number(session.budget_cap_usd);
    const currentSpent = Number(session.spent_usd);

    // Guardrail 1 & 2: Round ceiling or Budget cap -> escalate cleanly to human owner with structured choices!
    if (nextRound > maxRounds || currentSpent >= budgetCap) {
      const reason = nextRound > maxRounds ? `已达讨论最大轮次上限（${maxRounds} 轮）` : `已触及讨论预算上限（$${budgetCap.toFixed(2)}）`;
      const choices = [
        { option: 'A', label: '采纳当前共识草案并拆单执行' },
        { option: 'B', label: '补充人工约束后追加 2 轮讨论' },
        { option: 'C', label: '暂缓该议题并关闭讨论' }
      ];
      const esc = await pool.query(
        `UPDATE discussion_sessions
         SET current_stage = 'escalated_human', status = 'escalated',
             consensus_summary = $2, decision_choices_json = $3::jsonb, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [id, `${reason}，已自动整理分歧并提请人类负责人拍板。`, JSON.stringify(choices)]
      );
      if (session.host_employee_id) {
        await createServiceInboxItem(pool, {
          companyId: actor.companyId,
          recipientEmployeeId: String(session.host_employee_id),
          category: 'escalation',
          entityType: 'discussion_session',
          entityId: id,
          title: `讨论护栏触发：${session.topic}`,
          summary: reason,
          priority: 'high'
        });
      }
      return { discussion: esc.rows[0], escalated: true, guardrailReason: reason, choices };
    }

    const participantIds = Array.isArray(session.participant_ids_json) ? (session.participant_ids_json as string[]) : [];
    const empsRes = await pool.query(
      `SELECT e.id, e.code, e.name, e.title, e.is_human, d.code AS dept_code
       FROM employees e
       JOIN departments d ON d.id = e.department_id
       WHERE e.company_id = $1 AND e.id = ANY($2::uuid[]) AND e.active = TRUE`,
      [actor.companyId, participantIds]
    );
    const participants = empsRes.rows;

    // Gather human interventions & previous round text for repetition check
    const prevTurnsRes = await pool.query(
      `SELECT round_no, is_human, content, semantic_signal FROM discussion_turns
       WHERE session_id = $1 AND company_id = $2 ORDER BY created_at ASC`,
      [id, actor.companyId]
    );
    const humanConstraints = prevTurnsRes.rows
      .filter((t) => t.is_human)
      .map((t) => `${t.semantic_signal ? `[${t.semantic_signal}] ` : ''}${t.content}`);
    const lastRoundText = prevTurnsRes.rows
      .filter((t) => Number(t.round_no) === Number(session.round_count) && !t.is_human)
      .map((t) => String(t.content))
      .join(' ');

    const stage = String(session.current_stage) as DiscussionStage;
    const createdTurns: unknown[] = [];
    let roundSpent = 0;
    const roundTexts: string[] = [];

    // Independent per-agent execution: each digital employee runs their own read-only evidence tools!
    for (const emp of participants) {
      if (emp.is_human) continue;
      const toolCalls = await runReadOnlyEvidenceTools(pool, {
        companyId: actor.companyId,
        employeeId: String(emp.id),
        departmentCode: String(emp.dept_code),
        roleTitle: String(emp.title),
        workOrderId: session.work_order_id ? String(session.work_order_id) : null,
        projectId: session.project_id ? String(session.project_id) : null
      });
      const content = body.forceRepeatText
        ? body.forceRepeatText
        : buildGroundedTurnContent({
            stage,
            roundNo: nextRound,
            topic: String(session.topic),
            speakerName: String(emp.name),
            speakerTitle: String(emp.title),
            isHost: String(emp.id) === String(session.host_employee_id),
            toolCalls,
            humanConstraints
          });
      const turnCost = body.simulateCostUsd !== undefined ? body.simulateCostUsd / Math.max(1, participants.length) : 0.0045;
      roundSpent += turnCost;
      roundTexts.push(content);

      const citations = toolCalls.flatMap((c) => c.citations);
      const tIns = await pool.query(
        `INSERT INTO discussion_turns (
           company_id, session_id, round_no, stage, speaker_employee_id, speaker_name, speaker_title,
           is_human, content, tool_calls_json, citations_json, cost_usd
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,FALSE,$8,$9::jsonb,$10::jsonb,$11)
         RETURNING *`,
        [actor.companyId, id, nextRound, stage, emp.id, emp.name, emp.title, content, JSON.stringify(toolCalls), JSON.stringify(citations), turnCost]
      );
      createdTurns.push(tIns.rows[0]);
    }

    const totalSpent = Number((currentSpent + roundSpent).toFixed(6));
    const currentRoundCombined = roundTexts.join(' ');
    const repetitionScore = lastRoundText ? computeRepetitionScore(lastRoundText, currentRoundCombined) : 0;

    // Guardrail 3: Viewpoint repetition loop detection
    if (repetitionScore >= 0.72) {
      const choices = [
        { option: 'A', label: '采用主持人折中方案直接落单' },
        { option: 'B', label: '由人类负责人指定技术/业务拍板方向' }
      ];
      const esc = await pool.query(
        `UPDATE discussion_sessions
         SET round_count = $2, spent_usd = $3, repetition_score = $4,
             current_stage = 'escalated_human', status = 'escalated',
             consensus_summary = $5, decision_choices_json = $6::jsonb, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [
          id,
          nextRound,
          totalSpent,
          repetitionScore,
          `检测到观点高度重复（重复度 ${(repetitionScore * 100).toFixed(1)}%），防空转护栏已中断讨论并提请人类拍板。`,
          JSON.stringify(choices)
        ]
      );
      return { discussion: esc.rows[0], turns: createdTurns, escalated: true, guardrailReason: 'repetition_loop_detected', repetitionScore, choices };
    }

    // Check if budget crossed during this round
    if (totalSpent >= budgetCap) {
      const choices = [
        { option: 'A', label: '基于现有举证直接定稿执行' },
        { option: 'B', label: '提高讨论预算上限后继续' }
      ];
      const esc = await pool.query(
        `UPDATE discussion_sessions
         SET round_count = $2, spent_usd = $3, repetition_score = $4,
             current_stage = 'escalated_human', status = 'escalated',
             consensus_summary = $5, decision_choices_json = $6::jsonb, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [id, nextRound, totalSpent, repetitionScore, `本轮开销触及预算红线（$${totalSpent.toFixed(4)} / $${budgetCap.toFixed(2)}），已挂起等待人工拍板。`, JSON.stringify(choices)]
      );
      return { discussion: esc.rows[0], turns: createdTurns, escalated: true, guardrailReason: 'budget_cap_reached', choices };
    }

    const nextStage = nextDiscussionStage(stage);
    const converged = nextStage === 'finalized';
    const upd = await pool.query(
      `UPDATE discussion_sessions
       SET round_count = $2,
           spent_usd = $3,
           repetition_score = $4,
           current_stage = $5,
           status = $6,
           consensus_summary = CASE WHEN $6 = 'converged' THEN $7 ELSE consensus_summary END,
           updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [
        id,
        nextRound,
        totalSpent,
        repetitionScore,
        nextStage,
        converged ? 'converged' : 'active',
        `历经 ${nextRound} 轮独立举证与质询，「${session.topic}」已收敛达成共识，等待定稿归档与行动项下发。`
      ]
    );

    return { discussion: upd.rows[0], turns: createdTurns, escalated: false, repetitionScore };
  });

  // Human interruption & semantic control mid-discussion
  app.post('/api/discussions/:id/intervene', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '讨论 ID');
    const body = z.object({
      content: z.string().min(1).max(2000),
      signal: z.enum(['agree', 'veto', 'pause', 'redirect', 'ack']).optional().default('redirect')
    }).parse(req.body);

    const sRes = await pool.query(`SELECT * FROM discussion_sessions WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!sRes.rowCount) return reply.code(404).send({ error: 'discussion_not_found' });
    const session = sRes.rows[0];

    const turn = await pool.query(
      `INSERT INTO discussion_turns (
         company_id, session_id, round_no, stage, speaker_employee_id, speaker_name, speaker_title,
         is_human, content, semantic_signal
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE,$8,$9)
       RETURNING *`,
      [actor.companyId, id, Number(session.round_count), String(session.current_stage), actor.employeeId, actor.employeeName, '真人介入', body.content.trim(), body.signal]
    );

    let nextStatus = String(session.status);
    let nextStage = String(session.current_stage);
    if (body.signal === 'pause') {
      nextStatus = 'escalated';
      nextStage = 'escalated_human';
    } else if (body.signal === 'redirect' || body.signal === 'veto') {
      nextStatus = 'active';
      if (nextStage === 'escalated_human' || nextStage === 'finalized') nextStage = 'evidence';
    }

    const updated = await pool.query(
      `UPDATE discussion_sessions SET status = $2, current_stage = $3, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id, nextStatus, nextStage]
    );

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'collab.human_intervened',
      actorId: actor.employeeId,
      entityType: 'discussion_session',
      entityId: id,
      payload: { signal: body.signal, content: body.content.slice(0, 120) }
    });
    return { discussion: updated.rows[0], turn: turn.rows[0] };
  });

  // Finalize discussion -> auto-archive minutes to handbook + emit action items into task_signals
  app.post('/api/discussions/:id/finalize', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '讨论 ID');
    const body = z.object({
      consensusSummary: z.string().min(4).max(2000).optional(),
      actionItems: z.array(z.object({
        title: z.string().min(2).max(160),
        summary: z.string().max(600).optional().default(''),
        requiredTags: z.array(z.string()).optional().default([])
      })).optional().default([]),
      convertToSignals: z.boolean().optional().default(true)
    }).parse(req.body ?? {});

    const sRes = await pool.query(`SELECT * FROM discussion_sessions WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!sRes.rowCount) return reply.code(404).send({ error: 'discussion_not_found' });
    const session = sRes.rows[0];

    const summary = body.consensusSummary || session.consensus_summary || `关于「${session.topic}」的多智能体讨论已定稿。`;
    const items = body.actionItems.length > 0
      ? body.actionItems
      : [{ title: `落实「${session.topic}」共识方案`, summary, requiredTags: ['engineering'] }];

    // Archive minutes into company_handbooks
    const hbRes = await pool.query(
      `INSERT INTO company_handbooks (company_id, category, scope_tag, title, content, source_work_order_id, auto_captured)
       VALUES ($1, '讨论纪要', 'global', $2, $3, $4, TRUE)
       RETURNING id, title`,
      [actor.companyId, `共识纪要 · ${session.topic}`, `${summary}\n行动项：${items.map((a, i) => `${i + 1}. ${a.title}`).join('；')}`, session.work_order_id ?? null]
    );

    const createdSignals: unknown[] = [];
    if (body.convertToSignals) {
      for (const item of items) {
        const sig = await pool.query(
          `INSERT INTO task_signals (company_id, signal_source, external_ref, title, summary, required_tags_json, project_id, source_channel_id, source_work_order_id, status)
           VALUES ($1, 'channel_action_item', $2, $3, $4, $5::jsonb, $6, $7, $8, 'open')
           RETURNING *`,
          [
            actor.companyId,
            `discussion:${id}`,
            item.title,
            item.summary || summary,
            JSON.stringify(item.requiredTags),
            session.project_id ?? null,
            session.channel_id ?? null,
            session.work_order_id ?? null
          ]
        );
        createdSignals.push(sig.rows[0]);
      }
    }

    const finalized = await pool.query(
      `UPDATE discussion_sessions
       SET current_stage = 'finalized',
           status = 'closed',
           consensus_summary = $2,
           action_items_json = $3::jsonb,
           minutes_handbook_id = $4,
           finalized_at = NOW(),
           updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [id, summary, JSON.stringify(items), hbRes.rows[0].id]
    );

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'collab.discussion_concluded',
      actorId: actor.employeeId,
      entityType: 'discussion_session',
      entityId: id,
      payload: { topic: session.topic, handbookId: hbRes.rows[0].id, signalCount: createdSignals.length }
    });

    return {
      discussion: finalized.rows[0],
      handbook: hbRes.rows[0],
      createdSignals
    };
  });
}
