import type { Prisma, PrismaClient } from '@prisma/client';
import {
  BUILDING_MAP,
  BUILDINGS,
  CONSTRUCTION_MISSIONS,
  DAILY_MISSION_POOL,
  getSceneById,
  getSceneForLevel,
  INITIAL_CORES,
  MAX_OFFLINE_PROD_SECONDS,
  BASE_STAMINA_MAX,
  SCENES,
  STAMINA_REGEN_SECONDS,
  ALL_MISSION_MAP,
  type ItemType,
  type MissionEventType,
  type ResourceCost,
  type SceneId,
} from '../config/gameConfig.js';
import { AppError, getDayKey, safeJsonParse } from '../utils/helpers.js';

export type DbClient = PrismaClient | Prisma.TransactionClient;

export interface CraftQueueEntry {
  id: string;
  recipeId: string;
  output: ResourceCost;
  startedAt: string;
  finishAt: string;
}

export interface DailyCraftCounter {
  dayKey: string;
  counts: Record<string, number>;
}

export function computeStaminaSnapshot(
  stamina: number,
  staminaMax: number,
  staminaUpdatedAt: Date,
  now: Date
): { stamina: number; staminaUpdatedAt: Date; nextRegenInSeconds: number } {
  if (stamina >= staminaMax) {
    return { stamina, staminaUpdatedAt: now, nextRegenInSeconds: 0 };
  }
  const elapsedSec = Math.floor((now.getTime() - staminaUpdatedAt.getTime()) / 1000);
  if (elapsedSec <= 0) {
    // Clock rollback safety: keep current stamina and avoid negative timers
    return {
      stamina,
      staminaUpdatedAt: elapsedSec < -60 ? now : staminaUpdatedAt,
      nextRegenInSeconds: STAMINA_REGEN_SECONDS,
    };
  }
  const gained = Math.floor(elapsedSec / STAMINA_REGEN_SECONDS);
  if (gained <= 0) {
    return {
      stamina,
      staminaUpdatedAt,
      nextRegenInSeconds: STAMINA_REGEN_SECONDS - elapsedSec,
    };
  }
  const nextStamina = Math.min(staminaMax, stamina + gained);
  if (nextStamina >= staminaMax) {
    return { stamina: nextStamina, staminaUpdatedAt: now, nextRegenInSeconds: 0 };
  }
  const remainderSec = elapsedSec % STAMINA_REGEN_SECONDS;
  const nextUpdated = new Date(staminaUpdatedAt.getTime() + gained * STAMINA_REGEN_SECONDS * 1000);
  return {
    stamina: nextStamina,
    staminaUpdatedAt: nextUpdated,
    nextRegenInSeconds: STAMINA_REGEN_SECONDS - remainderSec,
  };
}

export async function ensurePlayerInitialized(db: DbClient, userId: string, now: Date): Promise<void> {
  const existing = await db.playerAccount.findUnique({ where: { userId } });
  if (!existing) {
    await db.playerAccount.create({
      data: {
        userId,
        cores: INITIAL_CORES,
        stamina: BASE_STAMINA_MAX,
        staminaMax: BASE_STAMINA_MAX,
        staminaUpdatedAt: now,
        currentLevel: 1,
        maxClearedLevel: 0,
        totalStars: 0,
        endlessBestWave: 0,
        endlessCurrentWave: 1,
        tutorialCompleted: false,
      },
    });
  }

  // First scene is always unlocked
  await db.sceneUnlock.upsert({
    where: { userId_sceneId: { userId, sceneId: 'star_mine' } },
    create: { userId, sceneId: 'star_mine', unlockMethod: 'progress', unlockedAt: now },
    update: {},
  });

  // Initialize enabled buildings
  for (const cfg of BUILDINGS) {
    if (!cfg.enabled) continue;
    await db.buildingState.upsert({
      where: { userId_buildingId: { userId, buildingId: cfg.id } },
      create: {
        userId,
        buildingId: cfg.id,
        level: cfg.initialLevel,
        status: cfg.initialLevel > 0 ? 'idle' : 'locked',
        prodLastClaimAt: cfg.id === 'energy_core' ? now : null,
        craftQueueJson: '[]',
        dailyCraftJson: '{}',
      },
      update: {},
    });
  }
}

export async function syncStamina(db: DbClient, userId: string, now: Date) {
  const account = await db.playerAccount.findUnique({ where: { userId } });
  if (!account) throw new AppError(404, 'ACCOUNT_NOT_FOUND', 'Player account not found');
  const snap = computeStaminaSnapshot(account.stamina, account.staminaMax, account.staminaUpdatedAt, now);
  if (snap.stamina !== account.stamina || snap.staminaUpdatedAt.getTime() !== account.staminaUpdatedAt.getTime()) {
    const updated = await db.playerAccount.update({
      where: { userId },
      data: {
        stamina: snap.stamina,
        staminaUpdatedAt: snap.staminaUpdatedAt,
      },
    });
    return { account: updated, nextRegenInSeconds: snap.nextRegenInSeconds };
  }
  return { account, nextRegenInSeconds: snap.nextRegenInSeconds };
}

export async function getInventoryQuantity(db: DbClient, userId: string, itemType: ItemType, itemId: string): Promise<number> {
  const row = await db.inventoryItem.findUnique({
    where: { userId_itemType_itemId: { userId, itemType, itemId } },
  });
  return row?.quantity ?? 0;
}

export async function addInventoryItem(db: DbClient, userId: string, itemType: ItemType, itemId: string, delta: number): Promise<number> {
  if (delta === 0) return getInventoryQuantity(db, userId, itemType, itemId);
  if (delta > 0) {
    const row = await db.inventoryItem.upsert({
      where: { userId_itemType_itemId: { userId, itemType, itemId } },
      create: { userId, itemType, itemId, quantity: delta },
      update: { quantity: { increment: delta } },
    });
    return row.quantity;
  }
  const need = Math.abs(delta);
  const res = await db.inventoryItem.updateMany({
    where: { userId, itemType, itemId, quantity: { gte: need } },
    data: { quantity: { decrement: need } },
  });
  if (res.count === 0) {
    throw new AppError(400, 'INSUFFICIENT_ITEM', `Insufficient ${itemId}`);
  }
  return getInventoryQuantity(db, userId, itemType, itemId);
}

export async function getSceneClearedCount(db: DbClient, userId: string, sceneId: SceneId): Promise<number> {
  const scene = getSceneById(sceneId);
  if (!scene) return 0;
  return db.levelRecord.count({
    where: {
      userId,
      level: { gte: scene.startLevel, lte: scene.endLevel },
      bestStars: { gt: 0 },
    },
  });
}

export async function isSceneUnlocked(db: DbClient, userId: string, sceneId: SceneId): Promise<boolean> {
  const scene = getSceneById(sceneId);
  if (!scene) return false;
  if (!scene.unlockPrevSceneId || scene.unlockPrevCleared <= 0) return true;
  const record = await db.sceneUnlock.findUnique({
    where: { userId_sceneId: { userId, sceneId } },
  });
  if (record) return true;
  const prevCleared = await getSceneClearedCount(db, userId, scene.unlockPrevSceneId);
  return prevCleared >= scene.unlockPrevCleared;
}

export async function isLevelUnlocked(db: DbClient, userId: string, level: number): Promise<boolean> {
  if (level < 1 || level > 200) return false;
  const scene = getSceneForLevel(level);
  if (!(await isSceneUnlocked(db, userId, scene.id))) return false;
  if (level === scene.startLevel) return true;
  const [cur, prev] = await Promise.all([
    db.levelRecord.findUnique({ where: { userId_level: { userId, level } } }),
    db.levelRecord.findUnique({ where: { userId_level: { userId, level: level - 1 } } }),
  ]);
  return Boolean(cur?.adUnlocked || (cur?.bestStars ?? 0) > 0 || (prev?.bestStars ?? 0) > 0);
}

export async function getTotalClearedLevels(db: DbClient, userId: string): Promise<number> {
  return db.levelRecord.count({ where: { userId, bestStars: { gt: 0 } } });
}

export async function syncBuildingUnlocks(db: DbClient, userId: string): Promise<void> {
  const clearedCount = await getTotalClearedLevels(db, userId);
  const rows = await db.buildingState.findMany({ where: { userId } });
  for (const row of rows) {
    const cfg = BUILDING_MAP.get(row.buildingId);
    if (!cfg || !cfg.enabled) continue;
    if (row.level === 0 && row.status === 'locked' && clearedCount >= cfg.unlockMinClearedLevels) {
      await db.buildingState.update({
        where: { id: row.id },
        data: { status: 'idle' },
      });
    }
  }
}

export function computeEnergyCorePendingYield(
  level: number,
  prodLastClaimAt: Date | null,
  now: Date
): { pendingCores: number; pendingStaminaPacks: number; elapsedSeconds: number; capped: boolean } {
  const cfg = BUILDING_MAP.get('energy_core');
  const lvlCfg = cfg?.levels.find((l) => l.level === Math.max(1, level));
  if (!lvlCfg || !prodLastClaimAt) {
    return { pendingCores: 0, pendingStaminaPacks: 0, elapsedSeconds: 0, capped: false };
  }
  const rawElapsed = Math.floor((now.getTime() - prodLastClaimAt.getTime()) / 1000);
  if (rawElapsed <= 0) {
    return { pendingCores: 0, pendingStaminaPacks: 0, elapsedSeconds: 0, capped: false };
  }
  const elapsedSeconds = Math.min(rawElapsed, MAX_OFFLINE_PROD_SECONDS);
  const capped = rawElapsed >= MAX_OFFLINE_PROD_SECONDS;

  const coresPerHour = lvlCfg.coresPerHour ?? 0;
  const coresStorageCap = lvlCfg.coresStorageCap ?? 0;
  const pendingCores = Math.min(coresStorageCap, Math.floor((elapsedSeconds / 3600) * coresPerHour));

  const interval = lvlCfg.staminaPackIntervalSeconds ?? 4 * 3600;
  const packCap = lvlCfg.staminaPackStorageCap ?? 2;
  const pendingStaminaPacks = Math.min(packCap, Math.floor(elapsedSeconds / interval));

  return { pendingCores, pendingStaminaPacks, elapsedSeconds, capped };
}

export async function ensureMissionsForPlayer(db: DbClient, userId: string, now: Date): Promise<void> {
  const dayKey = getDayKey(now);
  const clearedCount = await getTotalClearedLevels(db, userId);
  const buildings = await db.buildingState.findMany({ where: { userId } });
  const buildingLevelMap = new Map<string, number>(buildings.map((b) => [b.buildingId, b.level]));
  const unlockedScenes = await db.sceneUnlock.findMany({ where: { userId } });
  const unlockedSceneSet = new Set<string>(unlockedScenes.map((s) => s.sceneId));
  unlockedSceneSet.add('star_mine');

  // Ensure permanent construction commissions
  for (const tmpl of CONSTRUCTION_MISSIONS) {
    let initialProgress = 0;
    if (tmpl.eventType === 'clear_level') {
      initialProgress = Math.min(tmpl.target, clearedCount);
    } else if (tmpl.eventType === 'build_or_upgrade' && tmpl.targetBuildingId) {
      initialProgress = Math.min(tmpl.target, buildingLevelMap.get(tmpl.targetBuildingId) ?? 0);
    }
    const status = initialProgress >= tmpl.target ? 'claimable' : 'active';
    await db.missionState.upsert({
      where: { userId_missionId_periodKey: { userId, missionId: tmpl.id, periodKey: 'permanent' } },
      create: {
        userId,
        missionId: tmpl.id,
        periodKey: 'permanent',
        category: tmpl.category,
        progress: initialProgress,
        target: tmpl.target,
        status,
        payloadJson: JSON.stringify(tmpl),
      },
      update: {},
    });
  }

  // Ensure daily missions respecting comms_tower slots and STRICT reachability check
  const commsLevel = buildingLevelMap.get('comms_tower') ?? 0;
  const commsCfg = BUILDING_MAP.get('comms_tower');
  const dailySlots = commsCfg?.levels.find((l) => l.level === commsLevel)?.dailyMissionSlots ?? 3;

  const existingDaily = await db.missionState.findMany({
    where: { userId, category: 'daily', periodKey: dayKey },
  });
  if (existingDaily.length >= dailySlots) return;

  const existingIds = new Set(existingDaily.map((m) => m.missionId));
  const reachablePool = DAILY_MISSION_POOL.filter((m) => {
    if (existingIds.has(m.id)) return false;
    if (m.requiredMinClearedLevels !== undefined && clearedCount < m.requiredMinClearedLevels) return false;
    if (m.requiredSceneId && !unlockedSceneSet.has(m.requiredSceneId)) return false;
    if (m.requiredBuildingId && (buildingLevelMap.get(m.requiredBuildingId) ?? 0) < 1) return false;
    return true;
  });

  const need = dailySlots - existingDaily.length;
  for (const tmpl of reachablePool.slice(0, need)) {
    await db.missionState.create({
      data: {
        userId,
        missionId: tmpl.id,
        periodKey: dayKey,
        category: 'daily',
        progress: 0,
        target: tmpl.target,
        status: 'active',
        payloadJson: JSON.stringify(tmpl),
      },
    });
  }
}

export async function advanceMissions(
  db: DbClient,
  userId: string,
  event: {
    type: MissionEventType;
    amount?: number;
    materialId?: string;
    buildingId?: string;
    buildingLevel?: number;
  },
  now: Date
): Promise<string[]> {
  const dayKey = getDayKey(now);
  const rows = await db.missionState.findMany({
    where: {
      userId,
      status: 'active',
      periodKey: { in: ['permanent', dayKey] },
    },
  });

  const delta = event.amount ?? 1;
  const newlyClaimable: string[] = [];

  for (const row of rows) {
    const tmpl = ALL_MISSION_MAP.get(row.missionId);
    if (!tmpl || tmpl.eventType !== event.type) continue;

    let nextProgress = row.progress;
    if (event.type === 'collect_material') {
      if (tmpl.targetMaterialId && tmpl.targetMaterialId !== event.materialId) continue;
      nextProgress = Math.min(row.target, row.progress + delta);
    } else if (event.type === 'build_or_upgrade') {
      if (tmpl.targetBuildingId && tmpl.targetBuildingId !== event.buildingId) continue;
      nextProgress = Math.min(row.target, Math.max(row.progress, event.buildingLevel ?? delta));
    } else {
      nextProgress = Math.min(row.target, row.progress + delta);
    }

    if (nextProgress === row.progress) continue;
    const nextStatus = nextProgress >= row.target ? 'claimable' : 'active';
    await db.missionState.update({
      where: { id: row.id },
      data: { progress: nextProgress, status: nextStatus },
    });
    if (nextStatus === 'claimable') newlyClaimable.push(row.missionId);
  }

  return newlyClaimable;
}

export async function checkAndRunIdempotent<T>(
  db: DbClient,
  userId: string,
  requestId: string | undefined,
  action: string,
  handler: () => Promise<T>
): Promise<{ result: T; replayed: boolean }> {
  if (!requestId) {
    return { result: await handler(), replayed: false };
  }
  const existing = await db.idempotencyRecord.findUnique({
    where: { userId_requestId: { userId, requestId } },
  });
  if (existing) {
    return { result: JSON.parse(existing.responseJson) as T, replayed: true };
  }
  const result = await handler();
  await db.idempotencyRecord.create({
    data: {
      userId,
      requestId,
      action,
      responseJson: JSON.stringify(result),
    },
  });
  return { result, replayed: false };
}

export async function buildPlayerStatePayload(prisma: PrismaClient, userId: string, now: Date) {
  await ensurePlayerInitialized(prisma, userId, now);
  await syncBuildingUnlocks(prisma, userId);
  await ensureMissionsForPlayer(prisma, userId, now);

  const dayKey = getDayKey(now);
  const { account, nextRegenInSeconds } = await syncStamina(prisma, userId, now);
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });

  const [levelRecords, sceneUnlocks, inventoryRows, dropPities, buildingRows, missionRows, adLogs] =
    await Promise.all([
      prisma.levelRecord.findMany({ where: { userId }, orderBy: { level: 'asc' } }),
      prisma.sceneUnlock.findMany({ where: { userId } }),
      prisma.inventoryItem.findMany({ where: { userId } }),
      prisma.dropPity.findMany({ where: { userId } }),
      prisma.buildingState.findMany({ where: { userId } }),
      prisma.missionState.findMany({
        where: { userId, periodKey: { in: ['permanent', dayKey] } },
        orderBy: [{ category: 'asc' }, { missionId: 'asc' }],
      }),
      prisma.adQuotaLog.findMany({ where: { userId, dayKey } }),
    ]);

  const clearedByScene = new Map<string, number>();
  for (const r of levelRecords) {
    if (r.bestStars > 0) {
      const sc = getSceneForLevel(r.level);
      clearedByScene.set(sc.id, (clearedByScene.get(sc.id) ?? 0) + 1);
    }
  }

  const unlockedSceneSet = new Set(sceneUnlocks.map((s) => s.sceneId));
  for (const sc of SCENES) {
    if (!sc.unlockPrevSceneId) {
      unlockedSceneSet.add(sc.id);
    } else if ((clearedByScene.get(sc.unlockPrevSceneId) ?? 0) >= sc.unlockPrevCleared) {
      unlockedSceneSet.add(sc.id);
    }
  }

  const buildings = buildingRows.map((b) => {
    const queue = safeJsonParse<CraftQueueEntry[]>(b.craftQueueJson, []);
    const dailyCraft = safeJsonParse<DailyCraftCounter>(b.dailyCraftJson, { dayKey, counts: {} });
    const pendingYield =
      b.buildingId === 'energy_core'
        ? computeEnergyCorePendingYield(b.level, b.prodLastClaimAt, now)
        : null;
    const readyCraftCount = queue.filter((q) => new Date(q.finishAt).getTime() <= now.getTime()).length;
    return {
      buildingId: b.buildingId,
      level: b.level,
      status: b.status,
      upgradeEndAt: b.upgradeEndAt?.toISOString() ?? null,
      prodLastClaimAt: b.prodLastClaimAt?.toISOString() ?? null,
      pendingYield,
      craftQueue: queue,
      readyCraftCount,
      dailyCraftCounts: dailyCraft.dayKey === dayKey ? dailyCraft.counts : {},
    };
  });

  const claimableMissionCount = missionRows.filter((m) => m.status === 'claimable').length;
  const energyCoreState = buildings.find((b) => b.buildingId === 'energy_core');
  const hasBaseClaimable =
    Boolean(energyCoreState?.pendingYield && (energyCoreState.pendingYield.pendingCores >= 15 || energyCoreState.pendingYield.pendingStaminaPacks >= 1)) ||
    buildings.some((b) => b.readyCraftCount > 0);

  return {
    user: {
      id: user.id,
      nickName: user.nickName,
      avatarUrl: user.avatarUrl,
    },
    account: {
      cores: account.cores,
      stamina: account.stamina,
      staminaMax: account.staminaMax,
      nextRegenInSeconds,
      currentLevel: account.currentLevel,
      maxClearedLevel: account.maxClearedLevel,
      totalStars: account.totalStars,
      endlessBestWave: account.endlessBestWave,
      endlessCurrentWave: account.endlessCurrentWave,
      tutorialCompleted: account.tutorialCompleted,
      trackedMissionId: account.trackedMissionId,
      endlessUnlocked: (clearedByScene.get('star_mine') ?? 0) >= 20,
    },
    unlockedScenes: Array.from(unlockedSceneSet),
    sceneUnlocks: sceneUnlocks.map((s) => ({
      sceneId: s.sceneId,
      unlockMethod: s.unlockMethod,
      unlockedAt: s.unlockedAt.toISOString(),
    })),
    levels: levelRecords.map((l) => ({
      level: l.level,
      bestStars: l.bestStars,
      clearCount: l.clearCount,
      adUnlocked: l.adUnlocked,
      firstCleared: Boolean(l.firstClearedAt),
    })),
    inventory: inventoryRows.map((it) => ({
      itemType: it.itemType,
      itemId: it.itemId,
      quantity: it.quantity,
    })),
    dropPities: dropPities.map((p) => ({
      level: p.level,
      materialId: p.materialId,
      missCount: p.missCount,
    })),
    buildings,
    missions: missionRows.map((m) => ({
      missionId: m.missionId,
      periodKey: m.periodKey,
      category: m.category,
      progress: m.progress,
      target: m.target,
      status: m.status,
      config: safeJsonParse(m.payloadJson, {}),
    })),
    adQuotas: adLogs.map((a) => ({
      adScene: a.adScene,
      dayKey: a.dayKey,
      usedCount: a.usedCount,
      lastUsedAt: a.lastUsedAt.toISOString(),
    })),
    redDots: {
      base: hasBaseClaimable,
      mission: claimableMissionCount > 0,
      claimableMissionCount,
    },
  };
}
