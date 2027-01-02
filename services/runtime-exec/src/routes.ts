import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import {
  appendServiceLedgerEvent,
  assertUuid,
  createServiceInboxItem,
  requireServiceRoles,
  resolveServiceActor
} from '@agenment/service-kit';
import {
  checkBranchMergeConflicts,
  createGitWorktree,
  detectLockedPathOverlaps,
  ensureManagedGitRepo,
  removeGitWorktree,
  writeAndCommitInWorktree
} from './git-worktree.js';
import { executeRoleQualityGates, type GateProfile } from './quality-gates.js';
import { registerFifoAndHandoffRoutes } from './fifo-handoff.js';
import { registerVirtualDesktopRoutes } from './desktop-sandbox.js';

export interface RuntimeExecDeps {
  pool: pg.Pool;
}

export async function registerRuntimeExecRoutes(app: FastifyInstance, deps: RuntimeExecDeps): Promise<void> {
  const { pool } = deps;

  // 1. Repository Bindings (GitHub / GitLab / Gitee / Local Managed)
  app.get('/api/runtime/repos', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const res = await pool.query(
      `SELECT rb.*, p.code AS project_code, p.name AS project_name,
              (SELECT count(*)::int FROM worktree_sessions ws WHERE ws.repo_binding_id = rb.id AND ws.status IN ('active', 'conflict_detected')) AS active_worktrees
       FROM repo_bindings rb
       LEFT JOIN projects p ON p.id = rb.project_id
       WHERE rb.company_id = $1 AND rb.active = TRUE
       ORDER BY rb.created_at DESC`,
      [actor.companyId]
    );
    return { repos: res.rows };
  });

  app.post('/api/runtime/repos', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    if (!requireServiceRoles(actor, ['boss', 'manager', 'worker'], reply)) return;
    const body = z.object({
      provider: z.enum(['github', 'gitlab', 'gitee', 'local']).default('github'),
      repoFullName: z.string().min(2).max(160).regex(/^[a-zA-Z0-9._-]+(\/[a-zA-Z0-9._-]+)?$/),
      cloneUrl: z.string().max(400).optional().default(''),
      defaultBranch: z.string().min(1).max(80).optional().default('main'),
      projectId: z.string().uuid().nullable().optional(),
      authSecretId: z.string().uuid().nullable().optional(),
      initialFiles: z.record(z.string()).optional()
    }).parse(req.body);

    if (body.cloneUrl) {
      const u = new URL(body.cloneUrl);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') {
        return reply.code(400).send({ error: 'invalid_clone_url', message: '仓库地址仅支持 HTTP(S) 协议' });
      }
      if (u.hostname === '169.254.169.254' || u.hostname.startsWith('169.254.')) {
        return reply.code(400).send({ error: 'ssrf_blocked', message: '禁止绑定云主机元数据地址' });
      }
    }

    if (body.projectId) {
      const pCheck = await pool.query(`SELECT id FROM projects WHERE id = $1 AND company_id = $2 LIMIT 1`, [body.projectId, actor.companyId]);
      if (!pCheck.rowCount) return reply.code(404).send({ error: 'project_not_found', message: '关联项目不属于当前公司' });
    }
    if (body.authSecretId) {
      const sCheck = await pool.query(`SELECT id FROM secrets WHERE id = $1 AND company_id = $2 LIMIT 1`, [body.authSecretId, actor.companyId]);
      if (!sCheck.rowCount) return reply.code(404).send({ error: 'secret_not_found', message: '认证密钥不属于当前公司' });
    }

    const managed = await ensureManagedGitRepo({
      companyId: actor.companyId,
      repoFullName: body.repoFullName,
      defaultBranch: body.defaultBranch,
      initialFiles: body.initialFiles
    });

    const created = await pool.query(
      `INSERT INTO repo_bindings (company_id, project_id, provider, repo_full_name, clone_url, local_repo_path, default_branch, auth_secret_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (company_id, provider, repo_full_name) DO UPDATE
       SET clone_url = EXCLUDED.clone_url, local_repo_path = EXCLUDED.local_repo_path,
           default_branch = EXCLUDED.default_branch, active = TRUE, updated_at = NOW()
       RETURNING *`,
      [
        actor.companyId,
        body.projectId ?? null,
        body.provider,
        body.repoFullName,
        body.cloneUrl,
        managed.repoPath,
        managed.defaultBranch,
        body.authSecretId ?? null
      ]
    );
    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'runtime.repo_bound',
      actorId: actor.employeeId,
      entityType: 'repo_binding',
      entityId: created.rows[0].id,
      payload: { provider: body.provider, repoFullName: body.repoFullName, headSha: managed.headSha }
    });
    return reply.code(201).send({ repo: created.rows[0], headSha: managed.headSha });
  });

  // 2. Real Git Worktree Isolation & Cross-Task Locked Path Overlap Warnings
  app.get('/api/runtime/worktrees', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const res = await pool.query(
      `SELECT ws.*, rb.provider, rb.repo_full_name,
              w.code AS work_order_code, w.title AS work_order_title,
              e.name AS employee_name, e.code AS employee_code
       FROM worktree_sessions ws
       JOIN repo_bindings rb ON rb.id = ws.repo_binding_id
       LEFT JOIN work_orders w ON w.id = ws.work_order_id
       LEFT JOIN employees e ON e.id = ws.employee_id
       WHERE ws.company_id = $1
       ORDER BY CASE ws.status WHEN 'conflict_detected' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, ws.created_at DESC`,
      [actor.companyId]
    );
    return { worktrees: res.rows };
  });

  app.post('/api/runtime/worktrees', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      repoBindingId: z.string().uuid(),
      workOrderId: z.string().uuid().nullable().optional(),
      employeeId: z.string().uuid().nullable().optional(),
      branchName: z.string().min(2).max(100),
      baseBranch: z.string().min(1).max(80).optional(),
      lockedPaths: z.array(z.string().min(1).max(200)).optional().default([])
    }).parse(req.body);

    const rbRes = await pool.query(
      `SELECT * FROM repo_bindings WHERE id = $1 AND company_id = $2 AND active = TRUE LIMIT 1`,
      [body.repoBindingId, actor.companyId]
    );
    if (!rbRes.rowCount) return reply.code(404).send({ error: 'repo_not_found', message: '代码仓绑定不存在或不属于当前公司' });
    const repo = rbRes.rows[0];

    if (body.workOrderId) {
      const woCheck = await pool.query(`SELECT id FROM work_orders WHERE id = $1 AND company_id = $2 LIMIT 1`, [body.workOrderId, actor.companyId]);
      if (!woCheck.rowCount) return reply.code(404).send({ error: 'work_order_not_found', message: '关联工单不属于当前公司' });
    }
    if (body.employeeId) {
      const eCheck = await pool.query(`SELECT id FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE LIMIT 1`, [body.employeeId, actor.companyId]);
      if (!eCheck.rowCount) return reply.code(404).send({ error: 'employee_not_found', message: '目标员工不属于当前公司' });
    }

    const managed = await ensureManagedGitRepo({
      companyId: actor.companyId,
      repoFullName: String(repo.repo_full_name),
      defaultBranch: String(repo.default_branch || 'main')
    });

    // Check active sibling worktrees for overlapping modified paths
    const activeRes = await pool.query(
      `SELECT ws.id, ws.branch_name, ws.locked_paths_json, ws.employee_id, e.name AS employee_name
       FROM worktree_sessions ws
       LEFT JOIN employees e ON e.id = ws.employee_id
       WHERE ws.company_id = $1 AND ws.repo_binding_id = $2 AND ws.status IN ('active', 'conflict_detected')`,
      [actor.companyId, repo.id]
    );
    const pathWarnings = detectLockedPathOverlaps(body.lockedPaths, activeRes.rows);

    const slug = `${body.branchName.replace(/[^a-zA-Z0-9-]/g, '-')}-${Date.now().toString(36)}`;
    const wt = await createGitWorktree({
      companyId: actor.companyId,
      repoPath: managed.repoPath,
      branchName: body.branchName,
      baseBranch: body.baseBranch || managed.defaultBranch,
      sessionSlug: slug
    });

    const empId = body.employeeId ?? actor.employeeId;
    const saved = await pool.query(
      `INSERT INTO worktree_sessions (company_id, repo_binding_id, work_order_id, employee_id, branch_name, base_branch, worktree_path, locked_paths_json, status, conflict_summary)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10)
       RETURNING *`,
      [
        actor.companyId,
        repo.id,
        body.workOrderId ?? null,
        empId,
        wt.branchName,
        body.baseBranch || managed.defaultBranch,
        wt.worktreePath,
        JSON.stringify(body.lockedPaths),
        pathWarnings.length > 0 ? 'conflict_detected' : 'active',
        pathWarnings.length > 0
          ? `与并行分支 ${pathWarnings.map((w) => `${w.branchName}(${w.overlappingPaths.join(',')})`).join('；')} 存在路径重叠预警`
          : ''
      ]
    );

    if (pathWarnings.length > 0) {
      // Alert overlapping owners in inbox + ledger
      for (const warn of pathWarnings) {
        const sib = activeRes.rows.find((r) => r.id === warn.sessionId);
        if (sib?.employee_id) {
          await createServiceInboxItem(pool, {
            companyId: actor.companyId,
            recipientEmployeeId: String(sib.employee_id),
            category: 'escalation',
            entityType: 'worktree_session',
            entityId: saved.rows[0].id,
            title: `并行改码冲突预警：${repo.repo_full_name}`,
            summary: `新分支 ${wt.branchName} 与你的分支 ${warn.branchName} 同时触及路径：${warn.overlappingPaths.join('、')}`,
            priority: 'high'
          });
        }
      }
    }

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: pathWarnings.length > 0 ? 'runtime.worktree_path_overlap_warned' : 'runtime.worktree_created',
      actorId: actor.employeeId,
      entityType: 'worktree_session',
      entityId: saved.rows[0].id,
      payload: { repo: repo.repo_full_name, branchName: wt.branchName, baseSha: wt.baseSha, pathWarnings }
    });

    return reply.code(201).send({ worktree: saved.rows[0], baseSha: wt.baseSha, pathWarnings });
  });

  // 3. Apply file changes & commit inside an isolated worktree (used by agents & verification)
  app.post('/api/runtime/worktrees/:id/files', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '工作树 ID');
    const body = z.object({
      files: z.array(z.object({
        relativePath: z.string().min(1).max(200),
        content: z.string()
      })).min(1).max(20),
      commitMessage: z.string().min(2).max(200).optional()
    }).parse(req.body);

    const wtRes = await pool.query(
      `SELECT * FROM worktree_sessions WHERE id = $1 AND company_id = $2 AND status <> 'cleaned' LIMIT 1`,
      [id, actor.companyId]
    );
    if (!wtRes.rowCount) return reply.code(404).send({ error: 'worktree_not_found' });
    const wt = wtRes.rows[0];

    const res = await writeAndCommitInWorktree({
      worktreePath: String(wt.worktree_path),
      files: body.files,
      commitMessage: body.commitMessage
    });

    // Merge changed files into locked_paths_json
    const currentLocked = Array.isArray(wt.locked_paths_json) ? (wt.locked_paths_json as string[]) : [];
    const nextLocked = Array.from(new Set([...currentLocked, ...res.changedFiles]));
    await pool.query(
      `UPDATE worktree_sessions SET locked_paths_json = $2::jsonb, last_checked_at = NOW() WHERE id = $1`,
      [id, JSON.stringify(nextLocked)]
    );

    return { ok: true, commitSha: res.commitSha, changedFiles: res.changedFiles };
  });

  // 4. Pre-merge / Rebase 3-way conflict check via real `git merge-tree`
  app.post('/api/runtime/worktrees/:id/check-conflicts', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '工作树 ID');
    const body = z.object({
      againstBranch: z.string().min(1).max(100).optional()
    }).parse(req.body ?? {});

    const wtRes = await pool.query(
      `SELECT ws.*, rb.local_repo_path, rb.repo_full_name
       FROM worktree_sessions ws
       JOIN repo_bindings rb ON rb.id = ws.repo_binding_id
       WHERE ws.id = $1 AND ws.company_id = $2 LIMIT 1`,
      [id, actor.companyId]
    );
    if (!wtRes.rowCount) return reply.code(404).send({ error: 'worktree_not_found' });
    const wt = wtRes.rows[0];

    const targetBase = body.againstBranch || String(wt.base_branch || 'main');
    const check = await checkBranchMergeConflicts({
      repoPath: String(wt.local_repo_path),
      baseBranch: targetBase,
      targetBranch: String(wt.branch_name)
    });

    await pool.query(
      `UPDATE worktree_sessions
       SET status = $2, conflict_summary = $3, last_checked_at = NOW()
       WHERE id = $1`,
      [id, check.hasConflicts ? 'conflict_detected' : 'active', check.summary]
    );

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: check.hasConflicts ? 'runtime.worktree_conflict_detected' : 'runtime.worktree_conflict_clear',
      actorId: actor.employeeId,
      entityType: 'worktree_session',
      entityId: id,
      payload: { branchName: wt.branch_name, againstBranch: targetBase, ...check }
    });

    return { worktreeId: id, branchName: wt.branch_name, againstBranch: targetBase, ...check };
  });

  // 5. Cleanup worktree
  app.post('/api/runtime/worktrees/:id/cleanup', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '工作树 ID');
    const wtRes = await pool.query(
      `SELECT ws.*, rb.local_repo_path
       FROM worktree_sessions ws
       JOIN repo_bindings rb ON rb.id = ws.repo_binding_id
       WHERE ws.id = $1 AND ws.company_id = $2 LIMIT 1`,
      [id, actor.companyId]
    );
    if (!wtRes.rowCount) return reply.code(404).send({ error: 'worktree_not_found' });
    const wt = wtRes.rows[0];
    await removeGitWorktree({
      repoPath: String(wt.local_repo_path),
      worktreePath: String(wt.worktree_path)
    });
    const upd = await pool.query(
      `UPDATE worktree_sessions SET status = 'cleaned', cleaned_at = NOW() WHERE id = $1 RETURNING *`,
      [id]
    );
    return { worktree: upd.rows[0] };
  });

  // 6. Role-Differentiated Real Sandbox Quality Gate Runner + CI Writeback
  app.post('/api/runtime/work-orders/:id/run-gates', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '工单 ID');
    const body = z.object({
      gateProfile: z.enum(['engineering', 'product', 'design', 'operations']).optional(),
      worktreeSessionId: z.string().uuid().optional(),
      writeBackCi: z.boolean().optional().default(true)
    }).parse(req.body ?? {});

    const outcome = await executeRoleQualityGates(pool, {
      companyId: actor.companyId,
      workOrderId: id,
      actorEmployeeId: actor.employeeId,
      explicitProfile: body.gateProfile as GateProfile | undefined,
      worktreeSessionId: body.worktreeSessionId,
      writeBackCi: body.writeBackCi
    });

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: outcome.allPassed ? 'runtime.sandbox_gates_passed' : 'runtime.sandbox_gates_blocked',
      actorId: actor.employeeId,
      entityType: 'work_order',
      entityId: id,
      payload: {
        profile: outcome.profile,
        allPassed: outcome.allPassed,
        ciLinksUpdated: outcome.ciLinksUpdated,
        worktreeSessionId: outcome.worktreeSessionId
      }
    });

    return outcome;
  });

  // 7. Query sandbox gate run history
  app.get('/api/runtime/gates', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const q = (req.query as { workOrderId?: string }) || {};
    const params: unknown[] = [actor.companyId];
    let filterSql = '';
    if (q.workOrderId) {
      assertUuid(q.workOrderId, '工单 ID');
      params.push(q.workOrderId);
      filterSql += ` AND gr.work_order_id = $${params.length}`;
    }
    const res = await pool.query(
      `SELECT gr.*, w.code AS work_order_code, w.title AS work_order_title, e.name AS ran_by_name
       FROM gate_runs gr
       JOIN work_orders w ON w.id = gr.work_order_id
       LEFT JOIN employees e ON e.id = gr.ran_by
       WHERE gr.company_id = $1 ${filterSql}
       ORDER BY gr.created_at DESC, gr.gate_order ASC
       LIMIT 100`,
      params
    );
    return { gateRuns: res.rows };
  });

  // 8. FIFO Task Queue, Interruptible/Steerable/E-Stop Sessions & Human Handoff Protocol
  await registerFifoAndHandoffRoutes(app, pool);

  // 9. Persistent Observable & Human-Takeover-Able Virtual Desktop & Browser Sandboxes
  await registerVirtualDesktopRoutes(app, pool);
}
