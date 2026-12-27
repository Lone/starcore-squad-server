import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createPrismaClient } from '../src/db.js';
import { loadEnv } from '../src/env.js';
import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';

describe('ant-server V2.0 API integration tests', () => {
  let tmpDir: string;
  let dbUrl: string;
  let prisma: PrismaClient;
  let app: FastifyInstance;
  let currentNow: Date;
  let nextRoll: number;
  let token: string;
  let userId: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xhqb-test-'));
    const dbPath = path.join(tmpDir, 'test.db');
    dbUrl = `file:${dbPath.replace(/\\/g, '/')}`;

    // Push Prisma schema into the temporary SQLite DB
    const prismaCli = path.resolve(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
    execFileSync(
      process.execPath,
      [prismaCli, 'db', 'push', '--skip-generate'],
      {
        cwd: path.resolve(process.cwd()),
        env: { ...process.env, DATABASE_URL: dbUrl },
        stdio: 'pipe',
      }
    );

    currentNow = new Date('2026-12-27T04:00:00.000Z'); // 12:00 Beijing time
    nextRoll = 0.01;

    prisma = await createPrismaClient(dbUrl);
    const env = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: dbUrl,
      JWT_SECRET: 'test-jwt-secret-key-for-vitest-123456',
      ENABLE_DEV_LOGIN: 'true',
    });
    app = await buildApp(env, {
      prisma,
      nowFn: () => new Date(currentNow.getTime()),
      rngFn: () => nextRoll,
    });
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (prisma) await prisma.$disconnect();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  function authHeaders() {
    return { authorization: `Bearer ${token}` };
  }

  it('1. health check & dev-login JWT auth (and 401 without token)', async () => {
    const h = await app.inject({ method: 'GET', url: '/health' });
    expect(h.statusCode).toBe(200);
    expect(h.json().ok).toBe(true);

    const unauth = await app.inject({ method: 'GET', url: '/api/v1/player/state' });
    expect(unauth.statusCode).toBe(401);

    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/dev-login',
      payload: { openid: 'vitest_user_1', nickName: '测试先遣官' },
    });
    expect(login.statusCode).toBe(200);
    const body = login.json();
    expect(body.ok).toBe(true);
    expect(body.data.token).toBeTruthy();
    token = body.data.token;
    userId = body.data.state.user.id;
    expect(body.data.state.account.cores).toBe(120);
    expect(body.data.state.account.stamina).toBe(30);
    expect(body.data.state.account.staminaMax).toBe(30);

    // Newbie reachability check: must NOT receive missions requiring locked buildings or high cleared levels
    const daily = body.data.state.missions.filter((m: any) => m.category === 'daily');
    expect(daily.length).toBe(3);
    for (const m of daily) {
      expect(m.config.requiredBuildingId).toBeUndefined();
      expect(m.config.requiredMinClearedLevels ?? 0).toBe(0);
    }
  });

  it('2. levels 1..3 are free, then stamina deduction, failure refund (-5 + 3 = -2), and replay protection', async () => {
    // Clear 1, 2, 3 (free stamina)
    for (const lv of [1, 2, 3]) {
      const start = await app.inject({
        method: 'POST',
        url: '/api/v1/battle/start',
        headers: authHeaders(),
        payload: { mode: 'campaign', levelOrWave: lv, requestId: `req-start-lv${lv}` },
      });
      expect(start.statusCode).toBe(200);
      expect(start.json().data.staminaCost).toBe(0);

      nextRoll = 0.01; // guarantee drop
      const finish = await app.inject({
        method: 'POST',
        url: '/api/v1/battle/finish',
        headers: authHeaders(),
        payload: { sessionId: start.json().data.sessionId, result: 'won', stars: 3, usedRevive: false },
      });
      expect(finish.statusCode).toBe(200);
      expect(finish.json().data.isFirstClear).toBe(true);
      expect(finish.json().data.firstClearBonus).toBeGreaterThan(0);

      // Replay settlement must be rejected (409)
      const replay = await app.inject({
        method: 'POST',
        url: '/api/v1/battle/finish',
        headers: authHeaders(),
        payload: { sessionId: start.json().data.sessionId, result: 'won', stars: 3 },
      });
      expect(replay.statusCode).toBe(409);
    }

    // Level 4 costs 5 stamina, fail refunds 3 (net -2 -> 28 left)
    const s4Fail = await app.inject({
      method: 'POST',
      url: '/api/v1/battle/start',
      headers: authHeaders(),
      payload: { mode: 'campaign', levelOrWave: 4, requestId: 'req-start-lv4-fail' },
    });
    expect(s4Fail.statusCode).toBe(200);
    expect(s4Fail.json().data.staminaCost).toBe(5);
    expect(s4Fail.json().data.remainingStamina).toBe(25);

    const f4 = await app.inject({
      method: 'POST',
      url: '/api/v1/battle/finish',
      headers: authHeaders(),
      payload: { sessionId: s4Fail.json().data.sessionId, result: 'failed' },
    });
    expect(f4.statusCode).toBe(200);
    expect(f4.json().data.staminaRefunded).toBe(3);
    expect(f4.json().data.currentStamina).toBe(28);

    // Advance clock 12 minutes -> +2 stamina lazy regen back to 30
    currentNow = new Date(currentNow.getTime() + 12 * 60 * 1000);
    const st = await app.inject({ method: 'GET', url: '/api/v1/player/state', headers: authHeaders() });
    expect(st.json().data.state.account.stamina).toBe(30);
  });

  it('3. repeat clear gives no duplicate first-clear bonus & increments seedOffset', async () => {
    const startRepeat = await app.inject({
      method: 'POST',
      url: '/api/v1/battle/start',
      headers: authHeaders(),
      payload: { mode: 'campaign', levelOrWave: 1, requestId: 'req-repeat-lv1' },
    });
    expect(startRepeat.statusCode).toBe(200);
    expect(startRepeat.json().data.seedOffset).toBe(1);

    const finRepeat = await app.inject({
      method: 'POST',
      url: '/api/v1/battle/finish',
      headers: authHeaders(),
      payload: { sessionId: startRepeat.json().data.sessionId, result: 'won', stars: 2, usedRevive: false },
    });
    expect(finRepeat.statusCode).toBe(200);
    expect(finRepeat.json().data.isFirstClear).toBe(false);
    expect(finRepeat.json().data.firstClearBonus).toBe(0);
    expect(finRepeat.json().data.coresAwarded).toBeGreaterThan(0);
  });

  it('4. PRD progressive pity guarantees material drop on final step and resets missCount', async () => {
    // Clear level 4 first to unlock level 5 (which drops mat_mech_common with pity [0.55, 0.85, 1.0])
    const s4 = await app.inject({
      method: 'POST',
      url: '/api/v1/battle/start',
      headers: authHeaders(),
      payload: { mode: 'campaign', levelOrWave: 4, requestId: 'req-win-lv4' },
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/battle/finish',
      headers: authHeaders(),
      payload: { sessionId: s4.json().data.sessionId, result: 'won', stars: 3 },
    });

    // Attempt 1 & 2 on level 5: force miss (roll = 0.99)
    nextRoll = 0.99;
    const s5a = await app.inject({
      method: 'POST',
      url: '/api/v1/battle/start',
      headers: authHeaders(),
      payload: { mode: 'campaign', levelOrWave: 5, requestId: 'req-lv5-a' },
    });
    const f5a = await app.inject({
      method: 'POST',
      url: '/api/v1/battle/finish',
      headers: authHeaders(),
      payload: { sessionId: s5a.json().data.sessionId, result: 'won', stars: 3 },
    });
    expect(f5a.json().data.materialsDropped).toHaveLength(0);
    expect(f5a.json().data.pityUpdates[0].missCount).toBe(1);
    expect(f5a.json().data.pityUpdates[0].nextChance).toBe(0.85);

    const s5b = await app.inject({
      method: 'POST',
      url: '/api/v1/battle/start',
      headers: authHeaders(),
      payload: { mode: 'campaign', levelOrWave: 5, requestId: 'req-lv5-b' },
    });
    const f5b = await app.inject({
      method: 'POST',
      url: '/api/v1/battle/finish',
      headers: authHeaders(),
      payload: { sessionId: s5b.json().data.sessionId, result: 'won', stars: 3 },
    });
    expect(f5b.json().data.materialsDropped).toHaveLength(0);
    expect(f5b.json().data.pityUpdates[0].missCount).toBe(2);
    expect(f5b.json().data.pityUpdates[0].nextChance).toBe(1.0);

    // Attempt 3: EVEN with roll = 0.9999, pity curve is 1.0 so it MUST drop and reset missCount to 0!
    nextRoll = 0.9999;
    const s5c = await app.inject({
      method: 'POST',
      url: '/api/v1/battle/start',
      headers: authHeaders(),
      payload: { mode: 'campaign', levelOrWave: 5, requestId: 'req-lv5-c' },
    });
    const f5c = await app.inject({
      method: 'POST',
      url: '/api/v1/battle/finish',
      headers: authHeaders(),
      payload: { sessionId: s5c.json().data.sessionId, result: 'won', stars: 3 },
    });
    expect(f5c.json().data.materialsDropped).toEqual([
      { materialId: 'mat_mech_common', name: '合金齿轮组', quantity: 1 },
    ]);
    expect(f5c.json().data.pityUpdates[0].missCount).toBe(0);
  });

  it('5. building upgrade, 20h offline yield cap (12h), and stamina pack consumption', async () => {
    // Player has cleared >= 3 levels and has 2+ mat_crystal_common -> can build research_lab Lv1
    const upg = await app.inject({
      method: 'POST',
      url: '/api/v1/base/building/upgrade',
      headers: authHeaders(),
      payload: { buildingId: 'research_lab', requestId: 'req-upg-lab-1' },
    });
    expect(upg.statusCode).toBe(200);
    expect(upg.json().data.level).toBe(1);

    // Advance clock 20 hours -> energy_core Lv1 offline yield must be capped at 12h (180 cores, 2 stamina_pack_small)
    currentNow = new Date(currentNow.getTime() + 20 * 3600 * 1000);
    const claim = await app.inject({
      method: 'POST',
      url: '/api/v1/base/building/claim',
      headers: authHeaders(),
      payload: { buildingId: 'energy_core', requestId: 'req-claim-core-1' },
    });
    expect(claim.statusCode).toBe(200);
    expect(claim.json().data.wasCapped).toBe(true);
    expect(claim.json().data.claimedCores).toBe(180);
    expect(claim.json().data.claimedStaminaPacks).toBe(2);

    // Use 1 small stamina pack (+10 stamina)
    const usePack = await app.inject({
      method: 'POST',
      url: '/api/v1/item/use',
      headers: authHeaders(),
      payload: { itemId: 'stamina_pack_small', quantity: 1, requestId: 'req-use-pack-1' },
    });
    expect(usePack.statusCode).toBe(200);
    expect(usePack.json().data.staminaGained).toBe(10);
    expect(usePack.json().data.remainingQuantity).toBe(1);
  });

  it('6. research lab crafting, speedup claim, and supply workshop daily limit', async () => {
    // Seed required materials directly for deterministic crafting test
    await prisma.inventoryItem.upsert({
      where: { userId_itemType_itemId: { userId, itemType: 'material', itemId: 'mat_crystal_common' } },
      create: { userId, itemType: 'material', itemId: 'mat_crystal_common', quantity: 5 },
      update: { quantity: 5 },
    });
    await prisma.inventoryItem.upsert({
      where: { userId_itemType_itemId: { userId, itemType: 'material', itemId: 'mat_mech_common' } },
      create: { userId, itemType: 'material', itemId: 'mat_mech_common', quantity: 5 },
      update: { quantity: 5 },
    });
    await prisma.playerAccount.update({ where: { userId }, data: { cores: 1000 } });

    const startCraft = await app.inject({
      method: 'POST',
      url: '/api/v1/base/craft/start',
      headers: authHeaders(),
      payload: { recipeId: 'synth_crystal_uncommon', requestId: 'req-craft-1' },
    });
    expect(startCraft.statusCode).toBe(200);
    const entryId = startCraft.json().data.entry.id;

    // Claiming before ready without speedup fails
    const earlyFail = await app.inject({
      method: 'POST',
      url: '/api/v1/base/craft/claim',
      headers: authHeaders(),
      payload: { buildingId: 'research_lab', entryId },
    });
    expect(earlyFail.statusCode).toBe(400);

    // Advance 25 minutes -> claim succeeds for free
    currentNow = new Date(currentNow.getTime() + 25 * 60 * 1000);
    const claimOk = await app.inject({
      method: 'POST',
      url: '/api/v1/base/craft/claim',
      headers: authHeaders(),
      payload: { buildingId: 'research_lab', entryId, requestId: 'req-craft-claim-1' },
    });
    expect(claimOk.statusCode).toBe(200);
    expect(claimOk.json().data.output.itemId).toBe('mat_crystal_uncommon');

    // Supply workshop daily limit test: clear level 6 so workshop unlocks, build it, craft undo twice -> 3rd blocked
    await prisma.levelRecord.upsert({
      where: { userId_level: { userId, level: 6 } },
      create: { userId, level: 6, bestStars: 3, clearCount: 1, firstClearedAt: currentNow },
      update: { bestStars: 3 },
    });
    await prisma.inventoryItem.upsert({
      where: { userId_itemType_itemId: { userId, itemType: 'material', itemId: 'mat_energy_common' } },
      create: { userId, itemType: 'material', itemId: 'mat_energy_common', quantity: 5 },
      update: { quantity: 5 },
    });

    const buildWs = await app.inject({
      method: 'POST',
      url: '/api/v1/base/building/upgrade',
      headers: authHeaders(),
      payload: { buildingId: 'supply_workshop' },
    });
    expect(buildWs.statusCode).toBe(200);

    for (let i = 1; i <= 2; i++) {
      const c = await app.inject({
        method: 'POST',
        url: '/api/v1/base/craft/start',
        headers: authHeaders(),
        payload: { recipeId: 'craft_prop_undo' },
      });
      expect(c.statusCode).toBe(200);
      currentNow = new Date(currentNow.getTime() + 6 * 60 * 1000);
      const cl = await app.inject({
        method: 'POST',
        url: '/api/v1/base/craft/claim',
        headers: authHeaders(),
        payload: { buildingId: 'supply_workshop', entryId: c.json().data.entry.id },
      });
      expect(cl.statusCode).toBe(200);
    }

    const limitHit = await app.inject({
      method: 'POST',
      url: '/api/v1/base/craft/start',
      headers: authHeaders(),
      payload: { recipeId: 'craft_prop_undo' },
    });
    expect(limitHit.statusCode).toBe(400);
    expect(limitHit.json().code).toBe('DAILY_CRAFT_LIMIT');
  });

  it('7. mission track, claim & double-claim prevention', async () => {
    const track = await app.inject({
      method: 'POST',
      url: '/api/v1/mission/track',
      headers: authHeaders(),
      payload: { missionId: 'con_clear_3' },
    });
    expect(track.statusCode).toBe(200);

    const claim = await app.inject({
      method: 'POST',
      url: '/api/v1/mission/claim',
      headers: authHeaders(),
      payload: { missionId: 'con_clear_3', periodKey: 'permanent' },
    });
    expect(claim.statusCode).toBe(200);
    expect(claim.json().data.coresReward).toBe(120);

    const doubleClaim = await app.inject({
      method: 'POST',
      url: '/api/v1/mission/claim',
      headers: authHeaders(),
      payload: { missionId: 'con_clear_3', periodKey: 'permanent' },
    });
    expect(doubleClaim.statusCode).toBe(409);
  });

  it('8. ad rewards: idempotency, cooldown, permanent unlock_level & unlock_scene', async () => {
    // Trying to unlock level 25 inside locked cyber_city must be forbidden
    const badUnlock = await app.inject({
      method: 'POST',
      url: '/api/v1/ad/reward',
      headers: authHeaders(),
      payload: { adScene: 'unlock_level', targetLevel: 25, requestId: 'ad-bad-lv25' },
    });
    expect(badUnlock.statusCode).toBe(403);

    // Unlock level 18 inside star_mine (unlocked) permanently
    const unlockLv18 = await app.inject({
      method: 'POST',
      url: '/api/v1/ad/reward',
      headers: authHeaders(),
      payload: { adScene: 'unlock_level', targetLevel: 18, requestId: 'ad-lv18-1' },
    });
    expect(unlockLv18.statusCode).toBe(200);
    expect(unlockLv18.json().data.grant.permanent).toBe(true);

    // Same requestId replays idempotently without consuming extra quota or hitting cooldown
    const replayLv18 = await app.inject({
      method: 'POST',
      url: '/api/v1/ad/reward',
      headers: authHeaders(),
      payload: { adScene: 'unlock_level', targetLevel: 18, requestId: 'ad-lv18-1' },
    });
    expect(replayLv18.statusCode).toBe(200);
    expect(replayLv18.json().data.replayed).toBe(true);

    // Immediate different requestId hits cooldown (429)
    const cooldownHit = await app.inject({
      method: 'POST',
      url: '/api/v1/ad/reward',
      headers: authHeaders(),
      payload: { adScene: 'unlock_level', targetLevel: 19, requestId: 'ad-lv19-cool' },
    });
    expect(cooldownHit.statusCode).toBe(429);

    // Enter level 18 and fail -> must stay permanently unlocked
    const s18 = await app.inject({
      method: 'POST',
      url: '/api/v1/battle/start',
      headers: authHeaders(),
      payload: { mode: 'campaign', levelOrWave: 18, requestId: 'req-lv18-play' },
    });
    expect(s18.statusCode).toBe(200);
    await app.inject({
      method: 'POST',
      url: '/api/v1/battle/finish',
      headers: authHeaders(),
      payload: { sessionId: s18.json().data.sessionId, result: 'failed' },
    });
    const stAfter = await app.inject({ method: 'GET', url: '/api/v1/player/state', headers: authHeaders() });
    const lv18Rec = stAfter.json().data.state.levels.find((l: any) => l.level === 18);
    expect(lv18Rec.adUnlocked).toBe(true);

    // Advance unlock cyber_city permanently via ad
    const unlockScene = await app.inject({
      method: 'POST',
      url: '/api/v1/ad/reward',
      headers: authHeaders(),
      payload: { adScene: 'unlock_scene', targetSceneId: 'cyber_city', requestId: 'ad-scene-cyber' },
    });
    expect(unlockScene.statusCode).toBe(200);
    expect(unlockScene.json().data.grant.unlockedSceneId).toBe('cyber_city');
  });

  it('9. leaderboard returns ranked real player entries', async () => {
    const rank = await app.inject({
      method: 'GET',
      url: '/api/v1/rank/list?type=level',
      headers: authHeaders(),
    });
    expect(rank.statusCode).toBe(200);
    expect(rank.json().data.list.length).toBeGreaterThanOrEqual(1);
    expect(rank.json().data.self.isSelf).toBe(true);
  });
});
