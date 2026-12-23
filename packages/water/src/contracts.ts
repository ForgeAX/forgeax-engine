import { defineResource, defineSystemSet } from '@forgeax/engine-ecs';
import type {
  WaterBodyAsset as RawWaterBodyRuntimeAsset,
  WaterZoneAsset as RawWaterZoneRuntimeAsset,
  Result,
  TerrainAsset,
  WaterBodySource,
  WaterSimulationRecipeSource,
  WaterSimulationRecipeAsset as WaterSimulationRuntimeAsset,
  WaterWaveSetAsset as WaterWaveSetRuntimeAsset,
  WaterWaveSetSource,
  WaterWaveSource,
  WaterZoneSource,
} from '@forgeax/engine-types';
import type {
  WaterBuoyancyFailure,
  WaterBuoyancyForceEvent,
  WaterBuoyancyStep,
  WaterSplashWakeEvent,
} from './buoyancy.js';
import type { ShallowWaterSettings } from './fluid-simulation.js';
import type { WaterSystem } from './system.js';

export type Vec2 = readonly [number, number];
export type Vec3 = readonly [number, number, number];
export type Mat4 = readonly number[];
export type WaterBodyType = 'river' | 'lake' | 'ocean' | 'custom';
export type { WaterWaveSource };
export type WaterBodyAsset = RawWaterBodyRuntimeAsset;
export type WaterZoneAsset = RawWaterZoneRuntimeAsset;
export type WaterWaveSetAsset = WaterWaveSetRuntimeAsset;
export type WaterSimulationRecipeAsset = WaterSimulationRuntimeAsset;
export type WaterAsset =
  | WaterBodySource
  | WaterZoneSource
  | WaterWaveSetSource
  | WaterSimulationRecipeSource;

export type WaterErrorCode =
  | 'invalid-source'
  | 'missing-dependency'
  | 'stale-generation'
  | 'zone-unbound'
  | 'wave-upload-capacity-exceeded'
  | 'body-unregistered'
  | 'null-spline-metadata'
  | 'invalid-query-flags'
  | 'query-data-unavailable';
export type WaterError = {
  readonly code: WaterErrorCode;
  readonly expected: string;
  readonly hint: string;
  readonly detail?: unknown;
};

export type WaterDependencyLoadFailure = Readonly<{
  code: string;
  expected: string;
  hint: string;
  detail?: unknown;
}>;
export type WaterDependencySnapshot = Readonly<{
  guid: string;
  kind: string;
  field?: string;
  actualKind?: string;
  payload?: unknown;
  materialRequiresBakedSource?: boolean;
}> &
  (
    | Readonly<{ status: 'valid' | 'pending' | 'unavailable' | 'invalid-kind'; failure?: never }>
    | Readonly<{ status: 'failed'; failure: WaterDependencyLoadFailure }>
  );

export type WaterZoneBinding =
  | {
      readonly kind: 'bound';
      readonly zoneGuid: string;
      readonly zoneGeneration: number;
      readonly worldMatrixM: readonly number[];
    }
  | {
      readonly kind: 'zone-unbound';
      readonly requestedGuid?: string;
      readonly retryOnCatalogChange: true;
    };

export type WaterZoneTerrainProviderInput = Readonly<{
  entity: number;
  terrainGuid: string;
  terrainVersion: number;
  worldMatrixM: readonly number[];
  boundsXZ: Readonly<{ minM: Vec2; maxM: Vec2 }>;
  terrainAsset?: TerrainAsset;
  sourceKind?: 'terrain' | 'mesh';
}>;
export type WaterZoneGroundSnapshot = Readonly<{
  zoneGuid: string;
  zoneGeneration: number;
  generation: number;
  providers: readonly WaterZoneTerrainProviderInput[];
  dirty: boolean;
}>;
export type WaterZoneGroundQuerySnapshot = Readonly<{
  zoneGuid: string;
  zoneGeneration: number;
  generation: number;
  pending: boolean;
  providers: readonly Readonly<
    Pick<
      WaterZoneTerrainProviderInput,
      'entity' | 'terrainGuid' | 'terrainVersion' | 'worldMatrixM' | 'boundsXZ'
    >
  >[];
  dirty: boolean;
}>;

export type WaterExclusionVolumeSnapshot = Readonly<{
  entity: number;
  centerM: Vec3;
  halfExtentsM: Vec3;
  worldMatrixM: readonly number[];
}>;
export type WaterBodySnapshot = Readonly<{
  guid: string;
  sourceAssetGuid: string;
  instanceEntity?: number;
  worldMatrixM: readonly number[];
  sourceVersion: string;
  sourcePublication?: Readonly<{
    sourceRevision: string;
    generation: number;
    digest: string;
    outputSetDigest: string;
  }>;
  sceneGeneration: number;
  collisionGeneration?: number;
  exclusionVolumes: readonly WaterExclusionVolumeSnapshot[];
  asset: WaterBodyAsset;
  binding: WaterZoneBinding;
  dependencies: readonly WaterDependencySnapshot[];
  dirty: boolean;
}>;

export const WaterQueryFlags = Object.freeze({
  None: 0,
  ComputeLocation: 1 << 0,
  ComputeNormal: 1 << 1,
  ComputeVelocity: 1 << 2,
  ComputeDepth: 1 << 3,
  ComputeImmersionDepth: 1 << 4,
  IncludeWaves: 1 << 5,
  SimpleWaves: 1 << 6,
  IgnoreExclusionVolumes: 1 << 7,
} as const);
export type WaterQueryFlagsValue = number;
export type WaterQueryField = 'location' | 'normal' | 'depth' | 'immersion' | 'velocity' | 'waves';
export type WaterQuerySource = 'plane' | 'terrain' | 'spline' | 'baked' | 'exclusion';

export type WaterBakedQueryGrid = Readonly<{
  originXZ: Vec2;
  originY: number;
  spacingXZ: Vec2;
  width: number;
  height: number;
  samples: Float32Array;
}>;
export function snapshotWaterBakedQueryGrid(grid: WaterBakedQueryGrid): WaterBakedQueryGrid {
  return Object.freeze({
    originXZ: Object.freeze<Vec2>([grid.originXZ[0], grid.originXZ[1]]),
    originY: grid.originY,
    spacingXZ: Object.freeze<Vec2>([grid.spacingXZ[0], grid.spacingXZ[1]]),
    width: grid.width,
    height: grid.height,
    samples: new Float32Array(grid.samples),
  });
}

export type WaterQueryInput = Readonly<{
  positionM: Vec3;
  flags: WaterQueryFlagsValue;
  timeSeconds: number;
  splineKey?: number;
  expectedBodyGeneration?: number;
  oceanFallbackDepthM?: number;
  baked?: Readonly<{
    enabled: boolean;
    componentValid: boolean;
    dataValid: boolean;
    grid: WaterBakedQueryGrid;
  }>;
}>;
export type WaterBakedQuerySource = NonNullable<WaterQueryInput['baked']>;
export type WaterBakedQueryPublication =
  | (WaterBakedQuerySource & Readonly<{ kind: 'live-capture' }>)
  | (WaterBakedQuerySource & Readonly<{ kind: 'durable-pack' }>);
export type WaterTerrainQuerySample = Readonly<{
  heightM: number;
  providerGuid: string;
  providerVersion: number;
  zoneGeneration: number;
  groundGeneration: number;
}>;
export type WaterWaveQueryInfo = Readonly<{
  timeSeconds: number;
  heightM: number;
  maxHeightM: number;
  attenuation: number;
  normalYUp: Vec3;
}>;
export type WaterQueryResult = Readonly<{
  bodyGuid: string;
  bodyGeneration: number;
  adjustedFlags: WaterQueryFlagsValue;
  valid: ReadonlySet<WaterQueryField>;
  locationM?: Vec3;
  surfaceM?: Vec3;
  normalYUp?: Vec3;
  planeNormalYUp?: Vec3;
  depthM?: number;
  readonly planeDepthM?: number;
  readonly surfaceDepthM?: number;
  immersionM?: number;
  velocityMPerSec?: Vec3;
  splineKey?: number;
  excluded: boolean;
  source: WaterQuerySource;
  terrainSample?: WaterTerrainQuerySample;
  waveInfo?: WaterWaveQueryInfo;
}>;

export type WaterMaterialSlotName =
  | 'surface'
  | 'river-to-lake-transition'
  | 'river-to-ocean-transition'
  | 'water-info'
  | 'underwater-post-process';
export type WaterMaterialSlotStatus = Readonly<{
  slot: WaterMaterialSlotName;
  guid: string;
  reference: 'valid' | 'unavailable' | 'invalid-kind';
  material?: Readonly<{ form: 'root' | 'child'; surfaceModel?: string; passes: readonly string[] }>;
  waterAbi: 'supported' | 'unsupported';
  missingAbi?: readonly string[];
}>;
export const WATER_MISSING_MATERIAL_ABI = Object.freeze({
  surface: Object.freeze(['surface'] as const),
  'river-to-lake-transition': Object.freeze(['transition'] as const),
  'river-to-ocean-transition': Object.freeze(['transition'] as const),
  'water-info': Object.freeze(['WaterInfo'] as const),
  'underwater-post-process': Object.freeze(['PostProcess'] as const),
});

/** Runtime counterpart for values guaranteed by validated Water data invariants. */
export function requireWaterValue<T>(value: T | null | undefined): T {
  if (value === null || value === undefined)
    throw new Error('Water data invariant expected a present value');
  return value;
}

export const MAX_WATER_MESH_TREE_NODES = 131_071;
export const MAX_WATER_MESH_TEMPLATE_VERTICES = 66_049;
export const MAX_WATER_MESH_TEMPLATE_INDICES = 393_216;
export const MAX_WATER_MESH_TEMPLATE_SET_VERTICES = 88_416;
export const MAX_WATER_MESH_TEMPLATE_SET_INDICES = 524_292;

// Derive the accepted factor from the full-resolution template's configured allocation limits.
export const MAX_WATER_MESH_TESSELLATION_FACTOR = (() => {
  for (let factor = 0; ; factor++) {
    const quadsPerEdge = 2 ** factor;
    const vertexCount = (quadsPerEdge + 1) ** 2;
    const indexCount = quadsPerEdge * quadsPerEdge * 6;
    if (
      vertexCount > MAX_WATER_MESH_TEMPLATE_VERTICES ||
      indexCount > MAX_WATER_MESH_TEMPLATE_INDICES
    )
      return factor - 1;
  }
})();

export interface WaterBuoyancyState {
  /** Synchronous FixedUpdate pre-simulation buoyancy attempts. */
  steps: readonly Readonly<{
    entity: number;
    result: Result<WaterBuoyancyStep, WaterBuoyancyFailure>;
  }>[];
  forceEvents: readonly WaterBuoyancyForceEvent[];
  /** Published after physics writeback completion for VFX / gameplay consumers. */
  splashWakeEvents: readonly WaterSplashWakeEvent[];
}

export const WATER_SYSTEM_RESOURCE = defineResource<WaterSystem>('WaterSystem');
export const WATER_BUOYANCY_RESOURCE = defineResource<WaterBuoyancyState>('WaterBuoyancy');
/**
 * Optional world-scoped ShallowWaterSettings resource for global grid size, resolution,
 * VelocityRT output, and active pawn/impulse budgets (ShallowWaterSettings.h:17-64).
 */
export interface WaterOceanFftWorldConfig {
  readonly fftResolution: number;
  readonly domainLengthM: number;
  readonly normalDomainSizeM: number;
  readonly gravityMPerSec2: number;
  readonly phillipsAmplitude: number;
  readonly windAngleDegrees: number;
  readonly windSpeedMPerSec: number;
  readonly windAlignment: number;
  readonly timeScale: number;
}

export interface WaterOceanFftWorldState {
  readonly enabled?: boolean | undefined;
  readonly config?: Partial<WaterOceanFftWorldConfig> | undefined;
  readonly timeSeconds?: number | undefined;
  readonly revision?: number | undefined;
  readonly noiseTextureGuid?: string | undefined;
  readonly paused?: boolean | undefined;
  readonly outputNames?: readonly string[] | undefined;
}

/**
 * Optional world-scoped OceanFFT subsystem resource driving GPU OceanFFT synthesis
 * and automatic split-Worker replication (FFTOceanPatchSubsystem.cpp:91-138).
 */
export const WATER_OCEAN_FFT_RESOURCE = defineResource<WaterOceanFftWorldState>('WaterOceanFft');

export const WATER_SHALLOW_WATER_SETTINGS_RESOURCE = defineResource<ShallowWaterSettings>(
  'WaterShallowWaterSettings',
);

export const WaterSceneReconcile = defineSystemSet({ name: 'waterSceneReconcile' });
export const WaterBuoyancy = defineSystemSet({ name: 'waterBuoyancy' });
export const WaterBuoyancyCompletion = defineSystemSet({ name: 'waterBuoyancyCompletion' });

export const WaterSceneCollisionReconcile = defineSystemSet({
  name: 'waterSceneCollisionReconcile',
});
