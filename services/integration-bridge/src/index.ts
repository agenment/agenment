import { buildIntegrationBridgeApp } from './app.js';

const PORT = Number(process.env.PORT || 3111);
const HOST = process.env.HOST || '0.0.0.0';

async function main() {
  const { app, pool } = await buildIntegrationBridgeApp();
  await app.listen({ port: PORT, host: HOST });
  console.log(`[integration-bridge-svc] listening on http://${HOST}:${PORT}`);

  const shutdown = async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[integration-bridge-svc] fatal startup error:', err);
  process.exit(1);
});
