import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export interface ObjectStorePutInput {
  key: string;
  body: Buffer;
  contentType: string;
}

export interface ObjectStorePutResult {
  driver: 's3' | 'local_cas';
  bucket: string;
  key: string;
  sha256: string;
  sizeBytes: number;
}

export interface ObjectStoreClient {
  readonly driver: 's3' | 'local_cas';
  readonly bucket: string;
  readonly endpoint: string;
  ensureBucket(): Promise<void>;
  putObject(input: ObjectStorePutInput): Promise<ObjectStorePutResult>;
  getObject(key: string): Promise<{ body: Buffer; contentType: string } | null>;
  deleteObject(key: string): Promise<void>;
  healthCheck(): Promise<boolean>;
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeS3Path(key: string): string {
  return key
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

/**
 * Pure Node.js S3-compatible client (AWS Signature V4) with zero native addons.
 * Works directly with MinIO in Docker Compose / K8s and any S3-compatible object store.
 */
export class S3CompatibleObjectStore implements ObjectStoreClient {
  readonly driver = 's3' as const;
  readonly bucket: string;
  readonly endpoint: string;
  private readonly accessKey: string;
  private readonly secretKey: string;
  private readonly region: string;
  private bucketEnsured = false;

  constructor(opts: {
    endpoint: string;
    accessKey: string;
    secretKey: string;
    bucket: string;
    region?: string;
  }) {
    this.endpoint = opts.endpoint.replace(/\/$/, '');
    this.accessKey = opts.accessKey;
    this.secretKey = opts.secretKey;
    this.bucket = opts.bucket;
    this.region = opts.region || 'us-east-1';
  }

  private signRequest(params: {
    method: string;
    pathname: string;
    payloadHash: string;
    contentType?: string;
  }): { url: string; headers: Record<string, string> } {
    const parsed = new URL(`${this.endpoint}${params.pathname}`);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const host = parsed.host;

    const canonicalHeadersMap: Record<string, string> = {
      host,
      'x-amz-content-sha256': params.payloadHash,
      'x-amz-date': amzDate
    };
    if (params.contentType) {
      canonicalHeadersMap['content-type'] = params.contentType;
    }

    const sortedKeys = Object.keys(canonicalHeadersMap).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${canonicalHeadersMap[k]}\n`).join('');
    const signedHeaders = sortedKeys.join(';');

    const canonicalRequest = [
      params.method.toUpperCase(),
      parsed.pathname,
      '',
      canonicalHeaders,
      signedHeaders,
      params.payloadHash
    ].join('\n');

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest)
    ].join('\n');

    const kDate = hmacSha256(`AWS4${this.secretKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.region);
    const kService = hmacSha256(kRegion, 's3');
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

    const headers: Record<string, string> = {
      'x-amz-date': amzDate,
      'x-amz-content-sha256': params.payloadHash,
      Authorization: `AWS4-HMAC-SHA256 Credential=${this.accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
    };
    if (params.contentType) headers['content-type'] = params.contentType;

    return { url: parsed.toString(), headers };
  }

  async ensureBucket(): Promise<void> {
    if (this.bucketEnsured) return;
    const headReq = this.signRequest({
      method: 'HEAD',
      pathname: `/${encodeURIComponent(this.bucket)}`,
      payloadHash: sha256Hex('')
    });
    const headRes = await fetch(headReq.url, {
      method: 'HEAD',
      headers: headReq.headers,
      signal: AbortSignal.timeout(5000)
    });
    if (headRes.ok) {
      this.bucketEnsured = true;
      return;
    }
    const putReq = this.signRequest({
      method: 'PUT',
      pathname: `/${encodeURIComponent(this.bucket)}`,
      payloadHash: sha256Hex('')
    });
    const putRes = await fetch(putReq.url, {
      method: 'PUT',
      headers: putReq.headers,
      signal: AbortSignal.timeout(5000)
    });
    if (!putRes.ok && putRes.status !== 409) {
      const txt = await putRes.text().catch(() => '');
      throw new Error(`S3 ensureBucket failed (${putRes.status}): ${txt.slice(0, 200)}`);
    }
    this.bucketEnsured = true;
  }

  async putObject(input: ObjectStorePutInput): Promise<ObjectStorePutResult> {
    await this.ensureBucket();
    const sha256 = sha256Hex(input.body);
    const signed = this.signRequest({
      method: 'PUT',
      pathname: `/${encodeURIComponent(this.bucket)}/${encodeS3Path(input.key)}`,
      payloadHash: sha256,
      contentType: input.contentType
    });
    const res = await fetch(signed.url, {
      method: 'PUT',
      headers: signed.headers,
      body: new Uint8Array(input.body),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`S3 putObject failed (${res.status}): ${txt.slice(0, 200)}`);
    }
    return {
      driver: 's3',
      bucket: this.bucket,
      key: input.key,
      sha256,
      sizeBytes: input.body.byteLength
    };
  }

  async getObject(key: string): Promise<{ body: Buffer; contentType: string } | null> {
    const signed = this.signRequest({
      method: 'GET',
      pathname: `/${encodeURIComponent(this.bucket)}/${encodeS3Path(key)}`,
      payloadHash: sha256Hex('')
    });
    const res = await fetch(signed.url, {
      method: 'GET',
      headers: signed.headers,
      signal: AbortSignal.timeout(15000)
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`S3 getObject failed (${res.status})`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      body: buf,
      contentType: res.headers.get('content-type') || 'application/octet-stream'
    };
  }

  async deleteObject(key: string): Promise<void> {
    const signed = this.signRequest({
      method: 'DELETE',
      pathname: `/${encodeURIComponent(this.bucket)}/${encodeS3Path(key)}`,
      payloadHash: sha256Hex('')
    });
    await fetch(signed.url, {
      method: 'DELETE',
      headers: signed.headers,
      signal: AbortSignal.timeout(8000)
    }).catch(() => undefined);
  }

  async healthCheck(): Promise<boolean> {
    try {
      await this.ensureBucket();
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Local content-addressed storage fallback (used automatically in isolated unit tests when S3_ENDPOINT is unset).
 */
export class LocalCasObjectStore implements ObjectStoreClient {
  readonly driver = 'local_cas' as const;
  readonly bucket: string;
  readonly endpoint: string;
  private readonly rootDir: string;

  constructor(rootDir?: string, bucket = 'agenment-artifacts') {
    this.rootDir = path.resolve(rootDir || path.join(os.tmpdir(), 'agenment-artifact-cas'));
    this.bucket = bucket;
    this.endpoint = `file://${this.rootDir}`;
  }

  private resolveSafePath(key: string): string {
    const safeKey = key.replace(/[^a-zA-Z0-9._/-]/g, '_').replace(/\.\.+/g, '_');
    const resolved = path.resolve(this.rootDir, this.bucket, safeKey);
    const base = path.resolve(this.rootDir, this.bucket);
    if (!resolved.startsWith(base + path.sep) && resolved !== base) {
      throw new Error('Invalid object storage key');
    }
    return resolved;
  }

  async ensureBucket(): Promise<void> {
    await fs.mkdir(path.resolve(this.rootDir, this.bucket), { recursive: true });
  }

  async putObject(input: ObjectStorePutInput): Promise<ObjectStorePutResult> {
    await this.ensureBucket();
    const target = this.resolveSafePath(input.key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, input.body);
    await fs.writeFile(`${target}.meta.json`, JSON.stringify({ contentType: input.contentType }));
    return {
      driver: 'local_cas',
      bucket: this.bucket,
      key: input.key,
      sha256: sha256Hex(input.body),
      sizeBytes: input.body.byteLength
    };
  }

  async getObject(key: string): Promise<{ body: Buffer; contentType: string } | null> {
    const target = this.resolveSafePath(key);
    try {
      const body = await fs.readFile(target);
      let contentType = 'application/octet-stream';
      try {
        const meta = JSON.parse(await fs.readFile(`${target}.meta.json`, 'utf8')) as { contentType?: string };
        if (meta.contentType) contentType = meta.contentType;
      } catch {
        // ignore
      }
      return { body, contentType };
    } catch {
      return null;
    }
  }

  async deleteObject(key: string): Promise<void> {
    const target = this.resolveSafePath(key);
    await fs.rm(target, { force: true }).catch(() => undefined);
    await fs.rm(`${target}.meta.json`, { force: true }).catch(() => undefined);
  }

  async healthCheck(): Promise<boolean> {
    try {
      await this.ensureBucket();
      return true;
    } catch {
      return false;
    }
  }
}

export async function createObjectStore(opts?: {
  endpoint?: string;
  accessKey?: string;
  secretKey?: string;
  bucket?: string;
  region?: string;
  localCasDir?: string;
}): Promise<ObjectStoreClient> {
  const endpoint = (opts?.endpoint ?? process.env.S3_ENDPOINT ?? '').trim();
  const bucket = (opts?.bucket ?? process.env.S3_BUCKET ?? 'agenment-artifacts').trim();
  if (endpoint) {
    const s3 = new S3CompatibleObjectStore({
      endpoint,
      accessKey: (opts?.accessKey ?? process.env.S3_ACCESS_KEY ?? 'agenment_s3').trim(),
      secretKey: (opts?.secretKey ?? process.env.S3_SECRET_KEY ?? 'agenment_s3_secret').trim(),
      bucket,
      region: (opts?.region ?? process.env.S3_REGION ?? 'us-east-1').trim()
    });
    for (let attempt = 0; attempt < 8; attempt++) {
      if (await s3.healthCheck()) return s3;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const cas = new LocalCasObjectStore(opts?.localCasDir ?? process.env.ARTIFACT_CAS_DIR, bucket);
  await cas.ensureBucket();
  return cas;
}
