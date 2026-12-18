// UE 5.8 UWaterBodyComponent::QueryWaterInfoClosestToWorldLocation single-pass query pipeline,
// wired to O(1) 3.0 m 3D voxel-cached spline preparations, lazy spline-key evaluation, and precomputed flag sets.

import { err, ok, type Result } from '@forgeax/engine-types';
import { evaluateWaterSplineAtKey, type WaterSplinePoint } from './body-spline.js';
import {
  requireWaterValue,
  type Vec3,
  type WaterBakedQueryGrid,
  type WaterBodyAsset,
  type WaterBodySnapshot,
  type WaterError,
  type WaterQueryField,
  WaterQueryFlags,
  type WaterQueryInput,
  type WaterQueryResult,
  type WaterTerrainQuerySample,
} from './contracts.js';
import { inverseTransformPoint, transformPoint, vecNormalize } from './mesh-transforms.js';
import {
  nearestPreparedWaterSplineKey,
  prepareWaterQuerySpline,
  type WaterQuerySplinePreparation,
} from './query-spline.js';
import {
  finite,
  finiteVec,
  hasText,
  openRecord,
  positive,
  safeInt,
  vec,
} from './validation-schema.js';
import {
  type CookedGerstnerWaveSet,
  evaluateGerstnerWavesCpuFull,
  evaluateGerstnerWavesCpuSimple,
  prepareWaterBodyWaves,
  type WaterBodyWavePreparation,
  waterWaveDepthAttenuation,
} from './waves.js';

export type WaterQueryBodySnapshot = Pick<
  WaterBodySnapshot,
  | 'guid'
  | 'sceneGeneration'
  | 'asset'
  | 'worldMatrixM'
  | 'binding'
  | 'dependencies'
  | 'exclusionVolumes'
>;

const FALLBACK_OCEAN_DEPTH_M = 30;
const SURFACE_COMPANION_FLAGS =
  WaterQueryFlags.ComputeLocation |
  WaterQueryFlags.ComputeNormal |
  WaterQueryFlags.ComputeDepth |
  WaterQueryFlags.ComputeImmersionDepth;

const ORDERED_QUERY_FIELDS: readonly WaterQueryField[] = [
  'location',
  'normal',
  'velocity',
  'depth',
  'immersion',
  'waves',
];
const VALID_FIELD_SETS: readonly ReadonlySet<WaterQueryField>[] = Object.freeze(
  Array.from({ length: 64 }, (_, mask) =>
    Object.freeze(
      new Set<WaterQueryField>(ORDERED_QUERY_FIELDS.filter((_, bit) => (mask & (1 << bit)) !== 0)),
    ),
  ),
);

const PREPARED_SPLINE_CACHE = new WeakMap<WaterBodyAsset['spline'], WaterQuerySplinePreparation>();
const PREPARED_WAVE_CACHE = new WeakMap<
  WaterQueryBodySnapshot['dependencies'],
  Map<string, WaterBodyWavePreparation>
>();

function getPreparedSpline(spline: WaterBodyAsset['spline']): WaterQuerySplinePreparation {
  let prepared = PREPARED_SPLINE_CACHE.get(spline);
  if (!prepared) {
    prepared = prepareWaterQuerySpline(spline);
    PREPARED_SPLINE_CACHE.set(spline, prepared);
  }
  return prepared;
}

function getPreparedWaves(snapshot: WaterQueryBodySnapshot): WaterBodyWavePreparation {
  let byBodyKey = PREPARED_WAVE_CACHE.get(snapshot.dependencies);
  if (!byBodyKey) {
    byBodyKey = new Map();
    PREPARED_WAVE_CACHE.set(snapshot.dependencies, byBodyKey);
  }
  const cacheKey = `${snapshot.asset.type}:${snapshot.asset.waveSetGuid ?? ''}`;
  let prepared = byBodyKey.get(cacheKey);
  if (!prepared) {
    prepared = prepareWaterBodyWaves(snapshot);
    byBodyKey.set(cacheKey, prepared);
  }
  return prepared;
}

function queryError(
  code: WaterError['code'],
  expected: string,
  hint: string,
  detail?: unknown,
): Result<never, WaterError> {
  return err({ code, expected, hint, ...(detail === undefined ? {} : { detail }) });
}

function transformNormal(matrix: readonly number[], normal: Vec3): Vec3 {
  const m00 = requireWaterValue(matrix[0]);
  const m10 = requireWaterValue(matrix[1]);
  const m20 = requireWaterValue(matrix[2]);
  const m01 = requireWaterValue(matrix[4]);
  const m11 = requireWaterValue(matrix[5]);
  const m21 = requireWaterValue(matrix[6]);
  const m02 = requireWaterValue(matrix[8]);
  const m12 = requireWaterValue(matrix[9]);
  const m22 = requireWaterValue(matrix[10]);
  const cof0 = m11 * m22 - m12 * m21;
  const cof1 = m12 * m20 - m10 * m22;
  const cof2 = m10 * m21 - m11 * m20;
  const det = m00 * cof0 + m01 * cof1 + m02 * cof2;
  if (Math.abs(det) < 1e-12) return vecNormalize(normal);
  return vecNormalize([
    (cof0 * normal[0] + cof1 * normal[1] + cof2 * normal[2]) / det,
    ((m02 * m21 - m01 * m22) * normal[0] +
      (m00 * m22 - m02 * m20) * normal[1] +
      (m02 * m10 - m00 * m12) * normal[2]) /
      det,
    ((m01 * m12 - m02 * m11) * normal[0] +
      (m01 * m20 - m00 * m21) * normal[1] +
      (m00 * m11 - m01 * m10) * normal[2]) /
      det,
  ]);
}

function worldTangentDirection(matrix: readonly number[], localTangent: Vec3): Vec3 {
  return vecNormalize([
    requireWaterValue(matrix[0]) * localTangent[0] +
      requireWaterValue(matrix[4]) * localTangent[1] +
      requireWaterValue(matrix[8]) * localTangent[2],
    requireWaterValue(matrix[1]) * localTangent[0] +
      requireWaterValue(matrix[5]) * localTangent[1] +
      requireWaterValue(matrix[9]) * localTangent[2],
    requireWaterValue(matrix[2]) * localTangent[0] +
      requireWaterValue(matrix[6]) * localTangent[1] +
      requireWaterValue(matrix[10]) * localTangent[2],
  ]);
}

function nearestSplineKeyForSnapshot(
  snapshot: WaterQueryBodySnapshot,
  worldPositionM: Vec3,
  prepared: WaterQuerySplinePreparation,
): number {
  const localProbe = inverseTransformPoint(snapshot.worldMatrixM, worldPositionM) ?? worldPositionM;
  return nearestPreparedWaterSplineKey(prepared, localProbe);
}

/** Current accepted world spline geometry for synchronous River force & query consumers. */
export function waterSplineSample(
  snapshot: WaterQueryBodySnapshot,
  positionM: Vec3,
): Readonly<{ key: number; positionM: Vec3; tangent: Vec3; speedMps: number }> | undefined {
  const prepared = getPreparedSpline(snapshot.asset.spline);
  const key = nearestSplineKeyForSnapshot(snapshot, positionM, prepared);
  const sample = evaluateWaterSplineAtKey(snapshot.asset.spline.closed, key, prepared.points);
  if (!sample) return undefined;
  return {
    key,
    positionM: transformPoint(snapshot.worldMatrixM, sample.positionM),
    tangent: worldTangentDirection(snapshot.worldMatrixM, sample.leaveTangentM),
    speedMps: sample.velocityMPerSec,
  };
}

function pointInExclusionVolume(
  worldPositionM: Vec3,
  volume: WaterBodySnapshot['exclusionVolumes'][number],
): boolean {
  const local = inverseTransformPoint(volume.worldMatrixM, worldPositionM);
  return Boolean(
    local &&
      Math.abs(local[0] - volume.centerM[0]) <= volume.halfExtentsM[0] + 1e-8 &&
      Math.abs(local[1] - volume.centerM[1]) <= volume.halfExtentsM[1] + 1e-8 &&
      Math.abs(local[2] - volume.centerM[2]) <= volume.halfExtentsM[2] + 1e-8,
  );
}

const isBakedQueryEnabled = (baked: WaterQueryInput['baked']): boolean =>
  Boolean(baked?.enabled && baked.componentValid && baked.dataValid);

export function waterQueryNeedsTerrain(
  snapshot: WaterQueryBodySnapshot | undefined,
  input: WaterQueryInput,
): boolean {
  if (
    !snapshot ||
    (snapshot.asset.type !== 'lake' && snapshot.asset.type !== 'ocean') ||
    isBakedQueryEnabled(input.baked)
  ) {
    return false;
  }
  if (
    (input.flags & (WaterQueryFlags.ComputeDepth | WaterQueryFlags.ComputeImmersionDepth)) !==
    0
  ) {
    return true;
  }
  return (
    (input.flags & WaterQueryFlags.IncludeWaves) !== 0 &&
    (input.flags & SURFACE_COMPANION_FLAGS) !== 0 &&
    Boolean(snapshot.asset.waveSetGuid) &&
    getPreparedWaves(snapshot).cooked?.ok === true
  );
}

const bakedGridSchema = openRecord(
  {
    width: safeInt(3),
    height: safeInt(3),
    originY: finite,
    originXZ: vec(2),
    spacingXZ: vec(2, positive),
    samples: (value): value is Float32Array => value instanceof Float32Array,
  },
  (grid) => grid.samples.length === grid.width * grid.height * 4,
);

interface BakedSample {
  readonly height: number;
  readonly depth: number;
  readonly vx: number;
  readonly vz: number;
}

function sampleBakedGrid(
  grid: WaterBakedQueryGrid,
  worldX: number,
  worldZ: number,
): BakedSample | undefined {
  if (!bakedGridSchema(grid)) return undefined;
  const gx = (worldX - grid.originXZ[0]) / grid.spacingXZ[0];
  const gz = (worldZ - grid.originXZ[1]) / grid.spacingXZ[1];
  if (!(gx > 0 && gx < grid.width - 1 && gz > 0 && gz < grid.height - 1)) {
    return { height: 0, depth: 0, vx: 0, vz: 0 };
  }
  const x0 = Math.floor(gx);
  const z0 = Math.floor(gz);
  const tx = gx - x0;
  const tz = gz - z0;
  const row0 = (z0 * grid.width + x0) * 4;
  const row1 = ((z0 + 1) * grid.width + x0) * 4;
  const channels: [number, number, number, number] = [0, 0, 0, 0];
  for (let ch = 0; ch < 4; ch++) {
    const a0 = requireWaterValue(grid.samples[row0 + ch]);
    const a1 = requireWaterValue(grid.samples[row0 + 4 + ch]);
    const b0 = requireWaterValue(grid.samples[row1 + ch]);
    const b1 = requireWaterValue(grid.samples[row1 + 4 + ch]);
    if (!finite(a0) || !finite(a1) || !finite(b0) || !finite(b1)) return undefined;
    channels[ch] = (a0 * (1 - tx) + a1 * tx) * (1 - tz) + (b0 * (1 - tx) + b1 * tx) * tz;
  }
  return { height: channels[0], depth: channels[1], vx: channels[2], vz: channels[3] };
}

const terrainSampleSchema = openRecord({
  heightM: finite,
  providerGuid: hasText,
  providerVersion: safeInt(Number.MIN_SAFE_INTEGER),
  zoneGeneration: safeInt(Number.MIN_SAFE_INTEGER),
  groundGeneration: safeInt(Number.MIN_SAFE_INTEGER),
});

/** UE 5.8 UWaterBodyComponent::CheckAndAjustQueryFlags + input generation gates. */
function validateQueryInput(
  snapshot: WaterQueryBodySnapshot,
  input: WaterQueryInput,
  terrainSample?: WaterTerrainQuerySample,
): Result<number, WaterError> {
  if (!input || typeof input !== 'object' || !finiteVec(input.positionM, 3)) {
    return queryError(
      'invalid-query-flags',
      'finite 3D Water query position',
      'repair query inputs',
    );
  }
  if (
    input.expectedBodyGeneration !== undefined &&
    input.expectedBodyGeneration !== snapshot.sceneGeneration
  ) {
    return queryError(
      'stale-generation',
      'matching accepted WaterBody generation',
      'retry against current Body snapshot',
      { expected: input.expectedBodyGeneration, actual: snapshot.sceneGeneration },
    );
  }
  if (
    !safeInt(0)(input.flags) ||
    (input.flags & ~0xff) !== 0 ||
    !finite(input.timeSeconds) ||
    (input.splineKey !== undefined && !finite(input.splineKey))
  ) {
    return queryError(
      'invalid-query-flags',
      'finite time/key and WaterQueryFlags bits 0..7',
      'repair query inputs',
      { flags: input.flags, splineKey: input.splineKey },
    );
  }
  if (
    terrainSample &&
    (!terrainSampleSchema(terrainSample) ||
      snapshot.binding.kind !== 'bound' ||
      terrainSample.zoneGeneration !== snapshot.binding.zoneGeneration)
  ) {
    return queryError(
      'stale-generation',
      'Terrain sample matching bound WaterZone generation',
      'resample current Zone ground',
      { terrainSample, binding: snapshot.binding },
    );
  }
  let flags = input.flags;
  if ((flags & (WaterQueryFlags.ComputeDepth | WaterQueryFlags.ComputeImmersionDepth)) !== 0) {
    flags |= WaterQueryFlags.ComputeLocation;
  }
  if ((flags & WaterQueryFlags.IncludeWaves) !== 0 && (flags & SURFACE_COMPANION_FLAGS) === 0) {
    return queryError(
      'invalid-query-flags',
      'IncludeWaves accompanied by a surface field flag',
      'add location/normal/depth/immersion',
    );
  }
  if ((flags & WaterQueryFlags.SimpleWaves) !== 0 && (flags & WaterQueryFlags.IncludeWaves) === 0) {
    return queryError(
      'invalid-query-flags',
      'SimpleWaves accompanied by IncludeWaves',
      'set IncludeWaves with SimpleWaves',
    );
  }
  return ok(flags);
}

interface LazySplineContext {
  splineKey: number | undefined;
  point: WaterSplinePoint | undefined;
  readonly get: () => Result<WaterSplinePoint, WaterError>;
}

function createLazySplineContext(
  snapshot: WaterQueryBodySnapshot,
  input: WaterQueryInput,
): LazySplineContext {
  const ctx: LazySplineContext = {
    splineKey: input.splineKey,
    point: undefined,
    get() {
      if (ctx.point) return ok(ctx.point);
      const { spline } = snapshot.asset;
      if (spline.points.length === 0) {
        return queryError(
          'null-spline-metadata',
          'non-empty spline metadata for spline query',
          'repair Body spline',
        );
      }
      const prepared = getPreparedSpline(spline);
      ctx.splineKey ??= nearestSplineKeyForSnapshot(snapshot, input.positionM, prepared);
      const evaluated = evaluateWaterSplineAtKey(spline.closed, ctx.splineKey, prepared.points);
      if (!evaluated) {
        return queryError(
          'query-data-unavailable',
          'splineKey within Body spline domain',
          'pass a valid splineKey',
          { splineKey: ctx.splineKey },
        );
      }
      ctx.point = evaluated;
      return ok(evaluated);
    },
  };
  return ctx;
}

interface PlaneState {
  planeY: number;
  planeNormal: Vec3;
  surfaceNormal: Vec3;
  depth: number;
  velocity: Vec3;
  source: WaterQueryResult['source'];
}

function resolveNonFlatFrame(
  worldMatrixM: readonly number[],
  input: WaterQueryInput,
  flags: number,
  excluded: boolean,
  defaultY: number,
  defaultNormal: Vec3,
  bakedSample: BakedSample | undefined,
  spline: LazySplineContext,
): Result<{ planeY: number; planeNormal: Vec3; source: WaterQueryResult['source'] }, WaterError> {
  let planeY = defaultY;
  let planeNormal = defaultNormal;
  let source: WaterQueryResult['source'] = 'plane';
  if (!excluded && (flags & WaterQueryFlags.ComputeLocation) !== 0) {
    if (bakedSample && input.baked) {
      planeY = input.baked.grid.originY + bakedSample.height;
      source = 'baked';
    } else {
      const sp = spline.get();
      if (!sp.ok) return sp;
      planeY = transformPoint(worldMatrixM, sp.value.positionM)[1];
      source = 'spline';
    }
  }
  if ((flags & WaterQueryFlags.ComputeNormal) !== 0) {
    if (bakedSample && input.baked) {
      const { grid } = input.baked;
      const [x, , z] = input.positionM;
      const rightH = sampleBakedGrid(grid, x + grid.spacingXZ[0], z)?.height ?? bakedSample.height;
      const upH = sampleBakedGrid(grid, x, z + grid.spacingXZ[1])?.height ?? bakedSample.height;
      planeNormal = vecNormalize([
        -(rightH - bakedSample.height) / grid.spacingXZ[0],
        1,
        -(upH - bakedSample.height) / grid.spacingXZ[1],
      ]);
      source = 'baked';
    } else {
      const sp = spline.get();
      if (!sp.ok) return sp;
      planeNormal = transformNormal(worldMatrixM, sp.value.up);
      source = 'spline';
    }
  }
  return ok({ planeY, planeNormal, source });
}

function resolvePlaneDepth(
  asset: WaterBodyAsset,
  isFlat: boolean,
  planeY: number,
  input: WaterQueryInput,
  bakedSample: BakedSample | undefined,
  spline: LazySplineContext,
  terrainSample?: WaterTerrainQuerySample,
): Result<{ depth: number; source: WaterQueryResult['source'] }, WaterError> {
  const th = terrainSample?.heightM;
  if (bakedSample) return ok({ depth: bakedSample.depth, source: 'baked' });
  if (isFlat && th !== undefined && finite(th) && planeY >= th) {
    return ok({ depth: Math.max(0, planeY - th), source: 'terrain' });
  }
  if (!isFlat || asset.type === 'lake') {
    const sp = spline.get();
    return sp.ok ? ok({ depth: Math.max(0, sp.value.depthM), source: 'spline' }) : sp;
  }
  return ok({
    depth: Math.max(0, input.oceanFallbackDepthM ?? FALLBACK_OCEAN_DEPTH_M),
    source: 'plane',
  });
}

function evaluatePlaneState(
  snapshot: WaterQueryBodySnapshot,
  input: WaterQueryInput,
  flags: number,
  excluded: boolean,
  bakedSample: BakedSample | undefined,
  spline: LazySplineContext,
  terrainSample?: WaterTerrainQuerySample,
): Result<PlaneState, WaterError> {
  const { asset, worldMatrixM } = snapshot;
  const isFlat = asset.type === 'lake' || asset.type === 'ocean';
  const oceanOffset = asset.type === 'ocean' ? (asset.heightOffsetM ?? 0) : 0;
  let planeY = transformPoint(worldMatrixM, [0, asset.baseHeightM + oceanOffset, 0])[1];
  let planeNormal = transformNormal(worldMatrixM, [0, 1, 0]);
  let depth = 0;
  let velocity: Vec3 = [0, 0, 0];
  let source: WaterQueryResult['source'] = 'plane';

  if (!isFlat) {
    const frame = resolveNonFlatFrame(
      worldMatrixM,
      input,
      flags,
      excluded,
      planeY,
      planeNormal,
      bakedSample,
      spline,
    );
    if (!frame.ok) return frame;
    planeY = frame.value.planeY;
    planeNormal = frame.value.planeNormal;
    source = frame.value.source;
  }

  if ((flags & WaterQueryFlags.ComputeDepth) !== 0) {
    const depthRes = resolvePlaneDepth(
      asset,
      isFlat,
      planeY,
      input,
      bakedSample,
      spline,
      terrainSample,
    );
    if (!depthRes.ok) return depthRes;
    depth = depthRes.value.depth;
    source = depthRes.value.source;
  }

  if ((flags & WaterQueryFlags.ComputeVelocity) !== 0 && !excluded) {
    if (bakedSample) {
      velocity = [bakedSample.vx, 0, bakedSample.vz];
      source = 'baked';
    } else if (asset.spline.points.length > 0) {
      const sp = spline.get();
      if (!sp.ok) return sp;
      const dir = worldTangentDirection(worldMatrixM, sp.value.leaveTangentM);
      const speed = sp.value.velocityMPerSec;
      velocity = [dir[0] * speed, dir[1] * speed, dir[2] * speed];
      if (!isFlat) source = 'spline';
    }
  }

  return ok({
    planeY,
    planeNormal,
    surfaceNormal: planeNormal,
    depth,
    velocity,
    source: excluded ? 'exclusion' : source,
  });
}

/** UE 5.8 UWaterBodyComponent::GetWaveInfoAtPosition overlay. */
function applyWaveOverlay(
  asset: WaterBodyAsset,
  input: WaterQueryInput,
  plane: PlaneState,
  flags: number,
  excluded: boolean,
  supportsWaves: boolean,
  cookedWaveSet: CookedGerstnerWaveSet | undefined,
  terrainSample?: WaterTerrainQuerySample,
): { surfaceY: number; waveInfo: WaterQueryResult['waveInfo'] } {
  const baseSurfaceY = excluded ? input.positionM[1] : plane.planeY;
  if ((flags & WaterQueryFlags.IncludeWaves) === 0) {
    return { surfaceY: baseSurfaceY, waveInfo: undefined };
  }
  const inactive = excluded || !supportsWaves;
  if (inactive || !cookedWaveSet) {
    if (excluded && (flags & WaterQueryFlags.ComputeNormal) !== 0 && supportsWaves) {
      plane.surfaceNormal = [0, 1, 0];
    }
    return {
      surfaceY: baseSurfaceY,
      waveInfo: {
        timeSeconds: inactive ? 0 : input.timeSeconds,
        heightM: 0,
        maxHeightM: 0,
        attenuation: 1,
        normalYUp: inactive ? [0, 1, 0] : plane.planeNormal,
      },
    };
  }
  const oceanBelowTerrain =
    asset.type === 'ocean' && terrainSample !== undefined && plane.planeY < terrainSample.heightM;
  const attenuation = oceanBelowTerrain
    ? 0
    : waterWaveDepthAttenuation(plane.depth, cookedWaveSet.depthMaskM);
  let heightM = 0;
  let waveNormal = plane.planeNormal;
  if (!oceanBelowTerrain) {
    const waveInput = {
      waves: cookedWaveSet.waves,
      positionXZ: [input.positionM[0], input.positionM[2]] as const,
      timeSeconds: input.timeSeconds,
      depthM: plane.depth,
      depthMaskM: cookedWaveSet.depthMaskM,
    };
    if ((flags & WaterQueryFlags.SimpleWaves) !== 0) {
      heightM = evaluateGerstnerWavesCpuSimple(waveInput);
    } else {
      const full = evaluateGerstnerWavesCpuFull(waveInput);
      heightM = full.displacementM[1];
      waveNormal = [
        plane.planeNormal[0] + (full.normalYUp[0] - plane.planeNormal[0]) * attenuation,
        plane.planeNormal[1] + (full.normalYUp[1] - plane.planeNormal[1]) * attenuation,
        plane.planeNormal[2] + (full.normalYUp[2] - plane.planeNormal[2]) * attenuation,
      ];
      if ((flags & WaterQueryFlags.ComputeNormal) !== 0) plane.surfaceNormal = waveNormal;
    }
  } else if (
    (flags & WaterQueryFlags.SimpleWaves) === 0 &&
    (flags & WaterQueryFlags.ComputeNormal) !== 0
  ) {
    plane.surfaceNormal = waveNormal;
  }
  if ((flags & WaterQueryFlags.ComputeDepth) !== 0) plane.depth += heightM;
  return {
    surfaceY: plane.planeY + heightM,
    waveInfo: {
      timeSeconds: input.timeSeconds,
      heightM,
      maxHeightM: cookedWaveSet.maxWaveHeightM * attenuation,
      attenuation,
      normalYUp: waveNormal,
    },
  };
}

function assembleQueryResult(
  snapshot: WaterQueryBodySnapshot,
  input: WaterQueryInput,
  flags: number,
  excluded: boolean,
  plane: PlaneState,
  surfaceY: number,
  splineKey: number | undefined,
  waveInfo: WaterQueryResult['waveInfo'],
  terrainSample?: WaterTerrainQuerySample,
): WaterQueryResult {
  const planeY = excluded ? input.positionM[1] : plane.planeY;
  return {
    bodyGuid: snapshot.guid,
    bodyGeneration: snapshot.sceneGeneration,
    adjustedFlags: flags,
    valid: requireWaterValue(VALID_FIELD_SETS[flags & 0x3f]),
    excluded,
    source: plane.source,
    ...((flags & WaterQueryFlags.ComputeLocation) !== 0
      ? {
          locationM: [input.positionM[0], planeY, input.positionM[2]] as const,
          surfaceM: [input.positionM[0], surfaceY, input.positionM[2]] as const,
        }
      : {}),
    ...((flags & WaterQueryFlags.ComputeNormal) !== 0
      ? { normalYUp: plane.surfaceNormal, planeNormalYUp: plane.planeNormal }
      : {}),
    ...((flags & WaterQueryFlags.ComputeDepth) !== 0 ? { depthM: plane.depth } : {}),
    ...((flags & WaterQueryFlags.ComputeImmersionDepth) !== 0
      ? { immersionM: excluded ? 0 : surfaceY - input.positionM[1] }
      : {}),
    ...((flags & WaterQueryFlags.ComputeVelocity) !== 0
      ? { velocityMPerSec: excluded ? ([0, 0, 0] as const) : plane.velocity }
      : {}),
    ...(splineKey !== undefined ? { splineKey } : {}),
    ...(terrainSample !== undefined ? { terrainSample } : {}),
    ...(waveInfo !== undefined ? { waveInfo } : {}),
  };
}

export function queryWaterBodySnapshot(
  snapshot: WaterQueryBodySnapshot | undefined,
  input: WaterQueryInput,
  terrainSample?: WaterTerrainQuerySample,
): Result<WaterQueryResult, WaterError> {
  if (!snapshot) {
    return queryError(
      'body-unregistered',
      'mounted WaterBody instance',
      'mount WaterBody before querying',
    );
  }
  const checkedFlags = validateQueryInput(snapshot, input, terrainSample);
  if (!checkedFlags.ok) return checkedFlags;

  const { asset } = snapshot;
  const preparedWaves = getPreparedWaves(snapshot);
  const supportsWaves = asset.type !== 'river' && preparedWaves.cooked?.ok === true;
  const flags =
    (checkedFlags.value & WaterQueryFlags.IncludeWaves) !== 0 && supportsWaves
      ? checkedFlags.value | WaterQueryFlags.ComputeLocation | WaterQueryFlags.ComputeDepth
      : checkedFlags.value;
  const excluded =
    (flags & WaterQueryFlags.IgnoreExclusionVolumes) === 0 &&
    snapshot.exclusionVolumes.some((vol) => pointInExclusionVolume(input.positionM, vol));
  if (
    !excluded &&
    asset.type !== 'river' &&
    asset.waveSetGuid &&
    (flags & WaterQueryFlags.IncludeWaves) !== 0 &&
    !supportsWaves
  ) {
    return queryError(
      'query-data-unavailable',
      'admitted cooked WaveSet dependency for IncludeWaves query',
      'refresh Body WaveSet dependency before querying waves',
      { waveSetGuid: asset.waveSetGuid, status: preparedWaves.dependency?.status ?? 'missing' },
    );
  }

  let bakedSample: BakedSample | undefined;
  if (isBakedQueryEnabled(input.baked) && input.baked) {
    bakedSample = sampleBakedGrid(input.baked.grid, input.positionM[0], input.positionM[2]);
    if (!bakedSample) {
      return queryError(
        'query-data-unavailable',
        'finite width*height RGBA baked query grid',
        'repair baked query grid',
      );
    }
  }

  const spline = createLazySplineContext(snapshot, input);
  const planeRes = evaluatePlaneState(
    snapshot,
    input,
    flags,
    excluded,
    bakedSample,
    spline,
    terrainSample,
  );
  if (!planeRes.ok) return planeRes;
  const plane = planeRes.value;
  const { surfaceY, waveInfo } = applyWaveOverlay(
    asset,
    input,
    plane,
    flags,
    excluded,
    supportsWaves,
    preparedWaves.cooked?.ok ? preparedWaves.cooked.value : undefined,
    terrainSample,
  );

  return ok(
    assembleQueryResult(
      snapshot,
      input,
      flags,
      excluded,
      plane,
      surfaceY,
      spline.splineKey,
      waveInfo,
      terrainSample,
    ),
  );
}
