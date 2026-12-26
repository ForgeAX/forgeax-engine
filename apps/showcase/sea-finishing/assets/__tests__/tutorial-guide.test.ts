import { describe, expect, it } from 'vitest';
import { GameConfig, HarborReference, tutorialStepRows } from '../shared/game-config.ts';
import { dockedBoatBoarding, inBoatBoardingRange } from '../shared/harbor-boarding.ts';
import { dryLand, harborNavigationSurfaceY, inRect, moveOnHarbor, setDoorBlockers, walkable } from '../shared/harbor-navigation.ts';
import { harborWorkerVisible, npcInteractionSpots } from '../shared/npc-interact.ts';
import { tackleDoorSpec } from '../shared/tackle-door.ts';
import { guideWalkSegmentClear, planTutorialRoute, tutorialNavigation, tutorialRouteArrows, tutorialRouteNeedsReplan } from '../shared/tutorial-guide.ts';
import { TutorialStore } from '../shared/tutorial-store.ts';
import { PlayerProfileStore } from '../shared/player-profile.ts';
import { voyageGoal } from '../shared/voyage-goal.ts';

function task(id: string) {
  const stepIndex = tutorialStepRows.findIndex(step => step.id === id);
  expect(stepIndex).toBeGreaterThanOrEqual(0);
  return new TutorialStore({ stepIndex }, false);
}

describe('tutorial navigation through the harbor', () => {
  it('keeps dialogue-only guides visible until the last conversation, including replay and resumed saves', () => {
    const store = task('T01_story_arrive');
    const guideWorker = GameConfig.workers.find(worker => worker.id === store.getGuideSync().storyNpc?.id)!;
    expect(guideWorker.tutorial_dialogue_only).toBe(true);
    expect(harborWorkerVisible(guideWorker)).toBe(false);
    for (let i = 0; i < 3; i++) {
      expect(harborWorkerVisible(guideWorker, store.getGuideSync())).toBe(true);
      store.advance(false);
    }
    expect(store.currentStep?.id).toBe('T04_walk_pier');
    expect(harborWorkerVisible(guideWorker, store.getGuideSync())).toBe(false);
    expect(harborWorkerVisible(guideWorker, task('T04_walk_pier').getGuideSync())).toBe(false);
    for (const worker of GameConfig.workers.filter(worker => !worker.tutorial_dialogue_only)) {
      expect(harborWorkerVisible(worker, store.getGuideSync())).toBe(true);
    }
    store.restart();
    expect(harborWorkerVisible(guideWorker, store.getGuideSync())).toBe(true);
    store.skip();
    expect(harborWorkerVisible(guideWorker, store.getGuideSync())).toBe(false);
  });

  it('places the scripted harbor guide in reach of the starting player and waits for dialogue', () => {
    const store = task('T01_story_arrive');
    const guide = store.getGuideSync();
    const [x, , z] = guide.targetPos;
    const spawn = GameConfig.harborLayout.camera;
    const spawnX = GameConfig.harborLayout.island.center[0]! + spawn.stand_x_offset_m;
    expect(guide.storyNpc).toBeDefined();
    expect(walkable(x, z)).toBe(true);
    expect(tutorialNavigation(guide, spawnX, spawn.stand_z, false, false).arrived).toBe(false);
    const end = moveOnHarbor(spawnX, spawn.stand_z, x - spawnX, z - spawn.stand_z);
    expect(tutorialNavigation(guide, ...end, false, false).arrived).toBe(true);
  });

  it('guides players to a walkable pier position and immediately removes the completed walking marker', () => {
    const store = task('T04_walk_pier');
    const guide = store.getGuideSync();
    const [x, , z] = guide.targetPos;
    const spawn = GameConfig.harborLayout.camera;
    const spawnX = GameConfig.harborLayout.island.center[0]! + spawn.stand_x_offset_m;
    expect(walkable(x, z)).toBe(true);
    const end = moveOnHarbor(spawnX, spawn.stand_z, x - spawnX, z - spawn.stand_z);
    expect(end[0]).toBeCloseTo(x);
    expect(end[1]).toBeCloseTo(z);
    expect(tutorialNavigation(guide, x, z + guide.arriveRadiusM + 0.1, false, false).navigationVisible).toBe(true);
    const reached = tutorialNavigation(guide, x, z, false, false);
    expect(reached.arrived).toBe(true);
    expect(reached.navigationVisible).toBe(false);
    store.updateStatus({ ...reached, stepId: guide.stepId, relAngleDeg: 0, aligned: true });
    expect(store.currentStep?.id).toBe('T05_first_catch');
    expect(store.guideStatus.stepId).toBeNull();
    store.updateStatus({ ...reached, stepId: guide.stepId, relAngleDeg: 0, aligned: true });
    expect(store.guideStatus.stepId).toBeNull();
  });

  it('places directional arrows on a walkable route around the harbor seawall', () => {
    const pier = task('T04_walk_pier').getGuideSync();
    const buyer = task('T06_harbor_sell').getGuideSync();
    const from = [pier.targetPos[0], pier.targetPos[2]] as const;
    const to = [buyer.targetPos[0], buyer.targetPos[2]] as const;
    expect(guideWalkSegmentClear(from, to)).toBe(false);
    const path = planTutorialRoute(from, to, buyer.arriveRadiusM);
    expect(path.length).toBeGreaterThan(2);
    expect(path[0]).toEqual(from);
    expect(path.slice(1).every((point, i) => guideWalkSegmentClear(path[i]!, point))).toBe(true);
    const last = path.at(-1)!;
    expect(Math.hypot(last[0] - to[0], last[1] - to[1])).toBeLessThanOrEqual(buyer.arriveRadiusM);
    const arrows = tutorialRouteArrows(path);
    expect(arrows.length).toBeGreaterThan(1);
    expect(arrows.every(arrow => walkable(arrow.x, arrow.z))).toBe(true);
  });

  it('keeps road chevrons at fixed ground positions as the player walks along the pier', () => {
    const guide = task('T04_walk_pier').getGuideSync();
    const from = [guide.targetPos[0], guide.targetPos[2] + 14] as const;
    const to = [guide.targetPos[0], guide.targetPos[2]] as const;
    const path = planTutorialRoute(from, to, guide.arriveRadiusM);
    const original = tutorialRouteArrows(path, from);
    const moved = [from[0], from[1] - 2] as const;
    expect(tutorialRouteNeedsReplan(path, moved)).toBe(false);
    const remaining = tutorialRouteArrows(path, moved);
    expect(original.length).toBeGreaterThan(2);
    expect(remaining[0]).toEqual(original[1]);
    expect(remaining.some(arrow => original.some(previous => previous.x === arrow.x && previous.z === arrow.z))).toBe(true);
  });

  it('places ground guidance above the actual wooden pier surface', () => {
    const { island, pier } = GameConfig.harborLayout;
    expect(harborNavigationSurfaceY(island.center[0]!, pier.root_z - pier.main_length_m / 2))
      .toBeCloseTo(pier.deck_y + pier.deck_surface_offset_m);
    expect(harborNavigationSurfaceY(island.center[0]! + pier.cross_length_m / 3, pier.root_z - pier.main_length_m + pier.cross_width_m / 2))
      .toBeCloseTo(pier.deck_y + pier.deck_surface_offset_m);
  });

  it('places the casting target in water within casting range and hides it from cast until the line is retrieved', () => {
    const pier = task('T04_walk_pier').getGuideSync();
    const guide = task('T05_first_catch').getGuideSync();
    const [x, , z] = guide.targetPos;
    const [px, , pz] = pier.targetPos;
    const castDistance = Math.hypot(x - px, z - pz);
    expect(dryLand(x, z)).toBe(false);
    expect(castDistance - pier.arriveRadiusM).toBeGreaterThanOrEqual(GameConfig.fishing.cast_distance_m[0]!);
    expect(castDistance + pier.arriveRadiusM).toBeLessThanOrEqual(GameConfig.fishing.cast_distance_m[1]!);
    expect(tutorialNavigation(guide, px, pz, false, false).navigationVisible).toBe(true);
    expect(tutorialNavigation(guide, px, pz, true, false).navigationVisible).toBe(false);
    expect(tutorialNavigation(guide, x, z, false, false).arrived).toBe(false);
    expect(tutorialNavigation(guide, px, pz, false, false).navigationVisible).toBe(true);
  });

  it('uses a clear selling position within the actual fish buyer interaction range', () => {
    const store = task('T06_harbor_sell');
    const guide = store.getGuideSync();
    const [x, , z] = guide.targetPos;
    const npc = npcInteractionSpots().find(spot => spot.shop === 'fish_buyer')!;
    expect(walkable(x, z)).toBe(true);
    expect(Math.hypot(x - npc.x, z - npc.z) + guide.arriveRadiusM).toBeLessThan(npc.radiusM);
    const end = moveOnHarbor(x, GameConfig.harborLayout.camera.stand_z, 0, z - GameConfig.harborLayout.camera.stand_z);
    expect(end[1]).toBeCloseTo(z);
    const reached = tutorialNavigation(guide, x, z, false, false);
    expect(reached.arrived).toBe(true);
    expect(reached.navigationVisible).toBe(false);
    store.updateStatus({ ...reached, stepId: guide.stepId, relAngleDeg: 0, aligned: true });
    expect(store.currentStep?.id).toBe('T06_harbor_sell');
    store.onEvent('harbor_action');
    expect(store.currentStep?.id).toBe('T08_upgrade');
  });

  it('guides to the tackle shop door, switches to the interior only on entering, and restores the door guide after leaving', () => {
    const store = task('T08_upgrade');
    const guide = store.getGuideSync();
    const [ax, , az] = guide.approachPos!;
    const [x, , z] = guide.targetPos;
    const door = tackleDoorSpec();
    const npc = npcInteractionSpots().find(spot => spot.shop === 'tackle')!;
    expect(walkable(ax, az)).toBe(true);
    expect(walkable(x, z)).toBe(true);
    expect(inRect(x, z, door.interior)).toBe(true);
    expect(Math.hypot(x - npc.x, z - npc.z) + guide.arriveRadiusM).toBeLessThan(npc.radiusM);
    expect(Math.hypot(ax - door.doorCenter[0], az - door.doorCenter[1]) + guide.approachRadiusM!).toBeLessThanOrEqual(door.interaction.radius_m);
    const outside = tutorialNavigation(guide, ax, az - 2, false, false);
    expect(outside.targetPos).toEqual(guide.approachPos);
    expect(outside.navigationVisible).toBe(true);
    const atDoor = tutorialNavigation(guide, ax, az, false, false);
    expect(atDoor.atApproach).toBe(true);
    expect(atDoor.arrived).toBe(false);
    expect(atDoor.navigationVisible).toBe(false);
    expect(tutorialNavigation(guide, x, door.interior[2] + 0.2, false, false).targetPos).toEqual(guide.targetPos);
    try {
      setDoorBlockers([door.blocker]);
      expect(moveOnHarbor(ax, az, x - ax, z - az)[1]).toBeLessThan(door.wallZ);
      setDoorBlockers([]);
      expect(moveOnHarbor(ax, az, x - ax, z - az)[1]).toBeCloseTo(z);
    } finally {
      setDoorBlockers([]);
    }
    const reached = tutorialNavigation(guide, x, z, false, false);
    expect(reached.arrived).toBe(true);
    expect(reached.navigationVisible).toBe(false);
    expect(tutorialNavigation(guide, ax, az - 2, false, false).targetPos).toEqual(guide.approachPos);
    store.updateStatus({ ...reached, stepId: guide.stepId, relAngleDeg: 0, aligned: true });
    expect(store.currentStep?.id).toBe('T08_upgrade');
    store.onEvent('equipment_upgraded');
    expect(store.currentStep?.id).toBe('T07_sail_offshore');
  });

  it('keeps the guide and F-key boarding active all the way to the pier edge', () => {
    const store = task('T07_sail_offshore');
    const guide = store.getGuideSync();
    const boarding = dockedBoatBoarding();
    const [x, , z] = boarding.position;
    expect(guide.targetPos).toEqual(boarding.position);
    expect(guide.arriveRadiusM).toBe(boarding.radiusM);
    expect(z).toBeCloseTo(boarding.pivot[2]);
    expect(walkable(x, z)).toBe(true);
    expect(walkable(x + boarding.radiusM - 0.01, z)).toBe(true);
    const edgeX = HarborReference.walk.rectangles[1]![1]!;
    for (const offset of [-2, 0, 2]) {
      const edge = moveOnHarbor(x, z + offset, edgeX - x, 0);
      expect(edge[0]).toBeCloseTo(edgeX);
      expect(inBoatBoardingRange(...edge)).toBe(true);
      expect(tutorialNavigation(guide, ...edge, false, false).arrived).toBe(true);
    }
    expect(inBoatBoardingRange(edgeX, z + GameConfig.harborLayout.pier.main_length_m / 2)).toBe(false);
    const spawnZ = GameConfig.harborLayout.camera.stand_z;
    const end = moveOnHarbor(x, spawnZ, 0, z - spawnZ);
    expect(end[0]).toBeCloseTo(x);
    expect(end[1]).toBeCloseTo(z);
    for (const offset of [-2, -1, 0, 1, 2]) {
      const navigation = tutorialNavigation(guide, x, z + offset, false, false);
      expect(navigation.arrived).toBe(inBoatBoardingRange(x, z + offset));
      expect(navigation.navigationVisible).toBe(!navigation.arrived);
    }
    const reached = tutorialNavigation(guide, x, z, false, false);
    store.updateStatus({ ...reached, stepId: guide.stepId, relAngleDeg: 0, aligned: true });
    expect(store.currentStep?.id).toBe('T07_sail_offshore');
    store.onEvent('sailed_offshore');
    expect(store.currentStep?.id).toBe('T09_first_contract');
    expect(store.getGuideSync().active).toBe(false);
    store.onEvent('contract_delivered');
    expect(store.currentStep?.id).toBe('T10_unlock_offshore');
  });

  it('requires the correct boat upgrade, destination, and catch before graduating to further voyages', () => {
    const store = task('T10_unlock_offshore');
    const spotId = store.currentStep!.target_spot_id!;
    const tier = GameConfig.fishingSpots[spotId]!.min_boat_tier;
    store.onEvent('boat_upgraded', { boatTier: tier - 1 });
    expect(store.currentStep?.id).toBe('T10_unlock_offshore');
    store.onEvent('boat_upgraded', { boatTier: tier });
    expect(store.currentStep?.id).toBe('T11_sail_next');
    store.onEvent('sailed_offshore', { spotId: 'spot_l0_reef' });
    expect(store.currentStep?.id).toBe('T11_sail_next');
    store.onEvent('sailed_offshore', { spotId });
    expect(store.currentStep?.id).toBe('T12_next_catch');
    store.onEvent('caught_fish', { spotId: 'spot_l0_reef' });
    expect(store.currentStep?.id).toBe('T12_next_catch');
    store.onEvent('caught_fish', { spotId });
    expect(store.currentStep).toBeNull();
    expect(store.isCelebrating).toBe(true);
    store.dismissCelebration();
    expect(store.showVoyageGoals).toBe(true);
  });

  it('calculates the next voyage requirements and new fishing opportunities from the actual tables', () => {
    const profile = new PlayerProfileStore().snapshot;
    const first = voyageGoal(profile)!;
    expect(first.spot.id).toBe('spot_l1_slope');
    expect(first.coinsReady).toBe(false);
    expect(first.speciesReady).toBe(false);
    expect(first.newSpecies.map(fish => fish.id)).toEqual(['F03', 'F04']);
    expect(first.highestNewFishValue).toBe(Math.max(...first.newSpecies.map(fish => fish.base_price)));
    expect(first.highestContractReward).toBe(GameConfig.contracts.C03!.reward_coins);
    const species = { caughtCount: 1, bestWeightKg: 1, bestGrade: 'M' as const, bestLengthM: 0.5 };
    const enough = { ...profile, coins: first.boat.coin_price, album: { F01: species, F02: species } };
    const ready = voyageGoal(enough)!;
    expect(ready.canUpgrade).toBe(true);
    const player = new PlayerProfileStore(enough);
    expect(player.upgradeBoat(first.boat.tier)).toBe(true);
    expect(voyageGoal(player.snapshot)?.spot.id).toBe(first.spot.id);
    expect(voyageGoal(player.snapshot)?.unlocked).toBe(true);
    expect(player.selectSpot(first.spot.id)).toBe(true);
    const next = voyageGoal(player.snapshot)!;
    expect(next.spot.id).toBe('spot_l2_shelf');
    expect(next.newSpecies.map(fish => fish.id)).toEqual(['F05', 'F09', 'F07']);
    expect(next.highestAvailableSpot.id).toBe(first.spot.id);
    expect(next.discoverySpot.id).toBe(first.spot.id);
    const last = voyageGoal({ ...player.snapshot, boatTier: 4 })!;
    expect(last.spot.id).toBe('spot_l3_kuroshio');
    expect(voyageGoal({ ...player.snapshot, boatTier: 4, discoveredSpots: [...player.snapshot.discoveredSpots, last.spot.id] })).toBeNull();
  });

  it('hides harbor markers when the player is already offshore and leaves only the return-to-harbor instruction', () => {
    for (const step of tutorialStepRows.filter(row => row.guide_mode !== 'none')) {
      const guide = task(step.id).getGuideSync();
      const [x, , z] = GameConfig.fishingSpots.spot_l0_reef!.world_pos;
      const navigation = tutorialNavigation(guide, x, z, false, true);
      expect(navigation.returnToHarbor).toBe(true);
      expect(navigation.navigationVisible).toBe(false);
      expect(navigation.arrived).toBe(false);
    }
  });
});
