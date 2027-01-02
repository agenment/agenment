import type { FastifyInstance } from 'fastify';

export interface ProbeCheck {
  name: string;
  check: () => Promise<boolean> | boolean;
}

export function registerServiceProbes(
  app: FastifyInstance,
  opts: {
    serviceName: string;
    checks?: ProbeCheck[];
    extraHealth?: () => Record<string, unknown>;
  }
): void {
  app.get('/healthz', async () => ({
    ok: true,
    service: opts.serviceName,
    telemetryEnabled: process.env.TELEMETRY_ENABLED === 'true',
    ...(opts.extraHealth ? opts.extraHealth() : {}),
    timestamp: new Date().toISOString()
  }));

  app.get('/readyz', async (_req, reply) => {
    const results: Record<string, boolean> = {};
    let allOk = true;
    for (const c of opts.checks ?? []) {
      try {
        const ok = await c.check();
        results[c.name] = Boolean(ok);
        if (!ok) allOk = false;
      } catch {
        results[c.name] = false;
        allOk = false;
      }
    }
    return reply.code(allOk ? 200 : 503).send({
      ok: allOk,
      service: opts.serviceName,
      checks: results,
      timestamp: new Date().toISOString()
    });
  });
}
