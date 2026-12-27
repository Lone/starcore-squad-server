import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AD_SCENE_RULES,
  ALL_MISSION_MAP,
  BUILDING_MAP,
  getSceneById,
  getSceneForLevel,
  TOTAL_CAMPAIGN_LEVELS,
  type AdScene,
  type SceneId,
} from '../config/gameConfig.js';
import {
  addInventoryItem,
  checkAndRunIdempotent,
  ensureMissionsForPlayer,
  isSceneUnlocked,
  syncStamina,
} from '../services/gameService.js';
import { AppError, fail, getDayKey, ok } from '../utils/helpers.js';
import type { RouteDeps } from '../app.js';

const TrackMissionSchema = z.object({
  missionId: z.string().nullable(),
});

const ClaimMissionSchema = z.object({
  missionId: z.string().min(1),
  periodKey: z.string().min(1).default('permanent'),
  requestId: z.string().min(4).max(120).optional(),
});

const AdRewardSchema = z.object({
  adScene: z.enum([
    'stamina_refill',
    'prop_undo',
    'prop_shuffle',
    'prop_extra_slot',
    'prop_magnet',
    'revive_clear',
    'unlock_scene',
    'unlock_level',
    'endless_refresh',
  ]),
  requestId: z.string().min(4).max(120),
  targetSceneId: z.string().optional(),
  targetLevel: z.number().int().min(1).max(TOTAL_CAMPAIGN_LEVELS).optional(),
});

export function registerMissionAdRankRoutes(app: FastifyInstance, deps: RouteDeps) {
  app.post('/api/v1/mission/track', { preHandler: [app.authenticate] }, async (req, reply) => {
    try {
      const now = deps.nowFn();
      const userId = req.user.sub;
      const body = TrackMissionSchema.parse(req.body);
      await deps.prisma.playerAccount.update({
        where: { userId },
        data: { trackedMissionId: body.missionId },
      });
      return ok(reply, now, { trackedMissionId: body.missionId });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/v1/mission/claim', { preHandler: [app.authenticate] }, async (req, reply) => {
    try {
      const now = deps.nowFn();
      const userId = req.user.sub;
      const body = ClaimMissionSchema.parse(req.body);

      const { result } = await deps.prisma.$transaction(async (tx) => {
        return checkAndRunIdempotent(tx, userId, body.requestId, 'mission_claim', async () => {
          await ensureMissionsForPlayer(tx, userId, now);
          const row = await tx.missionState.findUnique({
            where: {
              userId_missionId_periodKey: {
                userId,
                missionId: body.missionId,
                periodKey: body.periodKey,
              },
            },
          });
          if (!row) {
            throw new AppError(404, 'MISSION_NOT_FOUND', 'Mission not found');
          }
          if (row.status === 'claimed') {
            throw new AppError(409, 'MISSION_ALREADY_CLAIMED', 'Mission already claimed');
          }
          if (row.status !== 'claimable') {
            throw new AppError(400, 'MISSION_NOT_COMPLETE', 'Mission is not ready to claim');
          }

          const tmpl = ALL_MISSION_MAP.get(row.missionId);
          if (!tmpl) {
            throw new AppError(500, 'MISSION_CONFIG_MISSING', 'Mission template missing');
          }

          const comms = await tx.buildingState.findUnique({
            where: { userId_buildingId: { userId, buildingId: 'comms_tower' } },
          });
          const commsMult =
            BUILDING_MAP.get('comms_tower')?.levels.find((l) => l.level === (comms?.level ?? 0))?.missionRewardMultiplier ??
            1.0;

          const coresReward = Math.round(tmpl.rewardCores * commsMult);

          await tx.missionState.update({
            where: { id: row.id },
            data: { status: 'claimed' },
          });
          await tx.playerAccount.update({
            where: { userId },
            data: { cores: { increment: coresReward } },
          });

          const itemsGranted: Array<{ itemType: string; itemId: string; quantity: number }> = [];
          for (const it of tmpl.rewardItems ?? []) {
            await addInventoryItem(tx, userId, it.itemType, it.itemId, it.quantity);
            itemsGranted.push(it);
          }

          return {
            missionId: row.missionId,
            periodKey: row.periodKey,
            coresReward,
            rewardMultiplier: commsMult,
            itemsGranted,
          };
        });
      });

      return ok(reply, now, result);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/v1/ad/reward', { preHandler: [app.authenticate] }, async (req, reply) => {
    try {
      const now = deps.nowFn();
      const dayKey = getDayKey(now);
      const userId = req.user.sub;
      const body = AdRewardSchema.parse(req.body);
      const rule = AD_SCENE_RULES[body.adScene as AdScene];

      const { result, replayed } = await deps.prisma.$transaction(async (tx) => {
        return checkAndRunIdempotent(tx, userId, body.requestId, `ad_${body.adScene}`, async () => {
          const log = await tx.adQuotaLog.findUnique({
            where: { userId_adScene_dayKey: { userId, adScene: body.adScene, dayKey } },
          });
          if (log && log.usedCount >= rule.dailyLimit) {
            throw new AppError(429, 'AD_DAILY_LIMIT', 'Daily ad quota reached for this placement');
          }
          if (log && rule.cooldownSeconds > 0) {
            const elapsedSec = (now.getTime() - log.lastUsedAt.getTime()) / 1000;
            if (elapsedSec < rule.cooldownSeconds) {
              throw new AppError(429, 'AD_COOLDOWN', `Please wait ${Math.ceil(rule.cooldownSeconds - elapsedSec)}s`);
            }
          }

          let grantDetail: Record<string, unknown> = {};

          if (body.adScene === 'stamina_refill') {
            const { account } = await syncStamina(tx, userId, now);
            const gain = rule.staminaAmount ?? 15;
            const nextStamina = Math.min(account.staminaMax + 50, account.stamina + gain);
            await tx.playerAccount.update({ where: { userId }, data: { stamina: nextStamina } });
            grantDetail = { staminaGained: gain, currentStamina: nextStamina };
          } else if (rule.propId) {
            const newQty = await addInventoryItem(tx, userId, 'prop', rule.propId, 1);
            grantDetail = { propId: rule.propId, quantity: newQty };
          } else if (body.adScene === 'revive_clear') {
            grantDetail = { revived: true };
          } else if (body.adScene === 'endless_refresh') {
            grantDetail = { refreshed: true };
          } else if (body.adScene === 'unlock_scene') {
            if (!body.targetSceneId) {
              throw new AppError(400, 'MISSING_SCENE_ID', 'targetSceneId is required');
            }
            const sc = getSceneById(body.targetSceneId);
            if (!sc) {
              throw new AppError(400, 'INVALID_SCENE_ID', 'Unknown sceneId');
            }
            await tx.sceneUnlock.upsert({
              where: { userId_sceneId: { userId, sceneId: sc.id } },
              create: { userId, sceneId: sc.id, unlockMethod: 'ad', unlockedAt: now },
              update: {},
            });
            grantDetail = { unlockedSceneId: sc.id, permanent: true };
          } else if (body.adScene === 'unlock_level') {
            if (!body.targetLevel) {
              throw new AppError(400, 'MISSING_LEVEL', 'targetLevel is required');
            }
            const sc = getSceneForLevel(body.targetLevel);
            const sceneOpen = await isSceneUnlocked(tx, userId, sc.id as SceneId);
            if (!sceneOpen) {
              throw new AppError(403, 'SCENE_LOCKED', 'Cannot unlock a level inside a locked scene');
            }
            await tx.levelRecord.upsert({
              where: { userId_level: { userId, level: body.targetLevel } },
              create: { userId, level: body.targetLevel, bestStars: 0, clearCount: 0, adUnlocked: true },
              update: { adUnlocked: true },
            });
            grantDetail = { unlockedLevel: body.targetLevel, sceneId: sc.id, permanent: true };
          }

          await tx.adQuotaLog.upsert({
            where: { userId_adScene_dayKey: { userId, adScene: body.adScene, dayKey } },
            create: { userId, adScene: body.adScene, dayKey, usedCount: 1, lastUsedAt: now },
            update: { usedCount: { increment: 1 }, lastUsedAt: now },
          });

          const usedCount = (log?.usedCount ?? 0) + 1;
          return {
            adScene: body.adScene,
            usedCount,
            dailyLimit: rule.dailyLimit,
            grant: grantDetail,
          };
        });
      });

      return ok(reply, now, { ...result, replayed });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/v1/rank/list', { preHandler: [app.authenticate] }, async (req, reply) => {
    try {
      const now = deps.nowFn();
      const userId = req.user.sub;
      const query = z.object({
        type: z.enum(['level', 'stars', 'endless']).default('level'),
      }).parse(req.query);

      const orderBy =
        query.type === 'stars'
          ? [{ totalStars: 'desc' as const }, { maxClearedLevel: 'desc' as const }]
          : query.type === 'endless'
            ? [{ endlessBestWave: 'desc' as const }, { totalStars: 'desc' as const }]
            : [{ maxClearedLevel: 'desc' as const }, { totalStars: 'desc' as const }];

      const rows = await deps.prisma.playerAccount.findMany({
        take: 50,
        orderBy,
        include: { user: { select: { id: true, nickName: true, avatarUrl: true } } },
      });

      const list = rows.map((r, idx) => ({
        rank: idx + 1,
        userId: r.userId,
        nickName: r.user.nickName,
        avatarUrl: r.user.avatarUrl,
        score:
          query.type === 'stars'
            ? r.totalStars
            : query.type === 'endless'
              ? r.endlessBestWave
              : r.maxClearedLevel,
        maxClearedLevel: r.maxClearedLevel,
        totalStars: r.totalStars,
        endlessBestWave: r.endlessBestWave,
        isSelf: r.userId === userId,
      }));

      const selfEntry = list.find((e) => e.isSelf) ?? null;
      return ok(reply, now, { type: query.type, list, self: selfEntry });
    } catch (err) {
      return fail(reply, err);
    }
  });
}
