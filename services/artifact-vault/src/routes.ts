import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import {
  appendServiceLedgerEvent,
  assertUuid,
  createServiceInboxItem,
  hasServiceFullVisibility,
  resolveServiceActor,
  type ObjectStoreClient
} from '@agenment/service-kit';

const MAX_ARTIFACT_BYTES = 15 * 1024 * 1024;

export interface ArtifactVaultDeps {
  pool: pg.Pool;
  store: ObjectStoreClient;
}

function inferArtifactType(mimeType: string, filename: string): 'image' | 'pdf' | 'table' | 'video' | 'code_diff' | 'markdown' | 'report' | 'file' {
  const m = mimeType.toLowerCase();
  const f = filename.toLowerCase();
  if (m.startsWith('image/') || /\.(png|jpe?g|webp|gif|svg)$/.test(f)) return 'image';
  if (m === 'application/pdf' || f.endsWith('.pdf')) return 'pdf';
  if (m.startsWith('video/') || /\.(mp4|webm|mov)$/.test(f)) return 'video';
  if (m === 'text/csv' || m === 'text/tab-separated-values' || /\.(csv|tsv)$/.test(f)) return 'table';
  if (m === 'text/x-diff' || /\.(diff|patch)$/.test(f)) return 'code_diff';
  if (m === 'text/markdown' || /\.(md|markdown)$/.test(f)) return 'markdown';
  return 'file';
}

function parseTablePreview(text: string, maxRows = 100): { headers: string[]; rows: string[][]; totalRows: number } {
  const lines = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { headers: [], rows: [], totalRows: 0 };
  const delimiter = lines[0].includes('\t') && !lines[0].includes(',') ? '\t' : ',';
  const splitLine = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === delimiter && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };
  const headers = splitLine(lines[0]);
  const rows = lines.slice(1, maxRows + 1).map(splitLine);
  return { headers, rows, totalRows: Math.max(0, lines.length - 1) };
}

function computeDiffStats(text: string): { additions: number; deletions: number; files: string[] } {
  let additions = 0;
  let deletions = 0;
  const files = new Set<string>();
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('+++ b/')) {
      files.add(line.slice(6).trim());
    } else if (line.startsWith('diff --git ')) {
      const parts = line.split(/\s+/);
      if (parts[3]?.startsWith('b/')) files.add(parts[3].slice(2));
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      additions += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions += 1;
    }
  }
  return { additions, deletions, files: Array.from(files) };
}

function computeSimpleLineDiff(oldText: string, newText: string): {
  additions: number;
  deletions: number;
  hunks: Array<{ type: 'context' | 'add' | 'del'; oldLine: number | null; newLine: number | null; text: string }>;
} {
  const a = oldText.replace(/\r\n/g, '\n').split('\n');
  const b = newText.replace(/\r\n/g, '\n').split('\n');
  const maxLines = Math.max(a.length, b.length);
  const hunks: Array<{ type: 'context' | 'add' | 'del'; oldLine: number | null; newLine: number | null; text: string }> = [];
  let additions = 0;
  let deletions = 0;
  for (let i = 0; i < maxLines; i++) {
    const la = a[i];
    const lb = b[i];
    if (la === lb && la !== undefined) {
      hunks.push({ type: 'context', oldLine: i + 1, newLine: i + 1, text: la });
    } else {
      if (la !== undefined) {
        deletions += 1;
        hunks.push({ type: 'del', oldLine: i + 1, newLine: null, text: la });
      }
      if (lb !== undefined) {
        additions += 1;
        hunks.push({ type: 'add', oldLine: null, newLine: i + 1, text: lb });
      }
    }
  }
  return { additions, deletions, hunks };
}

function isTextPreviewable(mimeType: string, artifactType: string): boolean {
  return (
    mimeType.startsWith('text/') ||
    mimeType === 'application/json' ||
    artifactType === 'code_diff' ||
    artifactType === 'markdown' ||
    artifactType === 'table' ||
    artifactType === 'report'
  );
}

function sanitizeVirtualPath(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!cleaned.startsWith('/') || cleaned.includes('..') || cleaned.length > 300) {
    throw Object.assign(new Error('虚拟文件路径必须以 / 开头且不能包含 ..'), {
      statusCode: 400,
      code: 'invalid_virtual_path'
    });
  }
  return cleaned;
}

export async function registerArtifactVaultRoutes(app: FastifyInstance, deps: ArtifactVaultDeps): Promise<void> {
  const { pool, store } = deps;

  // 1. List layered artifacts (deliverables vs evidences)
  app.get('/api/artifacts', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const q = (req.query as { layer?: string; artifactType?: string; workOrderId?: string; projectId?: string }) || {};
    const params: unknown[] = [actor.companyId];
    let filterSql = '';

    if (q.layer && ['deliverable', 'evidence'].includes(q.layer)) {
      params.push(q.layer);
      filterSql += ` AND a.layer = $${params.length}`;
    }
    if (q.artifactType) {
      params.push(q.artifactType);
      filterSql += ` AND a.artifact_type = $${params.length}`;
    }
    if (q.workOrderId) {
      assertUuid(q.workOrderId, '工单 ID');
      params.push(q.workOrderId);
      filterSql += ` AND a.work_order_id = $${params.length}`;
    }
    if (q.projectId) {
      assertUuid(q.projectId, '项目 ID');
      params.push(q.projectId);
      filterSql += ` AND a.project_id = $${params.length}`;
    }
    if (!hasServiceFullVisibility(actor) && actor.employeeId) {
      params.push(actor.employeeId);
      const empIdx = params.length;
      params.push(actor.departmentId);
      const deptIdx = params.length;
      filterSql += ` AND (
        a.producer_id = $${empIdx}
        OR a.reviewer_id = $${empIdx}
        OR p.department_id = $${deptIdx}
        OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = COALESCE(a.project_id, w.project_id) AND pm.employee_id = $${empIdx})
      )`;
    }

    const res = await pool.query(
      `SELECT a.*,
              v.storage_driver, v.bucket, v.object_key, v.sha256, v.size_bytes::int AS size_bytes,
              v.filename, v.text_preview, v.diff_stats_json,
              p.name AS producer_name, p.code AS producer_code, p.title AS producer_title,
              r.name AS reviewer_name,
              w.code AS work_order_code, w.title AS work_order_title, w.status AS work_order_status,
              prj.code AS project_code, prj.name AS project_name,
              (SELECT count(*)::int FROM artifact_annotations an WHERE an.artifact_id = a.id AND an.status <> 'resolved') AS open_annotations_count,
              (SELECT count(*)::int FROM git_links gl WHERE gl.artifact_id = a.id OR (a.work_order_id IS NOT NULL AND gl.work_order_id = a.work_order_id)) AS git_links_count
       FROM artifacts a
       LEFT JOIN artifact_versions v ON v.id = a.latest_version_id
       LEFT JOIN employees p ON p.id = a.producer_id
       LEFT JOIN employees r ON r.id = a.reviewer_id
       LEFT JOIN work_orders w ON w.id = a.work_order_id
       LEFT JOIN projects prj ON prj.id = COALESCE(a.project_id, w.project_id)
       WHERE a.company_id = $1 ${filterSql}
       ORDER BY a.updated_at DESC`,
      params
    );

    return {
      storageDriver: store.driver,
      bucket: store.bucket,
      artifacts: res.rows
    };
  });

  // 2. Upload new artifact to S3/MinIO or content-addressed CAS
  app.post('/api/artifacts', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      title: z.string().min(2).max(160),
      description: z.string().max(1000).optional().default(''),
      layer: z.enum(['deliverable', 'evidence']).optional().default('deliverable'),
      artifactType: z.enum(['image', 'pdf', 'table', 'video', 'code_diff', 'markdown', 'report', 'file']).optional(),
      filename: z.string().min(1).max(200).optional().default('artifact.txt'),
      mimeType: z.string().min(3).max(120).optional().default('text/plain'),
      contentBase64: z.string().optional(),
      contentText: z.string().optional(),
      workOrderId: z.string().uuid().nullable().optional(),
      projectId: z.string().uuid().nullable().optional(),
      virtualPath: z.string().optional(),
      tags: z.array(z.string().min(1).max(40)).optional().default([])
    }).parse(req.body);

    if (body.contentBase64 === undefined && body.contentText === undefined) {
      return reply.code(400).send({ error: 'content_required', message: '必须提供 contentBase64 或 contentText' });
    }

    const rawBytes =
      body.contentBase64 !== undefined
        ? Buffer.from(body.contentBase64, 'base64')
        : Buffer.from(body.contentText ?? '', 'utf8');
    if (rawBytes.byteLength === 0) {
      return reply.code(400).send({ error: 'empty_artifact', message: '上传文件内容不能为空' });
    }
    if (rawBytes.byteLength > MAX_ARTIFACT_BYTES) {
      return reply.code(413).send({ error: 'artifact_too_large', message: '单个文件不能超过 15 MB' });
    }

    let resolvedProjectId = body.projectId ?? null;
    if (body.workOrderId) {
      const woRes = await pool.query(
        `SELECT id, project_id FROM work_orders WHERE id = $1 AND company_id = $2 LIMIT 1`,
        [body.workOrderId, actor.companyId]
      );
      if (!woRes.rowCount) {
        return reply.code(404).send({ error: 'work_order_not_found', message: '关联工单不存在或不属于当前公司' });
      }
      if (!resolvedProjectId && woRes.rows[0].project_id) resolvedProjectId = woRes.rows[0].project_id;
    }
    if (resolvedProjectId) {
      const pRes = await pool.query(`SELECT id FROM projects WHERE id = $1 AND company_id = $2 LIMIT 1`, [resolvedProjectId, actor.companyId]);
      if (!pRes.rowCount) {
        return reply.code(404).send({ error: 'project_not_found', message: '关联项目不存在或不属于当前公司' });
      }
    }

    const artifactType = body.artifactType ?? inferArtifactType(body.mimeType, body.filename);
    const sha256 = crypto.createHash('sha256').update(rawBytes).digest('hex');
    const safeFilename = body.filename.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_');
    const objectKey = `companies/${actor.companyId}/cas/${sha256.slice(0, 2)}/${sha256}`;

    const stored = await store.putObject({
      key: objectKey,
      body: rawBytes,
      contentType: body.mimeType
    });

    const textPreview = isTextPreviewable(body.mimeType, artifactType)
      ? rawBytes.toString('utf8').slice(0, 32000)
      : '';
    const diffStats = artifactType === 'code_diff' ? computeDiffStats(textPreview) : {};

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const aRes = await client.query(
        `INSERT INTO artifacts (company_id, work_order_id, project_id, layer, artifact_type, title, description, mime_type, current_version, producer_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9)
         RETURNING *`,
        [
          actor.companyId,
          body.workOrderId ?? null,
          resolvedProjectId,
          body.layer,
          artifactType,
          body.title.trim(),
          body.description.trim(),
          body.mimeType,
          actor.employeeId
        ]
      );
      const artifact = aRes.rows[0];

      const vRes = await client.query(
        `INSERT INTO artifact_versions (artifact_id, company_id, version_no, storage_driver, bucket, object_key, sha256, size_bytes, mime_type, filename, text_preview, diff_stats_json, uploaded_by)
         VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12)
         RETURNING *`,
        [
          artifact.id,
          actor.companyId,
          stored.driver,
          stored.bucket,
          stored.key,
          stored.sha256,
          stored.sizeBytes,
          body.mimeType,
          safeFilename,
          textPreview,
          JSON.stringify(diffStats),
          actor.employeeId
        ]
      );
      const version = vRes.rows[0];

      const updatedArtifact = await client.query(
        `UPDATE artifacts SET latest_version_id = $2 WHERE id = $1 RETURNING *`,
        [artifact.id, version.id]
      );

      let virtualFile = null;
      if (body.virtualPath) {
        const vPath = sanitizeVirtualPath(body.virtualPath);
        const vfRes = await client.query(
          `INSERT INTO virtual_files (company_id, project_id, virtual_path, artifact_id, sha256, mime_type, size_bytes, tags_json, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
           ON CONFLICT (company_id, virtual_path) DO UPDATE
           SET artifact_id = EXCLUDED.artifact_id, sha256 = EXCLUDED.sha256, mime_type = EXCLUDED.mime_type,
               size_bytes = EXCLUDED.size_bytes, tags_json = EXCLUDED.tags_json, updated_at = NOW()
           RETURNING *`,
          [actor.companyId, resolvedProjectId, vPath, artifact.id, stored.sha256, body.mimeType, stored.sizeBytes, JSON.stringify(body.tags), actor.employeeId]
        );
        virtualFile = vfRes.rows[0];
      }

      await appendServiceLedgerEvent(client, {
        companyId: actor.companyId,
        eventType: 'artifact.uploaded',
        actorId: actor.employeeId,
        entityType: 'artifact',
        entityId: artifact.id,
        payload: {
          title: artifact.title,
          layer: artifact.layer,
          artifactType,
          storageDriver: stored.driver,
          sha256: stored.sha256,
          sizeBytes: stored.sizeBytes,
          workOrderId: body.workOrderId ?? null
        }
      });

      await client.query('COMMIT');
      return reply.code(201).send({
        artifact: updatedArtifact.rows[0],
        version,
        virtualFile,
        contentUrl: `/api/artifacts/${artifact.id}/content`
      });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // 3. Get artifact detail + versions + annotations + git links + parsed table/diff preview
  app.get('/api/artifacts/:id', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '资产 ID');
    const aRes = await pool.query(
      `SELECT a.*,
              p.name AS producer_name, p.code AS producer_code, p.title AS producer_title, p.department_id AS producer_dept_id,
              r.name AS reviewer_name,
              w.code AS work_order_code, w.title AS work_order_title, w.status AS work_order_status,
              prj.code AS project_code, prj.name AS project_name
       FROM artifacts a
       LEFT JOIN employees p ON p.id = a.producer_id
       LEFT JOIN employees r ON r.id = a.reviewer_id
       LEFT JOIN work_orders w ON w.id = a.work_order_id
       LEFT JOIN projects prj ON prj.id = COALESCE(a.project_id, w.project_id)
       WHERE a.id = $1 AND a.company_id = $2
       LIMIT 1`,
      [id, actor.companyId]
    );
    if (!aRes.rowCount) return reply.code(404).send({ error: 'artifact_not_found', message: '资产不存在或不属于当前公司' });
    const artifact = aRes.rows[0];
    if (!hasServiceFullVisibility(actor) && actor.employeeId) {
      const pmRes = artifact.project_id
        ? await pool.query(`SELECT 1 FROM project_members WHERE project_id = $1 AND employee_id = $2 LIMIT 1`, [artifact.project_id, actor.employeeId])
        : null;
      const canView =
        artifact.producer_id === actor.employeeId ||
        artifact.reviewer_id === actor.employeeId ||
        (actor.departmentId && artifact.producer_dept_id === actor.departmentId) ||
        Boolean(pmRes?.rowCount);
      if (!canView) {
        return reply.code(403).send({ error: 'artifact_forbidden', message: '当前成员无权查看该部门/项目外的资产' });
      }
    }

    const [versionsRes, annotationsRes, linksRes] = await Promise.all([
      pool.query(
        `SELECT * FROM artifact_versions WHERE artifact_id = $1 AND company_id = $2 ORDER BY version_no DESC`,
        [id, actor.companyId]
      ),
      pool.query(
        `SELECT an.*, e.code AS author_code, e.title AS author_title, re.name AS routed_to_name
         FROM artifact_annotations an
         LEFT JOIN employees e ON e.id = an.author_employee_id
         LEFT JOIN employees re ON re.id = an.routed_to_employee_id
         WHERE an.artifact_id = $1 AND an.company_id = $2
         ORDER BY an.created_at DESC`,
        [id, actor.companyId]
      ),
      pool.query(
        `SELECT * FROM git_links
         WHERE company_id = $1 AND (artifact_id = $2 OR ($3::uuid IS NOT NULL AND work_order_id = $3::uuid))
         ORDER BY updated_at DESC`,
        [actor.companyId, id, artifact.work_order_id ?? null]
      )
    ]);

    const latestVersion = versionsRes.rows[0] || null;
    const preview: Record<string, unknown> = {
      contentUrl: `/api/artifacts/${id}/content`,
      artifactType: artifact.artifact_type,
      mimeType: latestVersion?.mime_type || artifact.mime_type
    };
    if (artifact.artifact_type === 'table' && latestVersion?.text_preview) {
      preview.table = parseTablePreview(String(latestVersion.text_preview));
    }
    if (artifact.artifact_type === 'code_diff' && latestVersion?.text_preview) {
      preview.diffStats = latestVersion.diff_stats_json || computeDiffStats(String(latestVersion.text_preview));
      preview.diffLines = String(latestVersion.text_preview).replace(/\r\n/g, '\n').split('\n').slice(0, 1200);
    }

    return {
      artifact,
      versions: versionsRes.rows,
      annotations: annotationsRes.rows,
      gitLinks: linksRes.rows,
      preview
    };
  });

  // 4. Stream raw content from S3/MinIO or CAS (supports ?version=N)
  app.get('/api/artifacts/:id/content', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '资产 ID');
    const requestedVersion = Number((req.query as { version?: string })?.version || 0);

    const vRes = requestedVersion > 0
      ? await pool.query(
          `SELECT * FROM artifact_versions WHERE artifact_id = $1 AND company_id = $2 AND version_no = $3 LIMIT 1`,
          [id, actor.companyId, requestedVersion]
        )
      : await pool.query(
          `SELECT * FROM artifact_versions WHERE artifact_id = $1 AND company_id = $2 ORDER BY version_no DESC LIMIT 1`,
          [id, actor.companyId]
        );
    if (!vRes.rowCount) {
      return reply.code(404).send({ error: 'artifact_version_not_found', message: '资产版本不存在' });
    }
    const ver = vRes.rows[0];
    const obj = await store.getObject(String(ver.object_key));
    if (!obj) {
      return reply.code(404).send({ error: 'object_missing', message: '对象存储中的文件内容已缺失' });
    }

    const mime = String(ver.mime_type || obj.contentType || 'application/octet-stream');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-artifact-sha256', String(ver.sha256));
    reply.header('x-storage-driver', String(ver.storage_driver));
    reply.header('cache-control', 'private, max-age=300');
    if (mime.includes('svg') || mime.includes('html')) {
      reply.header('content-security-policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox");
    }
    reply.type(mime);
    return reply.send(obj.body);
  });

  // 5. Upload new artifact version with optimistic concurrency check
  app.post('/api/artifacts/:id/versions', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '资产 ID');
    const body = z.object({
      filename: z.string().min(1).max(200).optional(),
      mimeType: z.string().min(3).max(120).optional(),
      contentBase64: z.string().optional(),
      contentText: z.string().optional(),
      expectedVersion: z.number().int().positive().optional()
    }).parse(req.body);

    const rawBytes =
      body.contentBase64 !== undefined
        ? Buffer.from(body.contentBase64, 'base64')
        : Buffer.from(body.contentText ?? '', 'utf8');
    if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_ARTIFACT_BYTES) {
      return reply.code(400).send({ error: 'invalid_size', message: '文件内容大小不合法（须在 1B 至 15MB 之间）' });
    }

    const sha256 = crypto.createHash('sha256').update(rawBytes).digest('hex');
    const objectKey = `companies/${actor.companyId}/cas/${sha256.slice(0, 2)}/${sha256}`;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const aRes = await client.query(
        `SELECT * FROM artifacts WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, actor.companyId]
      );
      if (!aRes.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'artifact_not_found' });
      }
      const art = aRes.rows[0];
      if (body.expectedVersion !== undefined && Number(art.version) !== body.expectedVersion) {
        await client.query('ROLLBACK');
        return reply.code(409).send({
          error: 'version_conflict',
          message: `资产已被他人更新（当前版本 v${art.version}，提交版本 v${body.expectedVersion}），请刷新后重试`
        });
      }

      const mimeType = body.mimeType || String(art.mime_type);
      const stored = await store.putObject({ key: objectKey, body: rawBytes, contentType: mimeType });
      const nextVer = Number(art.current_version) + 1;
      const textPreview = isTextPreviewable(mimeType, String(art.artifact_type))
        ? rawBytes.toString('utf8').slice(0, 32000)
        : '';
      const diffStats = art.artifact_type === 'code_diff' ? computeDiffStats(textPreview) : {};
      const filename = (body.filename || `v${nextVer}.bin`).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_');

      const vRes = await client.query(
        `INSERT INTO artifact_versions (artifact_id, company_id, version_no, storage_driver, bucket, object_key, sha256, size_bytes, mime_type, filename, text_preview, diff_stats_json, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13)
         RETURNING *`,
        [id, actor.companyId, nextVer, stored.driver, stored.bucket, stored.key, stored.sha256, stored.sizeBytes, mimeType, filename, textPreview, JSON.stringify(diffStats), actor.employeeId]
      );
      const updated = await client.query(
        `UPDATE artifacts
         SET current_version = $2, latest_version_id = $3, mime_type = $4, version = version + 1, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [id, nextVer, vRes.rows[0].id, mimeType]
      );
      await appendServiceLedgerEvent(client, {
        companyId: actor.companyId,
        eventType: 'artifact.version_uploaded',
        actorId: actor.employeeId,
        entityType: 'artifact',
        entityId: id,
        payload: { versionNo: nextVer, sha256: stored.sha256, sizeBytes: stored.sizeBytes }
      });
      await client.query('COMMIT');
      return reply.code(201).send({ artifact: updated.rows[0], version: vRes.rows[0] });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // 6. Compare two text/code versions with line-level diff
  app.get('/api/artifacts/:id/diff', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '资产 ID');
    const q = (req.query as { from?: string; to?: string }) || {};
    const fromVer = Number(q.from || 1);
    const toVer = Number(q.to || 2);
    const res = await pool.query(
      `SELECT version_no, text_preview, sha256, created_at
       FROM artifact_versions
       WHERE artifact_id = $1 AND company_id = $2 AND version_no IN ($3, $4)`,
      [id, actor.companyId, fromVer, toVer]
    );
    const vFrom = res.rows.find((r) => Number(r.version_no) === fromVer);
    const vTo = res.rows.find((r) => Number(r.version_no) === toVer);
    if (!vFrom || !vTo) {
      return reply.code(404).send({ error: 'version_not_found', message: '指定的对比版本不存在' });
    }
    const diff = computeSimpleLineDiff(String(vFrom.text_preview || ''), String(vTo.text_preview || ''));
    return { fromVersion: fromVer, toVersion: toVer, ...diff };
  });

  // 7. Create image region / code line annotation & optionally auto-route rework back to execution session
  app.post('/api/artifacts/:id/annotations', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '资产 ID');
    const body = z.object({
      annotationType: z.enum(['region', 'line', 'general']).optional().default('region'),
      region: z.object({
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        w: z.number().min(0).max(1),
        h: z.number().min(0).max(1),
        page: z.number().int().positive().optional()
      }).optional(),
      lineRange: z.object({
        file: z.string().max(200).optional(),
        startLine: z.number().int().positive(),
        endLine: z.number().int().positive()
      }).optional(),
      comment: z.string().min(2).max(2000),
      routeRework: z.boolean().optional().default(true)
    }).parse(req.body);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const aRes = await client.query(
        `SELECT a.*, w.code AS work_order_code, w.title AS work_order_title, w.assignee_id AS wo_assignee_id, w.status AS wo_status
         FROM artifacts a
         LEFT JOIN work_orders w ON w.id = a.work_order_id
         WHERE a.id = $1 AND a.company_id = $2
         FOR UPDATE OF a`,
        [id, actor.companyId]
      );
      if (!aRes.rowCount) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'artifact_not_found' });
      }
      const art = aRes.rows[0];
      const targetEmployeeId = (art.wo_assignee_id || art.producer_id || null) as string | null;
      const shouldRouteRework = Boolean(body.routeRework && (art.work_order_id || targetEmployeeId));
      const annStatus = shouldRouteRework ? 'routed_rework' : 'open';

      const anRes = await client.query(
        `INSERT INTO artifact_annotations (
           artifact_id, version_id, company_id, work_order_id, author_employee_id, author_name,
           annotation_type, region_json, line_range_json, comment, status, routed_to_employee_id
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12)
         RETURNING *`,
        [
          id,
          art.latest_version_id,
          actor.companyId,
          art.work_order_id ?? null,
          actor.employeeId,
          actor.employeeName,
          body.annotationType,
          JSON.stringify(body.region ?? {}),
          JSON.stringify(body.lineRange ?? {}),
          body.comment.trim(),
          annStatus,
          shouldRouteRework ? targetEmployeeId : null
        ]
      );

      let workOrderReopened = false;
      if (shouldRouteRework) {
        await client.query(
          `UPDATE artifacts SET review_status = 'rework_requested', updated_at = NOW() WHERE id = $1`,
          [id]
        );
        if (art.work_order_id && art.wo_status && art.wo_status !== 'delivered') {
          await client.query(
            `UPDATE work_orders
             SET status = CASE WHEN status = 'in_review' THEN 'rejected' ELSE status END,
                 reject_count = CASE WHEN status = 'in_review' THEN reject_count + 1 ELSE reject_count END,
                 last_heartbeat_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1 AND company_id = $2`,
            [art.work_order_id, actor.companyId]
          );
          workOrderReopened = art.wo_status === 'in_review';
        }
        if (targetEmployeeId) {
          const coordText = body.region
            ? `区域 (${Math.round(body.region.x * 100)}%, ${Math.round(body.region.y * 100)}%)`
            : body.lineRange
              ? `第 ${body.lineRange.startLine}-${body.lineRange.endLine} 行`
              : '全文';
          await createServiceInboxItem(client, {
            companyId: actor.companyId,
            recipientEmployeeId: targetEmployeeId,
            category: 'review',
            entityType: art.work_order_id ? 'work_order' : 'artifact',
            entityId: String(art.work_order_id || id),
            title: `批注返工：${art.title}（${coordText}）`,
            summary: `${actor.employeeName} 批注：${body.comment.trim().slice(0, 160)}`,
            priority: 'high',
            metadata: { artifactId: id, annotationId: anRes.rows[0].id, region: body.region, lineRange: body.lineRange }
          });
        }
      }

      await appendServiceLedgerEvent(client, {
        companyId: actor.companyId,
        eventType: shouldRouteRework ? 'artifact.annotation_rework_routed' : 'artifact.annotation_created',
        actorId: actor.employeeId,
        entityType: 'artifact',
        entityId: id,
        payload: {
          annotationId: anRes.rows[0].id,
          annotationType: body.annotationType,
          workOrderId: art.work_order_id ?? null,
          routedToEmployeeId: shouldRouteRework ? targetEmployeeId : null,
          workOrderReopened
        }
      });

      await client.query('COMMIT');
      return reply.code(201).send({
        annotation: anRes.rows[0],
        routedRework: shouldRouteRework,
        routedToEmployeeId: shouldRouteRework ? targetEmployeeId : null,
        workOrderReopened
      });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  app.post('/api/artifacts/:id/annotations/:annotationId/resolve', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, '资产 ID');
    const annId = assertUuid((req.params as { annotationId: string }).annotationId, '批注 ID');
    const upd = await pool.query(
      `UPDATE artifact_annotations SET status = 'resolved', resolved_at = NOW()
       WHERE id = $1 AND artifact_id = $2 AND company_id = $3
       RETURNING *`,
      [annId, id, actor.companyId]
    );
    if (!upd.rowCount) return reply.code(404).send({ error: 'annotation_not_found' });
    const openLeft = await pool.query(
      `SELECT count(*)::int AS c FROM artifact_annotations WHERE artifact_id = $1 AND company_id = $2 AND status <> 'resolved'`,
      [id, actor.companyId]
    );
    if (Number(openLeft.rows[0]?.c || 0) === 0) {
      await pool.query(`UPDATE artifacts SET review_status = 'approved', updated_at = NOW() WHERE id = $1`, [id]);
    }
    return { annotation: upd.rows[0], remainingOpen: Number(openLeft.rows[0]?.c || 0) };
  });

  // 8. Unified Content-Addressed Virtual File Space (Spacedrive-style)
  app.get('/api/virtual-files', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const q = (req.query as { prefix?: string; projectId?: string }) || {};
    const params: unknown[] = [actor.companyId];
    let filterSql = '';
    if (q.prefix) {
      params.push(`${q.prefix.replace(/%/g, '\\%')}%`);
      filterSql += ` AND vf.virtual_path LIKE $${params.length}`;
    }
    if (q.projectId) {
      assertUuid(q.projectId, '项目 ID');
      params.push(q.projectId);
      filterSql += ` AND vf.project_id = $${params.length}`;
    }
    const res = await pool.query(
      `SELECT vf.*, a.title AS artifact_title, a.layer, a.artifact_type, a.current_version,
              p.code AS project_code, p.name AS project_name
       FROM virtual_files vf
       LEFT JOIN artifacts a ON a.id = vf.artifact_id
       LEFT JOIN projects p ON p.id = vf.project_id
       WHERE vf.company_id = $1 ${filterSql}
       ORDER BY vf.virtual_path ASC`,
      params
    );
    return { files: res.rows };
  });

  app.post('/api/virtual-files/mount', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      artifactId: z.string().uuid(),
      virtualPath: z.string().min(2).max(300),
      projectId: z.string().uuid().nullable().optional(),
      tags: z.array(z.string().min(1).max(40)).optional().default([])
    }).parse(req.body);

    const vPath = sanitizeVirtualPath(body.virtualPath);
    const aRes = await pool.query(
      `SELECT a.id, a.project_id, a.mime_type, v.sha256, v.size_bytes
       FROM artifacts a
       JOIN artifact_versions v ON v.id = a.latest_version_id
       WHERE a.id = $1 AND a.company_id = $2 LIMIT 1`,
      [body.artifactId, actor.companyId]
    );
    if (!aRes.rowCount) return reply.code(404).send({ error: 'artifact_not_found' });
    const art = aRes.rows[0];
    const res = await pool.query(
      `INSERT INTO virtual_files (company_id, project_id, virtual_path, artifact_id, sha256, mime_type, size_bytes, tags_json, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
       ON CONFLICT (company_id, virtual_path) DO UPDATE
       SET artifact_id = EXCLUDED.artifact_id, sha256 = EXCLUDED.sha256, mime_type = EXCLUDED.mime_type,
           size_bytes = EXCLUDED.size_bytes, tags_json = EXCLUDED.tags_json, updated_at = NOW()
       RETURNING *`,
      [actor.companyId, body.projectId ?? art.project_id ?? null, vPath, art.id, art.sha256, art.mime_type, art.size_bytes, JSON.stringify(body.tags), actor.employeeId]
    );
    return reply.code(201).send({ file: res.rows[0] });
  });

  // 9. GitHub / GitLab / Gitee PR & CI Links + CI Status Writeback
  app.get('/api/git-links', async (req) => {
    const actor = await resolveServiceActor(pool, req);
    const q = (req.query as { workOrderId?: string }) || {};
    const params: unknown[] = [actor.companyId];
    let filterSql = '';
    if (q.workOrderId) {
      assertUuid(q.workOrderId, '工单 ID');
      params.push(q.workOrderId);
      filterSql += ` AND gl.work_order_id = $${params.length}`;
    }
    const res = await pool.query(
      `SELECT gl.*, w.code AS work_order_code, w.title AS work_order_title, a.title AS artifact_title
       FROM git_links gl
       LEFT JOIN work_orders w ON w.id = gl.work_order_id
       LEFT JOIN artifacts a ON a.id = gl.artifact_id
       WHERE gl.company_id = $1 ${filterSql}
       ORDER BY gl.updated_at DESC`,
      params
    );
    return { gitLinks: res.rows };
  });

  app.post('/api/git-links', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const body = z.object({
      provider: z.enum(['github', 'gitlab', 'gitee']),
      repoFullName: z.string().min(3).max(160),
      branchName: z.string().max(160).optional().default(''),
      prNumber: z.number().int().positive().nullable().optional(),
      prUrl: z.string().max(500).optional().default(''),
      commitSha: z.string().max(64).optional().default(''),
      workOrderId: z.string().uuid().nullable().optional(),
      artifactId: z.string().uuid().nullable().optional(),
      ciStatus: z.enum(['pending', 'running', 'success', 'failure']).optional().default('pending'),
      ciSummary: z.string().max(500).optional().default('')
    }).parse(req.body);

    if (body.workOrderId) {
      const woCheck = await pool.query(`SELECT id FROM work_orders WHERE id = $1 AND company_id = $2 LIMIT 1`, [body.workOrderId, actor.companyId]);
      if (!woCheck.rowCount) return reply.code(404).send({ error: 'work_order_not_found', message: '关联工单不属于当前公司' });
    }
    if (body.artifactId) {
      const artCheck = await pool.query(`SELECT id FROM artifacts WHERE id = $1 AND company_id = $2 LIMIT 1`, [body.artifactId, actor.companyId]);
      if (!artCheck.rowCount) return reply.code(404).send({ error: 'artifact_not_found', message: '关联资产不属于当前公司' });
    }

    const created = await pool.query(
      `INSERT INTO git_links (company_id, work_order_id, artifact_id, provider, repo_full_name, branch_name, pr_number, pr_url, commit_sha, ci_status, ci_summary)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [
        actor.companyId,
        body.workOrderId ?? null,
        body.artifactId ?? null,
        body.provider,
        body.repoFullName.trim(),
        body.branchName.trim(),
        body.prNumber ?? null,
        body.prUrl.trim(),
        body.commitSha.trim(),
        body.ciStatus,
        body.ciSummary.trim()
      ]
    );
    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'git_link.created',
      actorId: actor.employeeId,
      entityType: 'git_link',
      entityId: created.rows[0].id,
      payload: { provider: body.provider, repo: body.repoFullName, prNumber: body.prNumber ?? null }
    });
    return reply.code(201).send({ gitLink: created.rows[0] });
  });

  app.post('/api/git-links/:id/sync-ci', async (req, reply) => {
    const actor = await resolveServiceActor(pool, req);
    const id = assertUuid((req.params as { id: string }).id, 'Git 关联 ID');
    const body = z.object({
      ciStatus: z.enum(['pending', 'running', 'success', 'failure']),
      ciSummary: z.string().min(1).max(500),
      commitSha: z.string().max(64).optional(),
      checks: z.array(z.object({
        name: z.string(),
        status: z.enum(['passed', 'blocked', 'error', 'pending']),
        durationMs: z.number().int().nonnegative().optional()
      })).optional().default([])
    }).parse(req.body);

    const existing = await pool.query(`SELECT * FROM git_links WHERE id = $1 AND company_id = $2`, [id, actor.companyId]);
    if (!existing.rowCount) return reply.code(404).send({ error: 'git_link_not_found' });
    const link = existing.rows[0];

    let remoteWriteback: { attempted: boolean; ok: boolean; detail: string } = {
      attempted: false,
      ok: false,
      detail: '未配置远端 Git API Token，已写入本地 CI 状态账本'
    };

    const sha = body.commitSha || String(link.commit_sha || '');
    if (link.provider === 'github' && process.env.GITHUB_STATUS_TOKEN && sha && link.repo_full_name.includes('/')) {
      remoteWriteback.attempted = true;
      try {
        const ghState = body.ciStatus === 'success' ? 'success' : body.ciStatus === 'failure' ? 'failure' : 'pending';
        const res = await fetch(`https://api.github.com/repos/${link.repo_full_name}/statuses/${encodeURIComponent(sha)}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.GITHUB_STATUS_TOKEN}`,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            state: ghState,
            context: 'agenment/quality-gates',
            description: body.ciSummary.slice(0, 140)
          }),
          signal: AbortSignal.timeout(8000)
        });
        remoteWriteback = { attempted: true, ok: res.ok, detail: `GitHub Commit Status HTTP ${res.status}` };
      } catch (err) {
        remoteWriteback = { attempted: true, ok: false, detail: err instanceof Error ? err.message : 'github_error' };
      }
    }

    const updated = await pool.query(
      `UPDATE git_links
       SET ci_status = $3, ci_summary = $4, commit_sha = COALESCE(NULLIF($5, ''), commit_sha),
           checks_json = $6::jsonb, synced_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND company_id = $2
       RETURNING *`,
      [id, actor.companyId, body.ciStatus, body.ciSummary, sha, JSON.stringify(body.checks)]
    );

    await appendServiceLedgerEvent(pool, {
      companyId: actor.companyId,
      eventType: 'git_link.ci_synced',
      actorId: actor.employeeId,
      entityType: 'git_link',
      entityId: id,
      payload: { provider: link.provider, repo: link.repo_full_name, ciStatus: body.ciStatus, remoteWriteback }
    });

    return { gitLink: updated.rows[0], remoteWriteback };
  });
}
