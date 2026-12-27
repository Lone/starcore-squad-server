import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  BUILDING_MAP,
  CRAFT_RECIPE_MAP,
  SPEEDUP_CORES_PER_MINUTE,
  STAMINA_PACK_ITEMS,
  type StaminaPackId,
} from '../config/gameConfig.js';
import {
  addInventoryItem,
  advanceMissions,
  checkAndRunIdempotent,
  computeEnergyCorePendingYield,
  getTotalClearedLevels,
  syncBuildingUnlocks,
  syncStamina,
  type CraftQueueEntry,
  type DailyCraftCounter,
} from '../services/gameService.js';
import { AppError, fail, getDayKey, ok, safeJsonParse } from '../utils/helpers.js';
import type { RouteDeps } from '../app.js';

const UpgradeBuildingSchema = z.object({
  buildingId: z.string().min(1),
  requestId: z.string().min(4).max(120).optional(),
});

const ClaimBuildingSchema = z.object({
  buildingId: z.literal('energy_core'),
  requestId: z.string().min(4).max(120).optional(),
});

const CraftStartSchema = z.object({
  recipeId: z.string().min(1),
  requestId: z.string().min(4).max(120).optional(),
});

const CraftClaimSchema = z.object({
  buildingId: z.enum(['research_lab', 'supply_workshop']),
  entryId: z.string().min(1),
  speedupWithCores: z.boolean().optional(),
  requestId: z.string().min(4).max(120).optional(),
});

const UseItemSchema = z.object({
  itemId: z.enum(['stamina_pack_small', 'stamina_pack_medium']),
  quantity: z.number().int().min(1).max(10).default(1),
  requestId: z.string().min(4).max(120).optional(),
});

export function registerBaseRoutes(app: FastifyInstance, deps: RouteDeps) {
  app.post('/api/v1/base/building/upgrade', { preHandler: [app.authenticate] }, async (req, reply) => {
    try {
      const now = deps.nowFn();
      const userId = req.user.sub;
      const body = UpgradeBuildingSchema.parse(req.body);

      const { result } = await deps.prisma.$transaction(async (tx) => {
        return checkAndRunIdempotent(tx, userId, body.requestId, 'building_upgrade', async () => {
          const cfg = BUILDING_MAP.get(body.buildingId);
          if (!cfg || !cfg.enabled) {
            throw new AppError(400, 'BUILDING_NOT_AVAILABLE', 'Building is not available in V2.0');
          }
          await syncBuildingUnlocks(tx, userId);

          const row = await tx.buildingState.findUnique({
            where: { userId_buildingId: { userId, buildingId: body.buildingId } },
          });
          if (!row) {
            throw new AppError(404, 'BUILDING_NOT_FOUND', 'Building state not initialized');
          }
          if (row.level === 0) {
            const cleared = await getTotalClearedLevels(tx, userId);
            if (cleared < cfg.unlockMinClearedLevels) {
              throw new AppError(403, 'BUILDING_LOCKED', cfg.unlockDescription);
            }
          }
          const nextLevel = row.level + 1;
          if (nextLevel > cfg.maxLevel) {
            throw new AppError(400, 'MAX_LEVEL_REACHED', 'Building is already at max level');
          }
          const nextCfg = cfg.levels.find((l) => l.level === nextLevel);
          if (!nextCfg) {
            throw new AppError(400, 'INVALID_LEVEL_CONFIG', 'Missing upgrade config');
          }

          const account = await tx.playerAccount.findUniqueOrThrow({ where: { userId } });
          if (account.cores < nextCfg.upgradeCores) {
            throw new AppError(400, 'INSUFFICIENT_CORES', 'Not enough cores');
          }

          for (const mat of nextCfg.upgradeMaterials) {
            await addInventoryItem(tx, userId, mat.itemType, mat.itemId, -mat.quantity);
          }

          await tx.playerAccount.update({
            where: { userId },
            data: {
              cores: { decrement: nextCfg.upgradeCores },
              ...(body.buildingId === 'energy_core' && nextCfg.staminaMax
                ? { staminaMax: nextCfg.staminaMax }
                : {}),
            },
          });

          const updated = await tx.buildingState.update({
            where: { id: row.id },
            data: {
              level: nextLevel,
              status: 'idle',
              ...(body.buildingId === 'energy_core' && !row.prodLastClaimAt ? { prodLastClaimAt: now } : {}),
            },
          });

          const claimableMissions = await advanceMissions(
            tx,
            userId,
            { type: 'build_or_upgrade', buildingId: body.buildingId, buildingLevel: nextLevel },
            now
          );

          return {
            buildingId: updated.buildingId,
            level: updated.level,
            spentCores: nextCfg.upgradeCores,
            spentMaterials: nextCfg.upgradeMaterials,
            claimableMissions,
          };
        });
      });

      return ok(reply, now, result);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/v1/base/building/claim', { preHandler: [app.authenticate] }, async (req, reply) => {
    try {
      const now = deps.nowFn();
      const userId = req.user.sub;
      const body = ClaimBuildingSchema.parse(req.body);

      const { result } = await deps.prisma.$transaction(async (tx) => {
        return checkAndRunIdempotent(tx, userId, body.requestId, 'building_claim', async () => {
          const row = await tx.buildingState.findUnique({
            where: { userId_buildingId: { userId, buildingId: body.buildingId } },
          });
          if (!row || row.level < 1) {
            throw new AppError(400, 'BUILDING_NOT_BUILT', 'Central energy core not active');
          }
          const pending = computeEnergyCorePendingYield(row.level, row.prodLastClaimAt, now);
          if (pending.pendingCores <= 0 && pending.pendingStaminaPacks <= 0) {
            throw new AppError(400, 'NOTHING_TO_CLAIM', 'No offline yield ready yet');
          }

          if (pending.pendingCores > 0) {
            await tx.playerAccount.update({
              where: { userId },
              data: { cores: { increment: pending.pendingCores } },
            });
          }
          if (pending.pendingStaminaPacks > 0) {
            await addInventoryItem(tx, userId, 'stamina_pack', 'stamina_pack_small', pending.pendingStaminaPacks);
          }

          await tx.buildingState.update({
            where: { id: row.id },
            data: { prodLastClaimAt: now },
          });

          const claimableMissions = await advanceMissions(tx, userId, { type: 'claim_base_prod', amount: 1 }, now);
          if (pending.pendingCores > 0) {
            claimableMissions.push(
              ...(await advanceMissions(tx, userId, { type: 'earn_cores', amount: pending.pendingCores }, now))
            );
          }

          return {
            buildingId: body.buildingId,
            claimedCores: pending.pendingCores,
            claimedStaminaPacks: pending.pendingStaminaPacks,
            elapsedSeconds: pending.elapsedSeconds,
            wasCapped: pending.capped,
            claimableMissions: Array.from(new Set(claimableMissions)),
          };
        });
      });

      return ok(reply, now, result);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/v1/base/craft/start', { preHandler: [app.authenticate] }, async (req, reply) => {
    try {
      const now = deps.nowFn();
      const dayKey = getDayKey(now);
      const userId = req.user.sub;
      const body = CraftStartSchema.parse(req.body);

      const { result } = await deps.prisma.$transaction(async (tx) => {
        return checkAndRunIdempotent(tx, userId, body.requestId, 'craft_start', async () => {
          const recipe = CRAFT_RECIPE_MAP.get(body.recipeId);
          if (!recipe) {
            throw new AppError(404, 'RECIPE_NOT_FOUND', 'Craft recipe not found');
          }
          const buildingCfg = BUILDING_MAP.get(recipe.buildingId);
          const buildingRow = await tx.buildingState.findUnique({
            where: { userId_buildingId: { userId, buildingId: recipe.buildingId } },
          });
          if (!buildingRow || buildingRow.level < recipe.minBuildingLevel) {
            throw new AppError(403, 'BUILDING_LEVEL_TOO_LOW', `Requires ${buildingCfg?.name} Lv.${recipe.minBuildingLevel}`);
          }

          const lvlCfg = buildingCfg?.levels.find((l) => l.level === buildingRow.level);
          const maxQueueSlots = lvlCfg?.queueSlots ?? 1;
          const timeMult = lvlCfg?.craftTimeMultiplier ?? 1.0;

          const queue = safeJsonParse<CraftQueueEntry[]>(buildingRow.craftQueueJson, []);
          if (queue.length >= maxQueueSlots) {
            throw new AppError(400, 'QUEUE_FULL', 'Craft queue is full');
          }

          const rawDaily = safeJsonParse<DailyCraftCounter>(buildingRow.dailyCraftJson, { dayKey, counts: {} });
          const dailyCounter: DailyCraftCounter = rawDaily.dayKey === dayKey ? rawDaily : { dayKey, counts: {} };
          const usedToday = dailyCounter.counts[recipe.id] ?? 0;
          if (recipe.dailyLimit > 0 && usedToday >= recipe.dailyLimit) {
            throw new AppError(400, 'DAILY_CRAFT_LIMIT', 'Daily craft limit reached for this recipe');
          }

          const account = await tx.playerAccount.findUniqueOrThrow({ where: { userId } });
          if (account.cores < recipe.costCores) {
            throw new AppError(400, 'INSUFFICIENT_CORES', 'Not enough cores');
          }
          for (const mat of recipe.costMaterials) {
            await addInventoryItem(tx, userId, mat.itemType, mat.itemId, -mat.quantity);
          }
          if (recipe.costCores > 0) {
            await tx.playerAccount.update({
              where: { userId },
              data: { cores: { decrement: recipe.costCores } },
            });
          }

          const durationSec = Math.max(30, Math.round(recipe.durationSeconds * timeMult));
          const entry: CraftQueueEntry = {
            id: crypto.randomUUID(),
            recipeId: recipe.id,
            output: recipe.output,
            startedAt: now.toISOString(),
            finishAt: new Date(now.getTime() + durationSec * 1000).toISOString(),
          };
          queue.push(entry);
          dailyCounter.counts[recipe.id] = usedToday + 1;

          await tx.buildingState.update({
            where: { id: buildingRow.id },
            data: {
              craftQueueJson: JSON.stringify(queue),
              dailyCraftJson: JSON.stringify(dailyCounter),
            },
          });

          return {
            buildingId: recipe.buildingId,
            entry,
            dailyUsed: dailyCounter.counts[recipe.id],
            dailyLimit: recipe.dailyLimit,
          };
        });
      });

      return ok(reply, now, result);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/v1/base/craft/claim', { preHandler: [app.authenticate] }, async (req, reply) => {
    try {
      const now = deps.nowFn();
      const userId = req.user.sub;
      const body = CraftClaimSchema.parse(req.body);

      const { result } = await deps.prisma.$transaction(async (tx) => {
        return checkAndRunIdempotent(tx, userId, body.requestId, 'craft_claim', async () => {
          const buildingRow = await tx.buildingState.findUnique({
            where: { userId_buildingId: { userId, buildingId: body.buildingId } },
          });
          if (!buildingRow) {
            throw new AppError(404, 'BUILDING_NOT_FOUND', 'Building not found');
          }
          const queue = safeJsonParse<CraftQueueEntry[]>(buildingRow.craftQueueJson, []);
          const idx = queue.findIndex((q) => q.id === body.entryId);
          if (idx < 0) {
            throw new AppError(404, 'QUEUE_ENTRY_NOT_FOUND', 'Craft job not found');
          }
          const entry = queue[idx];
          const remainingMs = new Date(entry.finishAt).getTime() - now.getTime();
          let speedupCoresSpent = 0;

          if (remainingMs > 0) {
            if (!body.speedupWithCores) {
              throw new AppError(400, 'CRAFT_NOT_READY', 'Craft job is still in progress');
            }
            const remainingMin = Math.ceil(remainingMs / 60000);
            speedupCoresSpent = remainingMin * SPEEDUP_CORES_PER_MINUTE;
            const account = await tx.playerAccount.findUniqueOrThrow({ where: { userId } });
            if (account.cores < speedupCoresSpent) {
              throw new AppError(400, 'INSUFFICIENT_CORES', 'Not enough cores to speed up');
            }
            await tx.playerAccount.update({
              where: { userId },
              data: { cores: { decrement: speedupCoresSpent } },
            });
          }

          queue.splice(idx, 1);
          await tx.buildingState.update({
            where: { id: buildingRow.id },
            data: { craftQueueJson: JSON.stringify(queue) },
          });

          const newQty = await addInventoryItem(
            tx,
            userId,
            entry.output.itemType,
            entry.output.itemId,
            entry.output.quantity
          );

          const claimableMissions = await advanceMissions(tx, userId, { type: 'craft_item', amount: 1 }, now);

          return {
            buildingId: body.buildingId,
            entryId: body.entryId,
            output: entry.output,
            newQuantity: newQty,
            speedupCoresSpent,
            claimableMissions,
          };
        });
      });

      return ok(reply, now, result);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/v1/item/use', { preHandler: [app.authenticate] }, async (req, reply) => {
    try {
      const now = deps.nowFn();
      const userId = req.user.sub;
      const body = UseItemSchema.parse(req.body);

      const { result } = await deps.prisma.$transaction(async (tx) => {
        return checkAndRunIdempotent(tx, userId, body.requestId, 'item_use', async () => {
          const packCfg = STAMINA_PACK_ITEMS[body.itemId as StaminaPackId];
          const remainingQty = await addInventoryItem(tx, userId, 'stamina_pack', body.itemId, -body.quantity);
          const { account } = await syncStamina(tx, userId, now);
          const staminaGained = packCfg.staminaAmount * body.quantity;
          // Allow temporary soft overflow above staminaMax when explicitly consuming a pack
          const nextStamina = Math.min(account.staminaMax + 100, account.stamina + staminaGained);
          await tx.playerAccount.update({
            where: { userId },
            data: { stamina: nextStamina },
          });
          return {
            itemId: body.itemId,
            usedQuantity: body.quantity,
            remainingQuantity: remainingQty,
            staminaGained,
            currentStamina: nextStamina,
            staminaMax: account.staminaMax,
          };
        });
      });

      return ok(reply, now, result);
    } catch (err) {
      return fail(reply, err);
    }
  });
}
