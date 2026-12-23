// ForgeaX TypeScript implementation of WaterBody & FSolverSafeWaterBodyData CPU
// water surface / plane / depth / immersion / wave / velocity / exclusion queries
// (SI metric m & m/s, ForgeaX RH Y-up basis).
//
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Public/WaterBodyTypes.h:16-211
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyTypes.cpp:13-450
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyComponent.cpp:66-70,150-168,
//     539-916,2012-2095
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyOceanComponent.cpp:38-79,218-380
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyLakeComponent.cpp:50-131
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyRiverComponent.cpp:289-387
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyCustomComponent.cpp:20-58
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Public/WaterBodyExclusionVolume.h:14-79
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyExclusionVolume.cpp:62-82
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Public/BakedShallowWaterSimulationComponent.h:20-121
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/BakedShallowWaterSimulationComponent.cpp:13-98

import {
  err,
  type MeshAsset,
  ok,
  type Result,
  WATER_BODY_DEFAULT_FIXED_WATER_DEPTH_M,
  type WaterWaveSetAsset,
} from '@forgeax/engine-types';
import { clampOceanHeightOffsetM } from './body-geometry.js';
import {
  type CompiledWaterSpline,
  compileWaterSpline,
  UE_SMALL_NUMBER,
  WATER_PLANAR_SPLINE_POLYLINE_MAX_ERROR_M,
  WATER_SPLINE_DEFAULT_UP,
} from './body-spline.js';
import {
  requireWaterValue,
  type Vec2,
  type Vec3,
  type WaterBakedQueryGrid,
  type WaterBodyAsset,
  type WaterBodyType,
  type WaterDependencySnapshot,
  type WaterError,
  type WaterExclusionVolumeSnapshot,
  type WaterQueryField,
  WaterQueryFlags,
  type WaterQueryFlagsValue,
  type WaterQueryInput,
  type WaterQueryResult,
  type WaterQuerySource,
  type WaterTerrainQuerySample,
  type WaterWaveQueryInfo,
} from './contracts.js';
import { type WaterDependencyMeshView, waterDependencyMeshView } from './dependency-mesh.js';
import {
  clampScalar,
  freezeVec2,
  freezeVec3,
  IDENTITY_MATRIX_M as IDENTITY_WORLD_MATRIX_M,
} from './internal-math.js';
import { inverseTransformPoint, transformPoint } from './mesh-transforms.js';
import { closestPointOnPolygonXZ, polygonContainsPoint, ringContainsPoint } from './polygon.js';
import {
  evaluateWaterSplineWorldAtKey,
  findInputKeyClosestToWorldLocation,
  getWaterSplineKeyFast,
  projectWorldPointToWaterSpline,
  type WaterSplineCrossSectionProjection,
} from './query-spline.js';
import {
  type CookedGerstnerWaveSet,
  cookGerstnerWaveSet,
  evaluateWaterBodyWaveInfoAtPosition,
  isWaterBodyWaveSupported,
  WATER_WAVE_DEFAULT_TARGET_MASK_DEPTH_M,
} from './waves.js';

/** r.Water.OceanFallbackDepth = 3000.0f cm -> 30.0 m (WaterBodyComponent.cpp:66-70). */
export const WATER_OCEAN_FALLBACK_DEPTH_M = 30.0;

const ALL_VALID_WATER_QUERY_FLAGS: WaterQueryFlagsValue =
  WaterQueryFlags.ComputeLocation |
  WaterQueryFlags.ComputeNormal |
  WaterQueryFlags.ComputeVelocity |
  WaterQueryFlags.ComputeDepth |
  WaterQueryFlags.ComputeImmersionDepth |
  WaterQueryFlags.IncludeWaves |
  WaterQueryFlags.SimpleWaves |
  WaterQueryFlags.IgnoreExclusionVolumes;

const WAVE_DEPENDENT_QUERY_FLAGS: WaterQueryFlagsValue =
  WaterQueryFlags.ComputeLocation |
  WaterQueryFlags.ComputeNormal |
  WaterQueryFlags.ComputeDepth |
  WaterQueryFlags.ComputeImmersionDepth;

const ZERO_VEC3: Vec3 = Object.freeze([0.0, 0.0, 0.0]);
const COMPILED_SPLINE_CACHE = new WeakMap<WaterBodyAsset['spline'], CompiledWaterSpline | null>();
interface CachedCookedWaveSetEntry {
  readonly wavesRef: WaterWaveSetAsset['waves'];
  readonly waveCount: number;
  readonly maxWaveHeightM: number;
  readonly firstAmpM: number;
  readonly lastAmpM: number;
  readonly cooked: CookedGerstnerWaveSet;
}
const COOKED_WAVESET_CACHE = new WeakMap<WaterWaveSetAsset, CachedCookedWaveSetEntry>();
const DERIVED_ISLAND_RING_CACHE = new WeakMap<WaterBodyAsset['spline'], readonly Vec2[]>();
const DERIVED_LAKE_RING_CACHE = new WeakMap<WaterBodyAsset['spline'], readonly Vec2[]>();

export type WaterExclusionModeInput =
  | 'removeListedBodiesFromExclusion'
  | 'addListedBodiesToExclusion'
  | 0
  | 1;

export interface WaterExclusionRuleInput extends WaterExclusionVolumeSnapshot {
  /**
   * Optional `EWaterExclusionMode` filter (`WaterBodyExclusionVolume.h:14-24, 73-78`):
   * - `'removeListedBodiesFromExclusion'` (`1`, default): excludes all overlapping bodies EXCEPT those in `waterBodies`;
   * - `'addListedBodiesToExclusion'` (`0`): excludes ONLY bodies listed in `waterBodies`;
   * - When omitted, the volume has already been filtered to apply to the owning `WaterBodySnapshot`.
   */
  readonly mode?: WaterExclusionModeInput | undefined;
  readonly waterBodies?: readonly (number | string)[] | undefined;
}

export interface WaterQueryBodySnapshot {
  readonly guid: string;
  readonly sceneGeneration: number;
  readonly worldMatrixM: readonly number[];
  readonly asset: WaterBodyAsset;
  readonly registered?: boolean | undefined;
  readonly splineMetadataValid?: boolean | undefined;
  readonly instanceEntity?: number | undefined;
  readonly exclusionVolumes?: readonly WaterExclusionRuleInput[] | undefined;
  readonly dependencies?: readonly WaterDependencySnapshot[] | undefined;
  readonly waveSet?: CookedGerstnerWaveSet | WaterWaveSetAsset | undefined;
  readonly customSurfaceMesh?: MeshAsset | undefined;
  readonly terrainSample?: WaterTerrainQuerySample | undefined;
  readonly terrainResolver?:
    | ((worldPositionXZ: Vec2) => WaterTerrainQuerySample | undefined)
    | undefined;
}

export interface WaterBodyQueryExecutionOptions {
  /**
   * Game-thread `WaterBody` uses `blendLwcTiles = true` (`GerstnerWaterWaves.cpp:66`),
   * whereas physics/buoyancy-thread `FSolverSafeWaterBodyData` uses `blendLwcTiles = false`
   * (`WaterBodyTypes.cpp:395-405`). Defaults to `true`.
   */
  readonly blendLwcTiles?: boolean | undefined;
  /** Optional per-(pontoon, body) segment cache enabling `GetWaterSplineKeyFast` on River splines. */
  readonly splineSegmentCache?: Map<string, number> | undefined;
}

export interface WaterBodyDetailedQueryResult extends WaterQueryResult {
  readonly isInExclusionVolume: boolean;
  readonly insideWaterBodyFootprint: boolean;
  readonly insideOceanIsland: boolean;
  readonly withinRiverWidth: boolean;
  readonly signedFootprintDistanceM?: number;
  readonly lateralOffsetM?: number;
}

export interface BakedShallowWaterSample {
  readonly inDomain: boolean;
  readonly heightM: number;
  readonly depthM: number;
  readonly velocityMPerSec: Vec3;
}

const DRY_BAKED_SAMPLE: BakedShallowWaterSample = Object.freeze({
  inDomain: false,
  heightM: 0.0,
  depthM: 0.0,
  velocityMPerSec: ZERO_VEC3,
});

function normalizeWorldMatrix(worldMatrixM: readonly number[]): readonly number[] {
  return worldMatrixM.length === 16 ? worldMatrixM : IDENTITY_WORLD_MATRIX_M;
}

function isCookedGerstnerWaveSet(
  candidate: CookedGerstnerWaveSet | WaterWaveSetAsset,
): candidate is CookedGerstnerWaveSet {
  if ('kind' in candidate && candidate.kind === 'water-wave-set') {
    return false;
  }
  const firstWave = candidate.waves[0];
  return firstWave === undefined || 'waveSpeedRadPerSec' in firstWave;
}

function memoizeCookedWaveSet(asset: WaterWaveSetAsset): CookedGerstnerWaveSet {
  const wavesRef = asset.waves;
  const waveCount = wavesRef.length;
  const firstAmpM = wavesRef[0]?.amplitudeM ?? 0;
  const lastAmpM = wavesRef[waveCount - 1]?.amplitudeM ?? 0;
  const cached = COOKED_WAVESET_CACHE.get(asset);
  if (
    cached !== undefined &&
    cached.wavesRef === wavesRef &&
    cached.waveCount === waveCount &&
    cached.maxWaveHeightM === asset.maxWaveHeightM &&
    cached.firstAmpM === firstAmpM &&
    cached.lastAmpM === lastAmpM
  ) {
    return cached.cooked;
  }
  const cooked = cookGerstnerWaveSet(asset);
  COOKED_WAVESET_CACHE.set(asset, {
    wavesRef,
    waveCount,
    maxWaveHeightM: asset.maxWaveHeightM,
    firstAmpM,
    lastAmpM,
    cooked,
  });
  return cooked;
}

function resolveCookedWaveSet(snapshot: WaterQueryBodySnapshot): CookedGerstnerWaveSet | undefined {
  if (!isWaterBodyWaveSupported(snapshot.asset.type)) {
    return undefined;
  }
  if (snapshot.waveSet !== undefined) {
    return isCookedGerstnerWaveSet(snapshot.waveSet)
      ? snapshot.waveSet
      : memoizeCookedWaveSet(snapshot.waveSet);
  }
  const waveSetGuid = snapshot.asset.waveSetGuid;
  if (!waveSetGuid || snapshot.dependencies === undefined) {
    return undefined;
  }
  const targetGuid = waveSetGuid.toLowerCase();
  for (const dep of snapshot.dependencies) {
    if (dep.status === 'valid' && dep.guid.toLowerCase() === targetGuid) {
      const payload = dep.payload as WaterWaveSetAsset | undefined;
      if (payload?.kind === 'water-wave-set') {
        return memoizeCookedWaveSet(payload);
      }
    }
  }
  return undefined;
}

function getCompiledAssetSpline(asset: WaterBodyAsset): CompiledWaterSpline | undefined {
  const splineSource = asset.spline;
  if (splineSource.points.length === 0) {
    return undefined;
  }
  const cached = COMPILED_SPLINE_CACHE.get(splineSource);
  if (cached !== undefined) {
    return cached ?? undefined;
  }
  const compiled = compileWaterSpline({
    points: splineSource.points,
    closed: splineSource.closed,
    ...(splineSource.metadataDefaults !== undefined
      ? { metadataDefaults: splineSource.metadataDefaults }
      : {}),
  });
  COMPILED_SPLINE_CACHE.set(splineSource, compiled);
  return compiled;
}

/**
 * Implementation of `WaterBody::CheckAndAjustQueryFlags` (`WaterBodyComponent.cpp:586-611`)
 * and `FSolverSafeWaterBodyData::CheckAndAjustQueryFlags` (`WaterBodyTypes.cpp:368-393`).
 */
export function checkAndAdjustWaterQueryFlags(
  inQueryFlags: WaterQueryFlagsValue,
  bodyType: WaterBodyType,
  hasWaves: boolean,
): Result<WaterQueryFlagsValue, WaterError> {
  const validBitmask =
    Number.isSafeInteger(inQueryFlags) &&
    inQueryFlags >= 0 &&
    (inQueryFlags & ~ALL_VALID_WATER_QUERY_FLAGS) === 0;
  if (!validBitmask) {
    return err({
      code: 'invalid-query-flags',
      expected: 'valid EWaterBodyQueryFlags bitmask',
      hint: 'Pass bitwise combinations of WaterQueryFlags',
      detail: inQueryFlags,
    });
  }

  const hasIncludeWaves = (inQueryFlags & WaterQueryFlags.IncludeWaves) !== 0;
  const hasSimpleWaves = (inQueryFlags & WaterQueryFlags.SimpleWaves) !== 0;
  if (hasSimpleWaves && !hasIncludeWaves) {
    return err({
      code: 'invalid-query-flags',
      expected: 'WaterQueryFlags.IncludeWaves when WaterQueryFlags.SimpleWaves is requested',
      hint: 'Combine WaterQueryFlags.SimpleWaves with WaterQueryFlags.IncludeWaves',
      detail: inQueryFlags,
    });
  }

  if (hasIncludeWaves && (inQueryFlags & WAVE_DEPENDENT_QUERY_FLAGS) === 0) {
    return err({
      code: 'invalid-query-flags',
      expected:
        'ComputeLocation, ComputeNormal, ComputeDepth, or ComputeImmersionDepth with IncludeWaves',
      hint: 'Include at least one wave-affected query flag when setting IncludeWaves',
      detail: inQueryFlags,
    });
  }

  let adjusted = inQueryFlags;
  if (
    (inQueryFlags & (WaterQueryFlags.ComputeDepth | WaterQueryFlags.ComputeImmersionDepth)) !==
    0
  ) {
    adjusted |= WaterQueryFlags.ComputeLocation;
  }
  if (hasIncludeWaves && isWaterBodyWaveSupported(bodyType) && hasWaves) {
    adjusted |= WaterQueryFlags.ComputeLocation | WaterQueryFlags.ComputeDepth;
  }
  return ok(adjusted);
}

function bodyMatchesExclusionEntry(
  entry: number | string,
  guidLower: string | undefined,
  entityId: number | undefined,
): boolean {
  if (typeof entry === 'number') {
    return entityId !== undefined && entry === entityId;
  }
  return guidLower !== undefined && entry.toLowerCase() === guidLower;
}

function exclusionRuleAppliesToBody(
  rule: WaterExclusionRuleInput,
  bodyIdentity?: {
    readonly guid?: string | undefined;
    readonly instanceEntity?: number | undefined;
  },
): boolean {
  if (rule.mode === undefined) {
    return true;
  }
  const listed = rule.waterBodies ?? [];
  const guidLower = bodyIdentity?.guid?.toLowerCase();
  const entityId = bodyIdentity?.instanceEntity;
  const bodyIsInList = listed.some((entry) =>
    bodyMatchesExclusionEntry(entry, guidLower, entityId),
  );
  const isAddListMode = rule.mode === 'addListedBodiesToExclusion' || rule.mode === 0;
  return isAddListMode ? bodyIsInList : !bodyIsInList;
}

function pointInsideExclusionVolumeObb(
  worldLocationM: Vec3,
  volume: WaterExclusionVolumeSnapshot,
): boolean {
  const localPos =
    volume.worldMatrixM.length === 16
      ? inverseTransformPoint(volume.worldMatrixM, worldLocationM)
      : worldLocationM;
  if (localPos === undefined) {
    return false;
  }
  return (
    Math.abs(localPos[0] - volume.centerM[0]) <= Math.max(0.0, volume.halfExtentsM[0]) &&
    Math.abs(localPos[1] - volume.centerM[1]) <= Math.max(0.0, volume.halfExtentsM[1]) &&
    Math.abs(localPos[2] - volume.centerM[2]) <= Math.max(0.0, volume.halfExtentsM[2])
  );
}

/**
 * Implementation of `WaterBody::IsWorldLocationInExclusionVolume`
 * (`WaterBodyComponent.cpp:613-624`, `WaterBodyExclusionVolume.cpp:67-71`).
 */
export function isWorldLocationInWaterExclusionVolume(
  worldLocationM: Vec3,
  exclusionVolumes: readonly WaterExclusionRuleInput[] | undefined,
  bodyIdentity?: {
    readonly guid?: string | undefined;
    readonly instanceEntity?: number | undefined;
  },
): boolean {
  if (exclusionVolumes === undefined || exclusionVolumes.length === 0) {
    return false;
  }
  for (const volume of exclusionVolumes) {
    if (
      exclusionRuleAppliesToBody(volume, bodyIdentity) &&
      pointInsideExclusionVolumeObb(worldLocationM, volume)
    ) {
      return true;
    }
  }
  return false;
}

function hasValidBakedSimulationData(grid: WaterBakedQueryGrid): boolean {
  const validDims =
    Number.isSafeInteger(grid.width) &&
    Number.isSafeInteger(grid.height) &&
    grid.width > 0 &&
    grid.height > 0 &&
    grid.samples.length === grid.width * grid.height * 4;
  if (!validDims) {
    return false;
  }
  const sizeX = grid.width * grid.spacingXZ[0];
  const sizeZ = grid.height * grid.spacingXZ[1];
  const coordSum = grid.originXZ[0] + grid.originXZ[1] + grid.originY + sizeX + sizeZ;
  return Number.isFinite(coordSum) && sizeX > UE_SMALL_NUMBER && sizeZ > UE_SMALL_NUMBER;
}

function isBakedSimulationEnabled(
  baked: WaterQueryInput['baked'],
): baked is NonNullable<WaterQueryInput['baked']> {
  return Boolean(
    baked?.enabled &&
      baked.componentValid &&
      baked.dataValid &&
      hasValidBakedSimulationData(baked.grid),
  );
}

/**
 * 1:1 `ShallowWaterSimulationData::WorldToFloatIndex` (`BakedShallowWaterSimulationComponent.h:81-96`).
 * `grid.originXZ` and `grid.originY` represent the world-space center `Position` of the baked domain.
 */
function bakedWorldToFloatIndex(grid: WaterBakedQueryGrid, worldPositionM: Vec3): Vec2 {
  const sizeX = grid.width * grid.spacingXZ[0];
  const sizeZ = grid.height * grid.spacingXZ[1];
  if (sizeX < 1e-5 || sizeZ < 1e-5) {
    return freezeVec2(0.0, 0.0);
  }
  const unitX = (worldPositionM[0] - grid.originXZ[0]) / sizeX + 0.5;
  const unitZ = (worldPositionM[2] - grid.originXZ[1]) / sizeZ + 0.5;
  return freezeVec2(unitX * grid.width - 0.5, unitZ * grid.height - 0.5);
}

function isFloatIndexInsideBakedDomain(grid: WaterBakedQueryGrid, floatIndex: Vec2): boolean {
  return (
    floatIndex[0] >= -0.5 &&
    floatIndex[0] <= grid.width - 0.5 &&
    floatIndex[1] >= -0.5 &&
    floatIndex[1] <= grid.height - 0.5
  );
}

function readBakedGridCellClamped(
  grid: WaterBakedQueryGrid,
  cellX: number,
  cellZ: number,
): readonly [hRelM: number, depthM: number, velX: number, velZ: number] {
  const clampedX = clampScalar(Math.trunc(cellX), 0, grid.width - 1);
  const clampedZ = clampScalar(Math.trunc(cellZ), 0, grid.height - 1);
  const base = (clampedX + clampedZ * grid.width) * 4;
  return [
    Number(grid.samples[base + 0] ?? 0.0),
    Number(grid.samples[base + 1] ?? 0.0),
    Number(grid.samples[base + 2] ?? 0.0),
    Number(grid.samples[base + 3] ?? 0.0),
  ];
}

function sampleBakedClampedFloatIndex(
  grid: WaterBakedQueryGrid,
  floatIndexX: number,
  floatIndexZ: number,
): BakedShallowWaterSample {
  const maxX = Math.max(0, grid.width - 1);
  const maxZ = Math.max(0, grid.height - 1);
  const clampedX = clampScalar(floatIndexX, 0.0, maxX);
  const clampedZ = clampScalar(floatIndexZ, 0.0, maxZ);
  const baseX = Math.min(Math.floor(clampedX), maxX);
  const baseZ = Math.min(Math.floor(clampedZ), maxZ);
  const lerpX = clampedX - baseX;
  const lerpZ = clampedZ - baseZ;

  const sample00 = readBakedGridCellClamped(grid, baseX, baseZ);
  const sample10 = readBakedGridCellClamped(grid, baseX + 1, baseZ);
  const sample01 = readBakedGridCellClamped(grid, baseX, baseZ + 1);
  const sample11 = readBakedGridCellClamped(grid, baseX + 1, baseZ + 1);

  const bilerp = (channel: 0 | 1 | 2 | 3): number => {
    const row0 = sample00[channel] * (1.0 - lerpX) + sample10[channel] * lerpX;
    const row1 = sample01[channel] * (1.0 - lerpX) + sample11[channel] * lerpX;
    return row0 * (1.0 - lerpZ) + row1 * lerpZ;
  };

  return Object.freeze({
    inDomain: true,
    heightM: bilerp(0) + grid.originY,
    depthM: Math.max(0.0, bilerp(1)),
    velocityMPerSec: freezeVec3(bilerp(2), 0.0, bilerp(3)),
  });
}

/**
 * 1:1 `ShallowWaterSimulationData::SampleShallowWaterSimulationAtPosition`
 * (`BakedShallowWaterSimulationComponent.h:67-71`, `.cpp:13-40`) with cell-edge clamping inside
 * the centered domain `[-0.5, NumCells - 0.5]`.
 */
export function sampleBakedShallowWaterAtPosition(
  grid: WaterBakedQueryGrid,
  worldPositionM: Vec3,
): BakedShallowWaterSample {
  if (!hasValidBakedSimulationData(grid)) {
    return DRY_BAKED_SAMPLE;
  }
  const floatIndex = bakedWorldToFloatIndex(grid, worldPositionM);
  if (!isFloatIndexInsideBakedDomain(grid, floatIndex)) {
    return DRY_BAKED_SAMPLE;
  }
  return sampleBakedClampedFloatIndex(grid, floatIndex[0], floatIndex[1]);
}

/**
 * 1:1 `ShallowWaterSimulationData::ComputeShallowWaterSimulationNormalAtPosition`
 * (`BakedShallowWaterSimulationComponent.cpp:60-98`), adapted to ForgeaX RH Y-up (`e_Z x e_X`)
 * with clamped boundary finite differences so edge cells never cliff-drop to `Y = 0`.
 */
export function computeBakedShallowWaterNormalAtPosition(
  grid: WaterBakedQueryGrid,
  worldPositionM: Vec3,
): Vec3 {
  if (!hasValidBakedSimulationData(grid)) {
    return WATER_SPLINE_DEFAULT_UP;
  }
  const floatIndex = bakedWorldToFloatIndex(grid, worldPositionM);
  if (!isFloatIndexInsideBakedDomain(grid, floatIndex)) {
    return WATER_SPLINE_DEFAULT_UP;
  }

  const maxIdxX = Math.max(0, grid.width - 1);
  const maxIdxZ = Math.max(0, grid.height - 1);
  const idxX0 = clampScalar(floatIndex[0], 0.0, Math.max(0.0, maxIdxX - 1));
  const idxX1 = clampScalar(idxX0 + 1.0, 0.0, maxIdxX);
  const idxZ0 = clampScalar(floatIndex[1], 0.0, Math.max(0.0, maxIdxZ - 1));
  const idxZ1 = clampScalar(idxZ0 + 1.0, 0.0, maxIdxZ);

  const stepXM = (idxX1 - idxX0) * grid.spacingXZ[0];
  const stepZM = (idxZ1 - idxZ0) * grid.spacingXZ[1];
  if (stepXM <= UE_SMALL_NUMBER || stepZM <= UE_SMALL_NUMBER) {
    return WATER_SPLINE_DEFAULT_UP;
  }

  const heightCenter = sampleBakedClampedFloatIndex(grid, idxX0, idxZ0).heightM;
  const heightRight = sampleBakedClampedFloatIndex(grid, idxX1, idxZ0).heightM;
  const heightDown = sampleBakedClampedFloatIndex(grid, idxX0, idxZ1).heightM;
  const diffHx = heightRight - heightCenter;
  const diffHz = heightDown - heightCenter;

  const normalX = -diffHx * stepZM;
  const normalY = stepXM * stepZM;
  const normalZ = -stepXM * diffHz;
  const normLen = Math.hypot(normalX, normalY, normalZ);
  return normLen > UE_SMALL_NUMBER
    ? freezeVec3(normalX / normLen, normalY / normLen, normalZ / normLen)
    : WATER_SPLINE_DEFAULT_UP;
}

function deriveClosedSplineRingLocalXZ(
  splineSource: WaterBodyAsset['spline'],
  compiledSpline: CompiledWaterSpline | undefined,
  cache: WeakMap<WaterBodyAsset['spline'], readonly Vec2[]>,
  maxErrorM: number,
): readonly Vec2[] {
  const cached = cache.get(splineSource);
  if (cached !== undefined) {
    return cached;
  }
  if (compiledSpline === undefined || compiledSpline.getNumberOfSplinePoints() < 3) {
    const empty: readonly Vec2[] = Object.freeze([]);
    cache.set(splineSource, empty);
    return empty;
  }
  const poly3D = compiledSpline.convertSplineToPolyLine(maxErrorM * maxErrorM);
  const count = poly3D.length > 1 ? poly3D.length - 1 : poly3D.length;
  const ring: Vec2[] = [];
  for (let idx = 0; idx < count; idx++) {
    const pt = requireWaterValue(poly3D[idx]);
    const prev = ring[ring.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[2] - prev[1]) > 1e-7) {
      ring.push(freezeVec2(pt[0], pt[2]));
    }
  }
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (
    ring.length >= 2 &&
    first &&
    last &&
    Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-7
  ) {
    ring.pop();
  }
  const frozen = Object.freeze(ring);
  cache.set(splineSource, frozen);
  return frozen;
}

function resolveOceanIslandHolesLocalXZ(
  asset: WaterBodyAsset,
  compiledSpline: CompiledWaterSpline | undefined,
): readonly (readonly Vec2[])[] {
  const snapshotHoles = asset.geometrySnapshot?.queryFootprint.holes;
  if (snapshotHoles !== undefined && snapshotHoles.length > 0) {
    return snapshotHoles;
  }
  const maxErrorM =
    asset.geometryCook?.splineToleranceM ?? WATER_PLANAR_SPLINE_POLYLINE_MAX_ERROR_M;
  const islandRing = deriveClosedSplineRingLocalXZ(
    asset.spline,
    compiledSpline,
    DERIVED_ISLAND_RING_CACHE,
    maxErrorM,
  );
  const out: (readonly Vec2[])[] = [];
  if (islandRing.length >= 3) {
    out.push(islandRing);
  }
  for (const hole of asset.holes ?? []) {
    if (hole.length >= 3) {
      out.push(hole);
    }
  }
  return out;
}

function resolveLakePolygonLocalXZ(
  asset: WaterBodyAsset,
  compiledSpline: CompiledWaterSpline | undefined,
): Readonly<{ outer: readonly Vec2[]; holes: readonly (readonly Vec2[])[] }> {
  const snapshotFootprint = asset.geometrySnapshot?.queryFootprint;
  if (snapshotFootprint !== undefined && snapshotFootprint.outer.length >= 3) {
    const holes =
      snapshotFootprint.holes.length > 0 ? snapshotFootprint.holes : (asset.holes ?? []);
    return { outer: snapshotFootprint.outer, holes };
  }
  const maxErrorM =
    asset.geometryCook?.splineToleranceM ?? WATER_PLANAR_SPLINE_POLYLINE_MAX_ERROR_M;
  const derivedOuter = deriveClosedSplineRingLocalXZ(
    asset.spline,
    compiledSpline,
    DERIVED_LAKE_RING_CACHE,
    maxErrorM,
  );
  const outer = derivedOuter.length >= 3 ? derivedOuter : asset.queryFootprint;
  return { outer, holes: asset.holes ?? [] };
}

interface CustomMeshColumnHit {
  readonly hitSurfaceYM: number;
  readonly minHitYM: number;
  readonly topNormalYUp: Vec3;
}

function resolveCustomMeshView(
  snapshot: WaterQueryBodySnapshot,
): WaterDependencyMeshView | undefined {
  if (snapshot.customSurfaceMesh !== undefined) {
    return waterDependencyMeshView(snapshot.customSurfaceMesh);
  }
  const targetGuid = (
    snapshot.asset.customMeshOverrideGuid ??
    snapshot.asset.visibleMeshGuid ??
    snapshot.asset.collision.meshGuid
  )?.toLowerCase();
  if (!targetGuid || snapshot.dependencies === undefined) {
    return undefined;
  }
  for (const dep of snapshot.dependencies) {
    if (dep.status === 'valid' && dep.guid.toLowerCase() === targetGuid) {
      const view = waterDependencyMeshView(dep.payload);
      if (view !== undefined) {
        return view;
      }
    }
  }
  return undefined;
}

function intersectVerticalRayWithTriangleWorld(
  queryX: number,
  queryZ: number,
  vert0: Vec3,
  vert1: Vec3,
  vert2: Vec3,
): Readonly<{ hitYM: number; normalYUp: Vec3 }> | undefined {
  const outOfBounds =
    queryX < Math.min(vert0[0], vert1[0], vert2[0]) - UE_SMALL_NUMBER ||
    queryX > Math.max(vert0[0], vert1[0], vert2[0]) + UE_SMALL_NUMBER ||
    queryZ < Math.min(vert0[2], vert1[2], vert2[2]) - UE_SMALL_NUMBER ||
    queryZ > Math.max(vert0[2], vert1[2], vert2[2]) + UE_SMALL_NUMBER;
  if (outOfBounds) {
    return undefined;
  }

  const edge1X = vert1[0] - vert0[0];
  const edge1Y = vert1[1] - vert0[1];
  const edge1Z = vert1[2] - vert0[2];
  const edge2X = vert2[0] - vert0[0];
  const edge2Y = vert2[1] - vert0[1];
  const edge2Z = vert2[2] - vert0[2];

  const det = edge1X * edge2Z - edge1Z * edge2X;
  if (Math.abs(det) <= 1e-10) {
    return undefined;
  }
  const invDet = 1.0 / det;
  const relX = queryX - vert0[0];
  const relZ = queryZ - vert0[2];
  const baryU = (relX * edge2Z - relZ * edge2X) * invDet;
  const baryV = (edge1X * relZ - edge1Z * relX) * invDet;
  const baryTol = -1e-6;
  if (baryU < baryTol || baryV < baryTol || baryU + baryV > 1.0 - baryTol) {
    return undefined;
  }

  const hitYM = vert0[1] + baryU * edge1Y + baryV * edge2Y;
  const sign = det > 0.0 ? -1.0 : 1.0;
  const normalX = (edge1Y * edge2Z - edge1Z * edge2Y) * sign;
  const normalY = Math.abs(det);
  const normalZ = (edge1X * edge2Y - edge1Y * edge2X) * sign;
  const normLen = Math.hypot(normalX, normalY, normalZ);
  const normalYUp =
    normLen > UE_SMALL_NUMBER
      ? freezeVec3(normalX / normLen, normalY / normLen, normalZ / normLen)
      : WATER_SPLINE_DEFAULT_UP;
  return { hitYM, normalYUp };
}

interface HitColumnAccumulator {
  topHitYM: number;
  minHitYM: number;
  topNormalYUp: Vec3;
}

function recordColumnTriangleHit(
  acc: HitColumnAccumulator,
  queryX: number,
  queryZ: number,
  vert0: Vec3,
  vert1: Vec3,
  vert2: Vec3,
): void {
  const hit = intersectVerticalRayWithTriangleWorld(queryX, queryZ, vert0, vert1, vert2);
  if (hit === undefined) {
    return;
  }
  if (hit.hitYM > acc.topHitYM) {
    acc.topHitYM = hit.hitYM;
    acc.topNormalYUp = hit.normalYUp;
  }
  if (hit.hitYM < acc.minHitYM) {
    acc.minHitYM = hit.hitYM;
  }
}

function accumulateDependencyMeshColumnHits(
  acc: HitColumnAccumulator,
  meshView: WaterDependencyMeshView,
  worldMatrixM: readonly number[],
  queryX: number,
  queryZ: number,
): void {
  const pos = meshView.position;
  const readWorldVertex = (vertIdx: number): Vec3 => {
    const base = pos.offset + vertIdx * pos.stride;
    const worldPt = transformPoint(worldMatrixM, [
      Number(pos.data[base + 0] ?? 0.0),
      Number(pos.data[base + 1] ?? 0.0),
      Number(pos.data[base + 2] ?? 0.0),
    ]);
    return freezeVec3(worldPt[0], worldPt[1], worldPt[2]);
  };

  for (const sub of meshView.submeshes) {
    if (sub.topology !== 'triangle-list') {
      continue;
    }
    const end = sub.indexOffset + sub.indexCount;
    for (let idx = sub.indexOffset; idx + 2 < end; idx += 3) {
      recordColumnTriangleHit(
        acc,
        queryX,
        queryZ,
        readWorldVertex(requireWaterValue(meshView.indices[idx + 0])),
        readWorldVertex(requireWaterValue(meshView.indices[idx + 1])),
        readWorldVertex(requireWaterValue(meshView.indices[idx + 2])),
      );
    }
  }
}

function accumulateRawCollisionMeshColumnHits(
  acc: HitColumnAccumulator,
  vertices: readonly number[],
  indices: readonly number[],
  worldMatrixM: readonly number[],
  queryX: number,
  queryZ: number,
): void {
  const readWorldVertex = (vertIdx: number): Vec3 => {
    const base = vertIdx * 3;
    const worldPt = transformPoint(worldMatrixM, [
      Number(vertices[base + 0] ?? 0.0),
      Number(vertices[base + 1] ?? 0.0),
      Number(vertices[base + 2] ?? 0.0),
    ]);
    return freezeVec3(worldPt[0], worldPt[1], worldPt[2]);
  };

  for (let idx = 0; idx + 2 < indices.length; idx += 3) {
    recordColumnTriangleHit(
      acc,
      queryX,
      queryZ,
      readWorldVertex(requireWaterValue(indices[idx + 0])),
      readWorldVertex(requireWaterValue(indices[idx + 1])),
      readWorldVertex(requireWaterValue(indices[idx + 2])),
    );
  }
}

function queryCustomMeshSurfaceAtWorldXZ(
  snapshot: WaterQueryBodySnapshot,
  worldPositionM: Vec3,
): CustomMeshColumnHit | undefined {
  const worldMatrixM = normalizeWorldMatrix(snapshot.worldMatrixM);
  const acc: HitColumnAccumulator = {
    topHitYM: Number.NEGATIVE_INFINITY,
    minHitYM: Number.POSITIVE_INFINITY,
    topNormalYUp: WATER_SPLINE_DEFAULT_UP,
  };

  const meshView = resolveCustomMeshView(snapshot);
  if (meshView !== undefined) {
    accumulateDependencyMeshColumnHits(
      acc,
      meshView,
      worldMatrixM,
      worldPositionM[0],
      worldPositionM[2],
    );
  } else {
    const rawCustom = snapshot.asset.geometrySnapshot?.collisionDescriptor?.customMesh;
    if (rawCustom !== undefined && rawCustom.indices.length >= 3) {
      accumulateRawCollisionMeshColumnHits(
        acc,
        rawCustom.vertices,
        rawCustom.indices,
        worldMatrixM,
        worldPositionM[0],
        worldPositionM[2],
      );
    }
  }

  if (!Number.isFinite(acc.topHitYM)) {
    return undefined;
  }
  return {
    hitSurfaceYM: acc.topHitYM,
    minHitYM: acc.minHitYM,
    topNormalYUp: acc.topNormalYUp,
  };
}

interface FootprintClassification {
  readonly insideWaterBodyFootprint: boolean;
  readonly insideOceanIsland: boolean;
  readonly withinRiverWidth: boolean;
  readonly signedFootprintDistanceM?: number;
  readonly lateralOffsetM?: number;
}

const OUTSIDE_FOOTPRINT: FootprintClassification = Object.freeze({
  insideWaterBodyFootprint: false,
  insideOceanIsland: false,
  withinRiverWidth: false,
});

function classifyOceanFootprintLocalXZ(
  asset: WaterBodyAsset,
  compiledSpline: CompiledWaterSpline | undefined,
  localXZ: Vec2,
): FootprintClassification {
  const islandHoles = resolveOceanIslandHolesLocalXZ(asset, compiledSpline);
  let insideOceanIsland = false;
  let nearestIslandDistM = Number.POSITIVE_INFINITY;

  for (const hole of islandHoles) {
    if (hole.length < 3) {
      continue;
    }
    const holeClosest = closestPointOnPolygonXZ(hole, localXZ);
    if (holeClosest.distanceM < nearestIslandDistM) {
      nearestIslandDistM = holeClosest.distanceM;
    }
    if (holeClosest.inside && holeClosest.distanceM > UE_SMALL_NUMBER) {
      insideOceanIsland = true;
    }
  }

  if (!Number.isFinite(nearestIslandDistM)) {
    return {
      insideWaterBodyFootprint: true,
      insideOceanIsland: false,
      withinRiverWidth: false,
    };
  }
  return {
    insideWaterBodyFootprint: !insideOceanIsland,
    insideOceanIsland,
    withinRiverWidth: false,
    signedFootprintDistanceM: insideOceanIsland ? nearestIslandDistM : -nearestIslandDistM,
  };
}

function classifyCustomFootprintLocalXZ(
  asset: WaterBodyAsset,
  localXZ: Vec2,
  customMeshHit: CustomMeshColumnHit | undefined,
): FootprintClassification {
  if (customMeshHit !== undefined) {
    return {
      insideWaterBodyFootprint: true,
      insideOceanIsland: false,
      withinRiverWidth: false,
    };
  }
  const footprint = asset.geometrySnapshot?.queryFootprint;
  if (footprint !== undefined && footprint.outer.length >= 3) {
    return {
      insideWaterBodyFootprint: polygonContainsPoint(footprint.outer, localXZ, footprint.holes),
      insideOceanIsland: false,
      withinRiverWidth: false,
    };
  }
  const fallbackInside =
    asset.queryFootprint.length >= 3 && ringContainsPoint(asset.queryFootprint, localXZ);
  return {
    insideWaterBodyFootprint: fallbackInside,
    insideOceanIsland: false,
    withinRiverWidth: false,
  };
}

function classifyBodyFootprintAtPoint(
  snapshot: WaterQueryBodySnapshot,
  compiledSpline: CompiledWaterSpline | undefined,
  worldPositionM: Vec3,
  riverProjection: WaterSplineCrossSectionProjection | undefined,
  customMeshHit: CustomMeshColumnHit | undefined,
): FootprintClassification {
  const { asset } = snapshot;
  const worldMatrixM = normalizeWorldMatrix(snapshot.worldMatrixM);

  if (asset.type === 'river') {
    const proj =
      riverProjection ??
      (compiledSpline !== undefined
        ? projectWorldPointToWaterSpline(compiledSpline, worldPositionM, worldMatrixM)
        : undefined);
    const withinRiverWidth = proj?.withinRiverWidth ?? false;
    return {
      insideWaterBodyFootprint: withinRiverWidth,
      insideOceanIsland: false,
      withinRiverWidth,
      ...(proj !== undefined ? { lateralOffsetM: proj.lateralOffsetM } : {}),
    };
  }

  const localPos = inverseTransformPoint(worldMatrixM, worldPositionM);
  if (localPos === undefined) {
    return OUTSIDE_FOOTPRINT;
  }
  const localXZ: Vec2 = [localPos[0], localPos[2]];

  if (asset.type === 'ocean') {
    return classifyOceanFootprintLocalXZ(asset, compiledSpline, localXZ);
  }
  if (asset.type === 'lake') {
    const lakePoly = resolveLakePolygonLocalXZ(asset, compiledSpline);
    if (lakePoly.outer.length < 3) {
      return OUTSIDE_FOOTPRINT;
    }
    const closest = closestPointOnPolygonXZ(lakePoly.outer, localXZ, lakePoly.holes);
    return {
      insideWaterBodyFootprint: closest.inside,
      insideOceanIsland: false,
      withinRiverWidth: false,
      signedFootprintDistanceM: closest.signedDistanceM,
    };
  }
  return classifyCustomFootprintLocalXZ(asset, localXZ, customMeshHit);
}

interface PlaneDepthResolution {
  readonly waterPlaneDepthM: number;
  readonly waveAttenuationFactor: number;
  readonly source: WaterQuerySource;
  readonly terrainSample?: WaterTerrainQuerySample | undefined;
}

function evaluateSplineOrFixedDepthM(
  asset: WaterBodyAsset,
  compiledSpline: CompiledWaterSpline | undefined,
  worldMatrixM: readonly number[],
  getLazySplineKey: () => number | undefined,
): number {
  const key = getLazySplineKey();
  if (compiledSpline !== undefined && key !== undefined) {
    const splineDepthM = Math.max(
      0.0,
      evaluateWaterSplineWorldAtKey(compiledSpline, key, worldMatrixM).depthM,
    );
    //  WaterBody::GetConstantDepth() (WaterBodyComponent.cpp:568-569):
    // Non-river bodies with zero spline depth fall through to FixedWaterDepth (5.12 m).
    if (splineDepthM > 0.0 || asset.type === 'river') {
      return splineDepthM;
    }
  }
  return Math.max(0.0, asset.fixedWaterDepthM ?? WATER_BODY_DEFAULT_FIXED_WATER_DEPTH_M);
}

function resolveOceanFallbackDepth(
  query: WaterQueryInput,
  waveAttenuationFactor: number,
  insideOceanIsland: boolean,
  terrainSample: WaterTerrainQuerySample | undefined,
): PlaneDepthResolution {
  if (insideOceanIsland) {
    return {
      waterPlaneDepthM: 0.0,
      waveAttenuationFactor: 0.0,
      source: 'plane',
      ...(terrainSample !== undefined ? { terrainSample } : {}),
    };
  }
  const rawFallbackM = query.oceanFallbackDepthM ?? WATER_OCEAN_FALLBACK_DEPTH_M;
  const fallbackDepthM = Number.isFinite(rawFallbackM) && rawFallbackM > 0.0 ? rawFallbackM : 0.0;
  return {
    waterPlaneDepthM: fallbackDepthM,
    waveAttenuationFactor,
    source: 'plane',
    ...(terrainSample !== undefined ? { terrainSample } : {}),
  };
}

function resolveFlatBodyPlaneDepth(
  snapshot: WaterQueryBodySnapshot,
  query: WaterQueryInput,
  waterPlaneYM: number,
  compiledSpline: CompiledWaterSpline | undefined,
  worldMatrixM: readonly number[],
  getLazySplineKey: () => number | undefined,
  insideOceanIsland: boolean,
): PlaneDepthResolution {
  const { asset } = snapshot;
  const terrainSample =
    snapshot.terrainSample ?? snapshot.terrainResolver?.([query.positionM[0], query.positionM[2]]);
  let waveAttenuationFactor = insideOceanIsland ? 0.0 : 1.0;

  if (terrainSample !== undefined && Number.isFinite(terrainSample.heightM)) {
    const terrainDepthM = waterPlaneYM - terrainSample.heightM;
    if (terrainDepthM < 0.0 && asset.type === 'ocean') {
      waveAttenuationFactor = 0.0;
    }
    if (terrainDepthM >= 0.0) {
      return {
        waterPlaneDepthM: insideOceanIsland ? 0.0 : terrainDepthM,
        waveAttenuationFactor,
        source: 'terrain',
        terrainSample,
      };
    }
  }

  if (asset.type === 'ocean') {
    return resolveOceanFallbackDepth(
      query,
      waveAttenuationFactor,
      insideOceanIsland,
      terrainSample,
    );
  }

  return {
    waterPlaneDepthM: evaluateSplineOrFixedDepthM(
      asset,
      compiledSpline,
      worldMatrixM,
      getLazySplineKey,
    ),
    waveAttenuationFactor,
    source: compiledSpline !== undefined ? 'spline' : 'plane',
    ...(terrainSample !== undefined ? { terrainSample } : {}),
  };
}

function resolveWaterPlaneDepth(
  snapshot: WaterQueryBodySnapshot,
  query: WaterQueryInput,
  waterPlaneYM: number,
  activeBaked: boolean,
  bakedSample: BakedShallowWaterSample,
  compiledSpline: CompiledWaterSpline | undefined,
  worldMatrixM: readonly number[],
  getLazySplineKey: () => number | undefined,
  customMeshHit: CustomMeshColumnHit | undefined,
  insideOceanIsland: boolean,
): PlaneDepthResolution {
  const { asset } = snapshot;
  if (activeBaked) {
    return {
      waterPlaneDepthM: Math.max(0.0, bakedSample.depthM),
      waveAttenuationFactor: 1.0,
      source: 'baked',
    };
  }
  if (asset.type === 'ocean' || asset.type === 'lake') {
    return resolveFlatBodyPlaneDepth(
      snapshot,
      query,
      waterPlaneYM,
      compiledSpline,
      worldMatrixM,
      getLazySplineKey,
      insideOceanIsland,
    );
  }
  if (
    asset.type === 'custom' &&
    customMeshHit !== undefined &&
    customMeshHit.hitSurfaceYM - customMeshHit.minHitYM > UE_SMALL_NUMBER
  ) {
    return {
      waterPlaneDepthM: Math.max(0.0, customMeshHit.hitSurfaceYM - customMeshHit.minHitYM),
      waveAttenuationFactor: 1.0,
      source: 'plane',
    };
  }
  return {
    waterPlaneDepthM: evaluateSplineOrFixedDepthM(
      asset,
      compiledSpline,
      worldMatrixM,
      getLazySplineKey,
    ),
    waveAttenuationFactor: 1.0,
    source: compiledSpline !== undefined ? 'spline' : 'plane',
  };
}

function validateWaterQueryPreconditions(
  snapshot: WaterQueryBodySnapshot,
  query: WaterQueryInput,
): WaterError | undefined {
  if (snapshot.registered === false) {
    return {
      code: 'body-unregistered',
      expected: 'registered WaterBodyComponent',
      hint: `Register WaterBody "${snapshot.guid}" before querying water info`,
    };
  }
  if (snapshot.splineMetadataValid === false) {
    return {
      code: 'null-spline-metadata',
      expected: 'non-null water spline metadata',
      hint: `Initialize spline metadata on WaterBody "${snapshot.guid}"`,
    };
  }
  if (
    query.expectedBodyGeneration !== undefined &&
    query.expectedBodyGeneration !== snapshot.sceneGeneration
  ) {
    return {
      code: 'stale-generation',
      expected: `WaterBody generation ${snapshot.sceneGeneration}`,
      hint: 'Refresh WaterBodySnapshot before querying after a scene rebuild',
      detail: { expected: query.expectedBodyGeneration, actual: snapshot.sceneGeneration },
    };
  }
  const finiteCoords =
    Number.isFinite(query.positionM[0] + query.positionM[1] + query.positionM[2]) &&
    Number.isFinite(query.timeSeconds);
  if (!finiteCoords) {
    return {
      code: 'invalid-source',
      expected: 'finite 3D world query positionM and timeSeconds',
      hint: 'Pass finite SI meter coordinates and wave reference time in seconds',
    };
  }
  return undefined;
}

interface QueryExecutionContext {
  readonly snapshot: WaterQueryBodySnapshot;
  readonly query: WaterQueryInput;
  readonly options: WaterBodyQueryExecutionOptions;
  readonly asset: WaterBodyAsset;
  readonly worldMatrixM: readonly number[];
  readonly isFlatSurface: boolean;
  readonly isInExclusionVolume: boolean;
  readonly compiledSpline: CompiledWaterSpline | undefined;
  readonly riverProjection: WaterSplineCrossSectionProjection | undefined;
  readonly customMeshHit: CustomMeshColumnHit | undefined;
  readonly activeBaked: boolean;
  readonly bakedGrid: WaterBakedQueryGrid | undefined;
  readonly bakedSample: BakedShallowWaterSample;
  readonly getLazySplineKey: () => number | undefined;
}

function computePlaneLocationAndSource(
  ctx: QueryExecutionContext,
): Readonly<{ planeLocationM: Vec3; source: WaterQuerySource }> {
  if (ctx.isInExclusionVolume) {
    return {
      planeLocationM: freezeVec3(
        ctx.query.positionM[0],
        ctx.query.positionM[1],
        ctx.query.positionM[2],
      ),
      source: 'exclusion',
    };
  }
  if (ctx.isFlatSurface) {
    const oceanOffsetM =
      ctx.asset.type === 'ocean' ? clampOceanHeightOffsetM(ctx.asset.heightOffsetM) : 0.0;
    const planeYM = transformPoint(ctx.worldMatrixM, [
      0.0,
      ctx.asset.baseHeightM + oceanOffsetM,
      0.0,
    ])[1];
    return {
      planeLocationM: freezeVec3(ctx.query.positionM[0], planeYM, ctx.query.positionM[2]),
      source: 'plane',
    };
  }
  if (ctx.activeBaked) {
    return {
      planeLocationM: freezeVec3(
        ctx.query.positionM[0],
        ctx.bakedSample.heightM,
        ctx.query.positionM[2],
      ),
      source: 'baked',
    };
  }
  if (ctx.asset.type === 'custom' && ctx.customMeshHit !== undefined) {
    return {
      planeLocationM: freezeVec3(
        ctx.query.positionM[0],
        ctx.customMeshHit.hitSurfaceYM,
        ctx.query.positionM[2],
      ),
      source: 'plane',
    };
  }
  if (ctx.compiledSpline !== undefined) {
    const key = requireWaterValue(ctx.getLazySplineKey());
    const splineEval =
      ctx.riverProjection ??
      evaluateWaterSplineWorldAtKey(ctx.compiledSpline, key, ctx.worldMatrixM);
    const baseOffsetYM =
      ctx.asset.type === 'custom' && ctx.asset.baseHeightM !== 0.0
        ? transformPoint(ctx.worldMatrixM, [0.0, ctx.asset.baseHeightM, 0.0])[1] -
          transformPoint(ctx.worldMatrixM, ZERO_VEC3)[1]
        : 0.0;
    return {
      planeLocationM: freezeVec3(
        ctx.query.positionM[0],
        splineEval.positionM[1] + baseOffsetYM,
        ctx.query.positionM[2],
      ),
      source: 'spline',
    };
  }
  const fallbackYM = transformPoint(ctx.worldMatrixM, [0.0, ctx.asset.baseHeightM, 0.0])[1];
  return {
    planeLocationM: freezeVec3(ctx.query.positionM[0], fallbackYM, ctx.query.positionM[2]),
    source: 'plane',
  };
}

function computePlaneNormalYUp(ctx: QueryExecutionContext): Vec3 {
  if (ctx.isFlatSurface) {
    return WATER_SPLINE_DEFAULT_UP;
  }
  if (ctx.activeBaked && ctx.bakedGrid !== undefined) {
    return computeBakedShallowWaterNormalAtPosition(ctx.bakedGrid, ctx.query.positionM);
  }
  if (ctx.asset.type === 'custom' && ctx.customMeshHit !== undefined) {
    return ctx.customMeshHit.topNormalYUp;
  }
  if (ctx.compiledSpline !== undefined) {
    const key = requireWaterValue(ctx.getLazySplineKey());
    const splineEval =
      ctx.riverProjection ??
      evaluateWaterSplineWorldAtKey(ctx.compiledSpline, key, ctx.worldMatrixM);
    return splineEval.up;
  }
  return WATER_SPLINE_DEFAULT_UP;
}

function computeWaterVelocityMPerSec(ctx: QueryExecutionContext): Vec3 {
  if (ctx.isInExclusionVolume) {
    return ZERO_VEC3;
  }
  if (ctx.activeBaked) {
    return ctx.bakedSample.velocityMPerSec;
  }
  if (ctx.compiledSpline !== undefined) {
    const key = requireWaterValue(ctx.getLazySplineKey());
    const splineEval =
      ctx.riverProjection ??
      evaluateWaterSplineWorldAtKey(ctx.compiledSpline, key, ctx.worldMatrixM);
    return splineEval.velocityVectorMPerSec;
  }
  return ZERO_VEC3;
}

function evaluateQueryWaveOverlay(
  ctx: QueryExecutionContext,
  adjustedFlags: WaterQueryFlagsValue,
  cookedWaveSet: CookedGerstnerWaveSet,
  planeLocationM: Vec3,
  planeNormalYUp: Vec3,
  planeDepthM: number,
  waveAttenuationFactor: number,
): WaterWaveQueryInfo {
  if (ctx.isInExclusionVolume) {
    return Object.freeze({
      timeSeconds: ctx.query.timeSeconds,
      heightM: 0.0,
      maxHeightM: 0.0,
      attenuation: 0.0,
      normalYUp: planeNormalYUp,
    });
  }
  const evaluated = evaluateWaterBodyWaveInfoAtPosition({
    bodyType: ctx.asset.type,
    waveSet: cookedWaveSet,
    worldPositionXZ: [planeLocationM[0], planeLocationM[2]],
    waterDepthM: planeDepthM,
    referenceTimeSeconds: ctx.query.timeSeconds,
    targetWaveMaskDepthM: ctx.asset.targetWaveMaskDepthM ?? WATER_WAVE_DEFAULT_TARGET_MASK_DEPTH_M,
    maxWaveHeightOffsetM: ctx.asset.maxWaveHeightOffsetM ?? 0.0,
    simpleWaves: (adjustedFlags & WaterQueryFlags.SimpleWaves) !== 0,
    blendLwcTiles: ctx.options.blendLwcTiles ?? true,
    initialAttenuationFactor: waveAttenuationFactor,
    planeNormalYUp,
  });
  if (evaluated === null) {
    return Object.freeze({
      timeSeconds: ctx.query.timeSeconds,
      heightM: 0.0,
      maxHeightM: 0.0,
      attenuation: 0.0,
      normalYUp: planeNormalYUp,
    });
  }
  return Object.freeze({
    timeSeconds: ctx.query.timeSeconds,
    heightM: evaluated.heightM,
    maxHeightM: evaluated.maxHeightM,
    attenuation: evaluated.attenuationFactor,
    normalYUp: freezeVec3(evaluated.normalYUp[0], evaluated.normalYUp[1], evaluated.normalYUp[2]),
  });
}

function createLazySplineKeyResolver(
  snapshot: WaterQueryBodySnapshot,
  query: WaterQueryInput,
  options: WaterBodyQueryExecutionOptions,
  compiledSpline: CompiledWaterSpline | undefined,
  worldMatrixM: readonly number[],
): { readonly getKey: () => number | undefined; readonly peekKey: () => number | undefined } {
  let cachedKey =
    query.splineKey !== undefined && Number.isFinite(query.splineKey) ? query.splineKey : undefined;

  const getKey = (): number | undefined => {
    if (cachedKey !== undefined || compiledSpline === undefined) {
      return cachedKey;
    }
    cachedKey =
      snapshot.asset.type === 'river' && options.splineSegmentCache !== undefined
        ? getWaterSplineKeyFast(
            query.positionM,
            compiledSpline,
            options.splineSegmentCache,
            snapshot.guid,
            worldMatrixM,
          )
        : findInputKeyClosestToWorldLocation(compiledSpline, query.positionM, worldMatrixM);
    return cachedKey;
  };

  return { getKey, peekKey: () => cachedKey };
}

interface ComputedQueryFields {
  readonly adjustedFlags: WaterQueryFlagsValue;
  readonly valid: ReadonlySet<WaterQueryField>;
  readonly source: WaterQuerySource;
  readonly isInExclusionVolume: boolean;
  readonly planeLocationM: Vec3 | undefined;
  readonly surfaceLocationM: Vec3 | undefined;
  readonly planeNormalYUp: Vec3 | undefined;
  readonly surfaceNormalYUp: Vec3 | undefined;
  readonly planeDepthM: number | undefined;
  readonly surfaceDepthM: number | undefined;
  readonly immersionDepthM: number | undefined;
  readonly velocityMPerSec: Vec3 | undefined;
  readonly splineKey: number | undefined;
  readonly terrainSample: WaterTerrainQuerySample | undefined;
  readonly waveInfo: WaterWaveQueryInfo | undefined;
  readonly footprint: FootprintClassification;
}

function assembleDetailedQueryResult(
  snapshot: WaterQueryBodySnapshot,
  fields: ComputedQueryFields,
): WaterBodyDetailedQueryResult {
  const { footprint } = fields;
  return Object.freeze({
    bodyGuid: snapshot.guid,
    bodyGeneration: snapshot.sceneGeneration,
    adjustedFlags: fields.adjustedFlags,
    valid: fields.valid,
    ...(fields.planeLocationM !== undefined ? { locationM: fields.planeLocationM } : {}),
    ...(fields.surfaceLocationM !== undefined ? { surfaceM: fields.surfaceLocationM } : {}),
    ...(fields.planeNormalYUp !== undefined ? { planeNormalYUp: fields.planeNormalYUp } : {}),
    ...(fields.surfaceNormalYUp !== undefined ? { normalYUp: fields.surfaceNormalYUp } : {}),
    ...(fields.planeDepthM !== undefined ? { planeDepthM: fields.planeDepthM } : {}),
    ...(fields.surfaceDepthM !== undefined
      ? { surfaceDepthM: fields.surfaceDepthM, depthM: fields.surfaceDepthM }
      : {}),
    ...(fields.immersionDepthM !== undefined ? { immersionM: fields.immersionDepthM } : {}),
    ...(fields.velocityMPerSec !== undefined ? { velocityMPerSec: fields.velocityMPerSec } : {}),
    ...(fields.splineKey !== undefined ? { splineKey: fields.splineKey } : {}),
    excluded: fields.isInExclusionVolume,
    isInExclusionVolume: fields.isInExclusionVolume,
    source: fields.isInExclusionVolume ? 'exclusion' : fields.source,
    ...(fields.terrainSample !== undefined ? { terrainSample: fields.terrainSample } : {}),
    ...(fields.waveInfo !== undefined ? { waveInfo: fields.waveInfo } : {}),
    insideWaterBodyFootprint: footprint.insideWaterBodyFootprint,
    insideOceanIsland: footprint.insideOceanIsland,
    withinRiverWidth: footprint.withinRiverWidth,
    ...(footprint.signedFootprintDistanceM !== undefined
      ? { signedFootprintDistanceM: footprint.signedFootprintDistanceM }
      : {}),
    ...(footprint.lateralOffsetM !== undefined ? { lateralOffsetM: footprint.lateralOffsetM } : {}),
  });
}

function buildQueryExecutionContext(
  snapshot: WaterQueryBodySnapshot,
  query: WaterQueryInput,
  options: WaterBodyQueryExecutionOptions,
  adjustedFlags: WaterQueryFlagsValue,
): Readonly<{
  ctx: QueryExecutionContext;
  footprint: FootprintClassification;
  peekSplineKey: () => number | undefined;
}> {
  const { asset } = snapshot;
  const worldMatrixM = normalizeWorldMatrix(snapshot.worldMatrixM);
  const compiledSpline = getCompiledAssetSpline(asset);
  const splineKeyResolver = createLazySplineKeyResolver(
    snapshot,
    query,
    options,
    compiledSpline,
    worldMatrixM,
  );

  const isInExclusionVolume =
    (adjustedFlags & WaterQueryFlags.IgnoreExclusionVolumes) === 0 &&
    isWorldLocationInWaterExclusionVolume(query.positionM, snapshot.exclusionVolumes, {
      guid: snapshot.guid,
      instanceEntity: snapshot.instanceEntity,
    });

  const riverProjection =
    asset.type === 'river' && compiledSpline !== undefined
      ? projectWorldPointToWaterSpline(
          compiledSpline,
          query.positionM,
          worldMatrixM,
          splineKeyResolver.getKey(),
        )
      : undefined;

  const customMeshHit =
    asset.type === 'custom'
      ? queryCustomMeshSurfaceAtWorldXZ(snapshot, query.positionM)
      : undefined;

  const footprint = classifyBodyFootprintAtPoint(
    snapshot,
    compiledSpline,
    query.positionM,
    riverProjection,
    customMeshHit,
  );

  const useBaked = isBakedSimulationEnabled(query.baked);
  const bakedGrid = useBaked ? query.baked.grid : undefined;
  const bakedSample =
    bakedGrid !== undefined
      ? sampleBakedShallowWaterAtPosition(bakedGrid, query.positionM)
      : DRY_BAKED_SAMPLE;

  const ctx: QueryExecutionContext = {
    snapshot,
    query,
    options,
    asset,
    worldMatrixM,
    isFlatSurface: asset.type === 'lake' || asset.type === 'ocean',
    isInExclusionVolume,
    compiledSpline,
    riverProjection,
    customMeshHit,
    activeBaked: useBaked && bakedSample.inDomain,
    bakedGrid,
    bakedSample,
    getLazySplineKey: splineKeyResolver.getKey,
  };

  return { ctx, footprint, peekSplineKey: splineKeyResolver.peekKey };
}

/**
 * Implementation of `WaterBody::TryQueryWaterInfoClosestToWorldLocation` /
 * `QueryWaterInfoClosestToWorldLocation` (`WaterBodyComponent.cpp:626-867`) and
 * `FSolverSafeWaterBodyData::QueryWaterInfoClosestToWorldLocation` (`WaterBodyTypes.cpp:151-354`).
 */
export function queryWaterBodySnapshot(
  snapshot: WaterQueryBodySnapshot,
  query: WaterQueryInput,
  options: WaterBodyQueryExecutionOptions = {},
): Result<WaterBodyDetailedQueryResult, WaterError> {
  const preconditionError = validateWaterQueryPreconditions(snapshot, query);
  if (preconditionError !== undefined) {
    return err(preconditionError);
  }

  const cookedWaveSet = resolveCookedWaveSet(snapshot);
  const hasWaves = isWaterBodyWaveSupported(snapshot.asset.type) && cookedWaveSet !== undefined;
  const adjustedFlagsRes = checkAndAdjustWaterQueryFlags(
    query.flags,
    snapshot.asset.type,
    hasWaves,
  );
  if (!adjustedFlagsRes.ok) {
    return adjustedFlagsRes;
  }
  const adjustedFlags = adjustedFlagsRes.value;
  const { ctx, footprint, peekSplineKey } = buildQueryExecutionContext(
    snapshot,
    query,
    options,
    adjustedFlags,
  );

  const valid = new Set<WaterQueryField>();
  let source: WaterQuerySource = ctx.isFlatSurface
    ? 'plane'
    : ctx.compiledSpline
      ? 'spline'
      : 'plane';
  let planeLocationM: Vec3 | undefined;
  let surfaceLocationM: Vec3 | undefined;
  let planeNormalYUp: Vec3 | undefined;
  let surfaceNormalYUp: Vec3 | undefined;
  let planeDepthM: number | undefined;
  let surfaceDepthM: number | undefined;
  let immersionDepthM: number | undefined;
  let velocityMPerSec: Vec3 | undefined;
  let waveInfo: WaterWaveQueryInfo | undefined;
  let terrainSample: WaterTerrainQuerySample | undefined;

  if ((adjustedFlags & WaterQueryFlags.ComputeLocation) !== 0) {
    const locRes = computePlaneLocationAndSource(ctx);
    planeLocationM = locRes.planeLocationM;
    surfaceLocationM = locRes.planeLocationM;
    source = locRes.source;
    valid.add('location');
  }

  const baseNormalYUp = computePlaneNormalYUp(ctx);
  if ((adjustedFlags & WaterQueryFlags.ComputeNormal) !== 0) {
    planeNormalYUp = baseNormalYUp;
    surfaceNormalYUp = baseNormalYUp;
    valid.add('normal');
  }

  let waveAttenuationFactor = 1.0;
  if ((adjustedFlags & WaterQueryFlags.ComputeDepth) !== 0) {
    const depthRes = resolveWaterPlaneDepth(
      snapshot,
      query,
      requireWaterValue(planeLocationM)[1],
      ctx.activeBaked,
      ctx.bakedSample,
      ctx.compiledSpline,
      ctx.worldMatrixM,
      ctx.getLazySplineKey,
      ctx.customMeshHit,
      footprint.insideOceanIsland,
    );
    planeDepthM = depthRes.waterPlaneDepthM;
    surfaceDepthM = depthRes.waterPlaneDepthM;
    waveAttenuationFactor = depthRes.waveAttenuationFactor;
    source = depthRes.source;
    terrainSample = depthRes.terrainSample;
    valid.add('depth');
  }

  if ((adjustedFlags & WaterQueryFlags.IncludeWaves) !== 0 && cookedWaveSet !== undefined) {
    waveInfo = evaluateQueryWaveOverlay(
      ctx,
      adjustedFlags,
      cookedWaveSet,
      requireWaterValue(planeLocationM),
      baseNormalYUp,
      requireWaterValue(surfaceDepthM),
      waveAttenuationFactor,
    );
    valid.add('waves');
    const locWithWaves = requireWaterValue(surfaceLocationM);
    surfaceLocationM = freezeVec3(
      locWithWaves[0],
      locWithWaves[1] + waveInfo.heightM,
      locWithWaves[2],
    );
    if (surfaceNormalYUp !== undefined) {
      surfaceNormalYUp = waveInfo.normalYUp;
    }
    surfaceDepthM = requireWaterValue(surfaceDepthM) + waveInfo.heightM;
  }

  if ((adjustedFlags & WaterQueryFlags.ComputeImmersionDepth) !== 0) {
    const rawImmersion = ctx.isInExclusionVolume
      ? 0.0
      : requireWaterValue(surfaceLocationM)[1] - query.positionM[1];
    immersionDepthM = Object.is(rawImmersion, -0) ? 0.0 : rawImmersion;
    valid.add('immersion');
  }

  if ((adjustedFlags & WaterQueryFlags.ComputeVelocity) !== 0) {
    velocityMPerSec = computeWaterVelocityMPerSec(ctx);
    valid.add('velocity');
  }

  return ok(
    assembleDetailedQueryResult(snapshot, {
      adjustedFlags,
      valid,
      source,
      isInExclusionVolume: ctx.isInExclusionVolume,
      planeLocationM,
      surfaceLocationM,
      planeNormalYUp,
      surfaceNormalYUp,
      planeDepthM,
      surfaceDepthM,
      immersionDepthM,
      velocityMPerSec,
      splineKey: peekSplineKey(),
      terrainSample,
      waveInfo,
      footprint,
    }),
  );
}
