import { describe, expect, it } from 'vitest';
import {
  buildBoatChineSprayMesh,
  buildBoatRoosterTailMesh,
  buildBoatWakePatchMesh,
  buildBobberMesh,
  buildFishMesh,
  buildOffshoreGunwaleMesh,
  buildWaterRippleMesh,
} from '../geometry/fish-mesh.ts';
import { cookBoatSprayMist, cookBoatWakeFoam } from '../materials/boat-textures.ts';
import { buildBeaconRingMesh, buildCompassArrowMesh, buildDownwardArrowMesh, buildGuideArcSegmentMesh } from '../geometry/guide-mesh.ts';
import { FishingState, computeCastDistance, type FishingInput } from '../fp/fishing-state.ts';
import { rig } from '../fp/fishing-pose.ts';
import {
  boatTierRows,
  fishSpeciesRows,
  fishingContractRows,
  fishingSpotRows,
  GameConfig,
  tutorialStepRows,
  type FishMeshFamily,
} from '../shared/game-config.ts';
import {
  computeFishGrade,
  computeFishStrength,
  computeLineEffectiveCapacityKgf,
  evaluateCatchPrice,
  fishLengthM,
  PlayerProfileStore,
  rollCatch,
} from '../shared/player-profile.ts';
import { TutorialStore } from '../shared/tutorial-store.ts';
import { ambientFishDepthAt } from '../shared/ambient-fish.ts';
import { minimumOceanSurfaceY, sampleSurfaceUnder } from '../shared/ocean-waves.ts';

const idleInput: FishingInput = { cast: false, reel: false, cancel: false, active: true, canCast: true };

describe('procedural fish meshes and offshore fishing kit', () => {
  it('keeps the whole ambient fish below offshore troughs in calm seas and at maximum debug wave height', () => {
    const swimming = GameConfig.harborLife.ambient_fish_swimming;
    const maxWaves = GameConfig.environmentDebug.waveScale.max;
    for (const family of ['silvery', 'perch', 'cod', 'tuna', 'billfish'] as const) {
      const bounds = buildFishMesh(family).aabb!;
      const maxY = Math.max(Math.abs(bounds[1]!), Math.abs(bounds[4]!));
      const maxZ = Math.max(Math.abs(bounds[2]!), Math.abs(bounds[5]!));
      expect(maxY + maxZ * Math.sin(0.06)).toBeLessThan(swimming.body_vertical_extent_per_m);
    }
    for (const spot of fishingSpotRows.filter(spot => spot.is_offshore)) {
      const x = spot.world_pos[0] + 10, z = spot.world_pos[2] - 15;
      for (const waveScale of [0, 1, maxWaves]) {
        for (const length of [0.88 * 1.18, 2.55 * 1.18]) {
          for (const depthUnit of [0, 0.5, 1]) {
            const poses = Array.from({ length: 16 }, (_, i) => {
              const time = i * 0.7;
              const sample = ambientFishDepthAt(spot, x, z, time, depthUnit, 1.3, length, waveScale);
              const top = sample.y + length * swimming.body_vertical_extent_per_m;
              expect(sample.visible).toBe(true);
              expect(top).toBeLessThanOrEqual(minimumOceanSurfaceY(waveScale) - swimming.offshore_surface_clearance_m + 1e-8);
              expect(top).toBeLessThan(sampleSurfaceUnder(x, z, time, waveScale).heightY);
              return sample.y;
            });
            expect(Math.max(...poses) - Math.min(...poses)).toBeLessThanOrEqual(2 * swimming.offshore_bob_amplitude_m + 1e-8);
          }
        }
      }
    }
  });
  it('generates valid finite geometry for all 5 fish families, bobber, ripple and gunwale', () => {
    const families: FishMeshFamily[] = ['silvery', 'pomfret', 'perch', 'bream', 'mackerel', 'cod', 'mahi', 'billfish', 'tuna'];
    const meshes = [
      ...families.map((f) => buildFishMesh(f)),
      buildBobberMesh(),
      buildWaterRippleMesh(),
      buildOffshoreGunwaleMesh(),
      buildBoatChineSprayMesh(-1),
      buildBoatChineSprayMesh(1),
      buildBoatRoosterTailMesh(),
      buildBoatWakePatchMesh(),
    ];
    expect(cookBoatWakeFoam(64).data.byteLength).toBe(64 * 64 * 4);
    expect(cookBoatSprayMist(64).data.byteLength).toBe(64 * 64 * 4);
    for (const mesh of meshes) {
      expect(mesh.kind).toBe('mesh');
      const verts = mesh.vertices as Float32Array;
      const idx = mesh.indices as Uint16Array | Uint32Array;
      expect(verts.length).toBeGreaterThan(24 * 8);
      expect(idx.length).toBeGreaterThan(24 * 3);
      for (let i = 0; i < verts.length; i++) {
        expect(Number.isFinite(verts[i])).toBe(true);
      }
    }
    // 旗鱼（billfish）有标志性长吻，+Z 包围盒最大值应明显超过普通银鲳
    const silvery = buildFishMesh('silvery');
    const billfish = buildFishMesh('billfish');
    expect(billfish.aabb?.[5] ?? 0).toBeGreaterThan((silvery.aabb?.[5] ?? 0) + 0.25);

    // 校验全部 9 个鱼种的所有非退化三角面片绕序与外法线 100% 一致（杜绝鱼身/鱼眼/吻部内外翻转导致旋转错乱）
    for (const family of families) {
      const mesh = buildFishMesh(family);
      const pos = mesh.attributes.position as Float32Array;
      const nor = mesh.attributes.normal as Float32Array;
      const idx = mesh.indices as Uint16Array | Uint32Array;
      let flipped = 0;
      for (let t = 0; t < idx.length; t += 3) {
        const a = idx[t]!, b = idx[t + 1]!, c = idx[t + 2]!;
        const e1x = pos[b * 3]! - pos[a * 3]!, e1y = pos[b * 3 + 1]! - pos[a * 3 + 1]!, e1z = pos[b * 3 + 2]! - pos[a * 3 + 2]!;
        const e2x = pos[c * 3]! - pos[a * 3]!, e2y = pos[c * 3 + 1]! - pos[a * 3 + 1]!, e2z = pos[c * 3 + 2]! - pos[a * 3 + 2]!;
        const fx = e1y * e2z - e1z * e2y;
        const fy = e1z * e2x - e1x * e2z;
        const fz = e1x * e2y - e1y * e2x;
        if (Math.hypot(fx, fy, fz) * 0.5 < 1e-6) continue;
        const nx = nor[a * 3]! + nor[b * 3]! + nor[c * 3]!;
        const ny = nor[a * 3 + 1]! + nor[b * 3 + 1]! + nor[c * 3 + 1]!;
        const nz = nor[a * 3 + 2]! + nor[b * 3 + 2]! + nor[c * 3 + 2]!;
        if (fx * nx + fy * ny + fz * nz < 0) flipped++;
      }
      expect(flipped, `${family} has flipped triangles`).toBe(0);
    }
  });

  it('loads Excel-exported species, spots, boats and contracts', () => {
    expect(fishSpeciesRows.length).toBeGreaterThanOrEqual(12);
    expect(fishingSpotRows.some((s) => s.is_offshore && s.layer === 'L0')).toBe(true);
    expect(fishingSpotRows.some((s) => s.is_offshore && s.layer === 'L3')).toBe(true);
    expect(boatTierRows.map((b) => b.tier)).toEqual([1, 2, 3, 4]);
    expect(fishingContractRows.length).toBeGreaterThanOrEqual(6);
  });

  it('rolls valid catches weighted by spot, weather, time of day and bait', () => {
    const c0 = rollCatch({ spotId: 'spot_l0_reef', weatherId: 'Clear_Calm', skyPhaseId: 'clear_noon', baitId: 'B01', rng: () => 0.4 });
    expect(GameConfig.fishingSpots['spot_l0_reef']!.target_fish_ids).toContain(c0.species.id);
    expect(c0.weightKg).toBeGreaterThan(0);
    expect(['S', 'M', 'L', 'XL']).toContain(c0.grade);

    const c3 = rollCatch({ spotId: 'spot_l3_kuroshio', weatherId: 'Storm_Edge', skyPhaseId: 'blue_hour', baitId: 'B04', rng: () => 0.1 });
    expect(GameConfig.fishingSpots['spot_l3_kuroshio']!.target_fish_ids).toContain(c3.species.id);

    const premium = evaluateCatchPrice(GameConfig.fishSpecies['F03']!, 'M', 'Dusk_Golden', 'sunset');
    const normal = evaluateCatchPrice(GameConfig.fishSpecies['F03']!, 'M', 'Clear_Calm', 'clear_noon');
    expect(premium.valueCoins).toBeGreaterThan(normal.valueCoins);
    expect(computeFishGrade(GameConfig.fishSpecies['F08']!, 130)).toBe('XL');
  });

  it('supports multi-stage fish fight behaviors, cast bonus, ease drag, and 120ms snap buffer', () => {
    const s = new FishingState();
    const mod = { castBonusM: 18, biteDelayScale: 0.5, fishPullScale: 1.8, dragAssist: 0.3, isLargeFish: true };
    s.update(0, { ...idleInput, modifiers: mod });
    for (let t = 0; t < rig.charge_seconds; t += 1 / 60) s.update(1 / 60, { ...idleInput, cast: true, modifiers: mod });
    s.update(1 / 60, { ...idleInput, modifiers: mod });
    expect(s.castDistance).toBeGreaterThan(rig.cast_distance_m[1]! + 10);
    for (let t = 0; t < rig.cast_seconds + rig.bite_delay_seconds * 0.55; t += 1 / 60) {
      s.update(1 / 60, { ...idleInput, modifiers: mod });
    }
    expect(s.phase).toBe('bite');
    s.update(1 / 60, { ...idleInput, cast: true, modifiers: mod });
    for (let t = 0; t < rig.hook_seconds + 0.05; t += 1 / 60) s.update(1 / 60, { ...idleInput, modifiers: mod });
    expect(s.phase).toBe('reeling');

    const behaviors = new Set<string>();
    for (let t = 0; t < 7.0 && s.phase === 'reeling'; t += 1 / 60) {
      behaviors.add(s.fishBehavior);
      s.update(1 / 60, { ...idleInput, reel: s.tension < 0.55, ease: s.tension > 0.72, modifiers: mod });
    }
    expect(behaviors.has('cruise')).toBe(true);
    expect(behaviors.has('sprint')).toBe(true);
    expect(behaviors.has('tired')).toBe(true);
  });

  it('completes the full harbor economy loop: catch -> album bonus -> sell -> buy gear -> contract -> boat upgrade', () => {
    const store = new PlayerProfileStore();
    expect(store.selectSpot('spot_l1_slope')).toBe(false); // 船阶 1 不能去 L1
    expect(store.selectSpot('spot_l0_reef')).toBe(true);

    // 钓到 2 条银鲳（F01）和 1 条青甘（F02）
    const r1 = store.recordCatch({
      fishId: 'F01',
      meshFamily: 'silvery',
      weightKg: 0.7,
      grade: 'M',
      spotId: 'spot_l0_reef',
      weatherId: 'Clear_Calm',
      skyPhaseId: 'clear_noon',
      baitId: 'B01',
    });
    expect(r1.firstCatchBonus).toBeGreaterThan(0);
    const r2 = store.recordCatch({
      fishId: 'F01',
      meshFamily: 'silvery',
      weightKg: 0.8,
      grade: 'M',
      spotId: 'spot_l0_reef',
      weatherId: 'Clear_Calm',
      skyPhaseId: 'clear_noon',
      baitId: 'B01',
    });
    expect(r2.firstCatchBonus).toBe(0);
    store.recordCatch({
      fishId: 'F02',
      meshFamily: 'silvery',
      weightKg: 2.6,
      grade: 'M',
      spotId: 'spot_l0_reef',
      weatherId: 'Clear_Calm',
      skyPhaseId: 'clear_noon',
      baitId: 'B01',
    });
    expect(store.albumSpeciesCount).toBe(2);

    // 交付 C01（2条银鲳）与 C02（1条 M+ 青甘）
    const c1Reward = store.deliverContract('C01');
    const c2Reward = store.deliverContract('C02');
    expect(c1Reward).toBe(130);
    expect(c2Reward).toBe(165);
    expect(store.snapshot.fishHold.length).toBe(0);

    // 购买并装备碳素竿 R_L1
    const bought = store.buyOrEquipShopItem('R_L1');
    expect(bought.ok).toBe(true);
    expect(store.getTackleSync().rodId).toBe('R_L1');
    expect(store.getTackleSync().rodVisual).toBe('carbon');

    // 升级船阶到 Tier 2 并解锁 L1 离岸斜坡
    expect(store.upgradeBoat(2)).toBe(true);
    expect(store.selectSpot('spot_l1_slope')).toBe(true);
  });

  it('keeps length standings for a species and for every catch', () => {
    globalThis.localStorage?.removeItem('sea_finishing_profile_v1');
    const store = new PlayerProfileStore();
    const cast = (fishId: 'F01' | 'F02', weightKg: number) => store.recordCatch({
      fishId,
      meshFamily: 'silvery',
      weightKg,
      grade: 'M',
      spotId: 'spot_pier',
      weatherId: 'Clear_Calm',
      skyPhaseId: 'clear_noon',
      baitId: null,
    });
    const first = cast('F01', 0.4);
    const longer = cast('F01', 0.9);
    const other = cast('F02', 1.2);
    expect(first.standing.firstSpecies).toBe(true);
    expect(first.standing.allRank).toBe(1);
    expect(first.standing.speciesCount).toBe(1);
    expect(longer.standing.firstSpecies).toBe(false);
    expect(longer.standing.lengthM).toBeGreaterThan(first.standing.lengthM);
    expect(longer.standing.lengthM).toBe(fishLengthM(GameConfig.fishSpecies['F01']!, 0.9));
    expect(longer.standing.speciesRank).toBe(1);
    expect(longer.standing.speciesCount).toBe(2);
    expect(longer.standing.speciesBest).toBe(true);
    expect(other.standing.allCount).toBe(3);
    expect(other.standing.speciesCount).toBe(1);
    expect(other.standing.firstSpecies).toBe(true);
    const lengths = [first.standing.lengthM, longer.standing.lengthM, other.standing.lengthM];
    const best = Math.max(...lengths);
    expect([first, longer, other].find(item => item.standing.lengthM === best)?.standing.allRank).toBe(1);
  });

  it('scales fish sustain/burst force with fish size and snaps under-rated line on giant fish', () => {
    const bluefin = GameConfig.fishSpecies['F08']!;
    const small = computeFishStrength(bluefin, bluefin.weight_range_kg[0]!, 1.0, 'Clear_Calm');
    const giant = computeFishStrength(bluefin, bluefin.weight_range_kg[1]!, 1.0, 'Clear_Calm');
    const stormyGiant = computeFishStrength(bluefin, bluefin.weight_range_kg[1]!, 1.0, 'Storm_Edge');

    // 同鱼种：体积越大，持续力与爆发力越强；风暴天气进一步放大拉力
    expect(giant.sizeMultiplier).toBeGreaterThan(small.sizeMultiplier);
    expect(giant.sustainKgf).toBeGreaterThan(small.sustainKgf);
    expect(giant.burstKgf).toBeGreaterThan(small.burstKgf);
    expect(giant.burstKgf).toBeGreaterThan(giant.sustainKgf * 1.5);
    expect(stormyGiant.burstKgf).toBeGreaterThan(giant.burstKgf);

    const lightLineCap = computeLineEffectiveCapacityKgf(GameConfig.shop['L_L0']!.strength_kgf); // PE 1.0 (~7.09 kgf)
    const heavyLineCap = computeLineEffectiveCapacityKgf(GameConfig.shop['L_L4']!.strength_kgf); // PE 10.0 (~70.66 kgf)
    expect(lightLineCap).toBeLessThan(giant.burstKgf);
    expect(heavyLineCap).toBeGreaterThan(small.burstKgf);

    // 1) 用 PE 1.0 细线挂到巨型蓝鳍：即便松线卸力，爆发力远超线强仍会迅速拉爆断线！
    const sSnap = new FishingState();
    const lightMod = {
      sustainKgf: giant.sustainKgf,
      burstKgf: giant.burstKgf,
      lineCapacityKgf: lightLineCap,
      underClassPenalty: 1.5,
      dragAssist: 0.12,
      isLargeFish: true,
      biteDelayScale: 0.2,
    };
    sSnap.update(0, { ...idleInput, modifiers: lightMod });
    for (let t = 0; t < 0.3; t += 1 / 60) sSnap.update(1 / 60, { ...idleInput, cast: true, modifiers: lightMod });
    sSnap.update(1 / 60, { ...idleInput, modifiers: lightMod });
    for (let t = 0; t < rig.cast_seconds + rig.bite_delay_seconds * 0.3; t += 1 / 60) {
      sSnap.update(1 / 60, { ...idleInput, modifiers: lightMod });
    }
    sSnap.update(1 / 60, { ...idleInput, cast: true, modifiers: lightMod });
    for (let t = 0; t < rig.hook_seconds + 0.05; t += 1 / 60) sSnap.update(1 / 60, { ...idleInput, modifiers: lightMod });
    expect(sSnap.phase).toBe('reeling');

    let sawOverload = false;
    for (let t = 0; t < 3.0 && sSnap.phase === 'reeling'; t += 1 / 60) {
      sSnap.update(1 / 60, { ...idleInput, reel: false, ease: true, modifiers: lightMod });
      if (sSnap.overloadWarning) sawOverload = true;
    }
    expect(sawOverload).toBe(true);
    expect(sSnap.phase).toBe('escaped');
    expect(sSnap.snapped).toBe(true);
    expect(sSnap.peakForceKgf).toBeGreaterThanOrEqual(lightLineCap);

    // 2) 换上 PE 10.0 重线 + 重型竿，中同一条常规蓝鳍（small）：冲刺时右键卸力、巡游/喘息时收线不会断线
    const sSafe = new FishingState();
    const heavyMod = {
      sustainKgf: small.sustainKgf,
      burstKgf: small.burstKgf,
      lineCapacityKgf: heavyLineCap,
      underClassPenalty: 1.0,
      dragAssist: 0.42,
      isLargeFish: true,
      biteDelayScale: 0.2,
    };
    sSafe.update(0, { ...idleInput, modifiers: heavyMod });
    for (let t = 0; t < 1.1; t += 1 / 60) sSafe.update(1 / 60, { ...idleInput, cast: true, modifiers: heavyMod });
    sSafe.update(1 / 60, { ...idleInput, modifiers: heavyMod });
    for (let t = 0; t < rig.cast_seconds + rig.bite_delay_seconds * 0.3; t += 1 / 60) {
      sSafe.update(1 / 60, { ...idleInput, modifiers: heavyMod });
    }
    sSafe.update(1 / 60, { ...idleInput, cast: true, modifiers: heavyMod });
    for (let t = 0; t < rig.hook_seconds + 0.05; t += 1 / 60) sSafe.update(1 / 60, { ...idleInput, modifiers: heavyMod });
    expect(sSafe.phase).toBe('reeling');

    let maxCruiseKgf = 0;
    let maxSprintKgf = 0;
    for (let t = 0; t < 5.5 && sSafe.phase === 'reeling'; t += 1 / 60) {
      const wantEase = sSafe.fishBehavior === 'sprint' || sSafe.tension > 0.72;
      sSafe.update(1 / 60, { ...idleInput, reel: !wantEase, ease: wantEase, modifiers: heavyMod });
      if (sSafe.fishBehavior === 'cruise') maxCruiseKgf = Math.max(maxCruiseKgf, sSafe.currentForceKgf);
      if (sSafe.fishBehavior === 'sprint') maxSprintKgf = Math.max(maxSprintKgf, sSafe.currentForceKgf);
    }
    expect(sSafe.snapped).toBe(false);
    expect(maxSprintKgf).toBeGreaterThan(maxCruiseKgf);
  });

  it('generates valid finite 3D tutorial guide meshes (ground arrow, beacon ring, compass arrow)', () => {
    const meshes = [buildDownwardArrowMesh(), buildBeaconRingMesh(), buildCompassArrowMesh(), buildGuideArcSegmentMesh()];
    for (const mesh of meshes) {
      expect(mesh.kind).toBe('mesh');
      const verts = mesh.vertices as Float32Array;
      const idx = mesh.indices as Uint16Array | Uint32Array;
      expect(verts.length).toBeGreaterThan(16 * 8);
      expect(idx.length).toBeGreaterThan(24);
      for (let i = 0; i < verts.length; i++) expect(Number.isFinite(verts[i])).toBe(true);
    }
  });

  it('drives onboarding story and 3D spatial tutorial tasks from arrival to offshore sailing', () => {
    expect(tutorialStepRows.length).toBe(12);
    const tut = new TutorialStore({ stepIndex: 0, finished: false, skipped: false, celebrating: false }, false);

    // 1) 开场三段对话由码头的实际 NPC 触发，引导指向角色。
    expect(tut.currentStep?.kind).toBe('story');
    const meeting = tut.getGuideSync();
    const guideNpc = GameConfig.workers.find(worker => worker.id === meeting.storyNpc?.id)!;
    expect(meeting.active).toBe(true);
    expect(meeting.guideMode).toBe('interact');
    expect(meeting.targetPos).toEqual(guideNpc.position);
    expect(meeting.arriveRadiusM).toBe(guideNpc.talk_radius_m);
    tut.updateStatus({ stepId: meeting.stepId, distanceM: 1, relAngleDeg: 0, aligned: true, arrived: true });
    expect(tut.currentStep?.id).toBe('T01_story_arrive');
    tut.advance(false);
    tut.advance(false);
    expect(tut.storyProgress).toEqual({ index: 3, total: 3 });
    tut.advance(false);

    // 2) T04 抵达码头尽头：步行类金色引导
    expect(tut.currentStep?.id).toBe('T04_walk_pier');
    const sync4 = tut.getGuideSync();
    expect(sync4.active).toBe(true);
    expect(sync4.guideMode).toBe('walk');
    expect(sync4.showGroundBeacon).toBe(true);
    expect(sync4.showCompassArrow).toBe(true);
    expect(sync4.arriveRadiusM).toBeGreaterThan(0);

    // 收到距离状态（未到达不推进，到达后自动进入 T05）
    tut.updateStatus({ stepId: 'T04_walk_pier', distanceM: 9.2, relAngleDeg: 28, aligned: false, arrived: false });
    expect(tut.currentStep?.id).toBe('T04_walk_pier');
    expect(tut.guideStatus.aligned).toBe(false);
    tut.updateStatus({ stepId: 'T04_walk_pier', distanceM: 2.1, relAngleDeg: 4, aligned: true, arrived: true });
    expect(tut.currentStep?.id).toBe('T05_first_catch');

    // T05 为原地抛竿靶圈模式（明确与步行点区分，且位于码头正前方开阔浅海）
    const sync5 = tut.getGuideSync();
    expect(sync5.guideMode).toBe('cast');
    expect(sync5.targetPos[2]).toBeLessThan(0);
    expect(sync5.arriveRadiusM).toBeGreaterThan(0);

    // 3) 从首次渔获、卖鱼和订单，一直推进到解锁新海域并完成首次渔获。
    tut.onEvent('caught_fish');
    expect(tut.currentStep?.id).toBe('T06_harbor_sell');
    expect(tut.getGuideSync().guideMode).toBe('interact');
    expect(tut.getGuideSync().targetPos[0]).toBeLessThan(0);
    tut.updateStatus({ stepId: 'T06_harbor_sell', distanceM: 1.2, relAngleDeg: 0, aligned: true, arrived: true });
    expect(tut.currentStep?.id).toBe('T06_harbor_sell');
    tut.onEvent('harbor_action');
    expect(tut.currentStep?.id).toBe('T08_upgrade');
    tut.onEvent('equipment_upgraded');
    expect(tut.currentStep?.id).toBe('T07_sail_offshore');
    tut.onEvent('sailed_offshore');
    expect(tut.currentStep?.id).toBe('T09_first_contract');
    tut.onEvent('contract_delivered');
    expect(tut.currentStep?.id).toBe('T10_unlock_offshore');
    const targetSpotId = tut.currentStep!.target_spot_id!;
    tut.onEvent('boat_upgraded', { boatTier: GameConfig.fishingSpots[targetSpotId]!.min_boat_tier });
    expect(tut.currentStep?.id).toBe('T11_sail_next');
    tut.onEvent('sailed_offshore', { spotId: targetSpotId });
    expect(tut.currentStep?.id).toBe('T12_next_catch');
    tut.onEvent('caught_fish', { spotId: targetSpotId });
    expect(tut.currentStep).toBeNull();
    expect(tut.isCelebrating).toBe(true);

    // 4) 重播与跳过
    tut.dismissCelebration();
    expect(tut.isCelebrating).toBe(false);
    tut.restart();
    expect(tut.currentStep?.id).toBe('T01_story_arrive');
    tut.skip();
    expect(tut.currentStep).toBeNull();
    expect(tut.getGuideSync().active).toBe(false);
  });

  it('scales cast distance realistically from quick tap (~6m) to full charge (36m+ with rod bonus)', () => {
    // 1) 轻点秒松（约 1 帧 16ms 蓄力）：落在脚前近水 6~8 m，绝不飞出 40 多米
    const quickState = new FishingState();
    quickState.update(0, idleInput);
    quickState.update(1 / 60, { ...idleInput, cast: true });
    quickState.update(1 / 60, { ...idleInput, cast: false });
    expect(quickState.phase).toBe('casting');
    expect(quickState.castDistance).toBeGreaterThanOrEqual(5.9);
    expect(quickState.castDistance).toBeLessThan(8.0);

    // 2) 即使装备 +22m 高级远投竿，轻点秒松依旧可以精准抛近点
    expect(computeCastDistance(0, 22)).toBeCloseTo(6, 1);
    expect(computeCastDistance(0.5, 0)).toBeGreaterThan(17);
    expect(computeCastDistance(0.5, 0)).toBeLessThan(22);
    expect(computeCastDistance(1, 0)).toBeCloseTo(36, 1);
    expect(computeCastDistance(1, 22)).toBeCloseTo(58, 1);
  });
});
