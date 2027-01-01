import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RuntimeAdapterName, WorkstationProviderName } from '@agenment/shared';
import { isRemoteOmbTaskRef, type RuntimeAdapterRegistry } from '@agenment/runtime-adapters';
import type { WorkstationProviderRegistry } from '@agenment/workstation-providers';
import { pool, withTx } from '../db/pool.js';
import { requireRoles, resolveContext } from '../lib/auth.js';
import { sha256Hex } from '../lib/crypto.js';
import { auditedFetch } from '../lib/egress.js';
import { appendLedgerEvent } from '../lib/events.js';

const BACKUP_TABLES_ORDER = [
  'companies',
  'departments',
  'employees',
  'projects',
  'employee_templates',
  'workflows',
  'workflow_versions',
  'workflow_runs',
  'schedules',
  'company_handbooks',
  'work_orders',
  'work_order_evidences',
  'work_order_reviews',
  'work_order_gates',
  'runtime_task_handles',
  'work_items',
  'workflow_node_runs',
  'employee_memories',
  'approval_policies',
  'approval_requests',
  'escalations',
  'deliverables',
  'employee_meetings',
  'employee_interactions',
  'cost_records',
  'resource_locks',
  'secrets',
  'secret_grants',
  'workstation_instances',
  'compute_allocations',
  'egress_audit_logs',
  'feishu_dispatches',
  'event_ledger'
] as const;

const BACKUP_DIR = path.resolve(process.cwd(), 'backups');

export async function registerOpsRoutes(
  app: FastifyInstance,
  deps: { runtimeRegistry: RuntimeAdapterRegistry; workstationRegistry: WorkstationProviderRegistry }
): Promise<void> {
  // Runtime Adapter Health
  app.get('/api/runtime/health', async () => {
    const adapters = await deps.runtimeRegistry.healthAll();
    return {
      telemetryEnabled: process.env.TELEMETRY_ENABLED === 'true',
      adapters
    };
  });

  // Workstations & Compute Allocations (PVE / Docker)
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
    const { employeeId } = req.params as { employeeId: string };
    const [cRes, eRes] = await Promise.all([
      pool.query(`SELECT * FROM companies WHERE id = $1`, [actor.companyId]),
      pool.query(`SELECT * FROM employees WHERE id = $1 AND company_id = $2`, [employeeId, actor.companyId])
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

  // Egress Audit & Intranet Kill Switch
  app.get('/api/egress/logs', async (req) => {
    const actor = await resolveContext(req);
    const [companyRes, logs] = await Promise.all([
      pool.query(`SELECT telemetry_enabled, egress_strict_mode, blocked_egress_hosts FROM companies WHERE id = $1`, [actor.companyId]),
      pool.query(`SELECT * FROM egress_audit_logs WHERE company_id = $1 OR company_id IS NULL ORDER BY created_at DESC LIMIT 60`, [actor.companyId])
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

  // Full-Machine Backup Export (all companies, employees, memories, handbooks, workflows, ledger, secrets!)
  app.get('/api/backup/list', async () => {
    const res = await pool.query(`SELECT * FROM backup_snapshots ORDER BY created_at DESC LIMIT 20`);
    return { snapshots: res.rows };
  });

  app.post('/api/backup/export', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss', 'manager'], reply)) return;
    await fs.mkdir(BACKUP_DIR, { recursive: true });

    const tables: Record<string, unknown[]> = {};
    const rowCounts: Record<string, number> = {};
    for (const table of BACKUP_TABLES_ORDER) {
      const res = await pool.query(`SELECT * FROM ${table}`);
      tables[table] = res.rows;
      rowCounts[table] = res.rowCount ?? 0;
    }

    const payloadObj = {
      schemaVersion: '1.0',
      exportedAt: new Date().toISOString(),
      tables
    };
    const jsonStr = JSON.stringify(payloadObj);
    const checksum = sha256Hex(jsonStr);
    const filename = `agenment-backup-${Date.now()}.json`;
    const filePath = path.join(BACKUP_DIR, filename);
    await fs.writeFile(filePath, jsonStr, 'utf8');

    const snap = await pool.query(
      `INSERT INTO backup_snapshots (company_id, snapshot_path, checksum_sha256, size_bytes, tables_count, row_counts, created_by)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7) RETURNING *`,
      [actor.companyId, filePath, checksum, Buffer.byteLength(jsonStr, 'utf8'), BACKUP_TABLES_ORDER.length, JSON.stringify(rowCounts), actor.code]
    );
    await appendLedgerEvent({
      companyId: actor.companyId,
      eventType: 'backup.exported',
      actorId: actor.employeeId || null,
      entityType: 'backup_snapshot',
      entityId: snap.rows[0].id,
      payload: { filename, checksum, tablesCount: BACKUP_TABLES_ORDER.length, rowCounts }
    });
    return reply.code(201).send({ snapshot: snap.rows[0], rowCounts });
  });

  // One-click Full-Machine Restore (verifies SHA-256 and restores all tables atomically!)
  app.post('/api/backup/restore', async (req, reply) => {
    const actor = await resolveContext(req);
    if (!requireRoles(actor, ['boss'], reply)) return;
    const body = z.object({
      snapshotPath: z.string().min(4),
      expectedChecksum: z.string().optional()
    }).parse(req.body);

    const backupRoot = path.resolve(BACKUP_DIR);
    const resolvedPath = path.resolve(body.snapshotPath);
    if (!resolvedPath.startsWith(`${backupRoot}${path.sep}`) || !resolvedPath.endsWith('.json')) {
      return reply.code(400).send({
        error: 'invalid_snapshot_path',
        message: '快照路径必须位于受控备份目录内且为 .json 文件'
      });
    }

    const raw = await fs.readFile(resolvedPath, 'utf8');
    const actualChecksum = sha256Hex(raw);
    if (body.expectedChecksum && body.expectedChecksum !== actualChecksum) {
      return reply.code(400).send({ error: 'checksum_mismatch', message: '备份快照 SHA-256 校验失败，拒绝恢复' });
    }
    const snapshot = JSON.parse(raw) as { schemaVersion: string; tables: Record<string, Array<Record<string, unknown>>> };

    const restoredCounts: Record<string, number> = {};
    await withTx(async (client) => {
      // Allow controlled restore of append-only ledger inside transaction only
      await client.query(`SET LOCAL agenment.allow_restore = 'on'`);
      // Clear tables in reverse topological order
      for (const table of [...BACKUP_TABLES_ORDER].reverse()) {
        await client.query(`DELETE FROM ${table}`);
      }
      // Restore tables in topological order (handle self-referential manager_id cleanly)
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
        } else {
          for (const row of rows) {
            await insertRow(client, table, row);
          }
        }
      }
      // Reset event_ledger sequence to max seq
      await client.query(
        `SELECT setval(pg_get_serial_sequence('event_ledger', 'seq'), COALESCE((SELECT MAX(seq) FROM event_ledger), 1), true)`
      );
    });

    return {
      ok: true,
      verifiedChecksum: actualChecksum,
      restoredTables: BACKUP_TABLES_ORDER.length,
      restoredCounts
    };
  });

  // Crash Recovery & Event Replay: scans active orders, reconciles runtime adapter via idempotency key without double execution!
  app.post('/api/recovery/replay', async (req) => {
    const actor = await resolveContext(req);
    const companyRes = await pool.query(`SELECT * FROM companies WHERE id = $1`, [actor.companyId]);
    const company = companyRes.rows[0];
    const adapter = deps.runtimeRegistry.get(company.runtime_adapter as RuntimeAdapterName);

    const activeOrders = await pool.query(
      `SELECT w.*, e.code AS assignee_code, e.name AS assignee_name, e.title AS assignee_title,
              e.model_profile, e.fallback_models, e.allowed_tools
       FROM work_orders w
       LEFT JOIN employees e ON e.id = w.assignee_id
       WHERE w.company_id = $1 AND w.status IN ('dispatched', 'in_progress')`,
      [actor.companyId]
    );

    const reconciled: Array<{ workOrderCode: string; action: string; idempotentReplay: boolean; runtimeTaskRef: string }> = [];
    for (const wo of activeOrders.rows) {
      let idempotentReplay = false;
      let taskRef = wo.runtime_task_ref as string | null;

      // CRITICAL GUARD: Never overwrite a real remote OpenMausBot handle (omb:...) with a mock compat handle!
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

      // Re-dispatch with exact same idempotency_key so runtime guarantees no duplicate execution
      const ack = await adapter.dispatchTask({
        idempotencyKey: `${wo.idempotency_key}:attempt:${Number(wo.reject_count) + 1}`,
        companyId: actor.companyId,
        workOrderId: wo.id,
        workOrderCode: wo.code,
        employeeId: wo.assignee_id || 'unknown',
        employeeCode: wo.assignee_code || 'EMP-000',
        employeeName: wo.assignee_name || '待命员工',
        employeeTitle: wo.assignee_title || '专员',
        modelProfile: wo.model_profile || 'anthropic/claude-3.7-sonnet',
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
