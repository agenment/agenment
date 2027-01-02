import { buildIdentityAuthApp, ensureDefaultIdentityUsers } from './app.js';

const PORT = Number(process.env.PORT || 3101);
const HOST = process.env.HOST || '0.0.0.0';

async function main() {
  const { app, pool } = await buildIdentityAuthApp();
  // Wait briefly for core migrations to run when starting concurrently in Docker Compose / K8s
  for (let i = 0; i < 30; i++) {
    try {
      const check = await pool.query(`SELECT to_regclass('public.users') AS tbl, to_regclass('public.company_memberships') AS mem`);
      if (check.rows[0]?.tbl && check.rows[0]?.mem) {
        await ensureDefaultIdentityUsers(pool);
        break;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 1000));
  }

  await app.listen({ port: PORT, host: HOST });
  console.log(`[identity-auth-svc] listening on http://${HOST}:${PORT}`);

  const shutdown = async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[identity-auth-svc] fatal startup error:', err);
  process.exit(1);
});
