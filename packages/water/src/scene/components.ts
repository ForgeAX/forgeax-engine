import {
  type Component,
  defineComponent,
  defineResource,
  type EntityHandle,
  type World,
} from '@forgeax/engine-ecs';
import { Collider } from '@forgeax/engine-physics';
import { type AssetHandle, WATER_BUOYANCY_DEFAULTS as B } from '@forgeax/engine-types';
import {
  WATER_OCEAN_FFT_RESOURCE,
  WATER_SHALLOW_WATER_SETTINGS_RESOURCE,
  WATER_SYSTEM_RESOURCE,
  type WaterOceanFftWorldConfig,
  type WaterOceanFftWorldState,
} from '../contracts.js';
import {
  SHALLOW_WATER_DEFAULT_MAX_ACTIVE_PAWN_NUM,
  SHALLOW_WATER_DEFAULT_MAX_IMPULSE_FORCE_NUM,
  SHALLOW_WATER_DEFAULT_RESOLUTION_MAX_AXIS,
  SHALLOW_WATER_DEFAULT_WORLD_GRID_SIZE_M,
  type ShallowWaterSettings,
} from '../fluid-simulation.js';
import type { WaterSystem } from '../system.js';

/**
 * Water-owned: the WaterInfo output generation a World's water install last accepted for a
 * body entity. The water Scene install provides it; renderer inspection reads it.
 */
export const WaterInfoOutputGenerations = defineResource<
  (bodyEntity: number) => number | undefined
>('WaterInfoOutputGenerations');

export { WATER_OCEAN_FFT_RESOURCE, type WaterOceanFftWorldConfig, type WaterOceanFftWorldState };

export const DEFAULT_WATER_OCEAN_FFT_WORLD_CONFIG: WaterOceanFftWorldConfig = Object.freeze({
  fftResolution: 512,
  domainLengthM: 2.5,
  normalDomainSizeM: 1.5,
  gravityMPerSec2: 9.8,
  phillipsAmplitude: 3.0,
  windAngleDegrees: 180,
  windSpeedMPerSec: 0.55,
  windAlignment: 1,
  timeScale: 2.5,
});

/** Scene bindings keep stable asset identity; all vector fields use m/Y-up. */
export const WaterBodyInstance = defineComponent('WaterBodyInstance', {
  body: 'asset<water-body>',
});

export const WaterZoneInstance = defineComponent('WaterZoneInstance', {
  zone: 'asset<water-zone>',
});

/** The entity transform supplies the axis-aligned moving world-space grid center. */
export const WaterFluidSimulation = defineComponent('WaterFluidSimulation', {
  recipe: 'asset<water-simulation-recipe>',
  body: 'entity',
  enabled: { type: 'bool', default: true },
  /** Bump to discard submitted visual history and accepted active impulses. */
  resetRevision: { type: 'u32', default: 0 },
});

/**
 * Water-owned: the most recent impulses gameplay gave a `WaterFluidSimulation` whose fluid is
 * stepped in another World. `sequence` counts every impulse ever written; `rows` holds the
 * newest ones, oldest first, 10 floats per row (`[x, y, z, radiusM, vx, vy, vz, lifetimeSeconds,
 * isSplash, startOffsetSeconds]`, matching `WaterFluidImpactInput` & `water-fluid-impulse-stream.ts`).
 */
export const WaterFluidImpulseStream = defineComponent('WaterFluidImpulseStream', {
  sequence: { type: 'u32', default: 0 },
  rows: { type: 'array<f32>' },
});

/**
 * Runtime configuration for `WaterTerrainProvider` (`WaterTerrainComponent.h:14-41`,
 * `WaterTerrainComponent.cpp:12-44`): attach with `{}` (zero `terrain` handle) to any static-mesh
 * `MeshFilter` entity to rasterize its ground geometry into GPU `WaterInfoTexture`, or bind a
 * heightfield `terrain` asset handle. Note: CPU `WaterSystem.queryBody` samples heightfield
 * `Terrain` assets only (static-mesh `MeshFilter` providers drive GPU `WaterInfoTexture` only);
 * non-empty `waterZoneOverride` restricts participation to that target `WaterZone` asset GUID.
 */
export const WaterTerrainProvider = defineComponent('WaterTerrainProvider', {
  terrain: { type: 'asset<terrain>', default: 0 as AssetHandle<'terrain'> },
  waterZoneOverride: { type: 'string', default: '' },
});

/**
 * Runtime configuration for `ShallowWater subsystem::ColliderComponentTag`
 * (`ShallowWaterSubsystem.cpp:85, 1080-1093`): marks an entity as an active shallow-water rigid
 * collider and mirrors its primitive `Collider` shape across split-worker `WorldReplica` where
 * physics-owned `Collider` is not part of `RENDER_WORLD_COMPONENTS`.
 */
export const WaterShallowCollider = defineComponent('WaterShallowCollider', {
  enabled: { type: 'bool', default: true },
  hasCollider: { type: 'bool', default: false },
  shape: { type: 'u32', default: 0 },
  radius: { type: 'f32', default: 0.5 },
  halfHeight: { type: 'f32', default: 0.5 },
  halfExtents: {
    type: 'array<f32, 3>',
    default: new Float32Array([0.5, 0.5, 0.5]),
  },
});

/**
 * Runtime configuration for `OceanFFT subsystem::GetOceanNormalRT` (`FFTOceanPatchSubsystem.cpp:91-138`):
 * replicated ECS mirror of `WATER_OCEAN_FFT_RESOURCE` so split Render Workers execute GPU OceanFFT
 * without manual cross-worker resource bridging.
 */
export const WaterOceanFftState = defineComponent('WaterOceanFftState', {
  enabled: { type: 'bool', default: true },
  paused: { type: 'bool', default: false },
  mirroredFromResource: { type: 'bool', default: false },
  hasCustomOutputNames: { type: 'bool', default: false },
  fftResolution: { type: 'u32', default: 512 },
  domainLengthM: { type: 'f64', default: 2.5 },
  normalDomainSizeM: { type: 'f64', default: 1.5 },
  gravityMPerSec2: { type: 'f64', default: 9.8 },
  phillipsAmplitude: { type: 'f64', default: 3.0 },
  windAngleDegrees: { type: 'f64', default: 180 },
  windSpeedMPerSec: { type: 'f64', default: 0.55 },
  windAlignment: { type: 'f64', default: 1 },
  timeScale: { type: 'f64', default: 2.5 },
  timeSeconds: { type: 'f64', default: 0 },
  revision: { type: 'u32', default: 1 },
  noiseTextureGuid: { type: 'string', default: '' },
  outputNamesJoined: { type: 'string', default: '' },
});

/**
 * Runtime configuration for `ShallowWaterSettings` (`ShallowWaterSettings.h:17-64`):
 * compact POD ECS mirror of `WATER_SHALLOW_WATER_SETTINGS_RESOURCE` so split Render Workers
 * honor custom `worldGridSizeM`, `resolutionMaxAxis`, and `outputVelocity` without protocol glue.
 */
export const WaterShallowWaterSettingsState = defineComponent('WaterShallowWaterSettingsState', {
  mirroredFromResource: { type: 'bool', default: false },
  useDefaultShallowWaterSubsystem: { type: 'bool', default: false },
  outputVelocity: { type: 'bool', default: false },
  worldGridSizeM: { type: 'f64', default: SHALLOW_WATER_DEFAULT_WORLD_GRID_SIZE_M },
  resolutionMaxAxis: { type: 'u32', default: SHALLOW_WATER_DEFAULT_RESOLUTION_MAX_AXIS },
  maxActivePawnNum: { type: 'u32', default: SHALLOW_WATER_DEFAULT_MAX_ACTIVE_PAWN_NUM },
  maxImpulseForceNum: { type: 'u32', default: SHALLOW_WATER_DEFAULT_MAX_IMPULSE_FORCE_NUM },
});

export type WaterExclusionModeName =
  | 'addListedBodiesToExclusion'
  | 'removeListedBodiesFromExclusion';
export const WaterExclusionMode = {
  addListedBodiesToExclusion: 0,
  removeListedBodiesFromExclusion: 1,
} as const satisfies Record<WaterExclusionModeName, number>;

export const WaterExclusionVolume = defineComponent('WaterExclusionVolume', {
  mode: {
    type: 'enum',
    default: WaterExclusionMode.removeListedBodiesFromExclusion,
    labels: WaterExclusionMode,
  },
  /** `array<entity>` binds SceneEntity keys / sceneEntity references at instance creation. */
  waterBodies: 'array<entity>',
  centerM: { type: 'array<f32, 3>' },
  halfExtentsM: {
    type: 'array<f32, 3>',
    default: new Float32Array([1, 1, 1]),
  },
});

export type WaterPontoonAnchorModeName = 'relative' | 'socket';
export const WaterPontoonAnchorMode = {
  relative: 0,
  socket: 1,
} as const satisfies Record<WaterPontoonAnchorModeName, number>;

export const WaterPontoonSet = defineComponent('WaterPontoonSet', {
  configurationVersion: { type: 'u32', default: 1 },
  enabled: { type: 'bool', default: true },
  /** One authority per set: relative centers, or socket entities plus world offsets. */
  anchorMode: {
    type: 'enum',
    default: WaterPontoonAnchorMode.relative,
    labels: WaterPontoonAnchorMode,
  },
  anchorsM: { type: 'array<f32>' },
  socketEntities: { type: 'array<entity>' },
  radiiM: { type: 'array<f32>' },
  enabledPontoons: { type: 'array<u8>' },
  overlapFilterMask: { type: 'u32', default: 0xffffffff },
  buoyancyCoefficientNPerM3: { type: 'f32', default: B.buoyancyCoefficientNPerM3 },
  dampingNPerMps: { type: 'f32', default: B.dampingNPerMps },
  dampingNPerMpsSquared: { type: 'f32', default: B.dampingNPerMpsSquared },
  rampMinSpeedMps: { type: 'f32', default: B.rampMinSpeedMps },
  rampMaxSpeedMps: { type: 'f32', default: B.rampMaxSpeedMps },
  rampMax: { type: 'f32', default: B.rampMax },
  maxBuoyantForceN: { type: 'f32', default: B.maxBuoyantForceN },
  centerPontoonsOnCOM: { type: 'bool', default: B.centerPontoonsOnCOM },
  riverVelocityStrength: { type: 'f32', default: B.riverVelocityStrength },
  riverShoreFactor: { type: 'f32', default: B.riverShoreFactor },
  maxRiverAccelerationMps2: { type: 'f32', default: B.maxRiverAccelerationMps2 },
  riverTraversalPathWidthM: { type: 'f32', default: B.riverTraversalPathWidthM },
  maxLateralAccelerationMps2: { type: 'f32', default: B.maxLateralAccelerationMps2 },
  allowFastUpstream: { type: 'bool', default: B.allowFastUpstream },
  alwaysAllowLateralPush: { type: 'bool', default: B.alwaysAllowLateralPush },
  velocityPontoonIndex: { type: 'u32', default: B.velocityPontoonIndex },
  applyRiverForces: { type: 'bool', default: B.applyRiverForces },
  applyDownstreamAngularRotation: { type: 'bool', default: B.applyDownstreamAngularRotation },
  downstreamAxisOfRotation: {
    type: 'array<f32, 3>',
    default: new Float32Array(B.downstreamAxisOfRotation),
  },
  downstreamRotationStrength: { type: 'f32', default: B.downstreamRotationStrength },
  downstreamRotationStiffness: { type: 'f32', default: B.downstreamRotationStiffness },
  downstreamRotationAngularDamping: { type: 'f32', default: B.downstreamRotationAngularDamping },
  downstreamMaxAcceleration: { type: 'f32', default: B.downstreamMaxAcceleration },
  applyDrag: { type: 'bool', default: B.applyDrag },
  linearDragCoefficient: { type: 'f32', default: B.linearDragCoefficient },
  quadraticDragCoefficient: { type: 'f32', default: B.quadraticDragCoefficient },
  maxDragSpeedMps: { type: 'f32', default: B.maxDragSpeedMps },
  angularDragPerSecond: { type: 'f32', default: B.angularDragPerSecond },
});

export const WATER_SCENE_COMPONENTS: readonly Component[] = Object.freeze([
  WaterBodyInstance,
  WaterZoneInstance,
  WaterTerrainProvider,
  WaterExclusionVolume,
  WaterPontoonSet,
  WaterFluidSimulation,
  WaterFluidImpulseStream,
  WaterShallowCollider,
  WaterOceanFftState,
  WaterShallowWaterSettingsState,
]);

export const WATER_RENDER_WORLD_COMPONENTS: readonly Component[] = Object.freeze([
  WaterBodyInstance,
  WaterZoneInstance,
  WaterTerrainProvider,
  WaterExclusionVolume,
  WaterFluidImpulseStream,
  WaterFluidSimulation,
  WaterShallowCollider,
  WaterOceanFftState,
  WaterShallowWaterSettingsState,
]);

export function registerWaterSceneComponents(world: World): () => void {
  const leases = WATER_SCENE_COMPONENTS.map((component) =>
    world.components.register(component).unwrap(),
  );
  return () => {
    for (let index = leases.length - 1; index >= 0; index -= 1) leases[index]?.dispose();
  };
}

export interface ShallowColliderShapeSnapshot {
  readonly shape: number;
  readonly radius: number;
  readonly halfHeight: number;
  readonly halfExtentX: number;
  readonly halfExtentY: number;
  readonly halfExtentZ: number;
}

export function resolveEntityAttachedCollider(
  world: World,
  entity: EntityHandle,
): ShallowColliderShapeSnapshot | undefined {
  let colliderComp: typeof Collider | undefined = world.hasComponent(entity, Collider)
    ? Collider
    : (world.components.resolve('Collider') as typeof Collider | undefined);
  if (!colliderComp || !world.hasComponent(entity, colliderComp)) {
    const attached = world.componentsOf(entity);
    colliderComp = attached.ok
      ? (attached.value.find((component) => component.name === 'Collider') as
          | typeof Collider
          | undefined)
      : undefined;
  }
  if (!colliderComp || !world.hasComponent(entity, colliderComp)) return undefined;
  const read = world.get(entity, colliderComp);
  if (!read.ok) return undefined;
  const value = read.value;
  return {
    shape: Number(value.shape) >>> 0,
    radius: Math.fround(Number(value.radius)),
    halfHeight: Math.fround(Number(value.halfHeight)),
    halfExtentX: Math.fround(Number(value.halfExtents[0] ?? 0)),
    halfExtentY: Math.fround(Number(value.halfExtents[1] ?? 0)),
    halfExtentZ: Math.fround(Number(value.halfExtents[2] ?? 0)),
  };
}

interface ShallowColliderReplicationColumns {
  readonly enabled: ArrayLike<number>;
  readonly hasCollider: ArrayLike<number>;
  readonly shape: ArrayLike<number>;
  readonly radius: ArrayLike<number>;
  readonly halfHeight: ArrayLike<number>;
  readonly halfExtents: ArrayLike<number>;
}

function hasShallowColliderShapeChanged(
  columns: ShallowColliderReplicationColumns,
  index: number,
  currentHasCollider: boolean,
  collider: ShallowColliderShapeSnapshot,
): boolean {
  const extOffset = index * 3;
  return (
    !currentHasCollider ||
    (columns.shape[index] ?? 0) !== collider.shape ||
    (columns.radius[index] ?? 0) !== collider.radius ||
    (columns.halfHeight[index] ?? 0) !== collider.halfHeight ||
    (columns.halfExtents[extOffset] ?? 0) !== collider.halfExtentX ||
    (columns.halfExtents[extOffset + 1] ?? 0) !== collider.halfExtentY ||
    (columns.halfExtents[extOffset + 2] ?? 0) !== collider.halfExtentZ
  );
}

/**
 * Mirrors physics `Collider` primitive shape parameters onto `WaterShallowCollider` on the
 * authoritative simulation World so split Render Workers read live collider geometry via
 * `WATER_RENDER_WORLD_COMPONENTS` without replicating unrelated physics colliders.
 */
export function syncWaterShallowColliderReplication(
  world: World,
  clearMissingCollider = true,
): void {
  const query = world.query({ read: [WaterShallowCollider] });
  if (!query.ok) return;
  const spans = query.value.spans();
  if (!spans.ok) return;

  const updates: {
    readonly entity: EntityHandle;
    readonly data: {
      readonly enabled: boolean;
      readonly hasCollider: boolean;
      readonly shape: number;
      readonly radius: number;
      readonly halfHeight: number;
      readonly halfExtents: Float32Array;
    };
  }[] = [];

  for (const span of spans.value) {
    const columns = span.get(WaterShallowCollider);
    for (let index = 0; index < span.length; index++) {
      const entity = span.entities[index] as EntityHandle | undefined;
      if (entity === undefined) continue;
      const collider = resolveEntityAttachedCollider(world, entity);
      const enabled = columns.enabled[index] !== 0;
      const currentHasCollider = columns.hasCollider[index] !== 0;
      if (!collider) {
        if (clearMissingCollider && currentHasCollider) {
          updates.push({
            entity,
            data: {
              enabled,
              hasCollider: false,
              shape: 0,
              radius: 0.5,
              halfHeight: 0.5,
              halfExtents: new Float32Array([0.5, 0.5, 0.5]),
            },
          });
        }
        continue;
      }
      if (hasShallowColliderShapeChanged(columns, index, currentHasCollider, collider)) {
        updates.push({
          entity,
          data: {
            enabled,
            hasCollider: true,
            shape: collider.shape,
            radius: collider.radius,
            halfHeight: collider.halfHeight,
            halfExtents: new Float32Array([
              collider.halfExtentX,
              collider.halfExtentY,
              collider.halfExtentZ,
            ]),
          },
        });
      }
    }
  }

  for (const update of updates) {
    world.set(update.entity, WaterShallowCollider, update.data).unwrap();
  }
}

function collectComponentEntities(world: World, component: Component): EntityHandle[] {
  const entities: EntityHandle[] = [];
  const query = world.query({ read: [component] });
  if (!query.ok) return entities;
  const spans = query.value.spans();
  if (!spans.ok) return entities;
  for (const span of spans.value) {
    for (let index = 0; index < span.length; index++) {
      const entity = span.entities[index] as EntityHandle | undefined;
      if (entity !== undefined) entities.push(entity);
    }
  }
  return entities;
}

function despawnDuplicateSingletonEntities(world: World, entities: readonly EntityHandle[]): void {
  for (let index = 1; index < entities.length; index++) {
    const duplicate = entities[index];
    if (duplicate !== undefined) world.despawn(duplicate);
  }
}

interface WaterOceanFftStateData {
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly mirroredFromResource: boolean;
  readonly hasCustomOutputNames: boolean;
  readonly fftResolution: number;
  readonly domainLengthM: number;
  readonly normalDomainSizeM: number;
  readonly gravityMPerSec2: number;
  readonly phillipsAmplitude: number;
  readonly windAngleDegrees: number;
  readonly windSpeedMPerSec: number;
  readonly windAlignment: number;
  readonly timeScale: number;
  readonly timeSeconds: number;
  readonly revision: number;
  readonly noiseTextureGuid: string;
  readonly outputNamesJoined: string;
}

function resolveWaterOceanFftTimeSeconds(world: World, state: WaterOceanFftWorldState): number {
  if (state.timeSeconds !== undefined && Number.isFinite(state.timeSeconds)) {
    return state.timeSeconds;
  }
  if (world.hasResource(WATER_SYSTEM_RESOURCE)) {
    const sysClock = world.getResource<WaterSystem>(WATER_SYSTEM_RESOURCE).getWaterTimeSeconds();
    return Number.isFinite(sysClock) ? sysClock : 0;
  }
  return 0;
}

function buildWaterOceanFftStateData(
  world: World,
  state: WaterOceanFftWorldState,
): WaterOceanFftStateData {
  const config: WaterOceanFftWorldConfig = state.config
    ? { ...DEFAULT_WATER_OCEAN_FFT_WORLD_CONFIG, ...state.config }
    : DEFAULT_WATER_OCEAN_FFT_WORLD_CONFIG;
  return {
    enabled: state.enabled !== false,
    paused: state.paused === true,
    mirroredFromResource: true,
    hasCustomOutputNames: state.outputNames !== undefined,
    fftResolution: Math.max(0, Math.trunc(config.fftResolution)) >>> 0,
    domainLengthM: config.domainLengthM,
    normalDomainSizeM: config.normalDomainSizeM,
    gravityMPerSec2: config.gravityMPerSec2,
    phillipsAmplitude: config.phillipsAmplitude,
    windAngleDegrees: config.windAngleDegrees,
    windSpeedMPerSec: config.windSpeedMPerSec,
    windAlignment: config.windAlignment,
    timeScale: config.timeScale,
    timeSeconds: resolveWaterOceanFftTimeSeconds(world, state),
    revision: (state.revision ?? 1) >>> 0,
    noiseTextureGuid: state.noiseTextureGuid ?? '',
    outputNamesJoined: state.outputNames ? state.outputNames.join('\u0000') : '',
  };
}

function isWaterOceanFftConfigFieldsEqual(
  current: WaterOceanFftStateData,
  next: WaterOceanFftStateData,
): boolean {
  return (
    current.fftResolution === next.fftResolution &&
    current.domainLengthM === next.domainLengthM &&
    current.normalDomainSizeM === next.normalDomainSizeM &&
    current.gravityMPerSec2 === next.gravityMPerSec2 &&
    current.phillipsAmplitude === next.phillipsAmplitude &&
    current.windAngleDegrees === next.windAngleDegrees &&
    current.windSpeedMPerSec === next.windSpeedMPerSec &&
    current.windAlignment === next.windAlignment &&
    current.timeScale === next.timeScale &&
    current.timeSeconds === next.timeSeconds
  );
}

function isWaterOceanFftStateEqual(
  current: WaterOceanFftStateData,
  next: WaterOceanFftStateData,
): boolean {
  return (
    current.enabled === next.enabled &&
    current.paused === next.paused &&
    current.mirroredFromResource === next.mirroredFromResource &&
    current.hasCustomOutputNames === next.hasCustomOutputNames &&
    current.revision === next.revision &&
    current.noiseTextureGuid === next.noiseTextureGuid &&
    current.outputNamesJoined === next.outputNamesJoined &&
    isWaterOceanFftConfigFieldsEqual(current, next)
  );
}

/**
 * Mirrors `WATER_OCEAN_FFT_RESOURCE` on the simulation World into a replicated
 * `WaterOceanFftState` entity so split Render Workers execute `kernel.water-ocean-fft`.
 */
export function syncWaterOceanFftStateReplication(
  world: World,
  removeWhenResourceAbsent: boolean,
): void {
  const existingEntities = collectComponentEntities(world, WaterOceanFftState);

  if (!world.hasResource(WATER_OCEAN_FFT_RESOURCE)) {
    if (!removeWhenResourceAbsent) return;
    for (const entity of existingEntities) {
      const read = world.get(entity, WaterOceanFftState);
      if (read.ok && read.value.mirroredFromResource) {
        world.despawn(entity);
      }
    }
    return;
  }

  const state = world.getResource<WaterOceanFftWorldState>(WATER_OCEAN_FFT_RESOURCE);
  const nextData = buildWaterOceanFftStateData(world, state);
  const primary = existingEntities[0];
  despawnDuplicateSingletonEntities(world, existingEntities);

  if (primary === undefined) {
    world.spawn({ component: WaterOceanFftState, data: nextData }).unwrap();
    return;
  }

  const current = world.get(primary, WaterOceanFftState);
  if (current.ok && isWaterOceanFftStateEqual(current.value, nextData)) {
    return;
  }

  world.set(primary, WaterOceanFftState, nextData).unwrap();
}

interface WaterShallowWaterSettingsStateData {
  readonly mirroredFromResource: boolean;
  readonly useDefaultShallowWaterSubsystem: boolean;
  readonly outputVelocity: boolean;
  readonly worldGridSizeM: number;
  readonly resolutionMaxAxis: number;
  readonly maxActivePawnNum: number;
  readonly maxImpulseForceNum: number;
}

function readPositiveFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function readPositiveUint32(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.trunc(value) >>> 0
    : fallback;
}

function buildShallowWaterSettingsStateData(
  settings: ShallowWaterSettings,
): WaterShallowWaterSettingsStateData {
  return {
    mirroredFromResource: true,
    useDefaultShallowWaterSubsystem: settings.useDefaultShallowWaterSubsystem === true,
    outputVelocity: settings.outputVelocity === true,
    worldGridSizeM: readPositiveFiniteNumber(
      settings.shallowWaterSimParameters?.worldGridSizeM,
      SHALLOW_WATER_DEFAULT_WORLD_GRID_SIZE_M,
    ),
    resolutionMaxAxis: readPositiveUint32(
      settings.shallowWaterSimParameters?.resolutionMaxAxis,
      SHALLOW_WATER_DEFAULT_RESOLUTION_MAX_AXIS,
    ),
    maxActivePawnNum: readPositiveUint32(
      settings.maxActivePawnNum,
      SHALLOW_WATER_DEFAULT_MAX_ACTIVE_PAWN_NUM,
    ),
    maxImpulseForceNum: readPositiveUint32(
      settings.maxImpulseForceNum,
      SHALLOW_WATER_DEFAULT_MAX_IMPULSE_FORCE_NUM,
    ),
  };
}

function isShallowWaterSettingsStateEqual(
  current: WaterShallowWaterSettingsStateData,
  next: WaterShallowWaterSettingsStateData,
): boolean {
  return (
    current.mirroredFromResource === next.mirroredFromResource &&
    current.useDefaultShallowWaterSubsystem === next.useDefaultShallowWaterSubsystem &&
    current.outputVelocity === next.outputVelocity &&
    current.worldGridSizeM === next.worldGridSizeM &&
    current.resolutionMaxAxis === next.resolutionMaxAxis &&
    current.maxActivePawnNum === next.maxActivePawnNum &&
    current.maxImpulseForceNum === next.maxImpulseForceNum
  );
}

/**
 * Mirrors `WATER_SHALLOW_WATER_SETTINGS_RESOURCE` on the simulation World into a replicated
 * `WaterShallowWaterSettingsState` singleton entity so split Render Workers consume identical settings.
 */
export function syncWaterShallowWaterSettingsReplication(
  world: World,
  removeWhenResourceAbsent: boolean,
): void {
  const existingEntities = collectComponentEntities(world, WaterShallowWaterSettingsState);

  if (!world.hasResource(WATER_SHALLOW_WATER_SETTINGS_RESOURCE)) {
    if (!removeWhenResourceAbsent) return;
    for (const entity of existingEntities) {
      const read = world.get(entity, WaterShallowWaterSettingsState);
      if (read.ok && read.value.mirroredFromResource) {
        world.despawn(entity);
      }
    }
    return;
  }

  const settings = world.getResource<ShallowWaterSettings>(WATER_SHALLOW_WATER_SETTINGS_RESOURCE);
  const nextData = buildShallowWaterSettingsStateData(settings);
  const primary = existingEntities[0];
  despawnDuplicateSingletonEntities(world, existingEntities);

  if (primary === undefined) {
    world.spawn({ component: WaterShallowWaterSettingsState, data: nextData }).unwrap();
    return;
  }

  const current = world.get(primary, WaterShallowWaterSettingsState);
  if (current.ok && isShallowWaterSettingsStateEqual(current.value, nextData)) {
    return;
  }

  world.set(primary, WaterShallowWaterSettingsState, nextData).unwrap();
}
