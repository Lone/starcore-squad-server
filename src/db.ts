import { PrismaClient } from '@prisma/client';

export async function createPrismaClient(databaseUrl?: string): Promise<PrismaClient> {
  const url = databaseUrl ?? process.env.DATABASE_URL ?? 'file:./dev.db';
  const prisma = new PrismaClient({
    datasources: {
      db: { url },
    },
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  });

  await prisma.$connect();

  if (url.startsWith('file:')) {
    await prisma.$queryRawUnsafe('PRAGMA journal_mode = WAL;');
    await prisma.$queryRawUnsafe('PRAGMA busy_timeout = 5000;');
    await prisma.$queryRawUnsafe('PRAGMA foreign_keys = ON;');
  }

  return prisma;
}
