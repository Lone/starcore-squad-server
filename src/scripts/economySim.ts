import {
  BASE_STAMINA_MAX,
  BUILDINGS,
  CRAFT_RECIPES,
  getLevelDropMaterials,
  getSceneForLevel,
  INITIAL_CORES,
  LEVEL_STAMINA_COST,
  STAMINA_REGEN_SECONDS,
} from '../config/gameConfig.js';

function expectedDropsPerClear(pityCurve: number[]): number {
  let survival = 1.0;
  let expectedTries = 0;
  for (let i = 0; i < pityCurve.length; i++) {
    const p = pityCurve[i];
    expectedTries += survival * (i + 1) * p;
    survival *= 1 - p;
  }
  return 1 / expectedTries;
}

function runSimulation() {
  console.log('=== 星河奇兵 V2.0 经济产消模拟报告 (Day 1 / Day 3 / Day 7 / Day 14) ===\n');

  // 1. Expected drop rates from PRD curves
  console.log('1) 渐进保底 (PRD) 期望出货次数:');
  for (const [label, curve] of [
    ['普通 (common)', [0.55, 0.85, 1.0]],
    ['优秀 (uncommon)', [0.35, 0.60, 0.85, 1.0]],
    ['稀有 (rare)', [0.20, 0.40, 0.65, 1.0]],
  ] as const) {
    const rate = expectedDropsPerClear([...curve]);
    console.log(`   - ${label}: 曲线 [${curve.map((x) => `${Math.round(x * 100)}%`).join(' -> ')}], 期望 ${(1 / rate).toFixed(2)} 次/个 (单次均值 ${(rate * 100).toFixed(1)}%)`);
  }

  // 2. Simulate two profiles: casual (12 levels/day) & active (24 levels/day)
  const dailyRegenStamina = Math.floor((24 * 3600) / STAMINA_REGEN_SECONDS); // 240/day theoretical max, realistic capture below
  console.log(`\n2) 体力供应上限: 初始上限 ${BASE_STAMINA_MAX}, 理论自然恢复 ${dailyRegenStamina} 点/天 (每 ${STAMINA_REGEN_SECONDS / 60} 分钟 1 点)`);

  const energyCore = BUILDINGS.find((b) => b.id === 'energy_core')!;
  const totalUpgradeCores = BUILDINGS.filter((b) => b.enabled).reduce(
    (sum, b) => sum + b.levels.reduce((ls, l) => ls + l.upgradeCores, 0),
    0
  );
  console.log(`3) 4 栋建筑满级 (Lv5) 总晶核硬消耗: ${totalUpgradeCores} 晶核`);

  const profiles = [
    { name: '休闲玩家 (日均 2 次登录)', staminaCaptured: 65, adRefills: 1, passivePacks: 1, winsPerDay: 11, firstClearsPerDay: 6 },
    { name: '活跃玩家 (日均 3~4 次登录)', staminaCaptured: 115, adRefills: 2, passivePacks: 2, winsPerDay: 24, firstClearsPerDay: 10 },
  ];

  console.log('\n4) 周期供需快照 (晶核流入 vs 建筑硬消耗 + 常驻道具/合成消耗):');
  console.log('   档案                     | Day | 累计晶核产 | 累计建筑耗 | 累计软消耗 | 净结余  | 供需比 | 预估进度关');
  console.log('   -------------------------|-----|-----------|-----------|-----------|---------|-------|----------');

  for (const profile of profiles) {
    let totalCoresIn = INITIAL_CORES;
    let totalHardSink = 0;
    let totalSoftSink = 0;
    let currentLevel = 1;
    let upgradedCoreLv = 1;
    const buildingSpendMilestones = [
      { day: 1, cost: 120 + 180 }, // research_lab Lv1 + energy_core Lv2
      { day: 2, cost: 160 + 200 }, // supply_workshop Lv1 + comms_tower Lv1
      { day: 3, cost: 260 + 320 }, // research_lab Lv2 + supply_workshop Lv2
      { day: 5, cost: 380 + 420 }, // comms_tower Lv2 + energy_core Lv3
      { day: 7, cost: 520 + 600 }, // research_lab Lv3 + supply_workshop Lv3
      { day: 10, cost: 680 + 780 }, // comms_tower Lv3 + energy_core Lv4
      { day: 14, cost: 920 + 1020 }, // research_lab Lv4 + supply_workshop Lv4
    ];

    for (let day = 1; day <= 14; day++) {
      const staminaBudget = profile.staminaCaptured + profile.adRefills * 15 + profile.passivePacks * 10;
      const maxWinsByStamina = Math.floor(staminaBudget / LEVEL_STAMINA_COST);
      const wins = Math.min(profile.winsPerDay, maxWinsByStamina);
      const firstClears = Math.min(wins, profile.firstClearsPerDay);
      const repeatClears = Math.max(0, wins - firstClears);

      let dailyBattleCores = 0;
      for (let i = 0; i < firstClears; i++) {
        const sc = getSceneForLevel(Math.min(200, currentLevel));
        dailyBattleCores += sc.baseClearCores + sc.firstClearBonusCores + 12;
        currentLevel = Math.min(200, currentLevel + 1);
      }
      const repeatScene = getSceneForLevel(Math.max(1, currentLevel - 1));
      dailyBattleCores += repeatClears * (repeatScene.baseClearCores + 12);

      // Daily missions + energy_core offline yield
      const coreCfg = energyCore.levels.find((l) => l.level === upgradedCoreLv)!;
      const dailyOfflineCores = Math.min(coreCfg.coresStorageCap ?? 180, (coreCfg.coresPerHour ?? 15) * 10);
      const dailyMissionCores = day <= 2 ? 210 : 320;
      const dailyIn = dailyBattleCores + dailyOfflineCores + dailyMissionCores;
      totalCoresIn += dailyIn;

      const milestone = buildingSpendMilestones.find((m) => m.day === day);
      if (milestone) {
        totalHardSink += milestone.cost;
        if (day === 1) upgradedCoreLv = 2;
        if (day === 5) upgradedCoreLv = 3;
        if (day === 10) upgradedCoreLv = 4;
      }

      // Evergreen soft sinks: props + overclock + research synth
      const propRecipeAvg = CRAFT_RECIPES.find((r) => r.id === 'craft_prop_magnet')!.costCores;
      const synthRecipeAvg = CRAFT_RECIPES.find((r) => r.id === 'synth_energy_uncommon')!.costCores;
      const dailySoft = day >= 2 ? propRecipeAvg * 2 + synthRecipeAvg * (day >= 4 ? 2 : 1) : 0;
      totalSoftSink += dailySoft;

      if (day === 1 || day === 3 || day === 7 || day === 14) {
        const totalOut = totalHardSink + totalSoftSink;
        const balance = totalCoresIn - totalOut;
        const ratio = (totalCoresIn / Math.max(1, totalOut)).toFixed(2);
        console.log(
          `   ${profile.name.padEnd(24)} | D${String(day).padEnd(2)} | ${String(totalCoresIn).padStart(9)} | ${String(totalHardSink).padStart(9)} | ${String(totalSoftSink).padStart(9)} | ${String(balance).padStart(7)} | ${ratio.padStart(5)} | Lv.${currentLevel}`
        );
      }
    }
  }

  // 3. Sanity check: verify all materials map to valid levels
  console.log('\n5) 定向掉落覆盖检查:');
  let sampleCount = 0;
  for (let lv = 1; lv <= 80; lv++) {
    const drops = getLevelDropMaterials(lv);
    if (drops.length > 0) sampleCount += 1;
  }
  console.log(`   - 前 4 星域 (1~80 关) 中共配置了 ${sampleCount} 个定向材料掉落关卡`);

  // 4. Verify no infinite stamina-pack craft loop exists
  const staminaCraft = CRAFT_RECIPES.find((r) => r.output.itemType === 'stamina_pack');
  console.log(`   - 工坊体力包合成防永动机校验: ${staminaCraft ? 'WARNING: found stamina pack recipe' : 'PASS (纯离线时间生成，无刷关造体力永动机)'}`);
}

runSimulation();
