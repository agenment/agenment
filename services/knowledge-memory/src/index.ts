import { buildKnowledgeMemoryApp } from './app.js';

const PORT = Number(process.env.PORT || 3109);
const HOST = process.env.HOST || '0.0.0.0';

async function main() {
  const { app, pool } = await buildKnowledgeMemoryApp();
  await app.listen({ port: PORT, host: HOST });
  console.log(`[knowledge-memory-svc] listening on http://${HOST}:${PORT}`);

  const shutdown = async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[knowledge-memory-svc] fatal startup error:', err);
  process.exit(1);
});
