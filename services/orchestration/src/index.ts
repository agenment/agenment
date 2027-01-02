import { buildOrchestrationApp } from './app.js';

const PORT = Number(process.env.PORT || 3108);
const HOST = process.env.HOST || '0.0.0.0';

async function main() {
  const { app, pool } = await buildOrchestrationApp();
  await app.listen({ port: PORT, host: HOST });
  console.log(`[orchestration-svc] listening on http://${HOST}:${PORT}`);

  const shutdown = async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[orchestration-svc] fatal startup error:', err);
  process.exit(1);
});
