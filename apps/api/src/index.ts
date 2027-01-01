import { runMigrations } from './db/migrate.js';
import { seedDatabase } from './db/seed.js';
import { pool } from './db/pool.js';
import { buildApp } from './app.js';

const PORT = Number(process.env.PORT || 3100);
const HOST = process.env.HOST || '0.0.0.0';

async function main() {
  await runMigrations();
  await seedDatabase();
  const { app } = await buildApp();
  await app.listen({ port: PORT, host: HOST });
  console.log(`[agenment-api] listening on http://${HOST}:${PORT} (telemetry=${process.env.TELEMETRY_ENABLED === 'true'})`);

  const shutdown = async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[agenment-api] fatal startup error:', err);
  process.exit(1);
});
