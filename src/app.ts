import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import type { PrismaClient } from '@prisma/client';
import type { AppEnv } from './env.js';
import { registerAuthAndPlayerRoutes } from './routes/authRoutes.js';
import { registerBattleRoutes } from './routes/battleRoutes.js';
import { registerBaseRoutes } from './routes/baseRoutes.js';
import { registerMissionAdRankRoutes } from './routes/missionAdRankRoutes.js';
import { fail } from './utils/helpers.js';

declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string; openid: string };
    user: { sub: string; openid: string };
  }
}

export interface RouteDeps {
  prisma: PrismaClient;
  nowFn: () => Date;
  rngFn: () => number;
}

export async function buildApp(env: AppEnv, deps: Partial<RouteDeps> & { prisma: PrismaClient }) {
  const app = Fastify({
    logger: env.NODE_ENV === 'test' ? false : true,
    trustProxy: true,
  });

  const routeDeps: RouteDeps = {
    prisma: deps.prisma,
    nowFn: deps.nowFn ?? (() => new Date()),
    rngFn: deps.rngFn ?? Math.random,
  };

  await app.register(cors, {
    origin: env.CORS_ORIGIN === '*' ? true : env.CORS_ORIGIN.split(',').map((s) => s.trim()),
    credentials: true,
  });

  await app.register(rateLimit, {
    max: env.NODE_ENV === 'test' ? 1000 : 120,
    timeWindow: '1 minute',
  });

  await app.register(jwt, {
    secret: env.JWT_SECRET,
  });

  app.decorate('authenticate', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await request.jwtVerify();
    } catch {
      return reply.code(401).send({
        ok: false,
        code: 'UNAUTHORIZED',
        message: 'Invalid or missing bearer token',
      });
    }
  });

  app.setErrorHandler((err, _request, reply) => {
    return fail(reply, err);
  });

  registerAuthAndPlayerRoutes(app, env, routeDeps);
  registerBattleRoutes(app, routeDeps);
  registerBaseRoutes(app, routeDeps);
  registerMissionAdRankRoutes(app, routeDeps);

  return app;
}
