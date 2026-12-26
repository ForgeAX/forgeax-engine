import type { Plugin } from '@forgeax/engine/plugin';
import type { GameHost } from '@forgeax/engine/app';
import { defineSystem, Time, Update } from '@forgeax/engine/ecs';
import { INPUT_SNAPSHOT_RESOURCE_KEY, type InputSnapshot } from '@forgeax/engine/input';
import { DirectionalLight, Visibility, VisibilityStateValue } from '@forgeax/engine/render';
import { sceneEntity, Transform, TransformSet, worldResolveSceneEntity } from '@forgeax/engine/scene';
import {
  isFirstPersonHandEntity,
  previewShowsClassicRod,
  previewShowsRodVariant,
  type GearPreview,
  type GuideStatus,
  type GuideSync,
  type SeaMessage,
  type TackleSync,
} from '../shared/fishing-channel.ts';
import { fishSpeciesRows, GameConfig, type FishGrade, type FishMeshFamily, type FishSpeciesRow } from '../shared/game-config.ts';
import { t } from '../shared/i18n.ts';
import { dryLand, groundHeight, harborNavigationSurfaceY } from '../shared/harbor-navigation.ts';
import { harborWorkerVisible } from '../shared/npc-interact.ts';
import { fixedOceanProbe, prepareMooredBoatMotion, sampleBoatWaveMotion, sampleOceanSurface, sampleSurfaceUnder } from '../shared/ocean-waves.ts';
import {
  computeFishStrength,
  computeLineEffectiveCapacityKgf,
  rollCatch,
} from '../shared/player-profile.ts';
import { currentSkyPhaseId, setSkyPhase } from '../shared/sky-look.ts';
import { currentWeatherId, setWeather, weatherWaveScale } from '../shared/weather.ts';
import { CATCH_FAMILIES, SEA_SCHOOL_FAMILIES } from '../world/fp-hands.ts';
import { FishingState, computeCastDistance, type FishingModifiers } from './fishing-state.ts';
import { RodSwap } from './rod-swap.ts';
import { fishHangingRotation, fishMouthWorld, hookedFishPose, hookedTackleKeys, hookedTacklePoses, rotateInspection } from './hooked-fish.ts';
import { GUIDE_RING_OUTER_RADIUS, GUIDE_TURN_ARC_SEGMENTS } from '../geometry/guide-mesh.ts';
import { dockedBoatBoarding, inBoatBoardingRange } from '../shared/harbor-boarding.ts';
import { guideWalkSegmentClear, planTutorialRoute, projectTutorialRoute, tutorialNavigation, tutorialRouteArrows, tutorialRouteNeedsReplan, type GroundPoint } from '../shared/tutorial-guide.ts';
import { departureWakeConfig, departureWakeKeys, sampleDepartureWakePatch } from '../shared/departure-wake.ts';
import { harborDepartureRoute, sampleHarborDeparture, sampleReturnRun, sampleVoyage, voyageConfig } from '../shared/harbor-departure.ts';
import { bowAnchorRoller } from '../geometry/boat-hull.ts';
import { reefFishAt, reefFishHorizontalAt, type bakeReefPatrols } from '../shared/reef-fish.ts';
import { ambientFishDepthAt } from '../shared/ambient-fish.ts';
import { boatWaterFrame } from '../shared/boat-water-frame.ts';
import { BoatOvertopping, overtoppingConfig } from '../shared/boat-overtopping.ts';
import { assetGuid, loadAssetBatch } from '../shared/asset-refs.ts';
import { PACKAGE_IDS } from '../shared/package-ids.ts';
import { add, axisX, conjugate, fishingPose, mul, multiply, pose, rig, guidePoint, rotate, segment, sub, v3, type Pose, type Q4, type V3 } from './fishing-pose.ts';

const REWARD_CLOSE_DELAY_S = 3;

function yawQuat(yaw: number): Q4 {
  return [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
}

/** 相机局部 -Z 朝向 dir。 */
function lookDirQuat(dir: V3): Q4 {
  const h = Math.hypot(dir[0], dir[2]) || 1e-4;
  const yaw = Math.atan2(-dir[0], -dir[2]);
  const pitch = Math.atan2(dir[1], h);
  const cy = Math.cos(yaw / 2), sy = Math.sin(yaw / 2);
  const cx = Math.cos(pitch / 2), sx = Math.sin(pitch / 2);
  return [cy * sx, sy * cx, -sy * sx, cy * cx];
}

function slerpQuat(a: Q4, b: Q4, t: number): Q4 {
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const bb: Q4 = dot < 0 ? [-b[0], -b[1], -b[2], -b[3]] : b;
  if (dot < 0) dot = -dot;
  if (dot > 0.9995) {
    const q: Q4 = [a[0] + (bb[0] - a[0]) * t, a[1] + (bb[1] - a[1]) * t, a[2] + (bb[2] - a[2]) * t, a[3] + (bb[3] - a[3]) * t];
    const len = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
    return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
  }
  const theta = Math.acos(Math.min(1, dot));
  const s = Math.sin(theta);
  const w1 = Math.sin((1 - t) * theta) / s;
  const w2 = Math.sin(t * theta) / s;
  return [a[0] * w1 + bb[0] * w2, a[1] * w1 + bb[1] * w2, a[2] * w1 + bb[2] * w2, a[3] * w1 + bb[3] * w2];
}

type ActiveHookedFish = {
  readonly species: FishSpeciesRow;
  readonly weightKg: number;
  readonly grade: FishGrade;
  readonly scale: number;
  readonly staminaFactor: number;
};

type SchoolFishParams = {
  readonly index: number;
  readonly family: FishMeshFamily;
  readonly radiusX: number;
  readonly radiusZ: number;
  readonly speed: number;
  readonly phase: number;
  readonly depthUnit: number;
  readonly baseLen: number;
  readonly dir: 1 | -1;
  readonly centerOffset: readonly [number, number];
};

function buildSchoolParams(): SchoolFishParams[] {
  return SEA_SCHOOL_FAMILIES.map((family, i) => {
    const ring = i % 3;
    const angleSeed = (i * 2.39996) % (Math.PI * 2);
    const radiusBase = 4.2 + ring * 3.4 + (i % 4) * 1.1;
    const baseLen =
      family === 'billfish' ? 2.55 :
      family === 'tuna' ? 2.05 :
      family === 'cod' ? 1.35 :
      family === 'perch' ? 1.02 : 0.88;
    return {
      index: i,
      family,
      radiusX: radiusBase,
      radiusZ: radiusBase * (0.72 + (i % 3) * 0.16),
      speed: (0.30 + (i % 5) * 0.08) * (family === 'tuna' || family === 'billfish' ? 1.35 : 1.0),
      phase: angleSeed,
      depthUnit: angleSeed / (Math.PI * 2),
      baseLen,
      dir: i % 2 === 0 ? 1 : -1,
      centerOffset: [Math.cos(angleSeed) * (2.2 + ring * 2.8), Math.sin(angleSeed) * (2.0 + ring * 2.6)],
    };
  });
}

const DEFAULT_TACKLE: TackleSync = {
  rodId: 'R_L0',
  rodVisual: 'classic',
  rodClass: 1,
  castBonusM: 0,
  dragAssist: 0.12,
  lineId: 'L_L0',
  linePe: 1.0,
  lineStrengthKgf: 9.1,
  baitId: 'B01',
  baitCount: 8,
  boatTier: 1,
  boatSwayScale: 1.0,
  boatStabilityBonus: 0,
};

export const fishingRuntime: Plugin.Object<{ readonly reefPatrols: ReturnType<typeof bakeReefPatrols> }> = {
  name: 'sea-finishing/fishing',
  inject: ['world', 'seaScene', 'gameHost', 'seaCameraSystem', 'seaCameraController', 'assets'],
  async apply(ctx, config) {
    const world = ctx.world, scene = ctx.seaScene, host: GameHost | undefined = ctx.gameHost;
    const camCtrl = ctx.seaCameraController;
    if (!scene || !host || !camCtrl) throw new Error('Fishing requires scene, host and camera controller');
    const resolve = (key: string) => worldResolveSceneEntity(world, scene.root, sceneEntity(scene.sceneSourceKey, key)).unwrap();
    const poses = fishingPose(0, 0, rig.idle_bend_m, 0);
    const entities = new Map(Object.keys(poses).filter(key => !isFirstPersonHandEntity(key)).map(key => [key, resolve(key)]));
    const rodVariants = (['carbon', 'telescopic'] as const).map(style => {
      const parts = new Map<string, ReturnType<typeof resolve>>();
      const addPart = (sourceKey: string, suffix = sourceKey.slice(3)) => {
        parts.set(sourceKey, resolve(`fp_variant_${style}_${suffix}`));
      };
      for (let i = 0; i < rig.rod_segments; i++) addPart(`fp_rod_${i}`);
      addPart('fp_rod_grip', 'grip');
      for (const part of ['body', 'foot', 'axle', 'handle', 'knob', 'spool', 'rotor']) addPart(`fp_reel_${part}`);
      for (let i = 0; i < rig.detail.gripBandCount; i++) addPart(`fp_band_${i}`);
      for (const key of Object.keys(poses)) {
        if (key.startsWith('fp_guide_') || key.startsWith('fp_stem_')) addPart(key, key);
      }
      return { style, parts, visible: undefined as boolean | undefined };
    });
    for (let i = 0; i < rig.line_segments; i++) entities.set(`fishing_line_${i}`, resolve(`fishing_line_${i}`));
    for (const key of hookedTackleKeys) entities.set(key, resolve(key));
    entities.set('fishing_float', resolve('fishing_float'));
    entities.set('fishing_ripple', resolve('fishing_ripple'));
    entities.set('fishing_ripple_b', resolve('fishing_ripple_b'));
    entities.set('fishing_catch', resolve('fishing_catch'));
    entities.set('reward_backdrop', resolve('reward_backdrop'));
    entities.set('museum_backdrop', resolve('museum_backdrop'));
    entities.set('museum_light', resolve('museum_light'));
    for (const wakeKey of [
      'depart_spray_port',
      'depart_spray_stbd',
      'depart_rooster',
      ...departureWakeKeys,
    ]) {
      entities.set(wakeKey, resolve(wakeKey));
    }
    for (const family of CATCH_FAMILIES) {
      entities.set(`fishing_catch_${family}`, resolve(`fishing_catch_${family}`));
    }
    for (const species of fishSpeciesRows) {
      entities.set(`museum_fish_${species.id}`, resolve(`museum_fish_${species.id}`));
    }
    const schoolParams = buildSchoolParams();
    const schoolEntities = schoolParams.map(p => resolve(`sea_fish_${p.index}`));
    const reefResidents = config.reefPatrols.map(({ habitat, members }) => ({
      habitat,
      waterAtCenter: fixedOceanProbe(habitat.center.x, habitat.center.z),
      members: members.map(member => ({ fish: { ...member, habitat }, entity: resolve(member.key), visible: true })),
    }));
    const guideBeaconArrow = resolve('guide_beacon_arrow');
    const guideBeaconRing = resolve('guide_beacon_ring');
    const guideCastArrow = resolve('guide_cast_arrow');
    const guideCastRing = resolve('guide_cast_ring');
    const guideCompassTurn = resolve('guide_compass_turn');
    const guideCompassAligned = resolve('guide_compass_aligned');
    const guideArcTurn = Array.from({ length: GUIDE_TURN_ARC_SEGMENTS }, (_, i) => resolve(`guide_arc_turn_${i}`));
    const guideArcAligned = Array.from({ length: GUIDE_TURN_ARC_SEGMENTS }, (_, i) => resolve(`guide_arc_aligned_${i}`));
    const guideConfig = GameConfig.tutorialNavigation;
    const guideRouteEntities = Array.from({ length: guideConfig.ground_arrow_count }, (_, i) => resolve(`guide_route_arrow_${i}`));
    let guideRoute: ReturnType<typeof tutorialRouteArrows> = [];
    let guidePath: GroundPoint[] = [];
    let lastRouteKey = '';
    let lastRouteTime = -Infinity;


    const camera = resolve('fp_camera'), boat = resolve('docked_boat_rig'), boatHull = resolve('docked_boat_hull');
    const anchor = resolve('boat_anchor'), anchorCable = resolve('boat_anchor_cable');
    const roller = bowAnchorRoller();
    const anchorHeading = yawQuat(voyageConfig.anchor_heading_deg * Math.PI / 180);
    const voyageRoute = harborDepartureRoute();
    const assets = ctx.assets!;
    const [cockpitMaterial, rainMaterial] = await loadAssetBatch(assets,
      assets.load(assetGuid(PACKAGE_IDS.materials, 'material/boat_cockpit_water'), 'material'),
      assets.load(assetGuid(PACKAGE_IDS.materials, 'material/weather_rain'), 'material'),
    );
    const rainEntity = resolve('weather_rain');
    let lastCameraOrigin: V3 | undefined;
    const cockpitWater = resolve('boat_cockpit_water');
    const sun = resolve('sun');
    const overtopping = new BoatOvertopping();
    const splashEntities = overtopping.droplets.map((_, i) => resolve(`boat_splash_droplet_${i}`));
    let cockpitVisible = false;
    const workers = GameConfig.workers.map(config => ({ config, entity: resolve(`worker_${config.id}`) }));
    const hiddenPose = pose([0, -100, 0], [0, 0, 0, 1], [0, 0, 0]);
    const hiddenFish = pose([0, 0, -4], [0, 0, 0, 1], [0, 0, 0]);
    const hiddenCatch = pose([0, -50, 0], [0, 0, 0, 1], [0, 0, 0]);
    const museumLightOn = pose([0.16, 0.24, -0.08]);
    const museumLightOff = pose([0, -200, 0]);
    const stablePoses = new Set([...Object.values(poses), museumLightOn, museumLightOff]);
    const appliedPoses = new Map<ReturnType<typeof resolve>, Pose>();
    const hiddenEntities = new Set<ReturnType<typeof resolve>>();
    const visibilityChanges = new Map<ReturnType<typeof resolve>, boolean>();
    const publishedHidden = new Set<ReturnType<typeof resolve>>();
    const writePose = (entity: ReturnType<typeof resolve>, value: Pose) => {
      if (appliedPoses.get(entity) === value) return;
      if (stablePoses.has(value)) appliedPoses.set(entity, value);
      else appliedPoses.delete(entity);
      const [x, y, z] = value.scale;
      if (x === 0 && y === 0 && z === 0) {
        if (hiddenEntities.has(entity)) return;
        hiddenEntities.add(entity);
        visibilityChanges.set(entity, true);
      } else if (hiddenEntities.delete(entity)) {
        visibilityChanges.set(entity, false);
      }
      world.set(entity, Transform, value).unwrap();
    };
    const set = (key: string, value: Pose) => writePose(entities.get(key)!, value);
    const lineEntities = Array.from({ length: rig.line_segments }, (_, i) => entities.get(`fishing_line_${i}`)!);
    const hideLine = () => {
      for (const entity of lineEntities) writePose(entity, hiddenPose);
    };
    for (const key of departureWakeKeys) set(key, hiddenPose);
    writePose(cockpitWater, hiddenPose);

    let tackle: TackleSync = { ...DEFAULT_TACKLE };
    const rodSwap = new RodSwap({ id: tackle.rodId, rod: tackle.rodVisual });
    const rodChange = GameConfig.rodChange;
    let initialTackleReceived = false;
    let currentSpotId = 'spot_pier';
    let activeFish: ActiveHookedFish | null = null;
    let pendingBiteDelay: number | undefined;
    let rippleAge = 99;
    let rippleCenter: V3 = [0, 0.04, -20];

    const applyGear = (next: GearPreview) => {
      if ((['classic', 'carbon', 'telescopic'] as const).includes(next.rod) && next.rod !== rodSwap.requested.rod) {
        rodSwap.request({ id: `preview:${next.rod}`, rod: next.rod });
      }
    };

    const state = new FishingState();
    let castOrigin: V3 = [0, 0, 0], castDirection: V3 = [0, 0, -1], castTip: V3 = [0, 0, 0];
    let observedCamera: { pos: V3; quat: Q4 } | null = null;
    let hookCameraStart: { pos: V3; quat: Q4 } | null = null;
    let firstPersonPosition: V3 = [0, 0, 0];
    let castGate = false;
    let fishInspect: {
      closeIn: number;
      spaceReleased: boolean;
      family: string;
      rotation: Q4;
      zoom: number;
      size: number;
      holdPos: V3;
      holdQ: Q4;
    } | null = null;
    let depart: {
      spotId: string;
      returning: boolean;
      elapsed: number;
      arrivalElapsed: number | null;
      origin: V3;
      originQ: Q4;
      start: V3;
      frame: ReturnType<typeof sampleVoyage>;
    } | null = null;
    let departureWakeActive = false;
    let boatNear = false;
    const boarding = dockedBoatBoarding();
    const pivot = boarding.pivot;
    const boatScale = GameConfig.harborLayout.docked_boat.scale ?? 1;
    const life = GameConfig.harborLife;
    const mooredMotion = prepareMooredBoatMotion({
      x: pivot[0],
      z: pivot[2],
      yawRad: ((GameConfig.harborLayout.docked_boat.yaw_deg ?? 0) * Math.PI) / 180,
      halfLengthM: 3.0 * boatScale,
      halfBeamM: 1.05 * boatScale,
      heaveGain: life.boat_heave_m,
      pitchGain: life.boat_pitch_rad,
      rollGain: life.boat_roll_rad,
      chopGain: 1.2,
      maxPitchRad: 0.2,
      maxRollRad: 0.24,
    });
    let exhibit: { family: string; rotation: Q4; zoom: number; size: number; holdPos: V3 | null; holdQ: Q4 | null } | null = null;
    const inspection = rig.inspection;
    let museumOpen = false;
    let museumLayout: { aspect: number; slots: readonly { id: string; cx: number; cy: number; w: number; h: number }[] } = {
      aspect: 1.6,
      slots: [],
    };
    let landingPoint: V3 = [0, 0, 0], lastTarget: V3 = [0, 0, 0], retrieveStart: V3 = [0, 0, 0];
    let landingStartRotation: Q4 = [0, 0, 0, 1];
    let retrieveDistance = 0;

    const port = host.port;
    if (!port) throw new Error('Fishing requires host message port');
    let mode = GameConfig.session.default_game_mode;
    let lastSnapshot = '';
    let lastGuideStatusKey = '';
    let activeGuide: GuideSync = {
      active: false,
      stepId: null,
      guideMode: 'none',
      targetPos: [0, -100, 0],
      arriveRadiusM: 0,
      showGroundBeacon: false,
      showCompassArrow: false,
    };

    const receive = ({ data }: MessageEvent<SeaMessage>) => {
      if (data?.type === 'sea/mode' && (data.mode === 'fishing' || data.mode === 'harbor')) mode = data.mode;
      if (data?.type === 'sea/sky') setSkyPhase(data.id);
      if (data?.type === 'sea/weather') setWeather(data.id);
      if (data?.type === 'sea/gear-preview') applyGear(data.gear);
      if (data?.type === 'sea/guide') {
        activeGuide = data.guide;
        lastGuideStatusKey = '';
        lastRouteKey = '';
      }
      if (data?.type === 'sea/spot') {
        currentSpotId = data.spotId;
        camCtrl.setSpot(data.spotId);
        state.transition('idle');
        observedCamera = hookCameraStart = null;
        camCtrl.setFishingActivity(false, false);
        activeFish = null;
        pendingBiteDelay = undefined;
        if (depart?.spotId === data.spotId && depart.frame.phase === 'blackout') {
          depart.arrivalElapsed ??= 0;
        }
      }
      if (data?.type === 'sea/tackle') {
        tackle = data.tackle;
        rodSwap.request({ id: tackle.rodId, rod: tackle.rodVisual }, !initialTackleReceived);
        initialTackleReceived = true;
        camCtrl.setBoatSwayScale(data.tackle.boatSwayScale);
      }
      if (data?.type === 'sea/reward-close') {
        fishInspect = null;
        castGate = true;
        if (host.uiRoot && host.uiRoot.dataset.uiModal === 'reward') host.uiRoot.dataset.uiModal = '';
      }
      if (data?.type === 'sea/depart' && !depart) {
        const view = world.get(camera, Transform).unwrap();
        const rig = world.get(boat, Transform).unwrap();
        const returning = camCtrl.isOffshore;
        depart = {
          spotId: data.spotId, returning, elapsed: 0, arrivalElapsed: null,
          origin: v3(view.pos), originQ: Array.from(view.quat) as Q4,
          start: add(v3(rig.pos), rotate(Array.from(rig.quat) as Q4, voyageRoute.pivot)),
          frame: sampleVoyage(0, returning, null),
        };
        if (host.uiRoot) host.uiRoot.dataset.uiModal = 'depart';
      }
      if (data?.type === 'sea/museum-slots') {
        museumOpen = data.open ?? data.slots.length > 0;
        museumLayout = { aspect: data.aspect, slots: data.slots };
      }
      if (data?.type === 'sea/exhibit') {
        if (!data.family) exhibit = null;
        else exhibit = {
          family: data.family,
          rotation: exhibit?.family === data.family ? exhibit.rotation : multiply(axisX(0.04), yawQuat(Math.PI * 0.5)),
          zoom: exhibit?.family === data.family ? exhibit.zoom : 1.0,
          size: data.size,
          holdPos: exhibit?.holdPos ?? null,
          holdQ: exhibit?.holdQ ?? null,
        };
      }
      if (data?.type === 'sea/exhibit-rotate') {
        const model = fishInspect ?? exhibit;
        if (model) {
          model.rotation = rotateInspection(model.rotation, data.dyaw, data.dpitch);
          const [min, max] = inspection.zoom_range;
          if (data.dzoom) model.zoom = Math.max(min!, Math.min(max!, model.zoom + data.dzoom));
        }
      }
    };

    const computeModifiers = (): FishingModifiers => {
      const baitItem = tackle.baitId ? GameConfig.shop[tackle.baitId] : undefined;
      const baitDelayScale = baitItem ? Math.max(0.52, 1 - baitItem.bite_bonus * 0.85) : 1.35;
      const lineCapacityKgf = computeLineEffectiveCapacityKgf(tackle.lineStrengthKgf);
      let fishPullScale = 1.0;
      let sustainKgf: number | undefined;
      let burstKgf: number | undefined;
      let underClassPenalty = 1.0;
      let isLargeFish = false;
      let rhythm: FishingModifiers['rhythm'];
      if (activeFish) {
        const sp = activeFish.species;
        const cfg = sp.fight_rhythm;
        const size = ['S', 'M', 'L', 'XL'].indexOf(activeFish.grade);
        rhythm = {
          hits: cfg.hits + (cfg.sizeHitBonus[size] ?? 0),
          cyclesPerSecond: cfg.cyclesPerSecond * (cfg.sizeSpeedMultiplier[size] ?? 1),
          hitWindow: cfg.hitWindow,
          judgementWindowRatios: cfg.judgementWindowRatios,
          feedbackSeconds: cfg.feedbackSeconds,
          roundSeconds: cfg.roundSeconds,
          targetRange: cfg.targetRange,
        };
        const strength = computeFishStrength(sp, activeFish.weightKg, activeFish.staminaFactor, currentWeatherId());
        sustainKgf = strength.sustainKgf;
        burstKgf = strength.burstKgf;
        underClassPenalty = tackle.rodClass < sp.rod_min ? 1 + (sp.rod_min - tackle.rodClass) * 0.22 : 1.0;
        fishPullScale = Math.max(0.55, Math.min(3.4, (strength.burstKgf / lineCapacityKgf) * 1.45 * underClassPenalty));
        isLargeFish = activeFish.grade === 'L' || activeFish.grade === 'XL' || sp.typical_weight_kg >= 8;
      }
      return {
        castBonusM: tackle.castBonusM,
        biteDelayScale: baitDelayScale,
        biteDelaySeconds: pendingBiteDelay,
        fishPullScale,
        sustainKgf,
        burstKgf,
        lineCapacityKgf,
        underClassPenalty,
        dragAssist: tackle.dragAssist + tackle.boatStabilityBonus,
        isLargeFish,
        rhythm,
      };
    };

    let breachRipplePos: V3 | null = null;
    let breachRippleU = 0;

    let schoolSpot: typeof camCtrl.currentSpot | undefined;
    let targetFamilies = new Set<FishMeshFamily>();
    const updateSeaSchool = (elapsed: number, camPos: V3, waveScale: number) => {
      const spot = camCtrl.currentSpot;
      const offshore = spot.is_offshore;
      if (schoolSpot !== spot) {
        schoolSpot = spot;
        targetFamilies.clear();
        for (const id of spot.target_fish_ids) {
          const family = GameConfig.fishSpecies[id]?.mesh_family;
          if (family) targetFamilies.add(family);
        }
      }
      // 岸钓时鱼群围绕码头外侧清澈浅海（视野正中 10~24m），出海时环绕船前方海面（8~28m）
      const schoolCenterX = offshore ? spot.world_pos[0] + 10 : spot.world_pos[0] + 9;
      const schoolCenterZ = offshore ? spot.world_pos[2] - 15 : spot.world_pos[2] - 14;
      breachRipplePos = null;
      breachRippleU = 0;

      for (const p of schoolParams) {
        const ent = schoolEntities[p.index]!;
        const matchesSpot = targetFamilies.size === 0 || targetFamilies.has(p.family);
        if (!matchesSpot) {
          writePose(ent, hiddenPose);
          continue;
        }
        const theta = p.phase + elapsed * p.speed * p.dir;
        const rScale = offshore ? 1.25 : 0.85;
        const cx = schoolCenterX + p.centerOffset[0] * (offshore ? 1.15 : 0.72);
        const cz = schoolCenterZ + p.centerOffset[1] * (offshore ? 1.15 : 0.65);
        const rx = p.radiusX * rScale;
        const rz = p.radiusZ * rScale;

        const cos = Math.cos(theta), sin = Math.sin(theta);
        const fx = cx + cos * rx;
        let fz = cz + sin * rz;
        // 避免码头岸钓时鱼穿入干陆或栈桥正下方
        if (!offshore) {
          for (let k = 0; k < 8 && dryLand(fx, fz); k++) fz -= 2.5;
        }

        // 切线朝向（鱼头为 +Z，因此 yaw = atan2(vx, vz)）
        const vx = -sin * rx * p.dir;
        const vz = cos * rz * p.dir;
        const swimYaw = Math.atan2(vx, vz);
        // 鱼身自然摆尾偏航与微倾
        const tailWag = Math.sin(elapsed * (5.8 + p.speed * 4) + p.index) * 0.14;

        const pitch = Math.cos(elapsed * 1.6 + p.index) * 0.06;

        // 距离相机过远时不刻意放大，近中景保持自然尺度
        const distToCam = Math.hypot(fx - camPos[0], fz - camPos[2]);
        const length = p.baseLen * (offshore ? 1.18 : 1.0);
        const depth = ambientFishDepthAt(spot, fx, fz, elapsed, p.depthUnit, p.phase, length, waveScale);
        const s = depth.visible && distToCam <= 130 ? length : 0;
        const q = multiply(yawQuat(swimYaw + tailWag), axisX(pitch));
        writePose(ent, pose([fx, depth.y, fz], q, [s, s, s]));
      }
    };

    const updateReefFish = (elapsed: number, camPos: V3, waveScale: number) => {
      const config = GameConfig.seabedEcology;
      for (const { habitat, members, waterAtCenter } of reefResidents) {
        const { x, z } = habitat.center;
        const nearby = Math.hypot(x - camPos[0], z - camPos[2]) < config.reef_fish_view_range_m;
        const waterY = nearby ? waterAtCenter(elapsed, waveScale).heightY - config.reef_fish_wave_margin_m : 0;
        for (const member of members) {
          if (!nearby) {
            if (member.visible) writePose(member.entity, hiddenPose);
            member.visible = false;
            continue;
          }
          const horizontal = reefFishHorizontalAt(member.fish, elapsed);
          const sample = reefFishAt(member.fish, horizontal, elapsed, waterY);
          const length = sample.visible ? member.fish.lengthM : 0;
          const q = multiply(yawQuat(sample.yaw), axisX(sample.pitch));
          writePose(member.entity, pose(sample.position, q, [length, length, length]));
          member.visible = sample.visible;
        }
      }
    };

    const system = defineSystem({
      name: 'sea-fishing-animation',
      queries: [],
      after: [ctx.seaCameraSystem!],
      before: [TransformSet],
      fn: () => {
        const time = world.getResource(Time), input = world.getResource<InputSnapshot>(INPUT_SNAPSHOT_RESOURCE_KEY);
        const waveScale = weatherWaveScale();
        const cam = world.get(camera, Transform).unwrap();
        const camPos = v3(cam.pos), camQ = Array.from(cam.quat) as Q4;
        firstPersonPosition = camPos;
        const forward = rotate(camQ, [0, 0, -1]);
        const horizontal = Math.hypot(forward[0], forward[2]);
        const direction: V3 = horizontal > 0 ? [forward[0] / horizontal, 0, forward[2] / horizontal] : [0, 0, -1];
        const layout = GameConfig.harborLayout;
        const curCastDistance = computeCastDistance(state.charge, tackle.castBonusM);
        const maxCastDistance = computeCastDistance(1, tackle.castBonusM);
        const curEndpoint = add(camPos, mul(direction, curCastDistance));
        const maxEndpoint = add(camPos, mul(direction, maxCastDistance));
        // 空闲起步只需最大射程能入海即可开始蓄力；松手释放时检验本次蓄力实际落点是否在海面
        const onLand = !camCtrl.isOffshore && (
          state.phase === 'charging'
            ? dryLand(curEndpoint[0], curEndpoint[2])
            : dryLand(maxEndpoint[0], maxEndpoint[2])
        );
        const active = input.mouse.pointerLocked && mode === 'fishing';
        const previous = state.phase;

        // 鼠标左键同时支持蓄力抛竿/刺鱼/收线，右键主动卸力，A/D 在船上亦可辅助压竿
        const lmbDown = input.mouse.button(0);
        const rmbDown = input.mouse.button(2);
        const debugOpen = Boolean(host.uiRoot?.dataset.environmentDebug);
        const spaceDown = !debugOpen && input.keyboard.downCode(rig.cast_key);
        const spacePressed = !debugOpen && input.keyboard.justPressedCode(rig.cast_key);
        const uiModal = debugOpen ? 'environment-debug' : host.uiRoot?.dataset.uiModal ?? '';
        const suppressCast = host.uiRoot?.dataset.suppressCast === '1';
        const swapAvailable = mode === 'fishing' && uiModal === '' && state.phase === 'idle' && !state.lineVisible
          && !fishInspect && !depart && !museumOpen && !exhibit && !activeGuide.storyNpc && host.uiRoot?.dataset.scenic !== 'true';
        rodSwap.update(time.delta, swapAvailable);
        const swapping = rodSwap.moving || (rodSwap.pending && state.phase === 'idle');
        if (fishInspect || uiModal === 'reward' || suppressCast || debugOpen) castGate = true;
        if (swapping && (spaceDown || lmbDown)) castGate = true;
        if (castGate && !fishInspect && uiModal !== 'reward' && !suppressCast && !debugOpen && !spaceDown && !spacePressed && !lmbDown && !swapping) castGate = false;
        const gameplay = uiModal === '' && !depart && !castGate && !activeGuide.storyNpc && !swapping;
        // 落水计时独立于鼠标锁定。视角切换期间仍需推进抛竿和咬钩等待。
        const controls = gameplay && active;
        const passiveFishing = state.phase === 'casting' || state.phase === 'waiting' || state.phase === 'hooking';
        const spaceForFish = spaceDown && !castGate;
        const castInput = controls && (spaceForFish || (lmbDown && (state.phase === 'idle' || state.phase === 'charging' || state.phase === 'bite')));
        const fightHold = controls && (spaceForFish || lmbDown || input.keyboard.downCode(rig.reel_key));
        const reelInput = state.phase === 'reeling'
          ? fightHold
          : controls && (input.keyboard.downCode(rig.reel_key) || (lmbDown && state.phase === 'retrieving'));
        const steerRight = controls && (input.keyboard.downCode(rig.detail.rightKey) || (camCtrl.isOffshore && input.keyboard.downCode('KeyD')));
        const steerLeft = controls && (input.keyboard.downCode(rig.detail.leftKey) || (camCtrl.isOffshore && input.keyboard.downCode('KeyA')));

        state.update(time.delta, {
          cast: castInput,
          reel: reelInput,
          cancel: controls && input.keyboard.justPressedCode(rig.cancel_key),
          active: gameplay && (active || passiveFishing),
          canCast: !onLand,
          steer: Number(steerRight) - Number(steerLeft),
          rhythmPressed: controls && input.keyboard.justPressedCode(rig.detail.leftKey) ? 'Q'
            : controls && input.keyboard.justPressedCode(rig.detail.rightKey) ? 'E' : undefined,
          ease: rmbDown,
          modifiers: computeModifiers(),
        });
        camCtrl.setFishingActivity(state.lineVisible, ['casting', 'waiting', 'bite', 'hooking'].includes(state.phase));

        // 落水时确定鱼种、体型和本次等待时间，整个等待期间保持不变。
        if (state.phase === 'waiting' && previous === 'casting') {
          activeFish = rollCatch({
            spotId: currentSpotId,
            weatherId: currentWeatherId(),
            skyPhaseId: currentSkyPhaseId(),
            baitId: tackle.baitId,
          });
          const timing = activeFish.species.fight_rhythm;
          const [minDelay, maxDelay] = timing.biteDelayRangeSeconds;
          const sizeIndex = ['S', 'M', 'L', 'XL'].indexOf(activeFish.grade);
          const tutorialStep = activeGuide.active && activeGuide.guideMode === 'cast' && activeGuide.stepId
            ? GameConfig.tutorialSteps[activeGuide.stepId] : undefined;
          pendingBiteDelay = tutorialStep?.first_bite_delay_seconds
            ?? (minDelay + Math.random() * (maxDelay - minDelay)) * (timing.biteSizeMultiplier[sizeIndex] ?? 1);
        }
        if (state.phase === 'bite' && previous !== 'bite') {
          rippleAge = 0;
          rippleCenter = [lastTarget[0], 0.04, lastTarget[2]];
        }

        // 浮漂落水瞬间激起水花环
        if (state.phase === 'waiting' && previous === 'casting') {
          rippleAge = 0;
          rippleCenter = [lastTarget[0], 0.04, lastTarget[2]];
        }

        // 刺鱼瞬间镜头微抖 + 强水花
        if (state.phase === 'hooking' && previous !== 'hooking') {
          camCtrl.triggerShake(0.85);
          camCtrl.faceFishingTarget(lastTarget);
          rippleAge = 0;
          rippleCenter = [lastTarget[0], 0.04, lastTarget[2]];
        }

        // 断线事件通知 UI
        if (state.phase === 'escaped' && previous === 'reeling' && state.snapped) {
          camCtrl.triggerShake(0.6);
          const lineCap = computeLineEffectiveCapacityKgf(tackle.lineStrengthKgf);
          port.postMessage({
            type: 'sea/snap',
            fishId: activeFish?.species.id ?? null,
            requiredPe: activeFish?.species.pe_min ?? 1,
            currentPe: tackle.linePe,
            peakForceKgf: Math.round(Math.max(state.peakForceKgf, lineCap) * 10) / 10,
            lineCapacityKgf: lineCap,
          } satisfies SeaMessage);
        }

        // 起鱼瞬间发送渔获结算事件给 UI（记入鱼舱/图鉴/首杀奖）
        // Keep the fish visibly coming to the rod through the full landing animation.
        // Only open the reward after the landing phase has completed.
        if (state.phase === 'recovering' && previous === 'landing' && activeFish) {
          const ahead = rotate(camQ, [0, 0, -1]);
          const flat = Math.hypot(ahead[0], ahead[2]) || 1;
          const holdQ = lookDirQuat([ahead[0] / flat, -0.04, ahead[2] / flat]);
          fishInspect = {
            closeIn: REWARD_CLOSE_DELAY_S,
            spaceReleased: false,
            family: activeFish.species.mesh_family,
            rotation: multiply(yawQuat(Math.PI * 0.5), fishHangingRotation),
            zoom: 1.0,
            size: Math.min(1.65, Math.max(0.95, activeFish.species.base_length_m * activeFish.scale * 1.5)),
            holdPos: camPos,
            holdQ,
          };
          if (host.uiRoot) {
            host.uiRoot.dataset.uiModal = 'reward';
            host.uiRoot.dataset.suppressCast = '1';
          }
          castGate = true;
          camCtrl.triggerShake(0.45);
          rippleAge = 0;
          rippleCenter = [lastTarget[0], 0.04, lastTarget[2]];
          port.postMessage({
            type: 'sea/catch',
            catch: {
              fishId: activeFish.species.id,
              meshFamily: activeFish.species.mesh_family,
              weightKg: activeFish.weightKg,
              grade: activeFish.grade,
              spotId: currentSpotId,
              weatherId: currentWeatherId(),
              skyPhaseId: currentSkyPhaseId(),
              baitId: tackle.baitId,
              castLandingXZ: [castOrigin[0] + castDirection[0] * state.castDistance, castOrigin[2] + castDirection[2] * state.castDistance],
            },
          } satisfies SeaMessage);
        }

        if (state.phase === 'idle' && previous !== 'idle') {
          activeFish = null;
          pendingBiteDelay = undefined;
        }

        const sway = Math.sin(state.clock * rig.sway_hz) * (state.phase === 'reeling' ? rig.fight_sway_rad : rig.idle_sway_rad);
        const current = fishingPose(state.pitch, sway, state.bend, state.crank, { support: state.support, steer: state.steer, lateralBend: state.lateralBend }, poses);
        const lowered = rodSwap.lowered;
        if (lowered > 0) {
          const root = current.fp_fishing_rig!;
          current.fp_fishing_rig = pose(add(root.pos, mul(v3(rodChange.lower_offset_m), lowered)),
            multiply(axisX(rodChange.lower_pitch_rad * lowered), root.quat), root.scale);
        }
        const gear = rodSwap.displayed;
        const classicOnly = (key: string) =>
          key === 'fp_rod_grip' ||
          /^fp_rod_[0-9]+$/.test(key) ||
          /^fp_band_[0-9]+$/.test(key) ||
          key.startsWith('fp_guide_') ||
          key.startsWith('fp_stem_') ||
          ['fp_reel_body', 'fp_reel_handle', 'fp_reel_knob', 'fp_reel_spool', 'fp_reel_rotor', 'fp_reel_foot', 'fp_reel_axle'].includes(key);

        const rigHidden = uiModal === 'story' || uiModal === 'opening' || activeGuide.storyNpc || depart !== null
          || fishInspect !== null || museumOpen || uiModal === 'museum' || state.phase === 'casting'
          || state.phase === 'waiting' || state.phase === 'bite';
        for (const [key, value] of Object.entries(current)) {
          if (isFirstPersonHandEntity(key)) continue;
          const visible = !(rigHidden && key === 'fp_fishing_rig') && (!classicOnly(key) || previewShowsClassicRod(gear))
            && !(key.startsWith('fp_idle_') && state.lineVisible);
          set(key, visible ? value : hiddenPose);
        }
        for (const variant of rodVariants) {
          const visible = previewShowsRodVariant(gear, variant.style);
          if (!visible && variant.visible === false) continue;
          for (const [key, entity] of variant.parts) writePose(entity, visible ? current[key]! : hiddenPose);
          variant.visible = visible;
        }

        const root = current.fp_fishing_rig!;
        const tip = add(camPos, rotate(camQ, add(root.pos, rotate(root.quat, guidePoint(rig.rod_end_m, state.bend, state.lateralBend)))));
        if (state.phase === 'casting' && previous !== 'casting') {
          castOrigin = camPos;
          castDirection = direction;
          castTip = tip;
        }
        let target = add(castOrigin, mul(castDirection, state.distance));
        const waveAtTarget = sampleSurfaceUnder(target[0], target[2], time.elapsed, waveScale);
        target[1] = waveAtTarget.heightY + rig.float_y_m + Math.sin(state.clock * rig.sway_hz) * rig.float_bob_m;
        if (state.phase === 'casting') {
          const progress = Math.min(1, state.elapsed / rig.cast_seconds);
          const arcScale = Math.min(1, Math.max(0.28, state.castDistance / 36));
          target = add(mul(castTip, 1 - progress), mul(target, progress));
          target[1] += Math.sin(progress * Math.PI) * rig.cast_arc_m * arcScale;
        }
        if (state.phase === 'bite') {
          target[1] -= Math.abs(Math.sin((state.elapsed / rig.hook_seconds) * Math.PI)) * rig.float_bob_m * 2.6;
        }
        if (state.phase === 'reeling') {
          const side: V3 = [-castDirection[2], 0, castDirection[0]];
          const lateralAmp = rig.detail.fishLateralMeters * (state.fishBehavior === 'sprint' ? 1.45 : 1.0);
          target = add(target, mul(side, state.fishSide * lateralAmp * Math.min(1, state.elapsed / rig.hook_seconds)));
          // 冲刺时偶发破水，触发水花环
          if (state.fishBehavior === 'sprint' && rippleAge > 0.75) {
            rippleAge = 0;
            const rWave = sampleOceanSurface(target[0], target[2], time.elapsed, waveScale);
            rippleCenter = [target[0], rWave.heightY + 0.04, target[2]];
          }
        }
        if (state.phase === 'retrieving') {
          if (previous !== 'retrieving') {
            retrieveStart = lastTarget;
            retrieveDistance = state.distance;
          }
          const progress = 1 - state.distance / Math.max(retrieveDistance, Number.EPSILON);
          target = add(mul(retrieveStart, 1 - progress), mul(add(tip, [0, -rig.fish_lift_m, 0]), progress));
        }
        if (state.phase === 'landing') {
          if (previous !== 'landing') landingPoint = lastTarget;
          const p = Math.min(1, state.elapsed / rig.land_seconds);
          const destination = add(tip, [0, -rig.fish_lift_m * 0.65, 0]);
          target = add(mul(landingPoint, 1 - p), mul(destination, p));
          target[1] += Math.sin(p * Math.PI) * rig.fish_lift_m;
        }
        lastTarget = target;

        // 甩竿镜头：跟住鱼饵，落水后一直看着浮标。咬钩并刺鱼后，再飞回第一人称。
        const bobberEye = (): V3 => [
          target[0] - castDirection[0] * rig.detail.bobberCameraBackM,
          Math.max(target[1] + rig.detail.bobberCameraHeightM, rig.detail.bobberCameraMinY),
          target[2] - castDirection[2] * rig.detail.bobberCameraBackM,
        ];
        const showObservedCamera = (pos: V3, quat: Q4) => {
          observedCamera = { pos, quat };
          world.set(camera, Transform, { pos, quat, scale: [1, 1, 1] }).unwrap();
        };
        if (state.phase === 'casting') {
          const raw = Math.min(1, state.elapsed / Math.max(rig.cast_seconds, 0.05));
          const p = raw * raw * (3 - 2 * raw);
          const chase = bobberEye();
          const pos = add(mul(camPos, 1 - p), mul(chase, p));
          showObservedCamera(pos, slerpQuat(camQ, lookDirQuat(sub(target, chase)), p));
        } else if (state.phase === 'waiting' || state.phase === 'bite') {
          const eye = bobberEye();
          showObservedCamera(eye, lookDirQuat(sub(target, eye)));
        } else if (state.phase === 'hooking') {
          const eye = bobberEye();
          hookCameraStart ??= observedCamera ?? { pos: eye, quat: lookDirQuat(sub(target, eye)) };
          const p = Math.min(1, state.elapsed / rig.hook_seconds);
          const smooth = p * p * (3 - 2 * p);
          const pos = add(mul(hookCameraStart.pos, 1 - smooth), mul(camPos, smooth));
          const quat = slerpQuat(hookCameraStart.quat, camQ, smooth);
          world.set(camera, Transform, { pos, quat, scale: [1, 1, 1] }).unwrap();
          // The rig remains at the player's physical hands while the observation camera comes back.
          // Re-express its world transform relative to the moving camera so the line never detaches.
          const intoCamera = conjugate(quat);
          const worldRootPos = add(camPos, rotate(camQ, root.pos));
          set('fp_fishing_rig', pose(rotate(intoCamera, sub(worldRootPos, pos)),
            multiply(intoCamera, multiply(camQ, root.quat)), root.scale));
        } else {
          observedCamera = hookCameraStart = null;
        }

        // 鱼线绘制
        const linePoint = (p: number): V3 => {
          const point = add(mul(tip, 1 - p), mul(target, p));
          point[1] -= Math.sin(Math.PI * p) * rig.line_sag_m * (1 - Math.min(1, state.tension));
          return point;
        };
        if (state.lineVisible && !depart && !fishInspect && !museumOpen && uiModal !== 'museum') {
          let start = linePoint(0);
          for (let i = 0; i < lineEntities.length; i++) {
            const end = linePoint((i + 1) / lineEntities.length);
            writePose(lineEntities[i]!, segment(start, end, rig.line_radius_m / rig.rope_mesh_radius_m));
            start = end;
          }
        } else {
          hideLine();
        }

        // 双锥浮漂（随真实 3D 波面坡度自然倾斜起伏）
        const bobberScale: V3 = state.lineVisible && !fishInspect && !museumOpen && uiModal !== 'museum'
          ? [1.25, 1.25, 1.25] : [0, 0, 0];
        const waveTiltX = Math.max(-0.35, Math.min(0.35, waveAtTarget.slopeZ * 0.85));
        const waveTiltZ = Math.max(-0.35, Math.min(0.35, -waveAtTarget.slopeX * 0.85));
        const bobberTilt: Q4 =
          state.phase === 'bite'
            ? axisX(0.45)
            : multiply(axisX(waveTiltX), [0, 0, Math.sin(waveTiltZ * 0.5), Math.cos(waveTiltZ * 0.5)]);
        set('fishing_float', pose(target, bobberTilt, bobberScale));

        // 先更新海里实时游动的 14 条程序化鱼群（获取跃水涟漪位置）
        updateSeaSchool(time.elapsed, camPos, waveScale);
        updateReefFish(time.elapsed, camPos, waveScale);

        // 水花扩散涟漪环（贴合真实 3D 波面高度）
        rippleAge += time.delta;
        const showRippleA = rippleAge < 1.2;
        const ageB = rippleAge - 0.25;
        const showRippleB = ageB > 0 && ageB < 1.1;
        const liveRippleCenter: V3 = showRippleA || showRippleB
          ? [rippleCenter[0], sampleOceanSurface(rippleCenter[0], rippleCenter[2], time.elapsed, waveScale).heightY + 0.04, rippleCenter[2]]
          : rippleCenter;
        const rA = 0.4 + rippleAge * 2.4;
        set('fishing_ripple', showRippleA ? pose(liveRippleCenter, [0, 0, 0, 1], [rA, 1, rA]) : hiddenPose);
        if (showRippleB) {
          const rB = 0.3 + Math.max(0, ageB) * 2.1;
          set('fishing_ripple_b', pose(liveRippleCenter, [0, 0, 0, 1], [rB, 1, rB]));
        } else if (breachRipplePos) {
          const bWaveY = sampleOceanSurface(breachRipplePos[0], breachRipplePos[2], time.elapsed, waveScale).heightY + 0.04;
          const rSea = 0.45 + breachRippleU * 2.6;
          set('fishing_ripple_b', pose([breachRipplePos[0], bWaveY, breachRipplePos[2]], [0, 0, 0, 1], [rSea, 1, rSea]));
        } else {
          set('fishing_ripple_b', hiddenCatch);
        }

        // 被钓中的 3D 鱼模型：在咬钩/刺鱼/遛鱼/起鱼阶段实时在海里挣扎破水并拉出水面向玩家展示！
        const landingFinish = state.phase === 'recovering' && previous === 'landing';
        const fishVisible = activeFish !== null && (state.phase === 'hooking' || state.phase === 'reeling' || state.phase === 'landing' || landingFinish);
        const activeFamily = activeFish?.species.mesh_family ?? 'silvery';
        const fishSize = activeFish ? activeFish.species.base_length_m * activeFish.scale : 0.7;
        const heading = Math.atan2(target[0] - camPos[0], target[2] - camPos[2]);
        const swimHeading = heading + Math.PI + Math.sin(state.clock * 11) * 0.45;
        const fishPitch = state.fishBehavior === 'sprint' ? -0.35 : 0.08;
        let fishRotation = multiply(yawQuat(swimHeading), axisX(fishPitch));
        if (fishVisible && (state.phase === 'landing' || landingFinish)) {
          if (previous !== 'landing') {
            const priorFish = world.get(entities.get(`fishing_catch_${activeFamily}`)!, Transform).unwrap();
            landingStartRotation = Array.from(priorFish.quat) as Q4;
          }
          const progress = landingFinish ? 1 : Math.min(1, state.elapsed / rig.land_seconds);
          const ease = progress * progress * (3 - 2 * progress);
          const hanging = multiply(yawQuat(heading + Math.PI / 2), fishHangingRotation);
          fishRotation = slerpQuat(landingStartRotation, hanging, ease);
        }
        const fishYOffset =
          state.phase === 'landing' || landingFinish
            ? -0.22
            : state.fishBehavior === 'sprint'
              ? 0.06 + Math.abs(Math.sin(state.clock * 6)) * 0.24
              : -0.26;
        const caughtPose = hookedFishPose(
          activeFamily,
          add(target, [0, fishYOffset, 0]),
          fishRotation,
          fishSize,
        );
        set('fishing_catch', hiddenCatch);
        for (const family of CATCH_FAMILIES) {
          set(
            `fishing_catch_${family}`,
            fishVisible && family === activeFamily ? caughtPose : hiddenCatch,
          );
        }
        const hookedLineVisible = fishVisible && state.lineVisible && !fishInspect && !exhibit && !museumOpen && !depart;
        const hookedTackle = hookedLineVisible ? hookedTacklePoses(activeFamily, caughtPose, target) : undefined;
        for (const key of hookedTackleKeys) {
          set(key, hookedTackle?.[key] ?? hiddenCatch);
        }
        if (host.uiRoot) host.uiRoot.dataset.uiModal = fishInspect ? 'reward' : (host.uiRoot.dataset.uiModal === 'reward' ? '' : host.uiRoot.dataset.uiModal);
        if (fishInspect) {
          // The unlocked pointer is handled by the reward panel. Never apply both input streams.
          const motion = input.mouse.pointerLocked ? input.mouse.movementDelta : undefined;
          const turn = Number(input.keyboard.downCode('KeyD') || input.keyboard.downCode('ArrowRight'))
            - Number(input.keyboard.downCode('KeyA') || input.keyboard.downCode('ArrowLeft'));
          const lift = Number(input.keyboard.downCode('ArrowDown')) - Number(input.keyboard.downCode('ArrowUp'));
          fishInspect.rotation = rotateInspection(fishInspect.rotation,
            (motion?.x ?? 0) * inspection.drag_yaw_rad_per_px + turn * time.delta * inspection.turn_rad_per_second,
            (motion?.y ?? 0) * inspection.drag_pitch_rad_per_px + lift * time.delta * inspection.tilt_rad_per_second);
          const holdPos = fishInspect.holdPos;
          const holdQ = fishInspect.holdQ;
          world.set(camera, Transform, { pos: holdPos, quat: holdQ, scale: [1, 1, 1] }).unwrap();
          const inspectDepth = 0.88;
          const reveal = Math.min(1, (REWARD_CLOSE_DELAY_S - fishInspect.closeIn) / (REWARD_CLOSE_DELAY_S * 0.15));
          const revealEase = 1 - Math.pow(1 - Math.max(0, reveal), 3);
          const inspectScale = fishInspect.size * 0.5 * fishInspect.zoom * (0.7 + 0.3 * revealEase);
          const pivotZ = fishInspect.family === 'billfish' ? 0.12 : -0.05;
          const fishQ = multiply(holdQ, fishInspect.rotation);
          const anchorPos = add(holdPos, rotate(holdQ, [-0.22 * revealEase, 0.03, -inspectDepth]));
          const fishPos = add(anchorPos, mul(rotate(fishQ, [0, 0, pivotZ * inspectScale]), -1));
          const fishPose = pose(fishPos, fishQ, [inspectScale, inspectScale, inspectScale]);
          for (const family of CATCH_FAMILIES) {
            set(
              `fishing_catch_${family}`,
              family === fishInspect.family ? fishPose : hiddenCatch,
            );
          }
          set('fishing_catch', hiddenCatch);
          set('reward_backdrop', hiddenCatch);
          if (fishInspect.closeIn > 0) fishInspect.closeIn = Math.max(0, fishInspect.closeIn - time.delta);
          else if (!fishInspect.spaceReleased && !spaceDown) fishInspect.spaceReleased = true;
          else if (fishInspect.spaceReleased && spacePressed) {
            fishInspect = null;
            castGate = true;
            if (host.uiRoot && host.uiRoot.dataset.uiModal === 'reward') host.uiRoot.dataset.uiModal = '';
            port.postMessage({ type: 'sea/reward-close' } satisfies SeaMessage);
          }
        } else {
          set('reward_backdrop', hiddenCatch);
        }
        const museumActive = museumOpen || (host.uiRoot?.dataset.uiModal ?? '') === 'museum';
        const showingMuseum = museumActive && exhibit !== null && !fishInspect;
        if (showingMuseum && exhibit) {
          if (!exhibit.holdPos || !exhibit.holdQ) {
            const ahead = rotate(camQ, [0, 0, -1]);
            const flat = Math.hypot(ahead[0], ahead[2]) || 1;
            exhibit.holdPos = camPos;
            exhibit.holdQ = lookDirQuat([ahead[0] / flat, -0.04, ahead[2] / flat]);
          }
          const turnKey = Number(input.keyboard.downCode('KeyD') || input.keyboard.downCode('ArrowRight'))
            - Number(input.keyboard.downCode('KeyA') || input.keyboard.downCode('ArrowLeft'));
          const liftKey = Number(input.keyboard.downCode('ArrowDown') || input.keyboard.downCode('KeyS'))
            - Number(input.keyboard.downCode('ArrowUp') || input.keyboard.downCode('KeyW'));
          exhibit.rotation = rotateInspection(exhibit.rotation, turnKey * time.delta * inspection.turn_rad_per_second,
            liftKey * time.delta * inspection.tilt_rad_per_second);
          const holdPos = exhibit.holdPos;
          const holdQ = exhibit.holdQ;
          world.set(camera, Transform, { pos: holdPos, quat: holdQ, scale: [1, 1, 1] }).unwrap();
          const detailDepth = 0.85;
          const detailScale = exhibit.size * 0.5 * exhibit.zoom;
          const pivotZ = exhibit.family === 'billfish' ? 0.12 : -0.05;
          const fishQ = multiply(holdQ, exhibit.rotation);
          const anchorPos = add(holdPos, rotate(holdQ, [0, 0.01, -detailDepth]));
          const fishPos = add(anchorPos, mul(rotate(fishQ, [0, 0, pivotZ * detailScale]), -1));
          const fishPose = pose(fishPos, fishQ, [detailScale, detailScale, detailScale]);
          for (const family of CATCH_FAMILIES) {
            set(`fishing_catch_${family}`, family === exhibit.family ? fishPose : hiddenCatch);
          }
          set('reward_backdrop', pose(add(holdPos, rotate(holdQ, [0, 0, -1.25])), holdQ, [16, 10, 0.04]));
        }
        const museumGallery = museumActive && exhibit === null && !fishInspect;
        if (!museumGallery) {
          for (const species of fishSpeciesRows) set(`museum_fish_${species.id}`, hiddenFish);
          set('museum_backdrop', hiddenFish);
        } else {
          // 采用近裁剪安全深度 0.52m（挡板 -0.82m），彻底避免港口墙体/地面深度遮挡，同时等比保持鱼缸内鱼体视觉尺寸
          const depth = 0.52;
          const fov = (GameConfig.fp.fov_deg * Math.PI) / 180;
          const tanHalf = Math.tan(fov / 2);
          const aspect = museumLayout.aspect > 0.3 ? museumLayout.aspect : 1.6;
          const shown = new Set<string>();
          museumLayout.slots.forEach((slot, index) => {
            shown.add(slot.id);
            const ndcX = slot.cx * 2 - 1;
            const ndcY = 1 - slot.cy * 2;
            const tankW = slot.w * 2 * aspect * tanHalf * depth;
            const tankH = slot.h * 2 * tanHalf * depth;
            const species = GameConfig.fishSpecies[slot.id];
            const fam = species?.mesh_family ?? 'silvery';
            const long = fam === 'billfish' ? 1.56 : 1.16;
            const tall = fam === 'pomfret' || fam === 'billfish' ? 0.92 : fam === 'mahi' || fam === 'bream' ? 0.72 : 0.56;
            const scale = Math.max(0.02, Math.min(tankW / long, tankH / tall) * 0.88);
            const yaw = Math.PI * 0.5 + Math.sin(time.elapsed * 0.85 + index * 0.65) * 0.52;
            const pitch = 0.05 + Math.sin(time.elapsed * 1.2 + index * 0.9) * 0.04;
            const bobY = Math.sin(time.elapsed * 1.55 + index * 0.8) * tankH * 0.035;
            const centerZShift = fam === 'billfish' ? -0.14 * scale : 0.04 * scale;
            const fishLocalQ = multiply(yawQuat(yaw), axisX(pitch));
            const basePos: V3 = [ndcX * aspect * tanHalf * depth, ndcY * tanHalf * depth + bobY, -depth];
            set(
              `museum_fish_${slot.id}`,
              pose(
                add(basePos, rotate(fishLocalQ, [0, 0, centerZShift])),
                fishLocalQ,
                [scale, scale, scale],
              ),
            );
          });
          for (const species of fishSpeciesRows) {
            if (!shown.has(species.id)) set(`museum_fish_${species.id}`, hiddenFish);
          }
          const coverH = tanHalf * 2.4 * 1.2;
          const coverW = coverH * aspect;
          set('museum_backdrop', pose([0, 0, -0.82], [0, 0, 0, 1], [coverW, coverH, 0.02]));
        }
        set('museum_light', museumGallery || showingMuseum || fishInspect !== null ? museumLightOn : museumLightOff);

        // 3D 新手空间引导：陆地金色步行箭头 / 海面翠青抛竿靶圈 + 主角眼前方向指引 3D 箭头
        if (activeGuide.active && mode === 'fishing' && !fishInspect && !depart && !museumActive && (host.uiRoot?.dataset.uiModal ?? '') === '' && host.uiRoot?.dataset.scenic !== 'true') {
          const navigation = tutorialNavigation(activeGuide, camPos[0], camPos[2], state.lineVisible, camCtrl.isOffshore);
          const { targetPos, arrived, navigationVisible, distanceM: distXZ } = navigation;
          const [tx, ty, tz] = targetPos;
          const dx = tx - camPos[0];
          const dz = tz - camPos[2];
          const isCastGuide = activeGuide.guideMode === 'cast';
          // 光圈外径与配表的到达半径一致，玩家踩入光圈即可满足判定。
          const ringRadius = isCastGuide ? navigation.radiusM : Math.min(navigation.radiusM, guideConfig.max_ring_radius_m);
          const ringScale = ringRadius / GUIDE_RING_OUTER_RADIUS;
          const bob = guideConfig.beacon_bob_m * (0.5 + 0.5 * Math.sin(time.elapsed * guideConfig.beacon_bob_hz * Math.PI * 2));
          const beaconScale = guideConfig.beacon_scale;

          // 1) 目标点 3D 空间信标：步行/交互用暖金色地面箭头+光圈；抛竿用海面翠青色宽阔靶圈+浮标箭头
          if (activeGuide.showGroundBeacon && navigationVisible) {
            if (isCastGuide) {
              const waveAtGuide = sampleOceanSurface(tx, tz, time.elapsed, waveScale);
              const seaY = waveAtGuide.heightY;
              writePose(guideCastArrow, pose([tx, seaY + guideConfig.water_beacon_hover_m + bob, tz], [0, 0, 0, 1], [beaconScale, beaconScale, beaconScale]),
              );
              writePose(guideCastRing, pose([tx, seaY + 0.08, tz], [0, 0, 0, 1], [ringScale, 1, ringScale]),
              );
              writePose(guideBeaconArrow, hiddenPose);
              writePose(guideBeaconRing, hiddenPose);
            } else {
              writePose(guideBeaconArrow, pose([tx, ty + (activeGuide.storyNpc ? guideConfig.npc_beacon_hover_m : guideConfig.beacon_hover_m) + bob, tz],
                  [0, 0, 0, 1], [beaconScale, beaconScale, beaconScale]),
              );
              writePose(guideBeaconRing, pose([tx, ty + 0.06, tz], [0, 0, 0, 1], [ringScale, 1, ringScale]),
              );
              writePose(guideCastArrow, hiddenPose);
              writePose(guideCastRing, hiddenPose);
            }
          } else {
            writePose(guideBeaconArrow, hiddenPose);
            writePose(guideBeaconRing, hiddenPose);
            writePose(guideCastArrow, hiddenPose);
            writePose(guideCastRing, hiddenPose);
          }

          // Markers remain at fixed world positions until the player passes them or the path becomes obstructed.
          if (!isCastGuide && navigationVisible && activeGuide.showCompassArrow) {
            const from = [camPos[0], camPos[2]] as const;
            const routeKey = [activeGuide.stepId, tx, tz, navigation.atApproach].join(':');
            if (routeKey !== lastRouteKey || time.elapsed - lastRouteTime >= guideConfig.route_refresh_seconds) {
              if (routeKey !== lastRouteKey || tutorialRouteNeedsReplan(guidePath, from)) {
                guidePath = planTutorialRoute(from, [tx, tz], navigation.radiusM);
              }
              lastRouteKey = routeKey;
              lastRouteTime = time.elapsed;
            }
            guideRoute = tutorialRouteArrows(guidePath, from);
            const heightAt = harborNavigationSurfaceY;
            const probe = guideConfig.ground_height_probe_m;
            for (const [i, entity] of guideRouteEntities.entries()) {
              const arrow = guideRoute[i];
              if (!arrow) { writePose(entity, hiddenPose); continue; }
              const sx = Math.sin(arrow.yaw), sz = Math.cos(arrow.yaw);
              const groundY = heightAt(arrow.x, arrow.z);
              const front = heightAt(arrow.x + sx * probe, arrow.z + sz * probe);
              const back = heightAt(arrow.x - sx * probe, arrow.z - sz * probe);
              const right = heightAt(arrow.x + sz * probe, arrow.z - sx * probe);
              const left = heightAt(arrow.x - sz * probe, arrow.z + sx * probe);
              if (Math.max(front, back, right, left, groundY) - Math.min(front, back, right, left, groundY) > guideConfig.ground_max_step_m) {
                writePose(entity, hiddenPose); continue;
              }
              const pitch = -Math.atan2(front - back, 2 * probe);
              const roll = Math.atan2(right - left, 2 * probe);
              const surfaceQ = multiply(yawQuat(arrow.yaw), multiply(axisX(pitch), [0, 0, Math.sin(roll / 2), Math.cos(roll / 2)]));
              writePose(entity, pose([arrow.x, groundY + guideConfig.ground_arrow_height_m, arrow.z],
                surfaceQ, v3(guideConfig.ground_arrow_scale)));
            }
          } else {
            guideRoute = [];
            guidePath = [];
            lastRouteKey = '';
            for (const entity of guideRouteEntities) writePose(entity, hiddenPose);
          }

          // 2) 主角眼前 3D 空间方向指引箭头（根据相对朝向实时指向目标，并在对准/未对准间切换翠绿与暖金状态）
          const fx = forward[0], fz = forward[2];
          const fLen = Math.hypot(fx, fz) || 1;
          const nfx = fx / fLen, nfz = fz / fLen;
          const firstArrow = guideRoute[0], playerPoint: GroundPoint = [camPos[0], camPos[2]];
          const projection = projectTutorialRoute(guidePath, playerPoint);
          const nextWaypoint = projection ? guidePath[projection.segment] : undefined;
          const aim: GroundPoint = firstArrow && guideWalkSegmentClear(playerPoint, [firstArrow.x, firstArrow.z])
            ? [firstArrow.x, firstArrow.z] : nextWaypoint ?? [tx, tz];
          const aimX = aim[0] - camPos[0];
          const aimZ = aim[1] - camPos[2];
          const crossY = nfx * aimZ - nfz * aimX;
          const dotFwd = nfx * aimX + nfz * aimZ;
          const relAngleRad = Math.atan2(crossY, dotFwd); // 负=左，正=右，0=正前方对准
          const relAngleDeg = Math.round((relAngleRad * 180) / Math.PI);
          const aligned = Math.abs(relAngleRad) <= 0.28 || distXZ < 1.2;

          // 方向通过任务栏显示，场景中隐藏遮挡视线的弧线和箭头。
          writePose(guideCompassAligned, hiddenPose);
          writePose(guideCompassTurn, hiddenPose);
          for (const entity of [...guideArcTurn, ...guideArcAligned]) writePose(entity, hiddenPose);

          // 3) 节流回传实时距离、朝向与到达判定给 UI
          const guideStatus: GuideStatus = {
            stepId: activeGuide.stepId,
            distanceM: Math.round(distXZ * 10) / 10,
            relAngleDeg: Math.round(relAngleDeg / 2) * 2,
            aligned,
            arrived,
            playerXZ: [Math.round(camPos[0] * 2) / 2, Math.round(camPos[2] * 2) / 2],
            targetPos,
            atApproach: navigation.atApproach,
            navigationVisible,
            returnToHarbor: navigation.returnToHarbor,
          };
          const statusKey = JSON.stringify(guideStatus);
          if (statusKey !== lastGuideStatusKey) {
            lastGuideStatusKey = statusKey;
            port.postMessage({ type: 'sea/guide-status', status: guideStatus } satisfies SeaMessage);
          }
        } else {
          writePose(guideBeaconArrow, hiddenPose);
          writePose(guideBeaconRing, hiddenPose);
          writePose(guideCastArrow, hiddenPose);
          writePose(guideCastRing, hiddenPose);
          writePose(guideCompassTurn, hiddenPose);
          writePose(guideCompassAligned, hiddenPose);
          for (const entity of guideArcTurn) writePose(entity, hiddenPose);
          for (const entity of guideArcAligned) writePose(entity, hiddenPose);
          for (const entity of guideRouteEntities) writePose(entity, hiddenPose);
          guideRoute = [];
          guidePath = [];
          lastRouteKey = '';
        }
        // 港口系泊小艇：由真实 3D 海浪四点浮筒物理驱动垂荡、纵摇、横摇与拍浪微抖动
        const modalNow = debugOpen ? 'environment-debug' : host.uiRoot?.dataset.uiModal ?? '';
        const nearBoat = modalNow === ''
          && !camCtrl.isOffshore
          && !fishInspect
          && !depart
          && mode === 'fishing'
          && (state.phase === 'idle' || state.phase === 'recovering' || state.phase === 'escaped')
          && inBoatBoardingRange(camPos[0], camPos[2], boarding);
        if (nearBoat !== boatNear) {
          boatNear = nearBoat;
          port.postMessage({ type: 'sea/boat-near', near: nearBoat } satisfies SeaMessage);
        }
        if (nearBoat && input.keyboard.justPressedCode('KeyF')) {
          port.postMessage({ type: 'sea/boat-board' } satisfies SeaMessage);
        }
        if (depart) {
          depart.elapsed += time.delta;
          if (depart.arrivalElapsed !== null) depart.arrivalElapsed += time.delta;
          const frame = sampleVoyage(depart.elapsed, depart.returning, depart.arrivalElapsed);
          if (frame.phase !== depart.frame.phase || frame.fade !== depart.frame.fade) {
            port.postMessage({ type: 'sea/voyage-frame', spotId: depart.spotId, phase: frame.phase, fade: frame.fade } satisfies SeaMessage);
          }
          depart.frame = frame;
        }
        const underway = depart && (depart.arrivalElapsed === null || depart.frame.docking > 0);
        let boatHeading = 0;
        if (depart && underway) {
          const route = voyageRoute;
          // On return the boat turns offshore, then follows the same clearance path backwards into the berth.
          const returning = depart.returning && depart.arrivalElapsed === null;
          const departure = returning
            ? sampleReturnRun(depart.frame.run, depart.start, route)
            : sampleHarborDeparture(depart.arrivalElapsed === null ? depart.frame.run : depart.frame.docking, route);
          boatHeading = departure.yaw;
          const { travelM: travel, throttle, propwashThrottle } = departure;
          const runWave = sampleBoatWaveMotion({
            x: departure.x,
            z: departure.z,
            yawRad: ((layout.docked_boat.yaw_deg ?? 180) * Math.PI) / 180 + boatHeading,
            halfLengthM: 3.0 * boatScale,
            halfBeamM: 1.05 * boatScale,
            timeSeconds: time.elapsed,
            waveScale,
            heaveGain: life.boat_heave_m * (1 - 0.05 * throttle),
            pitchGain: life.boat_pitch_rad * (1 - 0.25 * throttle),
            rollGain: life.boat_roll_rad * (1 - 0.35 * throttle),
            chopGain: 1.2 + 0.3 * throttle,
            maxPitchRad: 0.2 + 0.02 * throttle,
            maxRollRad: 0.24 - 0.04 * throttle,
          });
          // 船朝 -Z 前进：绕 +X 正向旋转使 -Z 船首昂起破浪、+Z 船尾双舷外机压水吃水
          const planingPitch = 0.088 * throttle + runWave.pitchRad;
          const headingQ = yawQuat(boatHeading);
          const planingQ = multiply(headingQ, multiply(
            axisX(planingPitch),
            [0, 0, Math.sin(runWave.rollRad * 0.5), Math.cos(runWave.rollRad * 0.5)],
          ));
          const boatHeave = runWave.heaveY + 0.06 * throttle;
          world.set(
            boat,
            Transform,
            pose(sub([departure.x, boatHeave, departure.z], rotate(planingQ, pivot)), planingQ),
          ).unwrap();

          const center: V3 = [departure.x, boatHeave, departure.z];
          const seaNowY = sampleOceanSurface(center[0], center[2], time.elapsed, waveScale).heightY;

          // 1) 船身左右两侧破浪高扬飞溅水花幕（随油门爬升并高速动态翻腾抖动）
          const tFast = time.elapsed;
          const flutterL = 1 + 0.11 * Math.sin(tFast * 24) + 0.06 * Math.cos(tFast * 39);
          const flutterR = 1 + 0.11 * Math.cos(tFast * 26) + 0.06 * Math.sin(tFast * 35);
          const sprayRollQ = multiply(headingQ, [0, 0, Math.sin(runWave.rollRad * 0.35), Math.cos(runWave.rollRad * 0.35)]);
          set(
            'depart_spray_port',
            pose(
              [center[0], seaNowY + 0.12, center[2]],
              sprayRollQ,
              [throttle * (0.95 + 0.08 * flutterL), throttle * 1.05 * flutterL, 0.72 + 0.38 * throttle],
            ),
          );
          set(
            'depart_spray_stbd',
            pose(
              [center[0], seaNowY + 0.12, center[2]],
              sprayRollQ,
              [throttle * (0.95 + 0.08 * flutterR), throttle * 1.05 * flutterR, 0.72 + 0.38 * throttle],
            ),
          );

          // 船尾只保留短距离的螺旋桨涌水，后方尾流由真实航迹上的泡沫碎片组成。
          const wake = departureWakeConfig;
          const stern = add(center, rotate(headingQ, [0, 0, wake.stern_offset_m]));
          const sternWater = sampleSurfaceUnder(stern[0], stern[2], time.elapsed, waveScale);
          const roosterPulse = 1 + 0.14 * Math.sin(tFast * 29);
          const roosterLength = wake.rooster_length_m[0]! + (wake.rooster_length_m[1]! - wake.rooster_length_m[0]!) * propwashThrottle;
          set(
            'depart_rooster',
            pose(
              [stern[0], sternWater.heightY + wake.clearance_m, stern[2]],
              headingQ,
              [wake.rooster_width_scale * propwashThrottle, wake.rooster_height_scale * propwashThrottle * roosterPulse, roosterLength * propwashThrottle],
            ),
          );

          // 每片泡沫独立跟随局部波峰/波谷和切平面，随航迹年龄向外扩散并渐渐消散。
          departureWakeActive = true;
          for (let i = 0; i < departureWakeKeys.length; i++) {
            const key = departureWakeKeys[i]!;
            const patch = sampleDepartureWakePatch(i, 0, 0, travel, throttle);
            if (!patch) {
              set(key, hiddenPose);
              continue;
            }
            const [x, , z] = add(center, rotate(headingQ, [patch.x, 0, patch.z + travel]));
            if (dryLand(x, z)) {
              set(key, hiddenPose);
              continue;
            }
            const water = sampleOceanSurface(x, z, time.elapsed, waveScale);
            const normalLength = Math.hypot(water.slopeX, 1, water.slopeZ);
            const qLength = Math.hypot(water.slopeZ, water.slopeX, 1 + normalLength);
            const tangent: Q4 = [-water.slopeZ / qLength, 0, water.slopeX / qLength, (1 + normalLength) / qLength];
            set(key, pose(
              [x, water.heightY + wake.clearance_m, z],
              multiply(tangent, yawQuat(patch.yawRad + boatHeading)),
              [patch.widthM, 1, patch.lengthM],
            ));
          }

        } else {
          set('depart_spray_port', hiddenPose);
          set('depart_spray_stbd', hiddenPose);
          set('depart_rooster', hiddenPose);
          if (departureWakeActive) {
            for (const key of departureWakeKeys) set(key, hiddenPose);
            departureWakeActive = false;
          }
          if (camCtrl.isOffshore) {
          // 人站在后甲板：网格 +Z 为船头，部件自身 yaw 180 后船头朝世界 -Z。
          const standMesh = voyageConfig.player_deck_position_m as V3;
          const authored: V3 = [
            pivot[0] - boatScale * standMesh[0],
            -(layout.docked_boat.draft_m ?? 0.32) + boatScale * standMesh[1],
            pivot[2] - boatScale * standMesh[2],
          ];
          const seaWave = sampleBoatWaveMotion({
            x: camPos[0],
            z: camPos[2],
            yawRad: ((layout.docked_boat.yaw_deg ?? 180) * Math.PI) / 180,
            halfLengthM: 3.1,
            halfBeamM: 1.05,
            timeSeconds: time.elapsed,
            waveScale,
            heaveGain: life.boat_heave_m * 0.92,
            pitchGain: life.boat_pitch_rad * 0.68,
            rollGain: life.boat_roll_rad * 0.74,
            chopGain: 1.35,
            maxPitchRad: 0.16,
            maxRollRad: 0.19,
          });
          const seaQ = multiply(
            axisX(seaWave.pitchRad),
            [0, 0, Math.sin(seaWave.rollRad * 0.5), Math.cos(seaWave.rollRad * 0.5)],
          );
          const feet: V3 = [camPos[0], camPos[1] - GameConfig.fp.eye_height_m, camPos[2]];
          world.set(boat, Transform, pose(sub(feet, rotate(seaQ, authored)), seaQ)).unwrap();
          } else {
            const boatWave = mooredMotion(time.elapsed, waveScale);
            const boatQ = multiply(
              axisX(boatWave.pitchRad),
              [0, 0, Math.sin(boatWave.rollRad * 0.5), Math.cos(boatWave.rollRad * 0.5)],
            );
            world.set(boat, Transform, pose(add(sub(pivot, rotate(boatQ, pivot)), [0, boatWave.heaveY, 0]), boatQ)).unwrap();
          }
        }
        // Sync after the final boat motion for this frame, including departure and offshore sway.
        const hullFrame = boatWaterFrame(world.get(boat, Transform).unwrap(), world.get(boatHull, Transform).unwrap());
        const hullPoint = (point: V3) => add(hullFrame.boatOrigin, mul(add(
          add(mul(hullFrame.boatAxisX, point[0]), mul(hullFrame.boatAxisY, point[1])),
          mul(hullFrame.boatAxisZ, point[2]),
        ), hullFrame.boatScale));
        const rollerWorld = hullPoint(roller);
        const raised = depart?.frame.raised ?? 0;
        const depth = Math.min(camCtrl.currentSpot.water_depth_m, -groundHeight(rollerWorld[0], rollerWorld[2]));
        const size = voyageConfig.anchor_size_m;
        const paidOut = Math.max(voyageConfig.anchor_stow_length_m,
          (rollerWorld[1] + depth) / hullFrame.boatScale - size);
        const length = voyageConfig.anchor_stow_length_m * raised + paidOut * (1 - raised);
        // Resolve gravity into hull space so the hanging cable stays vertical as the boat rolls.
        const down: V3 = [-hullFrame.boatAxisX[1], -hullFrame.boatAxisY[1], -hullFrame.boatAxisZ[1]];
        const eye = add(roller, mul(down, length));
        const cable = segment(eye, roller, voyageConfig.chain_scale);
        writePose(anchorCable, cable);
        writePose(anchor, pose(eye, multiply(cable.quat, anchorHeading), [size, size, size]));
        if (depart) {
          const { frame } = depart;
          const headingQ = yawQuat(boatHeading);
          const closeEye = add(rollerWorld, rotate(headingQ, voyageConfig.anchor_camera_offset_m as V3));
          const closeTarget = add(rollerWorld, [0, -voyageConfig.anchor_look_below_m, 0]);
          const center = hullFrame.boatOrigin;
          const chaseEye = add(center, rotate(headingQ, voyageConfig.chase_camera_offset_m as V3));
          const chaseTarget = add(center, rotate(headingQ, [0, 0, -voyageConfig.chase_look_ahead_m]));
          const shotEye = add(closeEye, mul(sub(chaseEye, closeEye), frame.chase));
          const shotTarget = add(closeTarget, mul(sub(chaseTarget, closeTarget), frame.chase));
          const baseEye = depart.arrivalElapsed === null ? depart.origin : camPos;
          const baseQ = depart.arrivalElapsed === null ? depart.originQ : camQ;
          const shotQ = lookDirQuat(sub(shotTarget, shotEye));
          world.set(camera, Transform, pose(
            add(baseEye, mul(sub(shotEye, baseEye), frame.cinematic)),
            slerpQuat(baseQ, shotQ, frame.cinematic),
          )).unwrap();
          set('fishing_ripple', hiddenPose);
          set('fishing_ripple_b', hiddenPose);
          if (frame.phase === 'done') {
            depart = null;
            if (host.uiRoot?.dataset.uiModal === 'depart') host.uiRoot.dataset.uiModal = '';
          }
        }
        overtopping.advance(time.delta, time.elapsed, hullFrame, waveScale);
        const wetCockpit = overtopping.volumeM3 > 0;
        if (wetCockpit !== cockpitVisible) {
          writePose(cockpitWater, wetCockpit ? pose([0, 0, 0]) : hiddenPose);
          cockpitVisible = wetCockpit;
        }
        if (wetCockpit) {
          const light = world.get(sun, DirectionalLight).unwrap();
          assets.update(cockpitMaterial, { values: {
            levelM: overtopping.levelLocalM,
            slope: overtopping.poolSlope,
            sunDirection: [...light.direction],
            sunRadiance: Array.from(light.color, channel => channel * light.intensity),
          } }).unwrap();
        }
        for (const [i, drop] of overtopping.droplets.entries()) {
          if (drop.visible) {
            const r = drop.radius * (1 - overtoppingConfig.splash_shrink_fraction * drop.age / drop.life);
            writePose(splashEntities[i]!, pose(drop.pos, [0, 0, 0, 1], [r, r, r]));
          } else {
            writePose(splashEntities[i]!, hiddenPose);
          }
        }
        for (const { config, entity } of workers) {
          if (!harborWorkerVisible(config, activeGuide)) {
            writePose(entity, hiddenPose);
            continue;
          }
          const p = time.elapsed * life.worker_hz + config.phase;
          const pos = v3(config.position);
          if (!config.foot_planted) pos[1] += Math.sin(p) * life.worker_breathe_m;
          pos[2] += Math.sin(p / Math.PI) * config.travel_m;
          // 与玩家交谈的角色根据配表转向玩家，其他角色保持站立朝向。
          const facesPlayer = config.face_player;
          const dx = camPos[0] - pos[0];
          const dz = camPos[2] - pos[2];
          const facingYaw = facesPlayer && dx * dx + dz * dz > 1e-4 ? Math.atan2(-dx, -dz) : config.yaw_rad;
          const q = multiply([0, Math.sin(facingYaw / 2), 0, Math.cos(facingYaw / 2)], axisX(config.foot_planted ? 0 : Math.sin(p) * life.worker_sway_rad));
          writePose(entity, pose(pos, q));
        }

        if (world.get(rainEntity, Visibility).unwrap().state !== VisibilityStateValue.hidden) {
          const cameraOrigin = v3(world.get(camera, Transform).unwrap().pos);
          if (!lastCameraOrigin || cameraOrigin.some((value, i) => value !== lastCameraOrigin![i])) {
            world.set(rainEntity, Transform, pose(cameraOrigin)).unwrap();
            assets.update(rainMaterial, { values: { cameraOrigin } }).unwrap();
            lastCameraOrigin = cameraOrigin;
          }
        }

        // Publish only the final state when several poses are written during a frame.
        for (const [entity, hidden] of visibilityChanges) {
          if (publishedHidden.has(entity) === hidden) continue;
          const state = hidden ? VisibilityStateValue.hidden : VisibilityStateValue.inherited;
          if (world.hasComponent(entity, Visibility)) world.set(entity, Visibility, { state }).unwrap();
          else world.addComponent(entity, { component: Visibility, data: { state } }).unwrap();
          if (hidden) publishedHidden.add(entity);
          else publishedHidden.delete(entity);
        }
        visibilityChanges.clear();

        const lineCap = computeLineEffectiveCapacityKgf(tackle.lineStrengthKgf);
        const snapshot = {
          phase: state.phase,
          blocked: state.blocked,
          charge: Math.round(state.charge * 100) / 100,
          previewCastDistanceM: Math.round(state.previewCastDistanceM * 10) / 10,
          tension: Math.round(state.tension * 100) / 100,
          distance: Math.round(state.distance * 10) / 10,
          lineVisible: state.lineVisible,
          spotId: currentSpotId,
          fishId: activeFish?.species.id ?? null,
          fishBehavior: state.fishBehavior,
          redZone: state.redZone,
          snapped: state.snapped,
          forceKgf: Math.round(state.currentForceKgf * 10) / 10,
          lineCapacityKgf: lineCap,
          linePe: tackle.linePe,
          fishWeightKg: activeFish ? activeFish.weightKg : 0,
          fishGrade: activeFish ? activeFish.grade : null,
          overloadWarning: state.overloadWarning,
          judgement: state.rhythmJudgement,
          rhythmCombo: state.rhythmCombo,
          rhythm: state.phase === 'reeling' && activeFish && state.rhythmTotal > 0 ? {
            cursor: state.rhythmCursor, key: state.rhythmKey, hits: state.rhythmHits,
            total: state.rhythmTotal, window: activeFish.species.fight_rhythm.hitWindow,
            target: state.rhythmTarget, remaining: state.rhythmRemaining,
            duration: activeFish.species.fight_rhythm.roundSeconds,
          } : undefined,
          landProgress: state.phase === 'reeling' && state.rhythmTotal > 0 ? Math.min(1, state.rhythmHits / state.rhythmTotal) : state.phase === 'reeling'
            ? Math.min(1, Math.max(0, 1 - (state.distance - rig.landing_distance_m) / Math.max(0.5, state.castDistance - rig.landing_distance_m)))
            : 0,
        };
        const serialized = JSON.stringify(snapshot);
        if (serialized !== lastSnapshot) {
          lastSnapshot = serialized;
          port.postMessage({ type: 'sea/fishing-state', state: snapshot } satisfies SeaMessage);
        }
      },
    });

    ctx.effect(() => {
      const stopDepartureRead = host.gameProjection?.registerRead({
        id: 'sea-departure', title: 'Harbor departure',
        read: () => {
          const transform = world.get(boat, Transform).unwrap();
          const center = add(v3(transform.pos), rotate(Array.from(transform.quat) as Q4, boarding.pivot));
          return {
            elapsed: depart?.elapsed ?? null, center, spotId: currentSpotId,
            phase: depart?.frame.phase ?? 'anchored', raised: depart?.frame.raised ?? 0,
            fade: depart?.frame.fade ?? 0,
            anchorLengthM: world.get(anchorCable, Transform).unwrap().scale[1]! * GameConfig.harborLayout.docked_boat.scale,
          };
        },
      });
      const stopReefRead = host.gameProjection?.registerRead({
        id: 'sea-reef', title: 'Resident reef fish',
        read: () => ({
          habitats: reefResidents.map(({ habitat, members }) => ({
            id: habitat.id,
            center: [habitat.center.x, habitat.center.y, habitat.center.z],
            fish: members.map(member => ({
              key: member.fish.key, visible: member.visible,
              pos: v3(world.get(member.entity, Transform).unwrap().pos),
            })),
          })),
        }),
      });
      const stopAmbientFishRead = host.gameProjection?.registerRead({
        id: 'sea-ambient-fish', title: 'Ambient fish',
        read: () => ({
          spotId: camCtrl.currentSpot.id,
          waveScale: weatherWaveScale(),
          fish: schoolParams.map(p => {
            const transform = world.get(schoolEntities[p.index]!, Transform).unwrap();
            return { family: p.family, pos: v3(transform.pos), size: transform.scale[0] };
          }),
        }),
      });
      const stopGuideRead = host.gameProjection?.registerRead({
        id: 'sea-guide-route', title: 'Tutorial guide route',
        read: () => {
          const read = (entity: typeof guideBeaconArrow) => {
            const transform = world.get(entity, Transform).unwrap();
            return { pos: v3(transform.pos), scale: v3(transform.scale) };
          };
          return { stepId: activeGuide.stepId, beacon: read(guideBeaconArrow), castBeacon: read(guideCastArrow),
            arrows: guideRouteEntities.map(read) };
        },
      });
      const stopWorkerRead = host.gameProjection?.registerRead({
        id: 'sea-harbor-workers', title: 'Harbor workers',
        read: () => workers.map(({ config, entity }) => {
          const transform = world.get(entity, Transform).unwrap();
          return { id: config.id, pos: v3(transform.pos), scale: v3(transform.scale) };
        }),
      });
      const stopRodSwapRead = host.gameProjection?.registerRead({
        id: 'sea-rod-change', title: 'Rod change animation',
        read: () => ({ phase: rodSwap.phase, displayed: rodSwap.displayed, requested: rodSwap.requested,
          lowered: rodSwap.lowered, rigPosition: v3(world.get(entities.get('fp_fishing_rig')!, Transform).unwrap().pos) }),
      });
      const stopFightRead = host.gameProjection?.registerRead({
        id: 'sea-fight-motion', title: 'Hook and fight motion',
        read: () => {
          const cameraTransform = world.get(camera, Transform).unwrap();
          const rodTransform = world.get(entities.get('fp_fishing_rig')!, Transform).unwrap();
          const cameraPosition = v3(cameraTransform.pos);
          const rodTipCamera = add(v3(rodTransform.pos), rotate(Array.from(rodTransform.quat) as Q4,
            guidePoint(rig.rod_end_m, state.bend, state.lateralBend)));
          const rodTipWorld = add(cameraPosition, rotate(Array.from(cameraTransform.quat) as Q4, rodTipCamera));
          const firstLine = world.get(entities.get('fishing_line_0')!, Transform).unwrap();
          const lineStart = add(v3(firstLine.pos), rotate(Array.from(firstLine.quat) as Q4, [0, -firstLine.scale[1]! / 2, 0]));
          const segmentEnd = (key: string, sign: number): V3 => {
            const t = world.get(entities.get(key)!, Transform).unwrap();
            return add(v3(t.pos), rotate(Array.from(t.quat) as Q4, [0, sign * t.scale[1]! / 2, 0]));
          };
          const hookVisible = world.get(entities.get('fishing_hook_leader')!, Transform).unwrap().scale[0]! > 0;
          const visibleFamily = fishInspect?.family ?? activeFish?.species.mesh_family;
          const fishTransform = visibleFamily ? world.get(entities.get(`fishing_catch_${visibleFamily}`)!, Transform).unwrap() : undefined;
          const mouth = hookVisible && fishTransform && activeFish ? fishMouthWorld(activeFish.species.mesh_family,
            pose(v3(fishTransform.pos), Array.from(fishTransform.quat) as Q4, v3(fishTransform.scale))) : null;
          return {
            phase: state.phase, elapsed: state.elapsed, cameraPosition, firstPersonPosition,
            cameraOffsetM: Math.hypot(...sub(cameraPosition, firstPersonPosition)),
            rodVisible: rodTransform.scale[0]! > 0, rodTipCamera,
            lineStartErrorM: state.lineVisible ? Math.hypot(...sub(rodTipWorld, lineStart)) : null,
            hookVisible,
            fishHeadUp: fishTransform && fishTransform.scale[0]! > 0 ? rotate(Array.from(fishTransform.quat) as Q4, [0, 0, 1])[1] : null,
            inspectingCatch: fishInspect !== null,
            mouthAttachmentErrorM: mouth ? Math.hypot(...sub(mouth, segmentEnd('fishing_hook_arc_0', -1))) : null,
            leaderEyeErrorM: hookVisible ? Math.hypot(...sub(segmentEnd('fishing_hook_leader', 1), segmentEnd('fishing_hook_shank', 1))) : null,
            bobberLeaderErrorM: hookVisible ? Math.hypot(...sub(segmentEnd(`fishing_line_${rig.line_segments - 1}`, 1), segmentEnd('fishing_hook_leader', -1))) : null,
            steer: state.steer, bendM: state.bend, lateralBendM: state.lateralBend,
            forceKgf: state.currentForceKgf, tension: state.tension, behavior: state.fishBehavior,
            rhythm: { key: state.rhythmKey, cursor: state.rhythmCursor, target: state.rhythmTarget, hits: state.rhythmHits,
              total: state.rhythmTotal, window: activeFish?.species.fight_rhythm.hitWindow ?? null, judgement: state.rhythmJudgement ?? null },
          };
        },
      });
      const stopCockpitRead = host.gameProjection?.registerRead({
        id: 'sea-boat-water', title: 'Cockpit overtopping',
        read: () => ({ spotId: currentSpotId, waveScale: weatherWaveScale(), depthM: overtopping.depthM,
          volumeM3: overtopping.volumeM3, inflowM3ps: overtopping.inflowM3ps, maxHeadM: overtopping.maxHeadM,
          droplets: overtopping.droplets.filter(p => p.visible).length }),
      });
      port.addEventListener('message', receive);
      port.start();
      port.postMessage({ type: 'sea/ready' } satisfies SeaMessage);
      world.addSystem(Update, system).unwrap();
      return () => {
        camCtrl.setFishingActivity(false, false);
        stopDepartureRead?.();
        stopReefRead?.();
        stopAmbientFishRead?.();
        stopCockpitRead?.();
        stopGuideRead?.();
        stopWorkerRead?.();
        stopRodSwapRead?.();
        stopFightRead?.();
        world.removeSystem(Update, system).unwrap();
        port.removeEventListener('message', receive);
        assets.release(cockpitMaterial).unwrap();
        assets.release(rainMaterial).unwrap();
      };
    }, 'sea-fishing-animation');
  },
};
