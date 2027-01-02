import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import WebSocket from 'ws';
import {
  createRateLimiter,
  registerServiceProbes,
  signGatewayAssertion,
  type GatewayPrincipal,
  type RateLimiter
} from '@agenment/service-kit';

const COOKIE_NAME = 'agenment_session';

export interface GatewayConfig {
  identityAuthUrl: string;
  ledgerRealtimeUrl: string;
  artifactVaultUrl: string;
  runtimeExecUrl: string;
  orgDirectoryUrl: string;
  collabChannelUrl: string;
  orchestrationUrl: string;
  knowledgeMemoryUrl: string;
  modelGatewayUrl: string;
  integrationBridgeUrl: string;
  coreApiUrl: string;
  redisUrl?: string;
  tenantRateLimitPerMin?: number;
  userRateLimitPerMin?: number;
}

export interface BuiltGatewayApp {
  app: FastifyInstance;
  rateLimiter: RateLimiter;
}

function getAuthMode(): 'demo' | 'production' {
  const raw = (process.env.AGENMENT_AUTH_MODE || 'demo').trim().toLowerCase();
  return raw === 'production' || raw === 'strict' ? 'production' : 'demo';
}

function extractSessionToken(req: FastifyRequest): string | null {
  const auth = (req.headers.authorization || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) {
    const t = auth.slice(7).trim();
    if (t.startsWith('agm_')) return t;
  }
  const q = ((req.query as Record<string, string | undefined>)?.token || '').trim();
  if (q.startsWith('agm_')) return q;
  const cookieHeader = req.headers.cookie || '';
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === COOKIE_NAME) {
      const v = decodeURIComponent(part.slice(idx + 1).trim());
      if (v) return v;
    }
  }
  return null;
}

export function resolveUpstreamTarget(pathname: string, cfg: GatewayConfig): { service: string; baseUrl: string } {
  if (
    pathname === '/api/auth/register' ||
    pathname === '/api/auth/login' ||
    pathname === '/api/auth/logout' ||
    pathname === '/api/auth/me' ||
    pathname === '/api/auth/sessions' ||
    pathname === '/api/auth/sessions/revoke-all' ||
    pathname.startsWith('/api/auth/sso/') ||
    pathname.startsWith('/api/invitations') ||
    pathname.startsWith('/api/memberships') ||
    pathname.startsWith('/api/delegations') ||
    pathname.startsWith('/api/approval-chains') ||
    /^\/api\/companies\/[^/]+\/invitations/.test(pathname)
  ) {
    return { service: 'identity-auth-svc', baseUrl: cfg.identityAuthUrl };
  }

  if (
    pathname === '/api/building/snapshot' ||
    pathname === '/api/inbox' ||
    pathname.startsWith('/api/inbox/') ||
    pathname.startsWith('/api/notifications/') ||
    pathname === '/api/ledger' ||
    pathname.startsWith('/api/ledger/') ||
    pathname.startsWith('/ws/')
  ) {
    return { service: 'ledger-realtime-svc', baseUrl: cfg.ledgerRealtimeUrl };
  }

  if (
    pathname === '/api/artifacts' ||
    pathname.startsWith('/api/artifacts/') ||
    pathname === '/api/virtual-files' ||
    pathname.startsWith('/api/virtual-files/') ||
    pathname === '/api/git-links' ||
    pathname.startsWith('/api/git-links/')
  ) {
    return { service: 'artifact-vault-svc', baseUrl: cfg.artifactVaultUrl };
  }

  if (
    pathname === '/api/runtime/repos' ||
    pathname.startsWith('/api/runtime/repos/') ||
    pathname === '/api/runtime/worktrees' ||
    pathname.startsWith('/api/runtime/worktrees/') ||
    pathname === '/api/runtime/gates' ||
    pathname.startsWith('/api/runtime/gates/') ||
    pathname === '/api/runtime/queue' ||
    pathname.startsWith('/api/runtime/queue/') ||
    pathname.startsWith('/api/runtime/sessions/') ||
    pathname.startsWith('/api/runtime/handoffs/') ||
    pathname === '/api/runtime/desktops' ||
    pathname.startsWith('/api/runtime/desktops/') ||
    /^\/api\/runtime\/work-orders\/[^/]+\/run-gates/.test(pathname)
  ) {
    return { service: 'runtime-exec-svc', baseUrl: cfg.runtimeExecUrl };
  }

  if (
    pathname === '/api/channels' ||
    pathname.startsWith('/api/channels/') ||
    pathname === '/api/discussions' ||
    pathname.startsWith('/api/discussions/') ||
    /^\/api\/work-orders\/[^/]+\/comments$/.test(pathname)
  ) {
    return { service: 'collab-channel-svc', baseUrl: cfg.collabChannelUrl };
  }

  if (pathname.startsWith('/api/orchestration/')) {
    return { service: 'orchestration-svc', baseUrl: cfg.orchestrationUrl };
  }

  if (
    pathname.startsWith('/api/memory/graph') ||
    pathname === '/api/skills' ||
    pathname.startsWith('/api/skills/') ||
    pathname === '/api/mcp-servers' ||
    pathname.startsWith('/api/mcp-servers/') ||
    pathname === '/api/tool-grants' ||
    pathname.startsWith('/api/tool-grants/')
  ) {
    return { service: 'knowledge-memory-svc', baseUrl: cfg.knowledgeMemoryUrl };
  }

  if (pathname.startsWith('/api/gateway-policy/')) {
    return { service: 'model-gateway-svc', baseUrl: cfg.modelGatewayUrl };
  }

  if (pathname.startsWith('/api/integrations/') || pathname.startsWith('/api/companion/')) {
    return { service: 'integration-bridge-svc', baseUrl: cfg.integrationBridgeUrl };
  }

  if (
    pathname === '/api/schedules' ||
    pathname.startsWith('/api/schedules/') ||
    pathname === '/api/virtual-teams' ||
    pathname.startsWith('/api/virtual-teams/') ||
    pathname === '/api/org/summary'
  ) {
    return { service: 'org-directory-svc', baseUrl: cfg.orgDirectoryUrl };
  }

  return { service: 'core-api-svc', baseUrl: cfg.coreApiUrl };
}

function isPublicAuthPath(pathname: string): boolean {
  return (
    pathname === '/api/auth/login' ||
    pathname === '/api/auth/register' ||
    pathname === '/api/auth/logout' ||
    pathname === '/api/auth/me' ||
    pathname.startsWith('/api/auth/sso/') ||
    pathname.startsWith('/api/webhooks/') ||
    pathname === '/api/feishu/events' ||
    pathname === '/healthz' ||
    pathname === '/readyz'
  );
}

export async function buildGatewayApp(configInput?: Partial<GatewayConfig>): Promise<BuiltGatewayApp> {
  const coreApiUrl = (configInput?.coreApiUrl || process.env.CORE_API_URL || 'http://127.0.0.1:3103').replace(/\/$/, '');
  const cfg: GatewayConfig = {
    identityAuthUrl: (configInput?.identityAuthUrl || process.env.IDENTITY_AUTH_URL || 'http://127.0.0.1:3101').replace(/\/$/, ''),
    ledgerRealtimeUrl: (configInput?.ledgerRealtimeUrl || process.env.LEDGER_REALTIME_URL || 'http://127.0.0.1:3102').replace(/\/$/, ''),
    artifactVaultUrl: (configInput?.artifactVaultUrl || process.env.ARTIFACT_VAULT_URL || coreApiUrl).replace(/\/$/, ''),
    runtimeExecUrl: (configInput?.runtimeExecUrl || process.env.RUNTIME_EXEC_URL || coreApiUrl).replace(/\/$/, ''),
    orgDirectoryUrl: (configInput?.orgDirectoryUrl || process.env.ORG_DIRECTORY_URL || coreApiUrl).replace(/\/$/, ''),
    collabChannelUrl: (configInput?.collabChannelUrl || process.env.COLLAB_CHANNEL_URL || coreApiUrl).replace(/\/$/, ''),
    orchestrationUrl: (configInput?.orchestrationUrl || process.env.ORCHESTRATION_URL || coreApiUrl).replace(/\/$/, ''),
    knowledgeMemoryUrl: (configInput?.knowledgeMemoryUrl || process.env.KNOWLEDGE_MEMORY_URL || coreApiUrl).replace(/\/$/, ''),
    modelGatewayUrl: (configInput?.modelGatewayUrl || process.env.MODEL_GATEWAY_URL || coreApiUrl).replace(/\/$/, ''),
    integrationBridgeUrl: (configInput?.integrationBridgeUrl || process.env.INTEGRATION_BRIDGE_URL || coreApiUrl).replace(/\/$/, ''),
    coreApiUrl,
    redisUrl: configInput?.redisUrl ?? process.env.REDIS_URL,
    tenantRateLimitPerMin: configInput?.tenantRateLimitPerMin ?? Number(process.env.GATEWAY_TENANT_RPM || 1200),
    userRateLimitPerMin: configInput?.userRateLimitPerMin ?? Number(process.env.GATEWAY_USER_RPM || 360)
  };

  const rateLimiter = await createRateLimiter(cfg.redisUrl);
  const app = Fastify({ logger: false, bodyLimit: 24 * 1024 * 1024 });

  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  app.addContentTypeParser('text/plain', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  const corsOrigins = process.env.CORS_ORIGINS?.split(',').map((s) => s.trim()).filter(Boolean);
  await app.register(cors, {
    origin: corsOrigins && corsOrigins.length > 0
      ? corsOrigins
      : ['http://127.0.0.1:5179', 'http://localhost:5179', 'http://127.0.0.1:3100', 'http://localhost:3100'],
    credentials: true
  });
  await app.register(websocket);

  const checkUpstream = async (url: string): Promise<boolean> => {
    try {
      const res = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(2000) });
      return res.ok;
    } catch {
      return false;
    }
  };

  const checks: Array<{ name: string; check: () => Promise<boolean> }> = [
    { name: 'identity-auth-svc', check: () => checkUpstream(cfg.identityAuthUrl) },
    { name: 'ledger-realtime-svc', check: () => checkUpstream(cfg.ledgerRealtimeUrl) },
    { name: 'core-api-svc', check: () => checkUpstream(cfg.coreApiUrl) }
  ];
  if (cfg.artifactVaultUrl !== cfg.coreApiUrl) {
    checks.push({ name: 'artifact-vault-svc', check: () => checkUpstream(cfg.artifactVaultUrl) });
  }
  if (cfg.runtimeExecUrl !== cfg.coreApiUrl) {
    checks.push({ name: 'runtime-exec-svc', check: () => checkUpstream(cfg.runtimeExecUrl) });
  }
  if (cfg.orgDirectoryUrl !== cfg.coreApiUrl) {
    checks.push({ name: 'org-directory-svc', check: () => checkUpstream(cfg.orgDirectoryUrl) });
  }
  if (cfg.collabChannelUrl !== cfg.coreApiUrl) {
    checks.push({ name: 'collab-channel-svc', check: () => checkUpstream(cfg.collabChannelUrl) });
  }
  if (cfg.orchestrationUrl !== cfg.coreApiUrl) {
    checks.push({ name: 'orchestration-svc', check: () => checkUpstream(cfg.orchestrationUrl) });
  }
  if (cfg.knowledgeMemoryUrl !== cfg.coreApiUrl) {
    checks.push({ name: 'knowledge-memory-svc', check: () => checkUpstream(cfg.knowledgeMemoryUrl) });
  }
  if (cfg.modelGatewayUrl !== cfg.coreApiUrl) {
    checks.push({ name: 'model-gateway-svc', check: () => checkUpstream(cfg.modelGatewayUrl) });
  }
  if (cfg.integrationBridgeUrl !== cfg.coreApiUrl) {
    checks.push({ name: 'integration-bridge-svc', check: () => checkUpstream(cfg.integrationBridgeUrl) });
  }

  registerServiceProbes(app, {
    serviceName: 'agenment-gateway',
    extraHealth: () => ({
      authMode: getAuthMode(),
      rateLimiterDriver: rateLimiter.driver,
      upstreams: {
        identityAuth: cfg.identityAuthUrl,
        ledgerRealtime: cfg.ledgerRealtimeUrl,
        artifactVault: cfg.artifactVaultUrl,
        runtimeExec: cfg.runtimeExecUrl,
        orgDirectory: cfg.orgDirectoryUrl,
        coreApi: cfg.coreApiUrl
      }
    }),
    checks
  });

  async function verifySessionWithIdentitySvc(
    token: string,
    companyId?: string
  ): Promise<{ ok: true; principal: GatewayPrincipal; allowedCompanyIds: string[] } | { ok: false; status: number; error: string }> {
    const res = await fetch(`${cfg.identityAuthUrl}/internal/auth/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, companyId }),
      signal: AbortSignal.timeout(3000)
    });
    const data = (await res.json().catch(() => ({}))) as {
      valid?: boolean;
      principal?: GatewayPrincipal;
      allowedCompanyIds?: string[];
      error?: string;
    };
    if (!res.ok || !data.valid || !data.principal) {
      return { ok: false, status: res.status || 401, error: data.error || 'unauthorized' };
    }
    return { ok: true, principal: data.principal, allowedCompanyIds: data.allowedCompanyIds || [] };
  }

  app.get('/ws/events', { websocket: true }, async (clientSocket, req) => {
    const parsedUrl = new URL(req.url, 'http://localhost');
    const requestedCompanyId =
      (parsedUrl.searchParams.get('companyId') || (req.headers['x-company-id'] as string | undefined) || '').trim();

    const upstreamHeaders: Record<string, string> = {};
    if (requestedCompanyId) upstreamHeaders['x-company-id'] = requestedCompanyId;
    if (req.headers.authorization) upstreamHeaders.authorization = String(req.headers.authorization);
    if (req.headers.cookie) upstreamHeaders.cookie = String(req.headers.cookie);

    const sessToken = extractSessionToken(req);
    if (sessToken) {
      const verified = await verifySessionWithIdentitySvc(sessToken, requestedCompanyId || undefined);
      if (!verified.ok) {
        clientSocket.send(JSON.stringify({ type: 'error', error: verified.error, message: 'WebSocket 会话鉴权失败' }));
        clientSocket.close(verified.status === 403 ? 4403 : 4401, verified.error);
        return;
      }
      Object.assign(upstreamHeaders, signGatewayAssertion(verified.principal));
    } else if (getAuthMode() === 'production') {
      const expected = process.env.AGENMENT_API_TOKEN?.trim();
      const auth = String(req.headers.authorization || '').trim();
      const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
      const qTok = parsedUrl.searchParams.get('token')?.trim() || '';
      const supplied = bearer || qTok;
      if (!expected || supplied.split(':')[0] !== expected) {
        clientSocket.send(JSON.stringify({ type: 'error', error: 'unauthorized', message: '生产模式 WebSocket 必须携带有效访问令牌' }));
        clientSocket.close(4401, 'unauthorized');
        return;
      }
    }

    const wsBase = cfg.ledgerRealtimeUrl.replace(/^http/i, 'ws');
    const upstreamWs = new WebSocket(`${wsBase}${req.url}`, { headers: upstreamHeaders });

    upstreamWs.on('message', (data, isBinary) => {
      if (clientSocket.readyState === 1) clientSocket.send(data, { binary: isBinary });
    });
    upstreamWs.on('close', (code, reason) => {
      if (clientSocket.readyState === 1) clientSocket.close(code || 1000, reason.toString());
    });
    upstreamWs.on('error', () => {
      if (clientSocket.readyState === 1) clientSocket.close(1011, 'upstream_unavailable');
    });

    clientSocket.on('message', (data, isBinary) => {
      if (upstreamWs.readyState === WebSocket.OPEN) upstreamWs.send(data, { binary: isBinary });
    });
    clientSocket.on('close', () => {
      if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
        upstreamWs.close();
      }
    });
  });

  app.all('/api/*', async (req, reply) => {
    const parsedUrl = new URL(req.url, 'http://localhost');
    const pathname = parsedUrl.pathname;
    const requestedCompanyId = (
      (req.headers['x-company-id'] as string | undefined) ||
      parsedUrl.searchParams.get('companyId') ||
      ''
    ).trim();

    let principal: GatewayPrincipal | null = null;
    const sessToken = extractSessionToken(req);

    if (sessToken) {
      const verified = await verifySessionWithIdentitySvc(
        sessToken,
        pathname === '/api/companies' || isPublicAuthPath(pathname) ? undefined : requestedCompanyId || undefined
      );
      if (!verified.ok) {
        if (!isPublicAuthPath(pathname)) {
          return reply.code(verified.status).send({
            error: verified.error,
            message: verified.status === 403 ? '当前账号无权访问该公司' : '登录会话已失效，请重新登录'
          });
        }
      } else {
        principal = verified.principal;
      }
    } else if (getAuthMode() === 'production' && !isPublicAuthPath(pathname)) {
      const expected = process.env.AGENMENT_API_TOKEN?.trim();
      const auth = String(req.headers.authorization || '').trim();
      const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
      const [tokenPart, boundActor] = bearer.split(':');
      if (!expected || !tokenPart || tokenPart !== expected) {
        return reply.code(401).send({
          error: 'unauthorized',
          message: '生产模式下必须携带有效的用户会话令牌或服务 Bearer 令牌'
        });
      }
      principal = {
        companyId: requestedCompanyId || null,
        employeeCode: boundActor || null,
        authSource: 'service_token'
      };
    }

    const tenantKey = `tenant:${requestedCompanyId || principal?.companyId || 'global'}`;
    const userKey = `user:${principal?.userId || req.ip || 'anon'}`;
    const [tenantRl, userRl] = await Promise.all([
      rateLimiter.check(tenantKey, cfg.tenantRateLimitPerMin!, 60),
      rateLimiter.check(userKey, cfg.userRateLimitPerMin!, 60)
    ]);
    reply.header('x-ratelimit-limit', String(userRl.limit));
    reply.header('x-ratelimit-remaining', String(Math.min(tenantRl.remaining, userRl.remaining)));
    if (!tenantRl.allowed || !userRl.allowed) {
      return reply.code(429).send({
        error: 'rate_limit_exceeded',
        message: '请求过于频繁，请稍后重试',
        resetAtSec: Math.max(tenantRl.resetAtSec, userRl.resetAtSec)
      });
    }

    const upstream = resolveUpstreamTarget(pathname, cfg);
    const forwardHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (
        lower === 'host' ||
        lower === 'content-length' ||
        lower === 'connection' ||
        lower.startsWith('x-agenment-')
      ) {
        continue;
      }
      if (typeof v === 'string') forwardHeaders[k] = v;
      else if (Array.isArray(v)) forwardHeaders[k] = v.join(', ');
    }
    if (principal) {
      Object.assign(forwardHeaders, signGatewayAssertion(principal));
    }

    const method = req.method.toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const rawBody = hasBody && req.body !== undefined && req.body !== null
      ? Buffer.isBuffer(req.body)
        ? req.body
        : typeof req.body === 'string'
          ? Buffer.from(req.body)
          : Buffer.from(JSON.stringify(req.body))
      : undefined;

    let upRes: Response;
    try {
      upRes = await fetch(`${upstream.baseUrl}${req.url}`, {
        method,
        headers: forwardHeaders,
        body: rawBody ? new Uint8Array(rawBody) : undefined,
        signal: AbortSignal.timeout(30_000)
      });
    } catch (err) {
      return reply.code(502).send({
        error: 'upstream_unavailable',
        upstream: upstream.service,
        message: `下游服务 ${upstream.service} 暂时不可达`,
        detail: err instanceof Error ? err.message : String(err)
      });
    }

    reply.code(upRes.status);
    reply.header('x-agenment-upstream', upstream.service);
    upRes.headers.forEach((val, key) => {
      const lower = key.toLowerCase();
      if (lower === 'transfer-encoding' || lower === 'connection' || lower === 'content-encoding' || lower === 'content-length') {
        return;
      }
      if (lower === 'set-cookie') {
        reply.header('set-cookie', val);
      } else {
        reply.header(key, val);
      }
    });
    const buf = Buffer.from(await upRes.arrayBuffer());
    return reply.send(buf);
  });

  app.addHook('onClose', async () => {
    await rateLimiter.close();
  });

  return { app, rateLimiter };
}
