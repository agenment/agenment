import { buildOrgDirectoryApp } from './app.js';

const PORT = Number(process.env.PORT || 3106);
const HOST = process.env.HOST || '0.0.0.0';

async function main() {
  const { app, pool, stopScheduler } = await buildOrgDirectoryApp();
  await app.listen({ port: PORT, host: HOST });
  console.log(`[org-directory-svc] listening on http://${HOST}:${PORT}`);

  const shutdown = async () => {
    stopScheduler();
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[org-directory-svc] fatal startup error:', err);
  process.exit(1);
});
