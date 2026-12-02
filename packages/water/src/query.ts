import { err, ok, type Result } from '@forgeax/engine-types';
import {
  interpolateWaterSplineRotation,
  resolveWaterSplinePoints,
  type WaterSplinePoint,
} from './body-spline.js';
import type {
  Vec3,
  WaterBakedQueryGrid,
  WaterBodySnapshot,
  WaterError,
  WaterOperationObserver,
  WaterQueryField,
  WaterQueryInput,
  WaterQueryResult,
  WaterTerrainQuerySample,
} from './contracts.js';
import { WaterQueryFlags } from './contracts.js';
import { inverseTransformPoint, transformPoint } from './mesh-transforms.js';
import { beginWaterOperation, endWaterOperation } from './operation-observation.js';
import {
  closingWaterSplinePoint,
  nearestLiveWaterSplineKey,
  nearestPreparedWaterSplineKey,
  type WaterQuerySplinePreparation,
} from './query-spline.js';
import { requireWaterValue } from './required-value.js';
import { finite, openRecord, positive, safeInt, vec } from './validation-schema.js';
import {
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

type SplineSample = {
  readonly key: number;
  readonly positionM: Vec3;
  readonly tangentM: Vec3;
  readonly up: Vec3;
  readonly depthM: number;
  readonly velocityMPerSec: number;
};

const FALLBACK_OCEAN_DEPTH_M = 30;
const F = WaterQueryFlags;

const queryErr = (
  code: WaterError['code'],
  expected: string,
  hint: string,
  detail?: unknown,
): Result<never, WaterError> =>
  err({ code, expected, hint, ...(detail === undefined ? {} : { detail }) });

function normalize(v: Vec3): Vec3 {
  const length = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / length, v[1] / length, v[2] / length];
}

function transformNormal(m: readonly number[], v: Vec3): Vec3 {
  const a = requireWaterValue(m[0]),
    b = requireWaterValue(m[4]),
    c = requireWaterValue(m[8]),
    d = requireWaterValue(m[1]),
    e = requireWaterValue(m[5]),
    f = requireWaterValue(m[9]),
    g = requireWaterValue(m[2]),
    h = requireWaterValue(m[6]),
    i = requireWaterValue(m[10]);
  const A = e * i - f * h,
    B = f * g - d * i,
    C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) return normalize(v);
  return normalize([
    (A * v[0] + B * v[1] + C * v[2]) / det,
    ((c * h - b * i) * v[0] + (a * i - c * g) * v[1] + (c * d - a * f) * v[2]) / det,
    ((b * f - c * e) * v[0] + (b * g - a * h) * v[1] + (a * e - b * d) * v[2]) / det,
  ]);
}

function evaluateSegment(a: WaterSplinePoint, b: WaterSplinePoint, key: number): SplineSample {
  const keyDelta = b.inputKey - a.inputKey;
  const t = keyDelta > 0 ? Math.max(0, Math.min(1, (key - a.inputKey) / keyDelta)) : 0;
  const linear = a.interpolationMode === 'linear';
  const invDelta = 1 / Math.max(keyDelta, 1e-8);
  const t2 = t * t,
    t3 = t2 * t;
  const positionM: [number, number, number] = [0, 0, 0],
    tangentM: [number, number, number] = [0, 0, 0];
  for (const axis of [0, 1, 2] as const) {
    const p0 = requireWaterValue(a.positionM[axis]),
      p1 = requireWaterValue(b.positionM[axis]);
    if (linear) {
      positionM[axis] = p0 + (p1 - p0) * t;
      tangentM[axis] = (p1 - p0) * invDelta;
    } else {
      const m0 = requireWaterValue(a.leaveTangentM[axis]) * keyDelta,
        m1 = requireWaterValue(b.arriveTangentM[axis]) * keyDelta;
      positionM[axis] =
        (2 * t3 - 3 * t2 + 1) * p0 +
        (t3 - 2 * t2 + t) * m0 +
        (-2 * t3 + 3 * t2) * p1 +
        (t3 - t2) * m1;
      tangentM[axis] =
        ((6 * t2 - 6 * t) * p0 +
          (3 * t2 - 4 * t + 1) * m0 +
          (-6 * t2 + 6 * t) * p1 +
          (3 * t2 - 2 * t) * m1) *
        invDelta;
    }
  }
  const q = interpolateWaterSplineRotation(a, b, t);
  const up: Vec3 = q
    ? [
        2 * (q[0] * q[1] - q[3] * q[2]),
        1 - 2 * (q[0] ** 2 + q[2] ** 2),
        2 * (q[1] * q[2] + q[3] * q[0]),
      ]
    : normalize([
        a.up[0] + (b.up[0] - a.up[0]) * t,
        a.up[1] + (b.up[1] - a.up[1]) * t,
        a.up[2] + (b.up[2] - a.up[2]) * t,
      ]);
  return {
    key,
    positionM,
    tangentM,
    up,
    depthM: a.depthM + (b.depthM - a.depthM) * t,
    velocityMPerSec: a.velocityMPerSec + (b.velocityMPerSec - a.velocityMPerSec) * t,
  };
}

function splineAtKey(
  snapshot: WaterQueryBodySnapshot,
  key: number,
  points: readonly WaterSplinePoint[],
): SplineSample | undefined {
  if (points.length === 0) return undefined;
  const first = requireWaterValue(points[0]);
  const last = requireWaterValue(points.at(-1));
  const step = points.length > 1 ? requireWaterValue(points[1]).inputKey - first.inputKey || 1 : 0;
  const maxKey = last.inputKey + (snapshot.asset.spline.closed && points.length > 1 ? step : 0);
  if (key < first.inputKey || key > maxKey) return undefined;
  if (points.length === 1)
    return {
      key,
      positionM: first.positionM,
      tangentM: first.leaveTangentM,
      up: first.up,
      depthM: first.depthM,
      velocityMPerSec: first.velocityMPerSec,
    };
  if (snapshot.asset.spline.closed && key >= last.inputKey)
    return evaluateSegment(
      last,
      closingWaterSplinePoint(points, step),
      Math.min(key, last.inputKey + step),
    );
  if (key === first.inputKey) return evaluateSegment(first, requireWaterValue(points[1]), key);
  if (key === last.inputKey) return evaluateSegment(requireWaterValue(points.at(-2)), last, key);
  const index = points.findIndex(
    (_, i) => i + 1 < points.length && key <= requireWaterValue(points[i + 1]).inputKey,
  );
  return index < 0
    ? undefined
    : evaluateSegment(requireWaterValue(points[index]), requireWaterValue(points[index + 1]), key);
}

function nearestSplineKey(
  snapshot: WaterQueryBodySnapshot,
  positionM: Vec3,
  points: readonly WaterSplinePoint[],
  preparation?: WaterQuerySplinePreparation,
): number {
  const local = inverseTransformPoint(snapshot.worldMatrixM, positionM) ?? positionM;
  return preparation
    ? nearestPreparedWaterSplineKey(preparation, local)
    : nearestLiveWaterSplineKey(points, snapshot.asset.spline.closed, local);
}

/** Current accepted world spline geometry for the synchronous River force owner. */
export function waterSplineSample(
  snapshot: WaterQueryBodySnapshot,
  positionM: Vec3,
): Readonly<{ key: number; positionM: Vec3; tangent: Vec3; speedMps: number }> | undefined {
  const points = resolveWaterSplinePoints(snapshot.asset.spline);
  const key = nearestSplineKey(snapshot, positionM, points);
  const sample = splineAtKey(snapshot, key, points);
  if (!sample) return undefined;
  const origin = transformPoint(snapshot.worldMatrixM, [0, 0, 0]);
  const tangent = transformPoint(snapshot.worldMatrixM, sample.tangentM);
  return Object.freeze({
    key,
    positionM: transformPoint(snapshot.worldMatrixM, sample.positionM),
    tangent: normalize([tangent[0] - origin[0], tangent[1] - origin[1], tangent[2] - origin[2]]),
    speedMps: sample.velocityMPerSec,
  });
}

function pointInExclusion(
  position: Vec3,
  volume: WaterBodySnapshot['exclusionVolumes'][number],
): boolean {
  const local = inverseTransformPoint(volume.worldMatrixM, position);
  if (!local) return false;
  return local.every(
    (value, axis) =>
      Math.abs(value - requireWaterValue(volume.centerM[axis])) <=
      requireWaterValue(volume.halfExtentsM[axis]) + 1e-8,
  );
}

export function readonlySetView<T>(value: ReadonlySet<T>): ReadonlySet<T> {
  const facade: ReadonlySet<T> = Object.freeze({
    get size() {
      return value.size;
    },
    has: (entry: T) => value.has(entry),
    entries: () => value.entries(),
    keys: () => value.keys(),
    values: () => value.values(),
    [Symbol.iterator]: () => value[Symbol.iterator](),
    forEach: (callback: (value: T, value2: T, set: ReadonlySet<T>) => void, thisArg?: unknown) => {
      value.forEach((entry) => {
        callback.call(thisArg, entry, entry, facade);
      });
    },
  });
  return facade;
}

export function waterQueryNeedsTerrain(
  snapshot: WaterBodySnapshot | undefined,
  input: WaterQueryInput,
): boolean {
  return preparedWaterQueryNeedsTerrain(snapshot, input);
}

/** Internal Admitted Body route. */
export function preparedWaterQueryNeedsTerrain(
  snapshot: WaterQueryBodySnapshot | undefined,
  input: WaterQueryInput,
  preparation?: WaterBodyWavePreparation,
): boolean {
  if (!snapshot || (snapshot.asset.type !== 'lake' && snapshot.asset.type !== 'ocean'))
    return false;
  const flags = input.flags;
  if (input.baked?.enabled && input.baked.componentValid && input.baked.dataValid) return false;
  if ((flags & (F.ComputeDepth | F.ComputeImmersionDepth)) !== 0) return true;
  const companions = F.ComputeLocation | F.ComputeNormal | F.ComputeDepth | F.ComputeImmersionDepth;
  if ((flags & F.IncludeWaves) === 0 || (flags & companions) === 0 || !snapshot.asset.waveSetGuid)
    return false;
  return (preparation ?? prepareWaterBodyWaves(snapshot)).cooked?.ok === true;
}

const bakedGridSchema = openRecord(
  {
    width: safeInt(3),
    height: safeInt(3),
    originY: finite,
    originXZ: vec(2),
    spacingXZ: vec(2, positive),
    samples: (v) => v instanceof Float32Array,
  },
  (g) => g.samples.length === g.width * g.height * 4,
);

function sampleBaked(
  grid: WaterBakedQueryGrid,
  x: number,
  z: number,
): { height: number; depth: number; vx: number; vz: number } | undefined {
  if (!bakedGridSchema(grid)) return undefined;
  const fx = (x - grid.originXZ[0]) / grid.spacingXZ[0],
    fz = (z - grid.originXZ[1]) / grid.spacingXZ[1];
  if (!(fx > 0 && fx < grid.width - 1 && fz > 0 && fz < grid.height - 1))
    return { height: 0, depth: 0, vx: 0, vz: 0 };
  const x0 = Math.floor(fx),
    z0 = Math.floor(fz),
    tx = fx - x0,
    tz = fz - z0;
  const out = [0, 0, 0, 0];
  for (let ch = 0; ch < 4; ch++) {
    const a0 = requireWaterValue(grid.samples[(z0 * grid.width + x0) * 4 + ch]);
    const a1 = requireWaterValue(grid.samples[(z0 * grid.width + x0 + 1) * 4 + ch]);
    const b0 = requireWaterValue(grid.samples[((z0 + 1) * grid.width + x0) * 4 + ch]);
    const b1 = requireWaterValue(grid.samples[((z0 + 1) * grid.width + x0 + 1) * 4 + ch]);
    if (
      !Number.isFinite(a0) ||
      !Number.isFinite(a1) ||
      !Number.isFinite(b0) ||
      !Number.isFinite(b1)
    )
      return undefined;
    out[ch] = (a0 * (1 - tx) + a1 * tx) * (1 - tz) + (b0 * (1 - tx) + b1 * tx) * tz;
  }
  return {
    height: requireWaterValue(out[0]),
    depth: requireWaterValue(out[1]),
    vx: requireWaterValue(out[2]),
    vz: requireWaterValue(out[3]),
  };
}

const terrainSampleValid = openRecord({
  heightM: finite,
  providerGuid: (v) => typeof v === 'string' && v.length > 0,
  providerVersion: safeInt(Number.MIN_SAFE_INTEGER),
  zoneGeneration: safeInt(Number.MIN_SAFE_INTEGER),
  groundGeneration: safeInt(Number.MIN_SAFE_INTEGER),
});

function validateQueryFlags(rawFlags: number): Result<number, WaterError> {
  let flags = rawFlags;
  if ((flags & (F.ComputeDepth | F.ComputeImmersionDepth)) !== 0) flags |= F.ComputeLocation;
  const companions = F.ComputeLocation | F.ComputeNormal | F.ComputeDepth | F.ComputeImmersionDepth;
  if ((flags & F.IncludeWaves) !== 0 && (flags & companions) === 0)
    return queryErr(
      'invalid-query-flags',
      'IncludeWaves accompanies location, normal, depth, or immersion',
      'add a query field flag before requesting waves',
    );
  if ((flags & F.SimpleWaves) !== 0 && (flags & F.IncludeWaves) === 0)
    return queryErr(
      'invalid-query-flags',
      'SimpleWaves accompanies IncludeWaves',
      'request IncludeWaves with SimpleWaves',
    );
  return ok(flags);
}

function validateQueryInput(
  snapshot: WaterQueryBodySnapshot,
  input: WaterQueryInput,
  terrainSample?: WaterTerrainQuerySample,
): Result<number, WaterError> {
  if (
    !input ||
    typeof input !== 'object' ||
    !Array.isArray(input.positionM) ||
    input.positionM.length !== 3 ||
    !Array.from(input.positionM).every(Number.isFinite)
  )
    return queryErr(
      'invalid-query-flags',
      'a three-component finite Water query position and complete query input',
      'repair the query inputs before requesting a WaterBody sample',
    );
  if (
    input.expectedBodyGeneration !== undefined &&
    input.expectedBodyGeneration !== snapshot.sceneGeneration
  )
    return queryErr(
      'stale-generation',
      'the requested WaterBody generation matches the accepted Scene snapshot',
      'retry against the current body snapshot',
      { expected: input.expectedBodyGeneration, actual: snapshot.sceneGeneration },
    );
  if (
    ![...input.positionM, input.timeSeconds, input.flags].every(Number.isFinite) ||
    !Number.isSafeInteger(input.flags) ||
    input.flags < 0 ||
    (input.flags & ~0xff) !== 0 ||
    (input.splineKey !== undefined && !Number.isFinite(input.splineKey))
  )
    return queryErr(
      'invalid-query-flags',
      'finite position/time/key and only Water query flag bits 0..7',
      'repair the query inputs before requesting a WaterBody sample',
      { flags: input.flags, splineKey: input.splineKey },
    );
  if (
    terrainSample &&
    (!terrainSampleValid(terrainSample) ||
      snapshot.binding.kind !== 'bound' ||
      terrainSample.zoneGeneration !== snapshot.binding.zoneGeneration)
  )
    return queryErr(
      'stale-generation',
      'the Terrain sample belongs to the Body current bound Zone generation',
      'discard the stale provider sample and retry the query against the current Zone ground snapshot',
      { terrainSample, binding: snapshot.binding },
    );
  return validateQueryFlags(input.flags);
}

function resolveWaveAdmission(
  snapshot: WaterQueryBodySnapshot,
  input: WaterQueryInput,
  flags: number,
  mode: 'synchronous' | 'solver-safe',
  preparation?: WaterBodyWavePreparation,
  observe?: WaterOperationObserver,
) {
  const asset = snapshot.asset;
  let prepared = preparation;
  if (prepared === undefined) {
    const scope = beginWaterOperation(observe, 'water/query/wave-preparation');
    try {
      prepared = prepareWaterBodyWaves(snapshot);
    } finally {
      endWaterOperation(scope);
    }
  }
  const waveSupportedType =
    mode === 'solver-safe'
      ? asset.type === 'lake' || asset.type === 'ocean'
      : asset.type !== 'river';
  const cookedWaves = prepared.cooked;
  const supportsWaves = waveSupportedType && cookedWaves?.ok === true;
  const nextFlags =
    (flags & F.IncludeWaves) !== 0 && supportsWaves
      ? flags | F.ComputeLocation | F.ComputeDepth
      : flags;
  const excluded =
    mode === 'synchronous' &&
    (nextFlags & F.IgnoreExclusionVolumes) === 0 &&
    snapshot.exclusionVolumes.some((volume) => pointInExclusion(input.positionM, volume));
  if (!excluded && waveSupportedType && asset.waveSetGuid && (nextFlags & F.IncludeWaves) !== 0) {
    if (prepared.dependency?.status === 'valid' && !cookedWaves?.ok)
      return queryErr(
        'query-data-unavailable',
        'the specified body WaveSet has a valid cooked CPU wave closure',
        'refresh the body dependency snapshot and repair the WaveSet before querying waves',
        { waveSetGuid: asset.waveSetGuid },
      );
    if (prepared.dependency?.status !== 'valid')
      return queryErr(
        'query-data-unavailable',
        'the specified Body WaveSet dependency is admitted and available',
        'refresh the body dependency snapshot before querying waves',
        { waveSetGuid: asset.waveSetGuid, status: prepared.dependency?.status ?? 'missing' },
      );
  }
  return ok({ flags: nextFlags, supportsWaves, excluded, cookedWaves });
}

interface QueryWants {
  readonly location: boolean;
  readonly normal: boolean;
  readonly depth: boolean;
  readonly immersion: boolean;
  readonly velocity: boolean;
  readonly waves: boolean;
}

interface QuerySurfaceState {
  splineKey: number | undefined;
  planeY: number;
  depth: number;
  source: WaterQueryResult['source'];
  normal: Vec3;
  velocity: Vec3;
}

function requiresSplineEvaluation(
  asset: WaterQueryBodySnapshot['asset'],
  wants: QueryWants,
  excluded: boolean,
  bakedEnabled: boolean,
  flatBaseY: number,
  terrainSample?: WaterTerrainQuerySample,
): boolean {
  const isSplineBody = asset.type === 'river' || asset.type === 'custom';
  return (
    (isSplineBody &&
      (wants.normal || wants.depth || (!excluded && (wants.location || wants.velocity)))) ||
    (asset.type === 'lake' &&
      wants.depth &&
      !bakedEnabled &&
      (terrainSample === undefined || flatBaseY < terrainSample.heightM)) ||
    (!excluded && wants.velocity && asset.spline.points.length > 0)
  );
}

function resolveRequestedSpline(
  snapshot: WaterQueryBodySnapshot,
  input: WaterQueryInput,
  wants: QueryWants,
  excluded: boolean,
  bakedEnabled: boolean,
  flatBaseY: number,
  terrainSample?: WaterTerrainQuerySample,
  splinePreparation?: WaterQuerySplinePreparation,
  observe?: WaterOperationObserver,
): Result<{ spline?: SplineSample; splineKey?: number }, WaterError> {
  const asset = snapshot.asset;
  if (!requiresSplineEvaluation(asset, wants, excluded, bakedEnabled, flatBaseY, terrainSample))
    return ok(input.splineKey === undefined ? {} : { splineKey: input.splineKey });
  if (asset.spline.points.length === 0)
    return queryErr(
      'null-spline-metadata',
      'the specified Body has registered spline metadata for this query path',
      'repair the source spline metadata before querying this Body',
    );
  let splineKey = input.splineKey;
  let spline: SplineSample | undefined;
  const scope = beginWaterOperation(observe, 'water/query/spline-evaluation');
  try {
    const points = splinePreparation?.points ?? resolveWaterSplinePoints(asset.spline);
    splineKey ??= nearestSplineKey(snapshot, input.positionM, points, splinePreparation);
    spline = splineAtKey(snapshot, splineKey, points);
  } finally {
    endWaterOperation(scope);
  }
  return spline
    ? ok({ spline, splineKey })
    : queryErr(
        'query-data-unavailable',
        'the supplied spline input key selects a valid spline segment',
        'pass a valid key for this Body; query never relocates an explicit key',
        { splineKey },
      );
}

function resolvePlaneDepth(
  assetType: WaterQueryBodySnapshot['asset']['type'],
  planeY: number,
  spline: SplineSample | undefined,
  input: WaterQueryInput,
  terrainSample?: WaterTerrainQuerySample,
): { depth: number; source: WaterQueryResult['source'] } {
  if (assetType === 'river' || assetType === 'custom')
    return { depth: Math.max(0, spline?.depthM ?? 0), source: spline ? 'spline' : 'plane' };
  const terrain = terrainSample?.heightM;
  if (terrain !== undefined && Number.isFinite(terrain) && planeY - terrain >= 0)
    return { depth: Math.max(0, planeY - terrain), source: 'terrain' };
  return assetType === 'lake'
    ? { depth: Math.max(0, spline?.depthM ?? 0), source: 'spline' }
    : { depth: Math.max(0, input.oceanFallbackDepthM ?? FALLBACK_OCEAN_DEPTH_M), source: 'plane' };
}

function resolveBaseSurface(
  snapshot: WaterQueryBodySnapshot,
  input: WaterQueryInput,
  wants: QueryWants,
  mode: 'synchronous' | 'solver-safe',
  excluded: boolean,
  bakedEnabled: boolean,
  terrainSample?: WaterTerrainQuerySample,
  splinePreparation?: WaterQuerySplinePreparation,
  observe?: WaterOperationObserver,
): Result<QuerySurfaceState, WaterError> {
  const asset = snapshot.asset;
  const isSplineBody = asset.type === 'river' || asset.type === 'custom';
  const flatBasePoint = transformPoint(snapshot.worldMatrixM, [
    0,
    asset.baseHeightM + (asset.type === 'ocean' ? (asset.heightOffsetM ?? 0) : 0),
    0,
  ]);
  const splineResult = resolveRequestedSpline(
    snapshot,
    input,
    wants,
    excluded,
    bakedEnabled,
    flatBasePoint[1],
    terrainSample,
    splinePreparation,
    observe,
  );
  if (!splineResult.ok) return splineResult;
  const { spline, splineKey } = splineResult.value;
  const basePoint = isSplineBody
    ? transformPoint(snapshot.worldMatrixM, spline?.positionM ?? [0, asset.baseHeightM, 0])
    : flatBasePoint;
  const planeY = basePoint[1];
  let source: WaterQueryResult['source'] = spline && isSplineBody ? 'spline' : 'plane';
  const normal: Vec3 =
    mode === 'solver-safe' && !isSplineBody
      ? [0, 1, 0]
      : transformNormal(
          snapshot.worldMatrixM,
          isSplineBody ? (spline?.up ?? [0, 1, 0]) : [0, 1, 0],
        );
  let velocity: Vec3 = [0, 0, 0];
  if (spline) {
    const tangent = transformPoint(snapshot.worldMatrixM, spline.tangentM);
    const origin = transformPoint(snapshot.worldMatrixM, [0, 0, 0]);
    const dir = normalize([tangent[0] - origin[0], tangent[1] - origin[1], tangent[2] - origin[2]]);
    velocity = [
      dir[0] * spline.velocityMPerSec,
      dir[1] * spline.velocityMPerSec,
      dir[2] * spline.velocityMPerSec,
    ];
  }
  let depth = 0;
  if (wants.depth) {
    const resolved = resolvePlaneDepth(asset.type, planeY, spline, input, terrainSample);
    depth = resolved.depth;
    source = resolved.source;
  }
  return ok({ splineKey, planeY, depth, source, normal, velocity });
}

function applyBakedFields(
  state: QuerySurfaceState,
  assetType: WaterQueryBodySnapshot['asset']['type'],
  input: WaterQueryInput,
  wants: QueryWants,
): Result<void, WaterError> {
  const baked = input.baked;
  if (!baked) return ok(undefined);
  const sample = sampleBaked(baked.grid, input.positionM[0], input.positionM[2]);
  if (!sample)
    return queryErr(
      'query-data-unavailable',
      'baked query grid has finite spacing and a width*height RGBA sample payload',
      'repair the baked water query grid before using it',
    );
  if (wants.depth) {
    state.depth = sample.depth;
    state.source = 'baked';
  }
  if (wants.velocity) {
    state.velocity = [sample.vx, 0, sample.vz];
    state.source = 'baked';
  }
  if (assetType !== 'lake' && assetType !== 'ocean') {
    if (wants.location) {
      state.planeY = baked.grid.originY + sample.height;
      state.source = 'baked';
    }
    if (wants.normal) {
      const right =
        sampleBaked(baked.grid, input.positionM[0] + baked.grid.spacingXZ[0], input.positionM[2])
          ?.height ?? sample.height;
      const up =
        sampleBaked(baked.grid, input.positionM[0], input.positionM[2] + baked.grid.spacingXZ[1])
          ?.height ?? sample.height;
      state.normal = normalize([
        -(right - sample.height) / baked.grid.spacingXZ[0],
        1,
        -(up - sample.height) / baked.grid.spacingXZ[1],
      ]);
      state.source = 'baked';
    }
  }
  return ok(undefined);
}

export function queryWaterBodySnapshot(
  snapshot: WaterQueryBodySnapshot | undefined,
  input: WaterQueryInput,
  terrainSample?: WaterTerrainQuerySample,
  mode: 'synchronous' | 'solver-safe' = 'synchronous',
  observe?: WaterOperationObserver,
): Result<WaterQueryResult, WaterError> {
  return queryPreparedWaterBodySnapshot(
    snapshot,
    input,
    terrainSample,
    mode,
    undefined,
    undefined,
    observe,
  );
}

function evaluateQueryWaves(
  snapshot: WaterQueryBodySnapshot,
  input: WaterQueryInput,
  state: QuerySurfaceState,
  wants: QueryWants,
  flags: number,
  excluded: boolean,
  supportsWaves: boolean,
  cookedWaves: WaterBodyWavePreparation['cooked'],
  terrainSample?: WaterTerrainQuerySample,
  observe?: WaterOperationObserver,
): { surfaceY: number; waveInfo: WaterQueryResult['waveInfo'] } {
  let surfaceY = excluded ? input.positionM[1] : state.planeY;
  let waveNormal = state.normal;
  const inactive = excluded || !supportsWaves;
  let waveInfo: WaterQueryResult['waveInfo'] = wants.waves
    ? {
        timeSeconds: inactive ? 0 : input.timeSeconds,
        heightM: 0,
        maxHeightM: 0,
        attenuation: 1,
        normalYUp: inactive ? ([0, 1, 0] satisfies Vec3) : waveNormal,
      }
    : undefined;
  if (inactive || !wants.waves || !cookedWaves?.ok) return { surfaceY, waveInfo };
  const belowOceanTerrain =
    snapshot.asset.type === 'ocean' &&
    terrainSample !== undefined &&
    state.planeY < terrainSample.heightM;
  const attenuation = belowOceanTerrain
    ? 0
    : waterWaveDepthAttenuation(state.depth, cookedWaves.value.depthMaskM);
  const waveInput = {
    waves: cookedWaves.value.waves,
    positionXZ: [input.positionM[0], input.positionM[2]] as const,
    timeSeconds: input.timeSeconds,
    depthM: state.depth,
    depthMaskM: cookedWaves.value.depthMaskM,
  };
  const simpleWaves = (flags & F.SimpleWaves) !== 0;
  let full: ReturnType<typeof evaluateGerstnerWavesCpuFull> | undefined;
  let waveHeight: number;
  const scope = beginWaterOperation(observe, 'water/query/wave-evaluation');
  try {
    full = simpleWaves ? undefined : evaluateGerstnerWavesCpuFull(waveInput);
    waveHeight = belowOceanTerrain
      ? 0
      : simpleWaves
        ? evaluateGerstnerWavesCpuSimple(waveInput)
        : requireWaterValue(full).displacementM[1];
  } finally {
    endWaterOperation(scope);
  }
  surfaceY += waveHeight;
  if (full)
    waveNormal = [
      state.normal[0] + (full.normalYUp[0] - state.normal[0]) * attenuation,
      state.normal[1] + (full.normalYUp[1] - state.normal[1]) * attenuation,
      state.normal[2] + (full.normalYUp[2] - state.normal[2]) * attenuation,
    ];
  if (wants.normal && !simpleWaves) state.normal = waveNormal;
  if (wants.depth) state.depth += waveHeight;
  waveInfo = {
    timeSeconds: input.timeSeconds,
    heightM: waveHeight,
    maxHeightM: cookedWaves.value.maxWaveHeightM * attenuation,
    attenuation,
    normalYUp: waveNormal,
  };
  return { surfaceY, waveInfo };
}

function publishQueryResult(
  snapshot: WaterQueryBodySnapshot,
  input: WaterQueryInput,
  state: QuerySurfaceState,
  wants: QueryWants,
  flags: number,
  excluded: boolean,
  supportsWaves: boolean,
  planeLocation: Vec3,
  planeNormal: Vec3,
  surfaceY: number,
  waveInfo: WaterQueryResult['waveInfo'],
  terrainSample?: WaterTerrainQuerySample,
): WaterQueryResult {
  const valid = new Set<WaterQueryField>(
    (['location', 'normal', 'depth', 'immersion', 'velocity', 'waves'] as const).filter(
      (field) => wants[field],
    ),
  );
  if (excluded) {
    state.source = 'exclusion';
    state.velocity = [0, 0, 0];
    if (wants.normal && wants.waves && supportsWaves) state.normal = [0, 1, 0];
  }
  return Object.freeze({
    bodyGuid: snapshot.guid,
    bodyGeneration: snapshot.sceneGeneration,
    adjustedFlags: flags,
    valid: readonlySetView(valid),
    ...(wants.location
      ? {
          locationM: planeLocation,
          surfaceM: [input.positionM[0], surfaceY, input.positionM[2]] as const,
        }
      : {}),
    ...(wants.normal ? { normalYUp: state.normal, planeNormalYUp: planeNormal } : {}),
    ...(wants.depth ? { depthM: state.depth } : {}),
    ...(wants.immersion ? { immersionM: excluded ? 0 : surfaceY - input.positionM[1] } : {}),
    ...(wants.velocity ? { velocityMPerSec: state.velocity } : {}),
    ...(state.splineKey === undefined ? {} : { splineKey: state.splineKey }),
    excluded,
    source: state.source,
    ...(terrainSample ? { terrainSample } : {}),
    ...(waveInfo ? { waveInfo: Object.freeze(waveInfo) } : {}),
  });
}

/** Internal Admitted Body route. */
export function queryPreparedWaterBodySnapshot(
  snapshot: WaterQueryBodySnapshot | undefined,
  input: WaterQueryInput,
  terrainSample?: WaterTerrainQuerySample,
  mode: 'synchronous' | 'solver-safe' = 'synchronous',
  preparation?: WaterBodyWavePreparation,
  splinePreparation?: WaterQuerySplinePreparation,
  observe?: WaterOperationObserver,
): Result<WaterQueryResult, WaterError> {
  if (!snapshot)
    return queryErr(
      'body-unregistered',
      'a mounted, registered WaterBody instance',
      'mount the requested Scene WaterBody before querying it',
    );
  const inputFlags = validateQueryInput(snapshot, input, terrainSample);
  if (!inputFlags.ok) return inputFlags;
  const waveAdmission = resolveWaveAdmission(
    snapshot,
    input,
    inputFlags.value,
    mode,
    preparation,
    observe,
  );
  if (!waveAdmission.ok) return waveAdmission;
  const { flags, supportsWaves, excluded, cookedWaves } = waveAdmission.value;
  const wants: QueryWants = {
    location: (flags & F.ComputeLocation) !== 0,
    normal: (flags & F.ComputeNormal) !== 0,
    depth: (flags & F.ComputeDepth) !== 0,
    immersion: (flags & F.ComputeImmersionDepth) !== 0,
    velocity: (flags & F.ComputeVelocity) !== 0,
    waves: (flags & F.IncludeWaves) !== 0,
  };
  const bakedEnabled =
    mode === 'synchronous' &&
    Boolean(input.baked?.enabled && input.baked.componentValid && input.baked.dataValid);
  const baseSurface = resolveBaseSurface(
    snapshot,
    input,
    wants,
    mode,
    excluded,
    bakedEnabled,
    terrainSample,
    splinePreparation,
    observe,
  );
  if (!baseSurface.ok) return baseSurface;
  const state = baseSurface.value;
  if (bakedEnabled) {
    const baked = applyBakedFields(state, snapshot.asset.type, input, wants);
    if (!baked.ok) return baked;
  }
  const planeLocation: Vec3 = [
    input.positionM[0],
    excluded ? input.positionM[1] : state.planeY,
    input.positionM[2],
  ];
  const planeNormal = state.normal;
  const { surfaceY, waveInfo } = evaluateQueryWaves(
    snapshot,
    input,
    state,
    wants,
    flags,
    excluded,
    supportsWaves,
    cookedWaves,
    terrainSample,
    observe,
  );
  return ok(
    publishQueryResult(
      snapshot,
      input,
      state,
      wants,
      flags,
      excluded,
      supportsWaves,
      planeLocation,
      planeNormal,
      surfaceY,
      waveInfo,
      terrainSample,
    ),
  );
}
