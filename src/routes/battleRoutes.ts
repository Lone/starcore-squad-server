import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  BOOSTER_ITEMS,
  ENDLESS_UNLOCK_LEVEL,
  FAIL_STAMINA_REFUND,
  FREE_STAMINA_MAX_LEVEL,
  getLevelDropMaterials,
  getSceneForLevel,
  LEVEL_STAMINA_COST,
  OVERCLOCK_CORE_MULTIPLIER,
  OVERCLOCK_DROP_BONUS,
  TOTAL_CAMPAIGN_LEVELS,
} from '../config/gameConfig.js';
import {
  addInventoryItem,
  advanceMissions,
  getSceneClearedCount,
  isLevelUnlocked,
  syncBuildingUnlocks,
  syncStamina,
} from '../services/gameService.js';
import { AppError, fail, ok } from '../utils/helpers.js';
import type { RouteDeps } from '../app.js';

const StartBattleSchema = z.object({
  mode: z.enum(['campaign', 'endless']).default('campaign'),
  levelOrWave: z.number().int().min(0).max(10000),
  boosterId: z.enum(['booster_overclock']).optional(),
  requestId: z.string().min(4).max(120),
});

const FinishBattleSchema = z.object({
  sessionId: z.string().min(1),
  result: z.enum(['won', 'failed']),
  stars: z.number().int().min(1).max(3).optional(),
  usedRevive: z.boolean().optional(),
  usedPropCount: z.number().int().min(0).max(50).optional(),
  highEfficiency: z.boolean().optional(),
});

export function registerBattleRoutes(app: FastifyInstance, deps: RouteDeps) {
  app.post('/api/v1/battle/start', { preHandler: [app.authenticate] }, async (req, reply) => {
    try {
      const now = deps.nowFn();
      const userId = req.user.sub;
      const body = StartBattleSchema.parse(req.body);

      const result = await deps.prisma.$transaction(async (tx) => {
        // Idempotent replay by requestId
        const existing = await tx.battleSession.findUnique({
          where: { requestId: body.requestId },
        });
        if (existing) {
          if (existing.userId !== userId) {
            throw new AppError(403, 'FORBIDDEN', 'Session belongs to another user');
          }
          const rec =
            existing.mode === 'campaign' && existing.levelOrWave > 0
              ? await tx.levelRecord.findUnique({
                  where: { userId_level: { userId, level: existing.levelOrWave } },
                })
              : null;
          return {
            sessionId: existing.id,
            mode: existing.mode,
            sceneId: existing.sceneId,
            levelOrWave: existing.levelOrWave,
            staminaCost: existing.staminaCost,
            boosterId: existing.boosterId,
            clearCount: rec?.clearCount ?? 0,
            seedOffset: rec?.clearCount ?? 0,
            replayed: true,
          };
        }

        let sceneId = 'star_mine';
        let staminaCost = LEVEL_STAMINA_COST;
        let clearCount = 0;

        if (body.mode === 'campaign') {
          if (body.levelOrWave > TOTAL_CAMPAIGN_LEVELS) {
            throw new AppError(400, 'INVALID_LEVEL', 'Level out of range');
          }
          if (body.levelOrWave === 0) {
            staminaCost = 0;
          } else {
            const unlocked = await isLevelUnlocked(tx, userId, body.levelOrWave);
            if (!unlocked) {
              throw new AppError(403, 'LEVEL_LOCKED', 'Level is not unlocked yet');
            }
            sceneId = getSceneForLevel(body.levelOrWave).id;
            staminaCost = body.levelOrWave <= FREE_STAMINA_MAX_LEVEL ? 0 : LEVEL_STAMINA_COST;
            const rec = await tx.levelRecord.findUnique({
              where: { userId_level: { userId, level: body.levelOrWave } },
            });
            clearCount = rec?.clearCount ?? 0;
          }
        } else {
          if (body.levelOrWave < 1) {
            throw new AppError(400, 'INVALID_WAVE', 'Endless wave must be >= 1');
          }
          const mineCleared = await getSceneClearedCount(tx, userId, 'star_mine');
          if (mineCleared < ENDLESS_UNLOCK_LEVEL) {
            throw new AppError(403, 'ENDLESS_LOCKED', 'Clear all 20 levels in star_mine first');
          }
          staminaCost = LEVEL_STAMINA_COST;
        }

        const { account } = await syncStamina(tx, userId, now);
        if (account.stamina < staminaCost) {
          throw new AppError(400, 'INSUFFICIENT_STAMINA', 'Not enough stamina');
        }

        if (staminaCost > 0) {
          const updatedAt = account.stamina >= account.staminaMax ? now : account.staminaUpdatedAt;
          await tx.playerAccount.update({
            where: { userId },
            data: {
              stamina: account.stamina - staminaCost,
              staminaUpdatedAt: updatedAt,
            },
          });
        }

        if (body.boosterId) {
          await addInventoryItem(tx, userId, 'booster', body.boosterId, -1);
        }

        const session = await tx.battleSession.create({
          data: {
            userId,
            mode: body.mode,
            sceneId,
            levelOrWave: body.levelOrWave,
            staminaCost,
            boosterId: body.boosterId ?? null,
            status: 'playing',
            requestId: body.requestId,
            createdAt: now,
          },
        });

        return {
          sessionId: session.id,
          mode: session.mode,
          sceneId: session.sceneId,
          levelOrWave: session.levelOrWave,
          staminaCost: session.staminaCost,
          boosterId: session.boosterId,
          remainingStamina: account.stamina - staminaCost,
          clearCount,
          seedOffset: clearCount,
          replayed: false,
        };
      });

      return ok(reply, now, result);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/v1/battle/finish', { preHandler: [app.authenticate] }, async (req, reply) => {
    try {
      const now = deps.nowFn();
      const userId = req.user.sub;
      const body = FinishBattleSchema.parse(req.body);

      const settlement = await deps.prisma.$transaction(async (tx) => {
        const session = await tx.battleSession.findUnique({
          where: { id: body.sessionId },
        });
        if (!session || session.userId !== userId) {
          throw new AppError(404, 'SESSION_NOT_FOUND', 'Battle session not found');
        }
        if (session.status !== 'playing') {
          throw new AppError(409, 'SESSION_ALREADY_SETTLED', 'Battle session already settled');
        }

        await tx.battleSession.update({
          where: { id: session.id },
          data: {
            status: body.result,
            finishedAt: now,
          },
        });

        const { account } = await syncStamina(tx, userId, now);

        // Failure branch: gentle stamina refund, no pity advance, no rewards
        if (body.result === 'failed') {
          const refund = session.staminaCost > 0 ? Math.min(session.staminaCost, FAIL_STAMINA_REFUND) : 0;
          const nextStamina = refund > 0 ? Math.min(account.staminaMax + 20, account.stamina + refund) : account.stamina;
          if (refund > 0) {
            await tx.playerAccount.update({
              where: { userId },
              data: { stamina: nextStamina },
            });
          }
          return {
            result: 'failed' as const,
            staminaRefunded: refund,
            currentStamina: nextStamina,
            coresAwarded: 0,
            firstClearBonus: 0,
            materialsDropped: [] as Array<{ materialId: string; name: string; quantity: number }>,
            pityUpdates: [] as Array<{ materialId: string; name: string; missCount: number; nextChance: number; guaranteedIn: number }>,
            claimableMissions: [] as string[],
          };
        }

        // Win branch
        const hasOverclock = session.boosterId === 'booster_overclock';
        const dropBonus = hasOverclock ? (BOOSTER_ITEMS.booster_overclock.dropRateBonus ?? OVERCLOCK_DROP_BONUS) : 0;
        const coreMult = hasOverclock ? (BOOSTER_ITEMS.booster_overclock.coreMultiplier ?? OVERCLOCK_CORE_MULTIPLIER) : 1.0;

        const starsEarned = Math.max(1, Math.min(3, body.stars ?? 3));
        let baseCores = 0;
        let firstClearBonus = 0;
        let perfBonus = 0;
        let totalStarsDelta = 0;
        let isFirstClear = false;
        let nextCurrentLevel = account.currentLevel;
        let nextMaxCleared = account.maxClearedLevel;
        let nextEndlessBest = account.endlessBestWave;
        let nextEndlessCurrent = account.endlessCurrentWave;
        const materialsDropped: Array<{ materialId: string; name: string; quantity: number }> = [];
        const pityUpdates: Array<{
          materialId: string;
          name: string;
          missCount: number;
          nextChance: number;
          guaranteedIn: number;
        }> = [];
        const claimableMissions: string[] = [];

        if (session.mode === 'campaign') {
          if (session.levelOrWave === 0) {
            // Tutorial completion
            baseCores = 30;
            await tx.playerAccount.update({
              where: { userId },
              data: { tutorialCompleted: true, cores: { increment: baseCores } },
            });
            return {
              result: 'won' as const,
              isTutorial: true,
              coresAwarded: baseCores,
              firstClearBonus: 0,
              performanceBonus: 0,
              starsEarned: 3,
              materialsDropped,
              pityUpdates,
              claimableMissions,
            };
          }

          const scene = getSceneForLevel(session.levelOrWave);
          const existingRec = await tx.levelRecord.findUnique({
            where: { userId_level: { userId, level: session.levelOrWave } },
          });
          isFirstClear = !existingRec?.firstClearedAt;
          const prevStars = existingRec?.bestStars ?? 0;
          const newBestStars = Math.max(prevStars, starsEarned);
          totalStarsDelta = Math.max(0, newBestStars - prevStars);

          await tx.levelRecord.upsert({
            where: { userId_level: { userId, level: session.levelOrWave } },
            create: {
              userId,
              level: session.levelOrWave,
              bestStars: newBestStars,
              clearCount: 1,
              firstClearedAt: now,
              adUnlocked: false,
            },
            update: {
              bestStars: newBestStars,
              clearCount: { increment: 1 },
              ...(isFirstClear ? { firstClearedAt: now } : {}),
            },
          });

          baseCores = scene.baseClearCores;
          firstClearBonus = isFirstClear ? scene.firstClearBonusCores : 0;
          // Per design: normal prop usage does NOT penalize core rewards
          perfBonus = (body.usedRevive ? 0 : 12) + (body.highEfficiency ? 8 : 0);

          if (session.levelOrWave > nextMaxCleared) {
            nextMaxCleared = session.levelOrWave;
          }
          if (session.levelOrWave >= nextCurrentLevel) {
            nextCurrentLevel = Math.min(TOTAL_CAMPAIGN_LEVELS, Math.max(nextCurrentLevel, session.levelOrWave + 1));
          }

          // Targeted material drops with PRD progressive pity
          const dropDefs = getLevelDropMaterials(session.levelOrWave);
          for (const mat of dropDefs) {
            const pityRow = await tx.dropPity.findUnique({
              where: { userId_level_materialId: { userId, level: session.levelOrWave, materialId: mat.id } },
            });
            const missCount = pityRow?.missCount ?? 0;
            const curve = mat.pityCurve;
            const baseChance = curve[Math.min(missCount, curve.length - 1)];
            const effectiveChance = Math.min(1, baseChance + dropBonus);
            const roll = deps.rngFn();
            const dropped = roll < effectiveChance;

            if (dropped) {
              await addInventoryItem(tx, userId, 'material', mat.id, 1);
              materialsDropped.push({ materialId: mat.id, name: mat.name, quantity: 1 });
              await tx.dropPity.upsert({
                where: { userId_level_materialId: { userId, level: session.levelOrWave, materialId: mat.id } },
                create: { userId, level: session.levelOrWave, materialId: mat.id, missCount: 0 },
                update: { missCount: 0 },
              });
              pityUpdates.push({
                materialId: mat.id,
                name: mat.name,
                missCount: 0,
                nextChance: curve[0],
                guaranteedIn: curve.length,
              });
              const newly = await advanceMissions(
                tx,
                userId,
                { type: 'collect_material', amount: 1, materialId: mat.id },
                now
              );
              claimableMissions.push(...newly);
            } else {
              const nextMiss = missCount + 1;
              await tx.dropPity.upsert({
                where: { userId_level_materialId: { userId, level: session.levelOrWave, materialId: mat.id } },
                create: { userId, level: session.levelOrWave, materialId: mat.id, missCount: nextMiss },
                update: { missCount: nextMiss },
              });
              const nextChance = curve[Math.min(nextMiss, curve.length - 1)];
              const guaranteedIn = Math.max(1, curve.length - nextMiss);
              pityUpdates.push({
                materialId: mat.id,
                name: mat.name,
                missCount: nextMiss,
                nextChance,
                guaranteedIn,
              });
            }
          }

          claimableMissions.push(...(await advanceMissions(tx, userId, { type: 'clear_level', amount: 1 }, now)));
        } else {
          // Endless win
          baseCores = 65 + Math.min(20, session.levelOrWave) * 5;
          perfBonus = body.usedRevive ? 0 : 15;
          if (session.levelOrWave > nextEndlessBest) nextEndlessBest = session.levelOrWave;
          nextEndlessCurrent = Math.max(nextEndlessCurrent, session.levelOrWave + 1);
          claimableMissions.push(...(await advanceMissions(tx, userId, { type: 'endless_clear', amount: 1 }, now)));
        }

        const rawCores = baseCores + firstClearBonus + perfBonus;
        const coresAwarded = Math.round(rawCores * coreMult);

        await tx.playerAccount.update({
          where: { userId },
          data: {
            cores: { increment: coresAwarded },
            totalStars: { increment: totalStarsDelta },
            currentLevel: nextCurrentLevel,
            maxClearedLevel: nextMaxCleared,
            endlessBestWave: nextEndlessBest,
            endlessCurrentWave: nextEndlessCurrent,
            tutorialCompleted: true,
          },
        });

        claimableMissions.push(
          ...(await advanceMissions(tx, userId, { type: 'earn_cores', amount: coresAwarded }, now))
        );
        await syncBuildingUnlocks(tx, userId);

        return {
          result: 'won' as const,
          isFirstClear,
          starsEarned,
          coresAwarded,
          baseCores,
          firstClearBonus,
          performanceBonus: perfBonus,
          overclockApplied: hasOverclock,
          materialsDropped,
          pityUpdates,
          claimableMissions: Array.from(new Set(claimableMissions)),
        };
      });

      return ok(reply, now, settlement);
    } catch (err) {
      return fail(reply, err);
    }
  });
}
