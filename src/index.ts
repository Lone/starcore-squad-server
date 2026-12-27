import { buildApp } from './app.js';
import { createPrismaClient } from './db.js';
import { loadEnv } from './env.js';

async function main() {
  const env = loadEnv();
  const prisma = await createPrismaClient(env.DATABASE_URL);
  const app = await buildApp(env, { prisma });

  const shutdown = async () => {
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ port: env.PORT, host: env.HOST });
}

main().catch((err) => {
  console.error('Failed to start ant-server:', err);
  process.exit(1);
});
