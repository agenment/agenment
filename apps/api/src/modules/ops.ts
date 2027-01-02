import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RuntimeAdapterName, WorkstationProviderName } from '@agenment/shared';
import { isRemoteOmbTaskRef, type RuntimeAdapterRegistry } from '@agenment/runtime-adapters';
import type { WorkstationProviderRegistry } from '@agenment/workstation-providers';
import { pool, withTx } from '../db/pool.js';
import { requireRoles, requireSuperAdmin, resolveContext } from '../lib/auth.js';
import { sha256Hex } from '../lib/crypto.js';
import { auditedFetch } from '../lib/egress.js';
import { appendLedgerEvent } from '../lib/events.js';
import { assertUuidParam } from '../lib/tenant.js';

const BACKUP_TABLES_ORDER = [
  'companies',
  'company_code_counters',
  'departments',
  'employees',
  'company_memberships',
  'projects',
  'project_members',
  'virtual_teams',
  'virtual_team_members',
  'employee_templates',
  'workflows',
  'workflow_versions',
  'workflow_runs',
  'schedules',
  'schedule_runs',
  'company_handbooks',
  'work_orders',
  'work_order_dependencies',
  'acceptance_criteria_revisions',
  'work_order_evidences',
  'work_order_reviews',
  'work_order_gates',
  'repo_bindings',
  'worktree_sessions',
  'gate_runs',
  'runtime_sessions',
  'task_queues',
  'handoff_requests',
  'runtime_task_handles',
  'work_items',
  'channels',
  'channel_messages',
  'message_reactions',
  'discussion_sessions',
  'discussion_turns',
  'task_signals',
  'collab_requests',
  'goal_watchdogs',
  'workflow_node_runs',
  'employee_memories',
  'memory_nodes',
  'memory_edges',
  'skill_packages',
  'skill_demos',
  'mcp_servers',
  'tool_grants',
  'budget_quotas',
  'audit_policies',
  'secondary_audit_logs',
  'dlp_rules',
  'dlp_incidents',
  'virtual_desktop_sessions',
  'channel_bindings',
  'webhook_deliveries',
  'voice_sessions',
  'screen_captures',
  'overlay_annotations',
  'approval_policies',
  'approval_chains',
  'approval_delegations',
  'approval_requests',
  'approval_request_steps',
  'inbox_items',
  'notification_preferences',
  'escalations',
  'deliverables',
  'artifacts',
  'artifact_versions',
  'artifact_annotations',
  'virtual_files',
  'git_links',
  'employee_meetings',
  'employee_interactions',
  'cost_records',
  'resource_locks',
  'secrets',
  'secret_grants',
  'secret_leases',
  'workstation_instances',
  'compute_allocations',
  'egress_audit_logs',
  'feishu_dispatches',
  'event_ledger'
] as const;

type BackupTable = (typeof BACKUP_TABLES_ORDER)[number];

const BACKUP_DIR = path.resolve(process.cwd(), 'backups');

async function selectCompanyRows(table: BackupTable, companyId: string): Promise<unknown[]> {
  switch (table) {
    case 'companies':
      return (await pool.query(`SELECT * FROM companies WHERE id = $1`, [companyId])).rows;
    case 'employee_templates':
      return (await pool.query(`SELECT * FROM employee_templates WHERE source_company_id = $1`, [companyId])).rows;
    case 'workflow_versions':
      return (await pool.query(
        `SELECT v.* FROM workflow_versions v JOIN workflows w ON w.id = v.workflow_id WHERE w.company_id = $1`,
        [companyId]
      )).rows;
    case 'workflow_node_runs':
      return (await pool.query(
        `SELECT nr.* FROM workflow_node_runs nr JOIN workflow_runs r ON r.id = nr.workflow_run_id WHERE r.company_id = $1`,
        [companyId]
      )).rows;
    case 'secret_grants':
      return (await pool.query(
        `SELECT g.* FROM secret_grants g JOIN secrets s ON s.id = g.secret_id WHERE s.company_id = $1`,
        [companyId]
      )).rows;
    case 'project_members':
      return (await pool.query(
        `SELECT pm.* FROM project_members pm JOIN projects p ON p.id = pm.project_id WHERE p.company_id = $1`,
        [companyId]
      )).rows;
    case 'virtual_team_members':
      return (await pool.query(
        `SELECT vtm.* FROM virtual_team_members vtm JOIN virtual_teams vt ON vt.id = vtm.team_id WHERE vt.company_id = $1`,
        [companyId]
      )).rows;
    default:
      return (await pool.query(`SELECT * FROM ${table} WHERE company_id = $1`, [companyId])).rows;
  }
}

async function deleteCompanyRows(client: import('pg').PoolClient, table: BackupTable, companyId: string): Promise<void> {
  switch (table) {
    case 'companies':
      await client.query(`DELETE FROM companies WHERE id = $1`, [companyId]);
      return;
    case 'employee_templates':
      await client.query(`DELETE FROM employee_templates WHERE source_company_id = $1`, [companyId]);
      return;
    case 'workflow_versions':
      await client.query(
        `DELETE FROM workflow_versions WHERE workflow_id IN (SELECT id FROM workflows WHERE company_id = $1)`,
        [companyId]
      );
      return;
    case 'workflow_node_runs':
      await client.query(
        `DELETE FROM workflow_node_runs WHERE workflow_run_id IN (SELECT id FROM workflow_runs WHERE company_id = $1)`,
        [companyId]
      );
      return;
    case 'secret_grants':
      await client.query(
        `DELETE FROM secret_grants WHERE secret_id IN (SELECT id FROM secrets WHERE company_id = $1)`,
        [companyId]
      );
      return;
    case 'project_members':
      await client.query(
        `DELETE FROM project_members WHERE project_id IN (SELECT id FROM projects WHERE company_id = $1)`,
        [companyId]
      );
      return;
    case 'virtual_team_members':
      await client.query(
        `DELETE FROM virtual_team_members WHERE team_id IN (SELECT id FROM virtual_teams WHERE company_id = $1)`,
        [companyId]
      );
      return;
    default:
      await client.query(`DELETE FROM ${table} WHERE company_id = $1`, [companyId]);
  }
}

export async function registerOpsRoutes(
  app: FastifyInstance,
  deps: { runtimeRegistry: RuntimeAdapterRegistry; workstationRegistry: WorkstationProviderRegistry }
): Promise<void> {
  app.get('/api/runtime/health', async () => {
    const adapters = await deps.runtimeRegistry.healthAll();
    return {
      telemetryEnabled: process.env.TELEMETRY_ENABLED === 'true',
      adapters
    };
  });

  app.get('/api/workstations', async (req) => {
    const actor = await resolveContext(req);
    const [instances, allocations] = await Promise.all([
      pool.query(
        `SELECT wi.*, e.name AS dedicated_employee_name, e.code AS dedicated_employee_code
         FROM workstation_instances wi
         LEFT JOIN employees e ON e.id = wi.dedicated_employee_id
         WHERE wi.company_id = $1
         ORDER BY wi.isolation_mode ASC, wi.created_at ASC`,
        [actor.companyId]
      ),
      pool.query(
        `SELECT ca.*, e.name AS employee_name, e.code AS employee_code, w.code AS work_order_code, wi.instance_ref
         FROM compute_allocations ca
         LEFT JOIN employees e ON e.id = ca.employee_id
         LEFT JOIN work_orders w ON w.id = ca.work_order_id
         LEFT JOIN workstation_instances wi ON wi.id = ca.instance_id
         WHERE ca.company_id = $1
         ORDER BY ca.allocated_at DESC LIMIT 30`,
        [actor.companyId]
      )
    ]);
    return { instances: instances.rows, allocations: allocations.rows };
  });

  app.post('/api/workstations/isolate/:employeeId', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const employeeId = assertUuidParam((req.params as { employeeId: string }).employeeId, '员工 ID');
    const [cRes, eRes] = await Promise.all([
      pool.query(`SELECT * FROM companies WHERE id = $1`, [actor.companyId]),
      pool.query(`SELECT * FROM employees WHERE id = $1 AND company_id = $2 AND active = TRUE`, [employeeId, actor.companyId])
    ]);
    if (!eRes.rowCount) return reply.code(404).send({ error: 'employee_not_found' });
    const company = cRes.rows[0];
    const emp = eRes.rows[0];
    const provider = deps.workstationRegistry.get(company.workstation_provider as WorkstationProviderName);
    const isolated = await provider.isolateSensitiveRole(company.id, company.slug, emp.code);

    await pool.query(`UPDATE employees SET sensitive_isolated = TRUE WHERE id = $1`, [emp.id]);
    const saved = await pool.query(
      `INSERT INTO workstation_instances (company_id, provider, instance_ref, isolation_mode, dedicated_employee_id, status, endpoint_url, metadata_json)
       VALUES ($1,$2,$3,'dedicated_sensitive',$4,$5,$6,$7::jsonb)
       ON CONFLICT (company_id, instance_ref) DO UPDATE SET status = EXCLUDED.status
       RETURNING *`,
      [company.id, isolated.provider, isolated.instanceRef, emp.id, isolated.status, isolated.endpointUrl, JSON.stringify(isolated.metadata)]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'workstation.sensitive_isolated',
      actorId: actor.employeeId || null,
      entityType: 'workstation_instance',
      entityId: saved.rows[0].id,
      payload: { employeeCode: emp.code, instanceRef: isolated.instanceRef, provider: isolated.provider }
    });
    return reply.code(201).send({ instance: saved.rows[0] });
  });

  app.get('/api/egress/logs', async (req) => {
    const actor = await resolveContext(req);
    const [companyRes, logs] = await Promise.all([
      pool.query(`SELECT telemetry_enabled, egress_strict_mode, blocked_egress_hosts FROM companies WHERE id = $1`, [actor.companyId]),
      pool.query(`SELECT * FROM egress_audit_logs WHERE company_id = $1 ORDER BY created_at DESC LIMIT 60`, [actor.companyId])
    ]);
    return { policy: companyRes.rows[0], logs: logs.rows };
  });

  app.post('/api/egress/test', async (req) => {
    const actor = await resolveContext(req);
    const body = z.object({ url: z.string().url(), purpose: z.string().optional().default('egress_policy_probe') }).parse(req.body);
    const result = await auditedFetch({
      companyId: actor.companyId,
      url: body.url,
      method: 'HEAD',
      purpose: body.purpose,
      timeoutMs: 2500
    });
    return result;
  });

  // Scoped Backup List: company boss sees ONLY their company's snapshots; HQ super-admin also sees full-DB snapshots!
  app.get('/api/backup/list', async (req) => {
    const actor = await resolveContext(req);
    const res = actor.isSuperAdmin
      ? await pool.query(
          `SELECT * FROM backup_snapshots
           WHERE company_id = $1 OR scope = 'full'
           ORDER BY created_at DESC LIMIT 20`,
          [actor.companyId]
        )
      : await pool.query(
          `SELECT * FROM backup_snapshots
           WHERE company_id = $1 AND scope = 'company'
           ORDER BY created_at DESC LIMIT 20`,
          [actor.companyId]
        );
    return { snapshots: res.rows, canManageFullBackup: actor.isSuperAdmin };
  });

  // Export Backup: defaults to current-company scoped backup; full-DB export requires HQ super-admin!
  app.post('/api/backup/export', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const body = z.object({
      scope: z.enum(['company', 'full']).optional().default('company')
    }).parse(req.body ?? {});

    if (body.scope === 'full' && !requireSuperAdmin(actor, reply)) return;

    await fs.mkdir(BACKUP_DIR, { recursive: true });

    const tables: Record<string, unknown[]> = {};
    const rowCounts: Record<string, number> = {};
    for (const table of BACKUP_TABLES_ORDER) {
      const rows =
        body.scope === 'full'
          ? (await pool.query(`SELECT * FROM ${table}`)).rows
          : await selectCompanyRows(table, actor.companyId);
      tables[table] = rows;
      rowCounts[table] = rows.length;
    }

    const payloadObj = {
      schemaVersion: '2.0',
      scope: body.scope,
      companyId: body.scope === 'company' ? actor.companyId : null,
      exportedAt: new Date().toISOString(),
      tables
    };
    const jsonStr = JSON.stringify(payloadObj);
    const checksum = sha256Hex(jsonStr);
    const prefix = body.scope === 'full' ? 'agenment-full-backup' : `agenment-co-${actor.companySlug}`;
    const filename = `${prefix}-${Date.now()}.json`;
    const filePath = path.join(BACKUP_DIR, filename);
    await fs.writeFile(filePath, jsonStr, 'utf8');

    const snap = await pool.query(
      `INSERT INTO backup_snapshots (company_id, scope, snapshot_path, checksum_sha256, size_bytes, tables_count, row_counts, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8) RETURNING *`,
      [actor.companyId, body.scope, filePath, checksum, Buffer.byteLength(jsonStr, 'utf8'), BACKUP_TABLES_ORDER.length, JSON.stringify(rowCounts), actor.code]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'backup.exported',
      actorId: actor.employeeId || null,
      entityType: 'backup_snapshot',
      entityId: snap.rows[0].id,
      payload: { scope: body.scope, filename, checksum, tablesCount: BACKUP_TABLES_ORDER.length, rowCounts }
    });
    return reply.code(201).send({ snapshot: snap.rows[0], rowCounts });
  });

  // Scoped Restore: verifies SHA-256, path confinement, and tenant boundary!
  app.post('/api/backup/restore', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss'], reply)) return;
    const body = z.object({
      snapshotId: z.string().uuid().optional(),
      snapshotPath: z.string().min(4).optional(),
      expectedChecksum: z.string().optional()
    }).parse(req.body);

    let targetPath = body.snapshotPath;
    let expectedChecksum = body.expectedChecksum;
    if (body.snapshotId) {
      const sRes = await pool.query(`SELECT * FROM backup_snapshots WHERE id = $1`, [body.snapshotId]);
      if (!sRes.rowCount) {
        return reply.code(404).send({ error: 'snapshot_not_found', message: '未找到指定备份快照' });
      }
      const row = sRes.rows[0];
      if (row.scope === 'full' && !actor.isSuperAdmin) {
        return reply.code(403).send({ error: 'superadmin_required', message: '整库级快照仅总部超级管理员可恢复' });
      }
      if (row.scope === 'company' && row.company_id !== actor.companyId) {
        return reply.code(403).send({ error: 'cross_company_forbidden', message: '无权恢复其他公司的备份快照' });
      }
      targetPath = row.snapshot_path;
      expectedChecksum = expectedChecksum || row.checksum_sha256;
    }

    if (!targetPath) {
      return reply.code(400).send({ error: 'snapshot_required', message: '请指定要恢复的快照 ID 或路径' });
    }

    const backupRoot = path.resolve(BACKUP_DIR);
    const resolvedPath = path.resolve(targetPath);
    if (!resolvedPath.startsWith(`${backupRoot}${path.sep}`) || !resolvedPath.endsWith('.json')) {
      return reply.code(400).send({
        error: 'invalid_snapshot_path',
        message: '快照路径必须位于受控备份目录内且为 .json 文件'
      });
    }

    const raw = await fs.readFile(resolvedPath, 'utf8');
    const actualChecksum = sha256Hex(raw);
    if (expectedChecksum && expectedChecksum !== actualChecksum) {
      return reply.code(400).send({ error: 'checksum_mismatch', message: '备份快照 SHA-256 校验失败，拒绝恢复' });
    }

    const snapshot = JSON.parse(raw) as {
      schemaVersion: string;
      scope?: 'company' | 'full';
      companyId?: string | null;
      tables: Record<string, Array<Record<string, unknown>>>;
    };
    const scope = snapshot.scope || 'full';

    if (scope === 'full') {
      if (!requireSuperAdmin(actor, reply)) return;
    } else {
      if (!snapshot.companyId || snapshot.companyId !== actor.companyId) {
        return reply.code(403).send({
          error: 'cross_company_snapshot',
          message: '该备份快照属于其他虚拟公司，已拦截跨公司恢复'
        });
      }
    }

    const restoredCounts: Record<string, number> = {};
    await withTx(async (client) => {
      await client.query(`SET LOCAL agenment.allow_restore = 'on'`);
      for (const table of [...BACKUP_TABLES_ORDER].reverse()) {
        if (scope === 'full') {
          await client.query(`DELETE FROM ${table}`);
        } else {
          await deleteCompanyRows(client, table, actor.companyId);
        }
      }

      for (const table of BACKUP_TABLES_ORDER) {
        const rows = snapshot.tables[table] || [];
        restoredCounts[table] = rows.length;
        if (rows.length === 0) continue;

        if (table === 'employees') {
          for (const row of rows) {
            const copy = { ...row, manager_id: null };
            await insertRow(client, table, copy);
          }
          for (const row of rows) {
            if (row.manager_id) {
              await client.query(`UPDATE employees SET manager_id = $1 WHERE id = $2`, [row.manager_id, row.id]);
            }
          }
        } else if (table === 'event_ledger' && scope === 'company') {
          // Omit explicit seq during single-company restore so it never collides with other companies' ledger seqs
          for (const row of rows) {
            const { seq: _omit, ...withoutSeq } = row;
            await insertRow(client, table, withoutSeq);
          }
        } else {
          for (const row of rows) {
            await insertRow(client, table, row);
          }
        }
      }

      await client.query(
        `SELECT setval(pg_get_serial_sequence('event_ledger', 'seq'), COALESCE((SELECT MAX(seq) FROM event_ledger), 1), true)`
      );

      await appendLedgerEvent({
        companyId: actor.companyId,
        eventType: 'backup.restored',
        actorId: actor.employeeId || null,
        entityType: 'company',
        entityId: actor.companyId,
        payload: { scope, verifiedChecksum: actualChecksum, tablesRestored: BACKUP_TABLES_ORDER.length }
      }, client);
    });

    return {
      ok: true,
      scope,
      verifiedChecksum: actualChecksum,
      restoredTables: BACKUP_TABLES_ORDER.length,
      restoredCounts
    };
  });

  // Crash Recovery & Event Replay
  app.post('/api/recovery/replay', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    const companyRes = await pool.query(`SELECT * FROM companies WHERE id = $1`, [actor.companyId]);
    const company = companyRes.rows[0];
    const adapter = deps.runtimeRegistry.get(company.runtime_adapter as RuntimeAdapterName);

    const activeOrders = await pool.query(
      `SELECT w.*, e.code AS assignee_code, e.name AS assignee_name, e.title AS assignee_title,
              e.is_human AS assignee_is_human, e.model_profile, e.fallback_models, e.allowed_tools
       FROM work_orders w
       LEFT JOIN employees e ON e.id = w.assignee_id
       WHERE w.company_id = $1 AND w.status IN ('dispatched', 'in_progress')`,
      [actor.companyId]
    );

    const reconciled: Array<{ workOrderCode: string; action: string; idempotentReplay: boolean; runtimeTaskRef: string }> = [];
    for (const wo of activeOrders.rows) {
      if (wo.assignee_is_human || wo.runtime_adapter === 'human') {
        reconciled.push({
          workOrderCode: wo.code,
          action: '真人岗位协同工单，跳过 AI 执行底座回放',
          idempotentReplay: true,
          runtimeTaskRef: 'human'
        });
        continue;
      }

      let idempotentReplay = false;
      let taskRef = wo.runtime_task_ref as string | null;

      const isOmbCompat =
        company.runtime_adapter === 'openmausbot' &&
        deps.runtimeRegistry.getOpenMausBot().getMode() === 'embedded-compat';
      if (isRemoteOmbTaskRef(taskRef) && isOmbCompat) {
        reconciled.push({
          workOrderCode: wo.code,
          action: '检测到真实 omb: 句柄，离线兼容模式下跳过覆写以保护现网状态',
          idempotentReplay: true,
          runtimeTaskRef: taskRef!
        });
        continue;
      }

      if (taskRef) {
        const status = await adapter.getTaskStatus(taskRef).catch(() => null);
        if (status) {
          idempotentReplay = true;
          reconciled.push({
            workOrderCode: wo.code,
            action: `状态回放命中已有任务（${status.state}），未重复派发`,
            idempotentReplay: true,
            runtimeTaskRef: taskRef
          });
          continue;
        }
      }

      const ack = await adapter.dispatchTask({
        idempotencyKey: `${wo.idempotency_key}:attempt:${Number(wo.reject_count) + 1}`,
        companyId: actor.companyId,
        workOrderId: wo.id,
        workOrderCode: wo.code,
        employeeId: wo.assignee_id || 'unknown',
        employeeCode: wo.assignee_code || 'EMP-000',
        employeeName: wo.assignee_name || '待命员工',
        employeeTitle: wo.assignee_title || '专员',
        modelProfile: wo.model_profile || 'group/moa',
        fallbackModels: Array.isArray(wo.fallback_models) ? wo.fallback_models : [],
        allowedTools: Array.isArray(wo.allowed_tools) ? wo.allowed_tools : [],
        deliverableSpec: wo.deliverable_spec,
        acceptanceCriteria: Array.isArray(wo.acceptance_criteria) ? wo.acceptance_criteria : [],
        handbookContext: [],
        memoryContext: [],
        workstationRef: `recovered-${company.slug}`,
        computeLeaseId: wo.compute_lease_id || 'recovered-lease'
      });
      idempotentReplay = ack.idempotentReplay;
      taskRef = ack.taskRef;
      await pool.query(
        `UPDATE work_orders SET runtime_task_ref = $2, last_heartbeat_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [wo.id, taskRef]
      );
      reconciled.push({
        workOrderCode: wo.code,
        action: ack.idempotentReplay ? '幂等键命中，跳过重复执行' : '重启后已按原幂等键恢复执行句柄',
        idempotentReplay,
        runtimeTaskRef: taskRef
      });
    }

    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'recovery.replay_completed',
      actorId: actor.employeeId || null,
      entityType: 'company',
      entityId: actor.companyId,
      payload: { scannedOrders: activeOrders.rowCount ?? 0, reconciled }
    });

    return {
      ok: true,
      scannedOrders: activeOrders.rowCount ?? 0,
      reconciled
    };
  });
}

async function insertRow(
  client: import('pg').PoolClient,
  table: string,
  row: Record<string, unknown>
): Promise<void> {
  if (!(BACKUP_TABLES_ORDER as readonly string[]).includes(table)) {
    throw new Error(`Disallowed restore table: ${table}`);
  }
  const keys = Object.keys(row);
  for (const k of keys) {
    if (!/^[a-z_][a-z0-9_]*$/.test(k)) {
      throw new Error(`Invalid column identifier in backup snapshot: ${k}`);
    }
  }
  const cols = keys.map((k) => `"${k}"`).join(', ');
  const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');
  const values = keys.map((k) => {
    const v = row[k];
    if (v !== null && typeof v === 'object' && !(v instanceof Date)) {
      return JSON.stringify(v);
    }
    return v;
  });
  await client.query(`INSERT INTO ${table} (${cols}) VALUES (${placeholders})`, values);
}
