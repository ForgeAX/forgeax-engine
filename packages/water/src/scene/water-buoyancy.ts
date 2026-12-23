import {
  isEntityAlive,
  isValidRawEntityNumber,
  tryReadEntityWorldMatrix as readEntityWorldMatrix,
} from './ecs-helpers.js';
// ForgeaX TypeScript implementation of ABuoyancyManager & UBuoyancyComponent scene scheduling
// (SI metric units, ForgeaX right-handed Y-up basis).
//
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Public/BuoyancyComponent.h:14-154
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/BuoyancyComponent.cpp:47-331,377-524,673-722,877-953
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/BuoyancyManager.cpp:106-389
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyActor.cpp:112-128
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyTypes.cpp:224-265 (landscape trace)

import {
  type Component,
  defineSystem,
  ENTITY_NULL_RAW,
  type EntityHandle,
  FixedTime,
  FixedUpdate,
  fixedStepIsDeferred,
  Time,
  type World,
} from '@forgeax/engine-ecs';
import {
  type PhysicsBodyDynamics,
  PhysicsSimulation,
  PhysicsSync,
  type PhysicsWorld,
  PhysicsWorldResource,
  PhysicsWritebackPhase,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import { ChildOf } from '@forgeax/engine-scene';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  createSphericalPontoon,
  stepWaterBuoyancy,
  WATER_BUOYANCY_DEFAULTS,
  WATER_DEFAULT_PONTOON_RADIUS_M,
  WaterBuoyancyCoefficientCache,
  type WaterBuoyancyFailure,
  type WaterBuoyancyForceEvent,
  type WaterBuoyancySettings,
  type WaterBuoyancyStep,
  type WaterPontoon,
  type WaterPontoonTrace,
  type WaterSplashWakeEvent,
  waterPontoonContact,
} from '../buoyancy.js';
import {
  requireWaterValue,
  type Vec2,
  type Vec3,
  WATER_BUOYANCY_RESOURCE,
  type WaterBodySnapshot,
  WaterBuoyancy,
  WaterBuoyancyCompletion,
  type WaterBuoyancyState,
  WaterSceneCollisionReconcile,
  type WaterTerrainQuerySample,
} from '../contracts.js';
import { inverseTransformPoint } from '../mesh-transforms.js';
import {
  createSolverSafeWaterBodyCandidate,
  matchesWaterOverlapFilter,
  type SolverSafeWaterBodyCandidate,
} from '../physics-candidate.js';
import type { WaterQueryBodySnapshot } from '../query.js';
import type { WaterSystem } from '../system.js';
import { WaterPontoonAnchorMode, WaterPontoonSet, WaterTerrainProvider } from './components.js';

/**  WaterBodyTypes.cpp:235 — landscape downward line trace distance 100000.f cm -> 1000.0 m. */
const LANDSCAPE_TRACE_DISTANCE_M = 1000.0;
const LANDSCAPE_TRACE_ORIGIN_HEADROOM_M = 100.0;
const DEFAULT_FIXED_DT_SECONDS = 1.0 / 60.0;
const ZERO_VEC3: Vec3 = Object.freeze([0.0, 0.0, 0.0]);
const UP_VEC3: Vec3 = Object.freeze([0.0, 1.0, 0.0]);
const FORWARD_VEC3: Vec3 = Object.freeze([0.0, 0.0, -1.0]);
const RIGHT_VEC3: Vec3 = Object.freeze([1.0, 0.0, 0.0]);
const DOWN_RAY_DIR: Vec3 = Object.freeze([0.0, -1.0, 0.0]);

const EMPTY_BUOYANCY_STATE: WaterBuoyancyState = Object.freeze({
  steps: Object.freeze([]),
  forceEvents: Object.freeze([]),
  splashWakeEvents: Object.freeze([]),
});

export type WaterPontoonEventCallback = (
  event: WaterSplashWakeEvent,
  pontoon?: WaterPontoonTrace | undefined,
) => void;

export interface WaterBuoyancyEventSubscription {
  readonly entity?: number | undefined;
  readonly onEnteredWater?: WaterPontoonEventCallback | undefined;
  readonly onExitedWater?: WaterPontoonEventCallback | undefined;
}

interface EntityPontoonRuntimeSlot {
  inWater: boolean;
  waterBodyGuid?: string | undefined;
  waterBodyIndex: number;
  waterHeightM: number;
  radiusM: number;
  centerLocationM: Vec3;
  readonly splineSegments: Map<string, number>;
}

interface EntityBuoyancyComponentAux {
  configurationVersion: number;
  isOverlappingWaterBody: boolean;
  isInWaterBody: boolean;
  readonly coefficientCache: WaterBuoyancyCoefficientCache;
  readonly pontoonSlots: Map<number, EntityPontoonRuntimeSlot>;
}

interface StagedStepRecord {
  readonly entity: number;
  readonly physicsStep: number;
  readonly result: Result<WaterBuoyancyStep, WaterBuoyancyFailure>;
  readonly exitEventsWhenDisengaged: readonly WaterSplashWakeEvent[];
}

interface BuoyancyManagerWorldRuntime {
  readonly entityAux: Map<number, EntityBuoyancyComponentAux>;
  readonly subscriptions: Set<WaterBuoyancyEventSubscription>;
  stagedSteps: readonly StagedStepRecord[];
  stagedForceEvents: readonly WaterBuoyancyForceEvent[];
  publishedSplashEvents: readonly WaterSplashWakeEvent[];
}

const runtimeByWorld = new WeakMap<World, BuoyancyManagerWorldRuntime>();

/**
 * Subscribes to `OnEnteredWaterDelegate` / `OnExitedWaterDelegate` transitions
 * (`BuoyancyComponent.h:95-99`, `BuoyancyComponent.cpp:673-681, 892-908`).
 */
export function subscribeWaterBuoyancyEvents(
  world: World,
  subscription: WaterBuoyancyEventSubscription,
): () => void {
  const runtime = runtimeByWorld.get(world);
  if (!runtime) {
    return () => {};
  }
  runtime.subscriptions.add(subscription);
  return () => {
    runtime.subscriptions.delete(subscription);
  };
}

function readWorldElapsedSeconds(world: World): number {
  if (!world.hasResource(Time)) return 0.0;
  const elapsed = Number(world.getResource(Time).elapsed);
  return Number.isFinite(elapsed) ? elapsed : 0.0;
}

function readFixedDeltaSeconds(world: World): number {
  if (!world.hasResource(FixedTime)) return DEFAULT_FIXED_DT_SECONDS;
  const fixedRes = world.getResource(FixedTime) as {
    readonly dt?: number;
    readonly delta?: number;
    readonly timestep?: number;
  };
  const candidate = Number(
    fixedRes.dt ?? fixedRes.delta ?? fixedRes.timestep ?? DEFAULT_FIXED_DT_SECONDS,
  );
  return Number.isFinite(candidate) && candidate > 0.0 ? candidate : DEFAULT_FIXED_DT_SECONDS;
}

function isFiniteArray(
  values: ArrayLike<number> | undefined,
  minLength: number,
): values is ArrayLike<number> {
  if (!values || values.length < minLength) return false;
  for (let i = 0; i < minLength; i++) {
    if (!Number.isFinite(Number(values[i]))) return false;
  }
  return true;
}

function readEntityWorldScale(matrix: readonly number[] | undefined): Vec3 {
  if (!matrix || matrix.length < 16) return [1.0, 1.0, 1.0];
  const sx = Math.hypot(matrix[0] ?? 1, matrix[1] ?? 0, matrix[2] ?? 0);
  const sy = Math.hypot(matrix[4] ?? 0, matrix[5] ?? 1, matrix[6] ?? 0);
  const sz = Math.hypot(matrix[8] ?? 0, matrix[9] ?? 0, matrix[10] ?? 1);
  return [sx > 1e-6 ? sx : 1.0, sy > 1e-6 ? sy : 1.0, sz > 1e-6 ? sz : 1.0];
}

function isEntityDynamicRigidBody(world: World, entity: EntityHandle): boolean {
  let rbComp: typeof RigidBody | undefined = world.hasComponent(entity, RigidBody)
    ? RigidBody
    : (world.components.resolve('RigidBody') as typeof RigidBody | undefined);
  if (!rbComp || !world.hasComponent(entity, rbComp)) {
    const comps = world.componentsOf(entity);
    rbComp = comps.ok
      ? (comps.value.find((c: Component) => c.name === 'RigidBody') as typeof RigidBody | undefined)
      : undefined;
  }
  if (!rbComp || !world.hasComponent(entity, rbComp)) {
    // Allow external physics bodies created directly on PhysicsWorld if mass > 0
    return true;
  }
  const rb = world.get(entity, rbComp);
  if (!rb.ok) return false;
  return Number(rb.value.type) === RigidBodyTypeValue.dynamic;
}

interface TerrainProviderFilterMap {
  /** Maps physics collider entity -> waterZoneOverride (empty string means all zones). */
  readonly zoneOverrideByEntity: ReadonlyMap<number, string>;
}

function collectTerrainProviderEntityMap(world: World): TerrainProviderFilterMap {
  const directProviders = new Map<number, string>();
  const q = world.query({ read: [WaterTerrainProvider] });
  if (q.ok) {
    q.value.forEach((row) => {
      const ent = Number(row.entity);
      if (isValidRawEntityNumber(ent)) {
        directProviders.set(ent, String(row.get(WaterTerrainProvider).waterZoneOverride ?? ''));
      }
    });
  }
  if (directProviders.size === 0) {
    return { zoneOverrideByEntity: directProviders };
  }

  // Propagate WaterTerrainProvider down ChildOf hierarchy (1:1 WaterTerrainProvider actor components).
  const expanded = new Map<number, string>(directProviders);
  const childQ = world.query({ read: [ChildOf] });
  if (childQ.ok) {
    const parentByChild = new Map<number, number>();
    const spans = childQ.value.spans();
    if (spans.ok) {
      for (const span of spans.value) {
        const col = span.get(ChildOf);
        for (let i = 0; i < span.length; i++) {
          const child = Number(span.entities[i] ?? ENTITY_NULL_RAW);
          const parent = Number(col.parent[i] ?? ENTITY_NULL_RAW);
          if (isValidRawEntityNumber(child) && isValidRawEntityNumber(parent)) {
            parentByChild.set(child, parent);
          }
        }
      }
    }
    for (const child of parentByChild.keys()) {
      let cursor: number | undefined = child;
      let hop = 0;
      while (cursor !== undefined && hop < 32) {
        const zoneOverride = directProviders.get(cursor);
        if (zoneOverride !== undefined) {
          expanded.set(child, zoneOverride);
          break;
        }
        cursor = parentByChild.get(cursor);
        hop++;
      }
    }
  }

  return { zoneOverrideByEntity: expanded };
}

function createPhysicsTerrainResolver(
  physics: PhysicsWorld,
  terrainMap: TerrainProviderFilterMap,
  bodySnapshot: WaterBodySnapshot,
): ((worldPositionXZ: Vec2) => WaterTerrainQuerySample | undefined) | undefined {
  if (!physics.raycastAll || terrainMap.zoneOverrideByEntity.size === 0) {
    return undefined;
  }
  const boundZoneGuid =
    bodySnapshot.binding.kind === 'bound' ? bodySnapshot.binding.zoneGuid : undefined;
  const startY =
    Number(bodySnapshot.worldMatrixM[13] ?? 0) +
    Number(bodySnapshot.asset.baseHeightM ?? 0) +
    Number(bodySnapshot.asset.heightOffsetM ?? 0) +
    LANDSCAPE_TRACE_ORIGIN_HEADROOM_M;

  return (worldPositionXZ: Vec2): WaterTerrainQuerySample | undefined => {
    if (!physics.raycastAll) return undefined;
    const traceRes = physics.raycastAll(
      [worldPositionXZ[0], startY, worldPositionXZ[1]],
      DOWN_RAY_DIR,
      LANDSCAPE_TRACE_DISTANCE_M + LANDSCAPE_TRACE_ORIGIN_HEADROOM_M,
      { includeSensors: false },
    );
    if (!traceRes.ok) return undefined;
    for (const hit of traceRes.value) {
      const overrideZone = terrainMap.zoneOverrideByEntity.get(hit.entity);
      if (overrideZone === undefined) continue;
      if (
        overrideZone.length > 0 &&
        boundZoneGuid !== undefined &&
        overrideZone !== boundZoneGuid
      ) {
        continue;
      }
      return {
        heightM: Number(hit.point[1] ?? 0),
        providerGuid: `scene-entity:${hit.entity}`,
        providerVersion: 1,
        zoneGeneration:
          bodySnapshot.binding.kind === 'bound' ? bodySnapshot.binding.zoneGeneration : 0,
        groundGeneration: 1,
      };
    }
    return undefined;
  };
}

function readBuoyancySettingsFromComponent(
  data: ReturnType<World['get']> extends Result<infer T, unknown> ? T : never,
): WaterBuoyancySettings {
  const c = data as unknown as {
    readonly buoyancyCoefficientNPerM3: number;
    readonly dampingNPerMps: number;
    readonly dampingNPerMpsSquared: number;
    readonly rampMinSpeedMps: number;
    readonly rampMaxSpeedMps: number;
    readonly rampMax: number;
    readonly maxBuoyantForceN: number;
    readonly centerPontoonsOnCOM: boolean | number;
    readonly riverVelocityStrength: number;
    readonly riverShoreFactor: number;
    readonly maxRiverAccelerationMps2: number;
    readonly riverTraversalPathWidthM: number;
    readonly maxLateralAccelerationMps2: number;
    readonly allowFastUpstream: boolean | number;
    readonly alwaysAllowLateralPush: boolean | number;
    readonly velocityPontoonIndex: number;
    readonly applyRiverForces: boolean | number;
    readonly applyDownstreamAngularRotation: boolean | number;
    readonly downstreamAxisOfRotation: ArrayLike<number>;
    readonly downstreamRotationStrength: number;
    readonly downstreamRotationStiffness: number;
    readonly downstreamRotationAngularDamping: number;
    readonly downstreamMaxAcceleration: number;
    readonly applyDrag: boolean | number;
    readonly linearDragCoefficient: number;
    readonly quadraticDragCoefficient: number;
    readonly maxDragSpeedMps: number;
    readonly angularDragPerSecond: number;
  };

  const axis = c.downstreamAxisOfRotation;
  const downstreamAxis: Vec3 = isFiniteArray(axis, 3)
    ? [Number(axis[0]), Number(axis[1]), Number(axis[2])]
    : WATER_BUOYANCY_DEFAULTS.downstreamAxisOfRotation;

  return {
    buoyancyCoefficientNPerM3: Number(c.buoyancyCoefficientNPerM3),
    dampingNPerMps: Number(c.dampingNPerMps),
    dampingNPerMpsSquared: Number(c.dampingNPerMpsSquared),
    rampMinSpeedMps: Number(c.rampMinSpeedMps),
    rampMaxSpeedMps: Number(c.rampMaxSpeedMps),
    rampMax: Number(c.rampMax),
    maxBuoyantForceN: Number(c.maxBuoyantForceN),
    centerPontoonsOnCOM: Boolean(c.centerPontoonsOnCOM),
    riverVelocityStrength: Number(c.riverVelocityStrength),
    riverShoreFactor: Number(c.riverShoreFactor),
    maxRiverAccelerationMps2: Number(c.maxRiverAccelerationMps2),
    riverTraversalPathWidthM: Number(c.riverTraversalPathWidthM),
    maxLateralAccelerationMps2: Number(c.maxLateralAccelerationMps2),
    allowFastUpstream: Boolean(c.allowFastUpstream),
    alwaysAllowLateralPush: Boolean(c.alwaysAllowLateralPush),
    velocityPontoonIndex: Math.max(0, Math.trunc(Number(c.velocityPontoonIndex))),
    applyRiverForces: Boolean(c.applyRiverForces),
    applyDownstreamAngularRotation: Boolean(c.applyDownstreamAngularRotation),
    downstreamAxisOfRotation: downstreamAxis,
    downstreamRotationStrength: Number(c.downstreamRotationStrength),
    downstreamRotationStiffness: Number(c.downstreamRotationStiffness),
    downstreamRotationAngularDamping: Number(c.downstreamRotationAngularDamping),
    downstreamMaxAcceleration: Number(c.downstreamMaxAcceleration),
    applyDrag: Boolean(c.applyDrag),
    linearDragCoefficient: Number(c.linearDragCoefficient),
    quadraticDragCoefficient: Number(c.quadraticDragCoefficient),
    maxDragSpeedMps: Number(c.maxDragSpeedMps),
    angularDragPerSecond: Number(c.angularDragPerSecond),
  };
}

function getOrCreatePontoonSlot(
  aux: EntityBuoyancyComponentAux,
  index: number,
): EntityPontoonRuntimeSlot {
  let slot = aux.pontoonSlots.get(index);
  if (!slot) {
    slot = {
      inWater: false,
      waterBodyIndex: 0,
      waterHeightM: -100.0,
      radiusM: WATER_DEFAULT_PONTOON_RADIUS_M,
      centerLocationM: ZERO_VEC3,
      splineSegments: new Map<string, number>(),
    };
    aux.pontoonSlots.set(index, slot);
  }
  return slot;
}

/**
 * Resolves per-pontoon `FSphericalPontoon` instances from `WaterPontoonSet`
 * (`BuoyancyComponent.cpp:74-81, 397-412, 446-455`):
 * Each pontoon `i` independently checks `isValidRawEntityNumber(socketEntities[i])` and whether that socket entity
 * is alive with a valid world transform; if valid, `useCenterSocket = true` with ZERO extra
 * world-space offset; otherwise falls back per-pontoon to `anchorsM[3*i .. 3*i+2]`.
 */
interface RawPontoonArrayColumns {
  readonly anchorMode: number;
  readonly anchorsM: ArrayLike<number>;
  readonly socketEntities: ArrayLike<number>;
  readonly radiiM: ArrayLike<number>;
  readonly enabledPontoons: ArrayLike<number>;
}

function readRelativeAnchorAtIndex(anchorsM: ArrayLike<number>, index: number): Vec3 {
  const baseOffset = index * 3;
  const readCoord = (offset: number): number => {
    if (offset >= anchorsM.length) return 0.0;
    const val = Number(anchorsM[offset]);
    return Number.isFinite(val) ? val : 0.0;
  };
  return [readCoord(baseOffset), readCoord(baseOffset + 1), readCoord(baseOffset + 2)];
}

function buildSingleEntityPontoon(
  world: World,
  rootMatrix: readonly number[] | undefined,
  pontoonData: RawPontoonArrayColumns,
  slot: EntityPontoonRuntimeSlot,
  index: number,
): WaterPontoon {
  const radiiLen = pontoonData.radiiM.length;
  const rawRadius =
    index < radiiLen ? Number(pontoonData.radiiM[index]) : WATER_DEFAULT_PONTOON_RADIUS_M;
  const radiusM = Number.isFinite(rawRadius) && rawRadius >= 0.0 ? rawRadius : 0.0;
  const enabled =
    index < pontoonData.enabledPontoons.length
      ? Number(pontoonData.enabledPontoons[index]) !== 0
      : true;

  const useSocketAnchor = Number(pontoonData.anchorMode) === WaterPontoonAnchorMode.socket;
  const rawSocketEntity =
    useSocketAnchor && index < pontoonData.socketEntities.length
      ? Number(pontoonData.socketEntities[index] ?? ENTITY_NULL_RAW)
      : ENTITY_NULL_RAW;
  const socketMatrix = isValidRawEntityNumber(rawSocketEntity)
    ? readEntityWorldMatrix(world, rawSocketEntity as EntityHandle)
    : undefined;

  if (socketMatrix !== undefined) {
    const socketWorldOrigin: Vec3 = [
      Number(socketMatrix[12]),
      Number(socketMatrix[13]),
      Number(socketMatrix[14]),
    ];
    const invLocal =
      rootMatrix !== undefined ? inverseTransformPoint(rootMatrix, socketWorldOrigin) : undefined;
    return createSphericalPontoon({
      id: `socket-${rawSocketEntity}-${index}`,
      index,
      centerSocket: `socket:${rawSocketEntity}`,
      socketEntity: rawSocketEntity,
      useCenterSocket: true,
      socketLocalLocationM: invLocal ? [invLocal[0], invLocal[1], invLocal[2]] : ZERO_VEC3,
      ...(invLocal === undefined ? { socketWorldLocationM: socketWorldOrigin } : {}),
      radiusM,
      enabled,
      previouslyInWater: slot.inWater,
      splineSegmentCache: slot.splineSegments,
    });
  }

  return createSphericalPontoon({
    id: `pontoon-${index}`,
    index,
    useCenterSocket: false,
    relativeLocationM: readRelativeAnchorAtIndex(pontoonData.anchorsM, index),
    radiusM,
    enabled,
    previouslyInWater: slot.inWater,
    splineSegmentCache: slot.splineSegments,
  });
}

function buildEntityPontoons(
  world: World,
  rootMatrix: readonly number[] | undefined,
  pontoonData: RawPontoonArrayColumns,
  aux: EntityBuoyancyComponentAux,
): WaterPontoon[] {
  const radiiLen = pontoonData.radiiM.length;
  const anchorCount = Math.floor(pontoonData.anchorsM.length / 3);
  const count = radiiLen > 0 ? radiiLen : Math.max(anchorCount, pontoonData.socketEntities.length);

  const pontoons: WaterPontoon[] = [];
  for (let index = 0; index < count; index++) {
    const slot = getOrCreatePontoonSlot(aux, index);
    pontoons.push(buildSingleEntityPontoon(world, rootMatrix, pontoonData, slot, index));
  }

  for (const existingIdx of [...aux.pontoonSlots.keys()]) {
    if (existingIdx >= count) {
      aux.pontoonSlots.delete(existingIdx);
    }
  }

  return pontoons;
}

function collectActivePontoonEntities(world: World): EntityHandle[] {
  const entities: EntityHandle[] = [];
  const q = world.query({ read: [WaterPontoonSet] });
  if (!q.ok) return entities;
  for (const span of q.value.spans().unwrap()) {
    const enabledCol = span.get(WaterPontoonSet).enabled;
    for (let i = 0; i < span.length; i++) {
      if (enabledCol[i] === 0) continue;
      const entity = span.entities[i] as EntityHandle | undefined;
      if (entity !== undefined && isEntityAlive(world, entity)) {
        entities.push(entity);
      }
    }
  }
  return entities;
}

function buildWaterBodyIndexLookup(water: WaterSystem): ReadonlyMap<string, number> {
  const map = new Map<string, number>();
  const all = water.snapshots();
  for (let idx = 0; idx < all.length; idx++) {
    const snap = requireWaterValue(all[idx]);
    map.set(snap.guid, idx);
  }
  return map;
}

function buildOverlappingCandidates(
  water: WaterSystem,
  physics: PhysicsWorld,
  terrainMap: TerrainProviderFilterMap,
  waterBodyIndices: ReadonlyMap<string, number>,
  resolveBodyByEntity: (entity: number) => WaterBodySnapshot | undefined,
  overlappedEntities: readonly number[],
  overlapFilterMask: number,
  waveReferenceTimeSeconds: number,
): SolverSafeWaterBodyCandidate[] {
  const seenGuids = new Set<string>();
  const candidates: SolverSafeWaterBodyCandidate[] = [];

  for (const waterEntity of overlappedEntities) {
    const bodySnapshot =
      resolveBodyByEntity(waterEntity) ?? water.snapshot(`scene-entity:${waterEntity}`);
    if (!bodySnapshot || seenGuids.has(bodySnapshot.guid)) continue;
    if (!bodySnapshot.asset.collision.enabled || bodySnapshot.asset.collision.type === 'none') {
      continue;
    }
    if (
      !matchesWaterOverlapFilter(bodySnapshot.asset.collision.collisionGroups, overlapFilterMask)
    ) {
      continue;
    }
    seenGuids.add(bodySnapshot.guid);

    const terrainResolver = createPhysicsTerrainResolver(physics, terrainMap, bodySnapshot);
    const cookedWaves = water.cookedWaveSet(bodySnapshot.guid);
    const querySnapshot: WaterQueryBodySnapshot = {
      guid: bodySnapshot.guid,
      sceneGeneration: bodySnapshot.sceneGeneration,
      worldMatrixM: bodySnapshot.worldMatrixM,
      asset: bodySnapshot.asset,
      ...(bodySnapshot.instanceEntity !== undefined
        ? { instanceEntity: bodySnapshot.instanceEntity }
        : {}),
      ...(cookedWaves !== undefined ? { waveSet: cookedWaves } : {}),
      exclusionVolumes: bodySnapshot.exclusionVolumes,
      dependencies: bodySnapshot.dependencies,
      ...(terrainResolver !== undefined ? { terrainResolver } : {}),
    };

    const hasBaked = water.hasBakedQueryGrid(bodySnapshot.guid, bodySnapshot.sceneGeneration);
    const bakedGrid = hasBaked
      ? water.bakedQueryGrid(bodySnapshot.guid, bodySnapshot.sceneGeneration)
      : undefined;

    candidates.push(
      createSolverSafeWaterBodyCandidate({
        snapshot: querySnapshot,
        waterBodyIndex: waterBodyIndices.get(bodySnapshot.guid) ?? 0,
        waveReferenceTimeSeconds,
        ...(bodySnapshot.asset.collision.collisionGroups !== undefined
          ? { collisionGroups: bodySnapshot.asset.collision.collisionGroups }
          : {}),
        ...(bakedGrid !== undefined
          ? {
              baked: {
                enabled: true,
                componentValid: true,
                dataValid: true,
                grid: bakedGrid,
              },
            }
          : {}),
      }),
    );
  }

  return candidates;
}

function emitDisengagedExitEvents(
  entityId: number,
  dynamics: PhysicsBodyDynamics,
  aux: EntityBuoyancyComponentAux,
): WaterSplashWakeEvent[] {
  const exitEvents: WaterSplashWakeEvent[] = [];
  for (const [idx, slot] of aux.pontoonSlots) {
    if (!slot.inWater) continue;
    slot.inWater = false;
    slot.splineSegments.clear();
    const contact = waterPontoonContact({
      centerLocationM: slot.centerLocationM,
      radiusM: slot.radiusM,
      inWater: true,
      waterHeightM: slot.waterHeightM,
      immersionDepthM: 0.0,
      waterPlaneNormalYUp: UP_VEC3,
      waterVelocityMps: ZERO_VEC3,
      bodyWorldCenterOfMassM: dynamics.centerOfMassM,
      bodyLinearVelocityMps: dynamics.linearVelocityMps,
      bodyAngularVelocityRadps: dynamics.angularVelocityRadps,
    });
    exitEvents.push(
      Object.freeze({
        rootEntity: entityId,
        pontoonId: `pontoon-${idx}`,
        pontoonIndex: idx,
        phase: 'exited',
        sourcePhysicsStep: dynamics.nextFixedStep,
        ...(slot.waterBodyGuid !== undefined ? { waterBodyGuid: slot.waterBodyGuid } : {}),
        waterBodyIndex: slot.waterBodyIndex,
        waterHeightM: slot.waterHeightM,
        immersionDepthM: 0.0,
        contact,
      }),
    );
  }
  aux.isOverlappingWaterBody = false;
  aux.isInWaterBody = false;
  return exitEvents;
}

function hasPontoonWaterStateShifted(
  aux: EntityBuoyancyComponentAux,
  step: WaterBuoyancyStep,
): boolean {
  if (step.splashWakeEvents.length > 0) return true;
  for (const pt of step.pontoons) {
    const slot = aux.pontoonSlots.get(pt.index);
    if (!slot) continue;
    if (slot.inWater !== pt.inWater) return true;
    if (pt.inWater && Math.abs(pt.waterHeightM - slot.waterHeightM) > 1e-4) return true;
  }
  return false;
}

function applyStepForcesToPhysics(
  physics: PhysicsWorld,
  dynamics: PhysicsBodyDynamics,
  aux: EntityBuoyancyComponentAux,
  step: WaterBuoyancyStep,
  candidates: readonly SolverSafeWaterBodyCandidate[],
): Readonly<{ failure?: WaterBuoyancyFailure; skippedWhileSleeping: boolean }> {
  if (!physics.applyBodyForceAtPoint || !physics.applyBodyTorque) {
    return {
      failure: {
        code: 'buoyancy-physics-unsupported',
        expected: 'PhysicsWorld supporting applyBodyForceAtPoint and applyBodyTorque',
        hint: 'select a physics backend supporting synchronous buoyancy',
        detail: { entity: dynamics.entity },
      },
      skippedWhileSleeping: false,
    };
  }

  const hasDynamicWaveOrRiverExcitation =
    candidates.some((c) => c.hasWaves) ||
    Math.hypot(step.riverForceN[0], step.riverForceN[1], step.riverForceN[2]) > 0.0 ||
    Math.hypot(step.downstreamTorqueNm[0], step.downstreamTorqueNm[1], step.downstreamTorqueNm[2]) >
      0.0;
  //  BuoyancyManager.cpp:377 & BuoyancyComponentSimulation.h:554:
  // Chaos AddForce defaults to bInvalidate=false (wakeUp=false) so calm-water forces never reset
  // sleep accumulation, and sleeping bodies skip pre-simulation forces unless excited or shifted.
  const wakeUp = hasDynamicWaveOrRiverExcitation || hasPontoonWaterStateShifted(aux, step);
  if (step.sleeping && !wakeUp) {
    return { skippedWhileSleeping: true };
  }

  for (const forceEvt of step.forceEvents) {
    const applied = physics.applyBodyForceAtPoint({
      entity: dynamics.entity,
      generation: dynamics.generation,
      fixedStep: dynamics.nextFixedStep,
      forceN: forceEvt.forceN,
      pointM: forceEvt.pointM,
      wakeUp,
    });
    if (!applied.ok) {
      return {
        failure: {
          code: 'buoyancy-force-rejected',
          expected: 'accepted pre-simulation force application',
          hint: applied.error.message,
          detail: { entity: dynamics.entity, reason: applied.error.code },
        },
        skippedWhileSleeping: false,
      };
    }
  }

  const torqueMag = Math.hypot(step.totalTorqueNm[0], step.totalTorqueNm[1], step.totalTorqueNm[2]);
  if (torqueMag > 0.0 || (wakeUp && step.sleeping && step.forceEvents.length === 0)) {
    const appliedTorque = physics.applyBodyTorque({
      entity: dynamics.entity,
      generation: dynamics.generation,
      fixedStep: dynamics.nextFixedStep,
      torqueNm: torqueMag > 0.0 ? step.totalTorqueNm : [0, 1e-30, 0],
      wakeUp,
    });
    if (!appliedTorque.ok) {
      return {
        failure: {
          code: 'buoyancy-force-rejected',
          expected: 'accepted pre-simulation torque application',
          hint: appliedTorque.error.message,
          detail: { entity: dynamics.entity, reason: appliedTorque.error.code },
        },
        skippedWhileSleeping: false,
      };
    }
  }

  return { skippedWhileSleeping: false };
}

function publishUnsupportedBuoyancyState(
  world: World,
  runtime: BuoyancyManagerWorldRuntime,
  activeEntities: readonly EntityHandle[],
): void {
  const unsupportedHint = 'select a physics backend supporting synchronous buoyancy';
  const failureSteps: StagedStepRecord[] = activeEntities.map((entity) => {
    const entityId = Number(entity);
    return {
      entity: entityId,
      physicsStep: 0,
      result: err({
        code: 'buoyancy-physics-unsupported',
        expected: 'PhysicsWorldResource with synchronous FixedUpdate force/sensor capabilities',
        hint: unsupportedHint,
        detail: { entity: entityId },
      }),
      exitEventsWhenDisengaged: [],
    };
  });
  runtime.stagedSteps = failureSteps;
  runtime.stagedForceEvents = [];
  world.insertResource(WATER_BUOYANCY_RESOURCE, {
    steps: Object.freeze(
      failureSteps.map((stepRec) =>
        Object.freeze({ entity: stepRec.entity, result: stepRec.result }),
      ),
    ),
    forceEvents: Object.freeze([]),
    splashWakeEvents: runtime.publishedSplashEvents,
  });
}

function getOrSyncEntityAux(
  runtime: BuoyancyManagerWorldRuntime,
  entityId: number,
  configurationVersion: number,
): EntityBuoyancyComponentAux {
  let aux = runtime.entityAux.get(entityId);
  if (!aux) {
    aux = {
      configurationVersion,
      isOverlappingWaterBody: false,
      isInWaterBody: false,
      coefficientCache: new WaterBuoyancyCoefficientCache(),
      pontoonSlots: new Map(),
    };
    runtime.entityAux.set(entityId, aux);
  } else if (aux.configurationVersion !== configurationVersion) {
    aux.configurationVersion = configurationVersion;
    aux.coefficientCache.clear();
  }
  return aux;
}

function createDisengagedBuoyancyStep(
  entityId: number,
  physicsStep: number,
  deltaSeconds: number,
  waveReferenceTimeSeconds: number,
  sleeping: boolean,
  exitEvents: readonly WaterSplashWakeEvent[],
): WaterBuoyancyStep {
  return Object.freeze({
    rootEntity: entityId,
    physicsStep,
    deltaSeconds,
    waveReferenceTimeSeconds,
    inWaterBody: false,
    numPontoonsInWater: 0,
    riverPontoonIndex: -1,
    forwardDir: FORWARD_VEC3,
    rightDir: RIGHT_VEC3,
    upDir: UP_VEC3,
    forwardSpeedMps: 0,
    forwardSpeedKmh: 0,
    rightSpeedMps: 0,
    linearDragForceN: ZERO_VEC3,
    angularDragTorqueNm: ZERO_VEC3,
    riverForceN: ZERO_VEC3,
    downstreamTorqueNm: ZERO_VEC3,
    totalTorqueNm: ZERO_VEC3,
    sleeping,
    coefficients: Object.freeze({
      configurationMask: 0,
      valid: true,
      coefficients: Object.freeze([]),
    }),
    pontoons: Object.freeze([]),
    forceEvents: Object.freeze([]),
    splashWakeEvents: Object.freeze(exitEvents),
  });
}

function persistPontoonRuntimeSlots(
  aux: EntityBuoyancyComponentAux,
  stepValue: WaterBuoyancyStep,
): void {
  aux.isInWaterBody = stepValue.inWaterBody;
  for (const pontoonTrace of stepValue.pontoons) {
    const slot = getOrCreatePontoonSlot(aux, pontoonTrace.index);
    slot.inWater = pontoonTrace.inWater;
    slot.waterBodyGuid = pontoonTrace.waterBodyGuid;
    slot.waterBodyIndex = pontoonTrace.waterBodyIndex;
    slot.waterHeightM = pontoonTrace.waterHeightM;
    slot.radiusM = pontoonTrace.radiusM;
    slot.centerLocationM = pontoonTrace.centerLocationM;
  }
}

interface PreSimBatchContext {
  readonly world: World;
  readonly water: WaterSystem;
  readonly physics: PhysicsWorld;
  readonly runtime: BuoyancyManagerWorldRuntime;
  readonly terrainMap: TerrainProviderFilterMap;
  readonly waterBodyIndices: ReadonlyMap<string, number>;
  readonly resolveBodyByEntity: (entity: number) => WaterBodySnapshot | undefined;
  readonly deltaSeconds: number;
  readonly waveReferenceTimeSeconds: number;
  readonly allForceEvents: WaterBuoyancyForceEvent[];
}

function stepSingleBuoyancyEntity(
  ctx: PreSimBatchContext,
  entity: EntityHandle,
): StagedStepRecord | undefined {
  const { world, physics, runtime } = ctx;
  const entityId = Number(entity);
  if (!isEntityDynamicRigidBody(world, entity)) return undefined;

  const compRead = world.get(entity, WaterPontoonSet);
  if (!compRead.ok) return undefined;
  const compData = compRead.value;

  const dynRes = physics.getCommittedBodyDynamics?.(entityId);
  if (!dynRes?.ok || !(dynRes.value.massKg > 0.0)) return undefined;
  const dynamics = dynRes.value;

  const aux = getOrSyncEntityAux(runtime, entityId, Number(compData.configurationVersion));
  const overlapFilterMask = Number(compData.overlapFilterMask) >>> 0;
  const overlapsRes = physics.getSensorOverlaps?.(entityId, overlapFilterMask);
  if (!overlapsRes?.ok) return undefined;

  const overlappedWaterEntities = overlapsRes.value.current.map((ov) => ov.entity);
  const candidates = buildOverlappingCandidates(
    ctx.water,
    physics,
    ctx.terrainMap,
    ctx.waterBodyIndices,
    ctx.resolveBodyByEntity,
    overlappedWaterEntities,
    overlapFilterMask,
    ctx.waveReferenceTimeSeconds,
  );

  const motionRes = physics.getBodyMotion?.(entityId);
  const isSleeping = Boolean(motionRes?.ok && motionRes.value.sleeping);

  if (candidates.length === 0) {
    const exitEvents = aux.isInWaterBody ? emitDisengagedExitEvents(entityId, dynamics, aux) : [];
    aux.isOverlappingWaterBody = false;
    if (exitEvents.length === 0) return undefined;
    if (isSleeping && physics.applyBodyTorque) {
      physics.applyBodyTorque({
        entity: dynamics.entity,
        generation: dynamics.generation,
        fixedStep: dynamics.nextFixedStep,
        torqueNm: [0, 1e-30, 0],
        wakeUp: true,
      });
    }
    return {
      entity: entityId,
      physicsStep: dynamics.nextFixedStep,
      result: ok(
        createDisengagedBuoyancyStep(
          entityId,
          dynamics.nextFixedStep,
          ctx.deltaSeconds,
          ctx.waveReferenceTimeSeconds,
          isSleeping,
          exitEvents,
        ),
      ),
      exitEventsWhenDisengaged: exitEvents,
    };
  }

  aux.isOverlappingWaterBody = true;
  const rootMatrix = readEntityWorldMatrix(world, entity);
  const pontoons = buildEntityPontoons(world, rootMatrix, compData, aux);
  const settings = readBuoyancySettingsFromComponent(compRead.value);

  const stepRes = stepWaterBuoyancy({
    deltaSeconds: ctx.deltaSeconds,
    waveReferenceTimeSeconds: ctx.waveReferenceTimeSeconds,
    body: {
      rootEntity: entityId,
      physicsStep: dynamics.nextFixedStep,
      massKg: dynamics.massKg,
      positionM: dynamics.positionM,
      rotation: [
        dynamics.rotation[0],
        dynamics.rotation[1],
        dynamics.rotation[2],
        dynamics.rotation[3],
      ],
      scale: readEntityWorldScale(rootMatrix),
      worldCenterOfMassM: dynamics.centerOfMassM,
      localCenterOfMassM: dynamics.localCenterOfMassM,
      linearVelocityMps: dynamics.linearVelocityMps,
      angularVelocityRadps: dynamics.angularVelocityRadps,
      principalInertiaKgM2: dynamics.principalInertiaKgM2,
      principalInertiaLocalRotation: [
        dynamics.principalInertiaLocalRotation[0],
        dynamics.principalInertiaLocalRotation[1],
        dynamics.principalInertiaLocalRotation[2],
        dynamics.principalInertiaLocalRotation[3],
      ],
      sleeping: isSleeping,
    },
    settings,
    pontoons,
    candidates,
    includeWaves: true,
    coefficientCache: aux.coefficientCache,
  });

  if (!stepRes.ok) {
    return {
      entity: entityId,
      physicsStep: dynamics.nextFixedStep,
      result: stepRes,
      exitEventsWhenDisengaged: [],
    };
  }

  const appliedForces = applyStepForcesToPhysics(physics, dynamics, aux, stepRes.value, candidates);
  if (appliedForces.failure !== undefined) {
    return {
      entity: entityId,
      physicsStep: dynamics.nextFixedStep,
      result: err(appliedForces.failure),
      exitEventsWhenDisengaged: [],
    };
  }

  persistPontoonRuntimeSlots(aux, stepRes.value);
  if (!appliedForces.skippedWhileSleeping) {
    for (const forceEvt of stepRes.value.forceEvents) {
      ctx.allForceEvents.push(forceEvt);
    }
  }

  return {
    entity: entityId,
    physicsStep: dynamics.nextFixedStep,
    result: stepRes,
    exitEventsWhenDisengaged: [],
  };
}

function runPreSimulationBuoyancy(
  world: World,
  water: WaterSystem,
  runtime: BuoyancyManagerWorldRuntime,
  resolveBodyByEntity: (entity: number) => WaterBodySnapshot | undefined,
): void {
  if (fixedStepIsDeferred(world)) return;

  const activeEntities = collectActivePontoonEntities(world);
  const activeIdSet = new Set<number>(activeEntities.map((ent) => Number(ent)));
  for (const cachedEntity of [...runtime.entityAux.keys()]) {
    if (!activeIdSet.has(cachedEntity)) {
      runtime.entityAux.delete(cachedEntity);
    }
  }

  if (activeEntities.length === 0) {
    runtime.stagedSteps = [];
    runtime.stagedForceEvents = [];
    world.insertResource(WATER_BUOYANCY_RESOURCE, {
      steps: Object.freeze([]),
      forceEvents: Object.freeze([]),
      splashWakeEvents: runtime.publishedSplashEvents,
    });
    return;
  }

  const physics = world.hasResource(PhysicsWorldResource)
    ? world.getResource<PhysicsWorld>(PhysicsWorldResource)
    : undefined;
  const supportsBuoyancy = Boolean(
    physics?.getCommittedBodyDynamics &&
      physics.getSensorOverlaps &&
      physics.applyBodyForceAtPoint &&
      physics.applyBodyTorque,
  );

  if (!physics || !supportsBuoyancy) {
    publishUnsupportedBuoyancyState(world, runtime, activeEntities);
    return;
  }

  const allForceEvents: WaterBuoyancyForceEvent[] = [];
  const batchCtx: PreSimBatchContext = {
    world,
    water,
    physics,
    runtime,
    terrainMap: collectTerrainProviderEntityMap(world),
    waterBodyIndices: buildWaterBodyIndexLookup(water),
    resolveBodyByEntity,
    deltaSeconds: readFixedDeltaSeconds(world),
    waveReferenceTimeSeconds: Number.isFinite(water.getWaterTimeSeconds())
      ? water.getWaterTimeSeconds()
      : readWorldElapsedSeconds(world),
    allForceEvents,
  };

  const stagedSteps: StagedStepRecord[] = [];
  for (const entity of activeEntities) {
    const record = stepSingleBuoyancyEntity(batchCtx, entity);
    if (record !== undefined) {
      stagedSteps.push(record);
    }
  }

  runtime.stagedSteps = stagedSteps;
  runtime.stagedForceEvents = Object.freeze(allForceEvents);
  world.insertResource(WATER_BUOYANCY_RESOURCE, {
    steps: Object.freeze(
      stagedSteps.map((stepRec) =>
        Object.freeze({ entity: stepRec.entity, result: stepRec.result }),
      ),
    ),
    forceEvents: runtime.stagedForceEvents,
    splashWakeEvents: runtime.publishedSplashEvents,
  });
}

/**
 * 1:1 `UBuoyancyComponent::GameThread_ProcessIntermediateAsyncOutput`
 * (`BuoyancyComponent.cpp:892-930`): runs after `PhysicsWritebackPhase`, publishing
 * `EnteredWaterBody` / `ExitedWaterBody` events once the corresponding physics step completes.
 */
function runPostWritebackBuoyancyCompletion(
  world: World,
  runtime: BuoyancyManagerWorldRuntime,
): void {
  if (fixedStepIsDeferred(world)) return;

  const physics = world.hasResource(PhysicsWorldResource)
    ? world.getResource<PhysicsWorld>(PhysicsWorldResource)
    : undefined;

  const completedEvents: WaterSplashWakeEvent[] = [];
  for (const staged of runtime.stagedSteps) {
    if (!staged.result.ok) continue;

    if (physics?.getCommittedBodyDynamics) {
      const dyn = physics.getCommittedBodyDynamics(staged.entity);
      if (dyn.ok && dyn.value.completedStep < staged.physicsStep) {
        continue;
      }
    }

    const traceByIndex = new Map<number, WaterPontoonTrace>();
    for (const pt of staged.result.value.pontoons) {
      traceByIndex.set(pt.index, pt);
    }

    for (const evt of staged.result.value.splashWakeEvents) {
      completedEvents.push(evt);
      const pontoonTrace = traceByIndex.get(evt.pontoonIndex);
      for (const sub of runtime.subscriptions) {
        if (sub.entity !== undefined && sub.entity !== staged.entity) continue;
        if (evt.phase === 'entered') {
          sub.onEnteredWater?.(evt, pontoonTrace);
        } else {
          sub.onExitedWater?.(evt, pontoonTrace);
        }
      }
    }
  }

  runtime.publishedSplashEvents = Object.freeze(completedEvents);
  world.insertResource(WATER_BUOYANCY_RESOURCE, {
    steps: Object.freeze(
      runtime.stagedSteps.map((s) => Object.freeze({ entity: s.entity, result: s.result })),
    ),
    forceEvents: runtime.stagedForceEvents,
    splashWakeEvents: runtime.publishedSplashEvents,
  });
}

/**
 * Installs `ABuoyancyManager` FixedUpdate pre-simulation force solver and post-writeback event
 * completion onto `world`.
 */
export function installWaterBuoyancy(
  world: World,
  water: WaterSystem,
  resolveBodyByEntity: (entity: number) => WaterBodySnapshot | undefined = (entity) =>
    water.snapshot(`scene-entity:${entity}`),
): () => void {
  const runtime: BuoyancyManagerWorldRuntime = {
    entityAux: new Map(),
    subscriptions: new Set(),
    stagedSteps: [],
    stagedForceEvents: Object.freeze([]),
    publishedSplashEvents: Object.freeze([]),
  };
  runtimeByWorld.set(world, runtime);
  world.insertResource(WATER_BUOYANCY_RESOURCE, EMPTY_BUOYANCY_STATE);

  const preSimSystem = defineSystem({
    name: 'waterBuoyancy',
    sets: [WaterBuoyancy],
    after: [PhysicsSync, WaterSceneCollisionReconcile],
    before: [PhysicsSimulation],
    queries: [],
    fn: () => runPreSimulationBuoyancy(world, water, runtime, resolveBodyByEntity),
  });

  const completionSystem = defineSystem({
    name: 'waterBuoyancyCompletion',
    sets: [WaterBuoyancyCompletion],
    after: [PhysicsWritebackPhase],
    queries: [],
    fn: () => runPostWritebackBuoyancyCompletion(world, runtime),
  });

  world.addSystem(FixedUpdate, preSimSystem).unwrap();
  world.addSystem(FixedUpdate, completionSystem).unwrap();

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    world.removeSystem(FixedUpdate, preSimSystem);
    world.removeSystem(FixedUpdate, completionSystem);
    runtime.entityAux.clear();
    runtime.subscriptions.clear();
    runtime.stagedSteps = [];
    runtime.stagedForceEvents = Object.freeze([]);
    runtime.publishedSplashEvents = Object.freeze([]);
    runtimeByWorld.delete(world);
    if (world.hasResource(WATER_BUOYANCY_RESOURCE)) {
      world.removeResource(WATER_BUOYANCY_RESOURCE);
    }
  };
}
