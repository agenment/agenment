import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import {
  appendServiceLedgerEvent,
  assertUuid,
  hasServiceFullVisibility,
  requireServiceRoles,
  resolveServiceActor,
  type ServiceActorContext
} from '@agenment/service-kit';

export interface KnowledgeMemoryDeps {
  pool: pg.Pool;
}

function tokenizeVector(text: string): Map<string, number> {
  const vec = new Map<string, number>();
  const clean = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const words = clean.split(/\s+/).filter((w) => w.length >= 2);
  for (const w of words) {
    vec.set(w, (vec.get(w) || 0) + 1);
    if (w.length >= 3) {
      for (let i = 0; i <= w.length - 2; i++) {
        const bg = w.slice(i, i + 2);
        vec.set(`bg:${bg}`, (vec.get(`bg:${bg}`) || 0) + 0.5);
      }
    }
  }
  return vec;
}

function cosineSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [k, v] of a) {
    normA += v * v;
    const bv = b.get(k);
    if (bv !== undefined) dot += v * bv;
  }
  for (const v of b.values()) normB += v * v;
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function buildVisibilityClause(actor: ServiceActorContext, params: unknown[]): string {
  // Personal private memory is ALWAYS strictly isolated to its owner — even bosses do not see private scratchpad notes!
  const empIdx = params.push(actor.employeeId || '00000000-0000-0000-0000-000000000000');
  if (hasServiceFullVisibility(actor)) {
    return ` AND (n.layer <> 'personal_private' OR n.owner_employee_id = $${empIdx}::uuid)`;
  }
  const deptIdx = params.push(actor.departmentId || '00000000-0000-0000-0000-000000000000');
  return ` AND (
    n.layer = 'company_handbook'
    OR (n.layer = 'personal_private' AND n.owner_employee_id = $${empIdx}::uuid)
    OR (n.layer = 'role_shared_skill' AND (n.department_id IS NULL OR n.department_id = $${deptIdx}::uuid))
    OR (n.layer = 'project_context' AND (n.project_id IS NULL OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = n.project_id AND pm.employee_id = $${empIdx}::uuid)))
  )`;
}

export async function registerKnowledgeMemoryRoutes(app: FastifyInstance, deps: KnowledgeMemoryDeps): Promise<void> {
  const { pool } = deps;

  // 1. 4-Layer Isolated Graph Memory listing
  app.get('/api/memory/graph', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const q = (req.query as { layer?: string; category?: string; status?: string }) || {};
    const params: unknown[] = [actor.companyId];
    let filterSql = buildVisibilityClause(actor, params);

    if (q.layer) {
      params.push(q.layer);
      filterSql += ` AND n.layer = $${params.length}`;
    }
    if (q.category) {
      params.push(q.category);
      filterSql += ` AND n.category = $${params.length}`;
    }
    if (q.status) {
      params.push(q.status);
      filterSql += ` AND n.status = $${params.length}`;
    }

    const nodesRes = await pool.query(
      `SELECT n.*, e.name AS owner_name, p.code AS project_code, d.name AS department_name
       FROM memory_nodes n
       LEFT JOIN employees e ON e.id = n.owner_employee_id
       LEFT JOIN projects p ON p.id = n.project_id
       LEFT JOIN departments d ON d.id = n.department_id
       WHERE n.company_id = $1 ${filterSql}
       ORDER BY n.updated_at DESC
       LIMIT 120`,
      params
    );
    const nodeIds = nodesRes.rows.map((r) => String(r.id));
    const edgesRes = nodeIds.length > 0
      ? await pool.query(
          `SELECT * FROM memory_edges
           WHERE company_id = $1 AND source_node_id = ANY($2::uuid[]) AND target_node_id = ANY($2::uuid[])
           ORDER BY created_at DESC`,
          [actor.companyId, nodeIds]
        )
      : { rows: [] };

    return { nodes: nodesRes.rows, edges: edgesRes.rows };
  });

  // 2. Create graph memory node with optional `updates` / `contradicts` supersession edge!
  app.post('/api/memory/graph/nodes', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      layer: z.enum(['company_handbook', 'project_context', 'role_shared_skill', 'personal_private']),
      category: z.enum(['fact', 'decision', 'preference', 'goal', 'todo', 'lesson']).default('fact'),
      title: z.string().min(2).max(160),
      content: z.string().min(2).max(4000),
      tags: z.array(z.string().min(1).max(40)).optional().default([]),
      importance: z.number().min(0.1).max(1).optional().default(0.7),
      projectId: z.string().uuid().nullable().optional(),
      departmentId: z.string().uuid().nullable().optional(),
      expiresAt: z.string().datetime().nullable().optional(),
      supersedesNodeId: z.string().uuid().nullable().optional(),
      contradictsNodeId: z.string().uuid().nullable().optional(),
      supportsNodeId: z.string().uuid().nullable().optional(),
      edgeNote: z.string().max(300).optional().default('')
    }).parse(req.body);

    if (body.projectId) {
      const pc = await pool.query(`SELECT id FROM projects WHERE id = $1 AND company_id = $2`, [body.projectId, actor.companyId]);
      if (!pc.rowCount) return reply.code(404).send({ error: 'project_not_found' });
    }
    if (body.departmentId) {
      const dc = await pool.query(`SELECT id FROM departments WHERE id = $1 AND company_id = $2`, [body.departmentId, actor.companyId]);
      if (!dc.rowCount) return reply.code(404).send({ error: 'department_not_found' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ownerEmpId = body.layer === 'personal_private' ? actor.employeeId : null;
      const deptId = body.departmentId ?? (body.layer === 'role_shared_skill' ? actor.departmentId : null);

      const created = await client.query(
        `INSERT INTO memory_nodes (company_id, layer, category, project_id, department_id, owner_employee_id, title, content, tags_json, importance, expires_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12)
         RETURNING *`,
        [
          actor.companyId,
          body.layer,
          body.category,
          body.projectId ?? null,
          deptId,
          ownerEmpId,
          body.title.trim(),
          body.content.trim(),
          JSON.stringify(body.tags),
          body.importance,
          body.expiresAt ?? null,
          actor.employeeId
        ]
      );
      const node = created.rows[0];
      const edges: unknown[] = [];

      const linkTarget = async (targetId: string, relation: 'updates' | 'contradicts' | 'supports', supersedeOld: boolean) => {
        const chk = await client.query(`SELECT id FROM memory_nodes WHERE id = $1 AND company_id = $2`, [targetId, actor.companyId]);
        if (!chk.rowCount) return;
        const eRes = await client.query(
          `INSERT INTO memory_edges (company_id, source_node_id, target_node_id, relation, note)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING *`,
          [actor.companyId, node.id, targetId, relation, body.edgeNote]
        );
        if (eRes.rows[0]) edges.push(eRes.rows[0]);
        if (supersedeOld) {
          await client.query(`UPDATE memory_nodes SET status = 'superseded', updated_at = NOW() WHERE id = $1 AND company_id = $2`, [targetId, actor.companyId]);
        }
      };

      if (body.supersedesNodeId) await linkTarget(body.supersedesNodeId, 'updates', true);
      if (body.contradictsNodeId) await linkTarget(body.contradictsNodeId, 'contradicts', true);
      if (body.supportsNodeId) await linkTarget(body.supportsNodeId, 'supports', false);

      await appendServiceLedgerEvent(client, {
        companyId: actor.companyId,
        eventType: 'memory.graph_node_created',
        actorId: actor.employeeId,
        entityType: 'memory_node',
        entityId: node.id,
        payload: { layer: body.layer, category: body.category, title: body.title, edgesCreated: edges.length }
      });

      await client.query('COMMIT');
      return reply.code(201).send({ node, edges });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // 3. Hybrid Semantic + Recency + Importance Retrieval (respecting strict 4-layer isolation!)
  app.post('/api/memory/graph/search', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      query: z.string().min(1).max(500),
      layers: z.array(z.enum(['company_handbook', 'project_context', 'role_shared_skill', 'personal_private'])).optional(),
      includeSuperseded: z.boolean().optional().default(false),
      limit: z.number().int().min(1).max(50).optional().default(10)
    }).parse(req.body);

    const params: unknown[] = [actor.companyId];
    let filterSql = buildVisibilityClause(actor, params);
    if (!body.includeSuperseded) {
      filterSql += ` AND n.status = 'active'`;
    }
    if (body.layers && body.layers.length > 0) {
      params.push(body.layers);
      filterSql += ` AND n.layer = ANY($${params.length}::text[])`;
    }

    const res = await pool.query(
      `SELECT n.* FROM memory_nodes n WHERE n.company_id = $1 ${filterSql} ORDER BY n.updated_at DESC LIMIT 300`,
      params
    );

    const qVec = tokenizeVector(body.query);
    const now = Date.now();
    const ranked = res.rows
      .map((row) => {
        const docText = `${row.title} ${row.content} ${Array.isArray(row.tags_json) ? row.tags_json.join(' ') : ''}`;
        const sim = cosineSimilarity(qVec, tokenizeVector(docText));
        const ageDays = Math.max(0, (now - new Date(row.updated_at).getTime()) / 86400_000);
        const recency = Math.exp(-ageDays / 30);
        const importance = Number(row.importance || 0.7);
        const score = Number((sim * 0.7 + importance * 0.2 + recency * 0.1).toFixed(4));
        return { ...row, semanticScore: Number(sim.toFixed(4)), combinedScore: score };
      })
      .filter((r) => r.semanticScore > 0)
      .sort((a, b) => b.combinedScore - a.combinedScore)
      .slice(0, body.limit);

    return { query: body.query, results: ranked };
  });

  // 4. Manual Promotion across layers (personal_private -> project_context -> company_handbook)
  app.post('/api/memory/graph/nodes/:id/promote', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '记忆节点 ID');
    const body = z.object({
      targetLayer: z.enum(['project_context', 'role_shared_skill', 'company_handbook']),
      projectId: z.string().uuid().nullable().optional()
    }).parse(req.body);

    if (body.targetLayer === 'company_handbook' && !requireServiceRoles(actor, ['boss', 'manager'], reply)) {
      return;
    }
    if (body.projectId) {
      const pc = await pool.query(`SELECT id FROM projects WHERE id = $1 AND company_id = $2`, [body.projectId, actor.companyId]);
      if (!pc.rowCount) return reply.code(404).send({ error: 'project_not_found' });
    }

    const srcRes = await pool.query(`SELECT * FROM memory_nodes WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!srcRes.rowCount) return reply.code(404).send({ error: 'memory_node_not_found' });
    const src = srcRes.rows[0];
    if (src.layer === 'personal_private' && src.owner_employee_id && src.owner_employee_id !== actor.employeeId) {
      return reply.code(403).send({ error: 'private_memory_forbidden', message: '无权晋升他人的私有记忆节点' });
    }

    const promoted = await pool.query(
      `INSERT INTO memory_nodes (company_id, layer, category, project_id, department_id, title, content, tags_json, importance, promoted_from_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,LEAST(1.0, $9 + 0.1),$10,$11)
       RETURNING *`,
      [
        actor.companyId,
        body.targetLayer,
        src.category,
        body.projectId ?? src.project_id ?? null,
        body.targetLayer === 'role_shared_skill' ? (src.department_id ?? actor.departmentId) : null,
        src.title,
        src.content,
        JSON.stringify(src.tags_json || []),
        Number(src.importance || 0.7),
        src.id,
        actor.employeeId
      ]
    );
    await pool.query(
      `INSERT INTO memory_edges (company_id, source_node_id, target_node_id, relation, note)
       VALUES ($1,$2,$3,'derived_from','人工晋升至更高共享层级') ON CONFLICT DO NOTHING`,
      [actor.companyId, promoted.rows[0].id, src.id]
    );
    if (body.targetLayer === 'company_handbook') {
      await pool.query(
        `INSERT INTO company_handbooks (company_id, category, scope_tag, title, content, auto_captured)
         VALUES ($1, '图谱晋升', 'global', $2, $3, FALSE)`,
        [actor.companyId, src.title, src.content]
      );
    }
    return reply.code(201).send({ promotedNode: promoted.rows[0] });
  });

  // 5. Background Expiration Archival & Summary Compaction
  app.post('/api/memory/graph/compact', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const expiredRes = await pool.query(
      `UPDATE memory_nodes SET status = 'archived', updated_at = NOW()
       WHERE company_id = $1 AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= NOW()
       RETURNING id`,
      [actor.companyId]
    );
    const archivedExpiredCount = expiredRes.rowCount ?? 0;

    // Compact low-importance active personal/project notes when count >= 5 into a summary node
    const compactCandidates = await pool.query(
      `SELECT id, title, content, layer FROM memory_nodes
       WHERE company_id = $1 AND status = 'active' AND importance <= 0.40 AND layer <> 'company_handbook'
       ORDER BY created_at ASC LIMIT 8`,
      [actor.companyId]
    );

    let compactedCount = 0;
    let summaryNode = null;
    if ((compactCandidates.rowCount ?? 0) >= 3) {
      const mergedText = compactCandidates.rows.map((r, i) => `${i + 1}. ${r.title}：${String(r.content).slice(0, 120)}`).join('\n');
      const sIns = await pool.query(
        `INSERT INTO memory_nodes (company_id, layer, category, title, content, importance, created_by)
         VALUES ($1, 'project_context', 'lesson', $2, $3, 0.80, $4) RETURNING *`,
        [actor.companyId, `记忆摘要压缩归档（${compactCandidates.rowCount} 条）`, mergedText, actor.employeeId]
      );
      summaryNode = sIns.rows[0];
      for (const c of compactCandidates.rows) {
        await pool.query(`UPDATE memory_nodes SET status = 'compacted', updated_at = NOW() WHERE id = $1`, [c.id]);
        await pool.query(
          `INSERT INTO memory_edges (company_id, source_node_id, target_node_id, relation, note)
           VALUES ($1,$2,$3,'derived_from','后台摘要压缩') ON CONFLICT DO NOTHING`,
          [actor.companyId, summaryNode.id, c.id]
        );
      }
      compactedCount = compactCandidates.rowCount ?? 0;
    }

    return { archivedExpiredCount, compactedCount, summaryNode };
  });

  // 6. Self-Hosted Skill Center, Demo-to-Skill ("教一遍存为技能"), MCP Servers & Tool Grants
  app.get('/api/skills', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const [skills, demos] = await Promise.all([
      pool.query(`SELECT * FROM skill_packages WHERE company_id = $1 ORDER BY updated_at DESC`, [actor.companyId]),
      pool.query(`SELECT * FROM skill_demos WHERE company_id = $1 ORDER BY created_at DESC LIMIT 30`, [actor.companyId])
    ]);
    return { skills: skills.rows, demos: demos.rows };
  });

  app.post('/api/skills', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      slug: z.string().min(2).max(64).regex(/^[a-z0-9-]+$/),
      name: z.string().min(2).max(120),
      version: z.string().regex(/^\d+\.\d+\.\d+$/).default('1.0.0'),
      category: z.string().max(60).optional().default('general'),
      description: z.string().max(500).optional().default(''),
      instructionsMd: z.string().min(5).max(12000),
      parametersSchema: z.record(z.unknown()).optional().default({})
    }).parse(req.body);

    const created = await pool.query(
      `INSERT INTO skill_packages (company_id, slug, name, version, category, description, instructions_md, parameters_schema_json, source_type, status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'manual','pinned',$9)
       ON CONFLICT (company_id, slug, version) DO UPDATE
       SET name = EXCLUDED.name, description = EXCLUDED.description, instructions_md = EXCLUDED.instructions_md, updated_at = NOW()
       RETURNING *`,
      [actor.companyId, body.slug, body.name.trim(), body.version, body.category, body.description.trim(), body.instructionsMd.trim(), JSON.stringify(body.parametersSchema), actor.employeeId]
    );
    return reply.code(201).send({ skill: created.rows[0] });
  });

  // Demo-to-Skill: record a demonstration of steps -> compile into a reusable version-locked Skill!
  app.post('/api/skills/from-demo', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      slug: z.string().min(2).max(64).regex(/^[a-z0-9-]+$/),
      name: z.string().min(2).max(120),
      version: z.string().regex(/^\d+\.\d+\.\d+$/).optional().default('1.0.0'),
      category: z.string().max(60).optional().default('workflow-demo'),
      steps: z.array(z.object({
        action: z.string().min(2).max(120),
        target: z.string().max(200).optional().default(''),
        input: z.string().max(400).optional().default(''),
        expectation: z.string().max(300).optional().default('')
      })).min(1).max(30)
    }).parse(req.body);

    const compiledMd = [
      `# ${body.name.trim()}`,
      '',
      '由操作示范（Demo-to-Skill）自动固化生成的版本化技能：',
      '',
      ...body.steps.map((s, idx) =>
        `${idx + 1}. **${s.action}**${s.target ? `（目标：\`${s.target}\`）` : ''}${s.input ? ` — 输入：${s.input}` : ''}${s.expectation ? ` → 验收：${s.expectation}` : ''}`
      )
    ].join('\n');

    const skillRes = await pool.query(
      `INSERT INTO skill_packages (company_id, slug, name, version, category, description, instructions_md, source_type, status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'demo_to_skill','pinned',$8)
       ON CONFLICT (company_id, slug, version) DO UPDATE
       SET name = EXCLUDED.name, instructions_md = EXCLUDED.instructions_md, updated_at = NOW()
       RETURNING *`,
      [actor.companyId, body.slug, body.name.trim(), body.version, body.category, `通过 ${body.steps.length} 步操作演示固化的可复用技能`, compiledMd, actor.employeeId]
    );
    const demoRes = await pool.query(
      `INSERT INTO skill_demos (company_id, skill_package_id, title, recorded_by, steps_json, compiled_prompt)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6) RETURNING *`,
      [actor.companyId, skillRes.rows[0].id, body.name.trim(), actor.employeeId, JSON.stringify(body.steps), compiledMd]
    );

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'skill.compiled_from_demo',
      actorId: actor.employeeId,
      entityType: 'skill_package',
      entityId: skillRes.rows[0].id,
      payload: { slug: body.slug, version: body.version, stepCount: body.steps.length }
    });
    return reply.code(201).send({ skill: skillRes.rows[0], demo: demoRes.rows[0] });
  });

  app.get('/api/mcp-servers', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const [servers, grants] = await Promise.all([
      pool.query(`SELECT * FROM mcp_servers WHERE company_id = $1 ORDER BY created_at DESC`, [actor.companyId]),
      pool.query(`SELECT * FROM tool_grants WHERE company_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC`, [actor.companyId])
    ]);
    return { mcpServers: servers.rows, toolGrants: grants.rows };
  });

  app.post('/api/mcp-servers', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      name: z.string().min(2).max(80),
      transport: z.enum(['http', 'sse', 'stdio']).default('http'),
      endpointUrl: z.string().min(3).max(400),
      tools: z.array(z.string().min(1).max(80)).optional().default([])
    }).parse(req.body);

    if (body.transport === 'http' || body.transport === 'sse') {
      const u = new URL(body.endpointUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return reply.code(400).send({ error: 'invalid_mcp_url', message: 'MCP 端点仅支持 HTTP(S) 协议' });
      }
      const h = u.hostname.toLowerCase();
      if (h === '169.254.169.254' || h.startsWith('169.254.') || h === '100.100.100.200' || h.includes('metadata.google')) {
        return reply.code(400).send({ error: 'ssrf_blocked', message: '禁止将云主机元数据地址注册为 MCP 服务' });
      }
    }

    const created = await pool.query(
      `INSERT INTO mcp_servers (company_id, name, transport, endpoint_url, tools_json)
       VALUES ($1,$2,$3,$4,$5::jsonb)
       ON CONFLICT (company_id, name) DO UPDATE
       SET transport = EXCLUDED.transport, endpoint_url = EXCLUDED.endpoint_url, tools_json = EXCLUDED.tools_json, updated_at = NOW()
       RETURNING *`,
      [actor.companyId, body.name.trim(), body.transport, body.endpointUrl.trim(), JSON.stringify(body.tools)]
    );
    return reply.code(201).send({ mcpServer: created.rows[0] });
  });

  app.post('/api/tool-grants', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      granteeType: z.enum(['employee', 'department', 'project']),
      granteeId: z.string().uuid(),
      resourceType: z.enum(['skill', 'mcp_server', 'tool']),
      resourceRef: z.string().min(1).max(160),
      pinnedVersion: z.string().max(40).optional().default('')
    }).parse(req.body);

    const granteeTable = body.granteeType === 'employee' ? 'employees' : body.granteeType === 'department' ? 'departments' : 'projects';
    const gCheck = await pool.query(`SELECT id FROM ${granteeTable} WHERE id = $1 AND company_id = $2 LIMIT 1`, [body.granteeId, actor.companyId]);
    if (!gCheck.rowCount) {
      return reply.code(404).send({ error: 'grantee_not_found', message: '授权目标不属于当前公司或不存在' });
    }

    const created = await pool.query(
      `INSERT INTO tool_grants (company_id, grantee_type, grantee_id, resource_type, resource_ref, pinned_version, granted_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [actor.companyId, body.granteeType, body.granteeId, body.resourceType, body.resourceRef, body.pinnedVersion, actor.employeeId]
    );
    return reply.code(201).send({ toolGrant: created.rows[0] });
  });
}
