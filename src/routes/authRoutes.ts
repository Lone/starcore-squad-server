import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CONFIG_VERSION, getPublicConfigSummary } from '../config/gameConfig.js';
import type { AppEnv } from '../env.js';
import { buildPlayerStatePayload, ensurePlayerInitialized } from '../services/gameService.js';
import { AppError, fail, ok } from '../utils/helpers.js';
import type { RouteDeps } from '../app.js';

const WxLoginSchema = z.object({
  code: z.string().min(1).max(200),
  nickName: z.string().max(40).optional(),
  avatarUrl: z.string().max(500).optional(),
});

const DevLoginSchema = z.object({
  openid: z.string().min(1).max(100).default('dev_local_player_001'),
  nickName: z.string().max(40).optional(),
  avatarUrl: z.string().max(500).optional(),
});

export function registerAuthAndPlayerRoutes(app: FastifyInstance, env: AppEnv, deps: RouteDeps) {
  app.get('/health', async (_req, reply) => {
    const now = deps.nowFn();
    await deps.prisma.$queryRawUnsafe('SELECT 1');
    return ok(reply, now, { status: 'healthy', configVersion: CONFIG_VERSION });
  });

  app.get('/api/v1/config/summary', async (_req, reply) => {
    return ok(reply, deps.nowFn(), getPublicConfigSummary());
  });

  app.post('/api/v1/auth/wx-login', async (req, reply) => {
    try {
      const now = deps.nowFn();
      const body = WxLoginSchema.parse(req.body);
      if (!env.WX_APP_ID || !env.WX_APP_SECRET) {
        throw new AppError(503, 'WX_NOT_CONFIGURED', 'WeChat AppSecret is not configured on server');
      }
      const url = `https://api.weixin.qq.com/sns/jscode2session?appid=${encodeURIComponent(env.WX_APP_ID)}&secret=${encodeURIComponent(env.WX_APP_SECRET)}&js_code=${encodeURIComponent(body.code)}&grant_type=authorization_code`;
      const resp = await fetch(url);
      const data = (await resp.json()) as { openid?: string; errcode?: number; errmsg?: string };
      if (!data.openid) {
        throw new AppError(401, 'WX_LOGIN_FAILED', data.errmsg || 'WeChat code2Session failed');
      }

      const user = await deps.prisma.user.upsert({
        where: { openid: data.openid },
        create: {
          openid: data.openid,
          nickName: body.nickName?.trim() || '星河队长',
          avatarUrl: body.avatarUrl?.trim() || '',
          lastLoginAt: now,
        },
        update: {
          ...(body.nickName?.trim() ? { nickName: body.nickName.trim() } : {}),
          ...(body.avatarUrl?.trim() ? { avatarUrl: body.avatarUrl.trim() } : {}),
          lastLoginAt: now,
        },
      });
      await ensurePlayerInitialized(deps.prisma, user.id, now);
      const token = app.jwt.sign({ sub: user.id, openid: user.openid }, { expiresIn: '30d' });
      const state = await buildPlayerStatePayload(deps.prisma, user.id, now);
      return ok(reply, now, { token, state });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/v1/auth/dev-login', async (req, reply) => {
    try {
      if (!env.ENABLE_DEV_LOGIN) {
        throw new AppError(403, 'DEV_LOGIN_DISABLED', 'Dev login is disabled');
      }
      const now = deps.nowFn();
      const body = DevLoginSchema.parse(req.body ?? {});
      const user = await deps.prisma.user.upsert({
        where: { openid: body.openid },
        create: {
          openid: body.openid,
          nickName: body.nickName?.trim() || '星河测试队长',
          avatarUrl: body.avatarUrl?.trim() || '',
          lastLoginAt: now,
        },
        update: {
          ...(body.nickName?.trim() ? { nickName: body.nickName.trim() } : {}),
          ...(body.avatarUrl?.trim() ? { avatarUrl: body.avatarUrl.trim() } : {}),
          lastLoginAt: now,
        },
      });
      await ensurePlayerInitialized(deps.prisma, user.id, now);
      const token = app.jwt.sign({ sub: user.id, openid: user.openid }, { expiresIn: '30d' });
      const state = await buildPlayerStatePayload(deps.prisma, user.id, now);
      return ok(reply, now, { token, state });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/v1/player/state', { preHandler: [app.authenticate] }, async (req, reply) => {
    try {
      const now = deps.nowFn();
      const state = await buildPlayerStatePayload(deps.prisma, req.user.sub, now);
      return ok(reply, now, { configVersion: CONFIG_VERSION, state });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/v1/player/profile', { preHandler: [app.authenticate] }, async (req, reply) => {
    try {
      const now = deps.nowFn();
      const body = z.object({
        nickName: z.string().min(1).max(40).optional(),
        avatarUrl: z.string().max(500).optional(),
      }).parse(req.body);
      const user = await deps.prisma.user.update({
        where: { id: req.user.sub },
        data: {
          ...(body.nickName ? { nickName: body.nickName.trim() } : {}),
          ...(body.avatarUrl !== undefined ? { avatarUrl: body.avatarUrl.trim() } : {}),
        },
      });
      return ok(reply, now, { id: user.id, nickName: user.nickName, avatarUrl: user.avatarUrl });
    } catch (err) {
      return fail(reply, err);
    }
  });
}
