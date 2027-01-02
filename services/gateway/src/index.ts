import { buildGatewayApp } from './app.js';

const PORT = Number(process.env.PORT || 3100);
const HOST = process.env.HOST || '0.0.0.0';

async function main() {
  const { app } = await buildGatewayApp();
  await app.listen({ port: PORT, host: HOST });
  console.log(`[agenment-gateway] listening on http://${HOST}:${PORT}`);

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[agenment-gateway] fatal startup error:', err);
  process.exit(1);
});
