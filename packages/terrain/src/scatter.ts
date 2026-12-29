import { err, ok, type Result, type TerrainError, type TerrainSource } from '@forgeax/engine-types';
import { type TerrainNormalMode, terrainHeight, terrainNormal } from './query.js';
import { terrainFailure } from './validation.js';

const MAX_SCATTER_CANDIDATE_CELLS = 4_194_304;

export interface TerrainScatterExclusion {
  /** Center `[x, z]` in world metres (or local metres when `origin` is omitted). */
  readonly center: readonly [number, number];
  /** Exclusion radius in metres (`>= 0`). */
  readonly radius: number;
}

export interface TerrainScatterBounds {
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
}

export interface TerrainScatterOptions {
  /** Average spacing between candidate jittered-grid cells in metres (`> 0`). */
  readonly spacing: number;
  /** Deterministic u32 seed for jitter, yaw, scale, and probability checks. Default `1`. */
  readonly seed?: number;
  /** Terrain entity `Transform.pos` `[x, y, z]` in world metres. Default `[0, 0, 0]`. */
  readonly origin?: readonly [number, number, number];
  /** Cell jitter fraction in `[0, 1]` (`0` = regular grid, `1` = full cell). Default `0.85`. */
  readonly jitter?: number;
  /** Optional candidate acceptance probability in `(0, 1]`. Default `1`. */
  readonly probability?: number;
  /** Optional author layer index filter (`0..source.layers.length - 1`). */
  readonly layerIndex?: number;
  /** Minimum interpolated layer weight in `[0, 1]` when `layerIndex` is set. Default `0.25`. */
  readonly minLayerWeight?: number;
  /** Maximum interpolated layer weight in `[0, 1]` when `layerIndex` is set. Default `1`. */
  readonly maxLayerWeight?: number;
  /** Minimum world height (m). Default `-Infinity`. */
  readonly minHeight?: number;
  /** Maximum world height (m). Default `Infinity`. */
  readonly maxHeight?: number;
  /** Minimum surface slope `1 - normal.y` in `[0, 1]`. Default `0`. */
  readonly minSlope?: number;
  /** Maximum surface slope `1 - normal.y` in `[0, 1]`. Default `1`. */
  readonly maxSlope?: number;
  /** Fraction in `[0, 1]` tilting local `+Y` toward the terrain normal. Default `0` (upright). */
  readonly alignToNormal?: number;
  /** Normal mode used for slope filtering and alignment. Default `'smooth'`. */
  readonly normalMode?: TerrainNormalMode;
  /** Apply deterministic random `[0, 2π)` yaw around the aligned up axis. Default `true`. */
  readonly randomYaw?: boolean;
  /** Uniform scale range `[min, max]` (`min > 0`, `max >= min`). Default `[1, 1]`. */
  readonly scaleRange?: readonly [number, number];
  /**
   * Optional independent vertical (`Y`) scale multiplier range `[min, max]` (`min > 0`, `max >= min`)
   * applied on top of `scaleRange` (e.g. grass/reed height variation without widening the footprint).
   * Default `[1, 1]`.
   */
  readonly scaleYRange?: readonly [number, number];
  /**
   * Optional spatially varying acceptance probability `(x, z, normal, layerWeight) => [0, 1]`
   * evaluated deterministically per grid cell (e.g. organic meadow patches or distance falloff).
   */
  readonly densityFn?: (
    x: number,
    z: number,
    normal: readonly [number, number, number],
    layerWeight: number,
  ) => number;
  /**
   * Optional final placement predicate `(placement) => boolean` (parity with `scatterOnMesh` and
   * `samplePoissonDisk2D`) for arbitrary road, river, or clearing exclusions without custom loops.
   */
  readonly accept?: (placement: TerrainScatterPlacement) => boolean;
  /**
   * When `layerIndex` is set and `true`, caps the upper end of `scaleRange` smoothly toward
   * `scaleRange[0]` as layer weight approaches `minLayerWeight`. Default `false`.
   */
  readonly weightAttenuatesScale?: boolean;
  /** Vertical offset in metres applied along world `+Y`. Default `0`. */
  readonly yOffset?: number;
  /** Optional world XZ rectangle restricting scatter extent. */
  readonly bounds?: TerrainScatterBounds;
  /** Optional circular XZ exclusion zones (e.g. paths, clearings, structures). */
  readonly exclude?: readonly TerrainScatterExclusion[];
  /** Hard cap on emitted placements (`>= 1`). Default `16384`. */
  readonly maxInstances?: number;
}

/**
 * Deterministic grounded placement directly consumable by `InstanceBatcher.add(p)` and
 * `Transform` (`{ pos, quat, scale }`).
 */
export interface TerrainScatterPlacement {
  readonly pos: readonly [number, number, number];
  readonly quat: readonly [number, number, number, number];
  readonly scale: readonly [number, number, number];
  readonly normal: readonly [number, number, number];
  readonly slope: number;
  readonly layerWeight: number;
}

interface NormalizedScatterConfig {
  readonly spacing: number;
  readonly seed: number;
  readonly origin: readonly [number, number, number];
  readonly jitter: number;
  readonly probability: number;
  readonly layerIndex: number | undefined;
  readonly minLayerWeight: number;
  readonly maxLayerWeight: number;
  readonly minHeight: number;
  readonly maxHeight: number;
  readonly minSlope: number;
  readonly maxSlope: number;
  readonly alignToNormal: number;
  readonly normalMode: TerrainNormalMode;
  readonly randomYaw: boolean;
  readonly scaleMin: number;
  readonly scaleMax: number;
  readonly scaleYMin: number;
  readonly scaleYMax: number;
  readonly weightAttenuatesScale: boolean;
  readonly yOffset: number;
  readonly bounds: TerrainScatterBounds;
  readonly exclude: readonly TerrainScatterExclusion[];
  readonly densityFn:
    | ((
        x: number,
        z: number,
        normal: readonly [number, number, number],
        layerWeight: number,
      ) => number)
    | undefined;
  readonly accept: ((placement: TerrainScatterPlacement) => boolean) | undefined;
  readonly maxInstances: number;
}

/** Coordinate-indexed 32-bit hash returning a uniform float in `[0, 1)`. */
function cellHash01(seed: number, cx: number, cz: number, channel: number): number {
  let h = (seed ^ Math.imul(cx | 0, 0x9e3779b1) ^ Math.imul(cz | 0, 0x85ebca77)) >>> 0;
  h = Math.imul(h ^ Math.imul(channel | 0, 0xc2b2ae3d), 0x27d4eb2d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Zero-allocation bilinear scalar lookup for one author layer weight at Terrain-local metres. */
function sampleLayerWeightScalar(
  source: TerrainSource,
  lx: number,
  lz: number,
  layerIndex: number,
): number {
  const layers = source.layers.length;
  if (layerIndex < 0 || layerIndex >= layers) return 0;
  const cols = source.columns;
  const u = Math.max(0, Math.min(lx / source.spacing, cols - 1));
  const v = Math.max(0, Math.min(lz / source.spacing, source.rows - 1));
  const ix = Math.min(Math.floor(u), cols - 2);
  const iz = Math.min(Math.floor(v), source.rows - 2);
  const a = u - ix;
  const b = v - iz;
  const w00 = source.weights[(iz * cols + ix) * layers + layerIndex] ?? 0;
  const w10 = source.weights[(iz * cols + ix + 1) * layers + layerIndex] ?? 0;
  const w01 = source.weights[((iz + 1) * cols + ix) * layers + layerIndex] ?? 0;
  const w11 = source.weights[((iz + 1) * cols + ix + 1) * layers + layerIndex] ?? 0;
  return w00 * (1 - a) * (1 - b) + w10 * a * (1 - b) + w01 * (1 - a) * b + w11 * a * b;
}

/** Composes local-Y yaw followed by shortest-arc tilt from `+Y` toward `normal` scaled by `align`. */
function placementQuat(
  normal: readonly [number, number, number],
  align: number,
  yaw: number,
): readonly [number, number, number, number] {
  const halfYaw = yaw * 0.5;
  const sy = Math.sin(halfYaw);
  const cy = Math.cos(halfYaw);
  if (align <= 1e-6) return [0, sy, 0, cy];
  const axisLen = Math.hypot(normal[2], normal[0]);
  if (axisLen <= 1e-6) return [0, sy, 0, cy];
  const fullAngle = Math.acos(Math.max(-1, Math.min(1, normal[1])));
  const halfTilt = fullAngle * align * 0.5;
  const st = Math.sin(halfTilt);
  const aw = Math.cos(halfTilt);
  const ax = (normal[2] / axisLen) * st;
  const az = (-normal[0] / axisLen) * st;
  return [ax * cy - az * sy, aw * sy, az * cy + ax * sy, aw * cy];
}

function validateExclusions(
  exclude: readonly TerrainScatterExclusion[] | undefined,
): Result<readonly TerrainScatterExclusion[], TerrainError> {
  if (exclude === undefined) return ok([]);
  for (const item of exclude) {
    if (
      !item ||
      !Array.isArray(item.center) ||
      item.center.length !== 2 ||
      !Number.isFinite(item.center[0]) ||
      !Number.isFinite(item.center[1]) ||
      !Number.isFinite(item.radius) ||
      item.radius < 0
    ) {
      return terrainFailure(
        'terrain-input-invalid',
        'exclude',
        'array of { center: [x, z], radius >= 0 } with finite numbers',
      );
    }
  }
  return ok(exclude);
}

function validateScatterNumericRange(
  low: number,
  high: number,
  minBound: number,
  maxBound: number,
  field: string,
): TerrainError | undefined {
  if (
    !Number.isFinite(low) ||
    !Number.isFinite(high) ||
    low < minBound ||
    high > maxBound ||
    low > high
  ) {
    return {
      code: 'terrain-input-invalid',
      expected: `ordered finite ${field} range within [${minBound}, ${maxBound}]`,
      hint: `ensure min <= max within [${minBound}, ${maxBound}]`,
      detail: { field, actual: [low, high] },
    };
  }
  return undefined;
}

function scatterFieldError(
  field: string,
  expected: string,
  actual: unknown,
  code: TerrainError['code'] = 'terrain-input-invalid',
): TerrainError {
  return { code, expected, hint: `provide a valid options.${field}`, detail: { field, actual } };
}

function validateScatterSamplingParams(options: TerrainScatterOptions): TerrainError | undefined {
  if (!Number.isFinite(options.spacing) || options.spacing <= 0)
    return scatterFieldError(
      'spacing',
      'positive finite scatter spacing in metres',
      options.spacing,
    );
  const jitter = options.jitter ?? 0.85;
  if (!Number.isFinite(jitter) || jitter < 0 || jitter > 1)
    return scatterFieldError('jitter', 'finite jitter fraction in [0, 1]', jitter);
  const prob = options.probability ?? 1;
  if (!Number.isFinite(prob) || prob <= 0 || prob > 1)
    return scatterFieldError('probability', 'finite probability in (0, 1]', prob);
  const align = options.alignToNormal ?? 0;
  if (!Number.isFinite(align) || align < 0 || align > 1)
    return scatterFieldError('alignToNormal', 'finite alignToNormal fraction in [0, 1]', align);
  if (options.seed !== undefined && !Number.isFinite(options.seed))
    return scatterFieldError('seed', 'finite numeric seed', options.seed);
  if (
    options.normalMode !== undefined &&
    options.normalMode !== 'smooth' &&
    options.normalMode !== 'triangle'
  )
    return scatterFieldError('normalMode', "'smooth' or 'triangle'", options.normalMode);
  return undefined;
}

function validateScatterLayerAndScale(
  source: TerrainSource,
  options: TerrainScatterOptions,
): TerrainError | undefined {
  const [sMin, sMax] = options.scaleRange ?? [1, 1];
  if (!Number.isFinite(sMin) || !Number.isFinite(sMax) || sMin <= 0 || sMax < sMin)
    return scatterFieldError(
      'scaleRange',
      'finite scaleRange [min, max] with 0 < min <= max',
      options.scaleRange,
    );
  const [syMin, syMax] = options.scaleYRange ?? [1, 1];
  if (!Number.isFinite(syMin) || !Number.isFinite(syMax) || syMin <= 0 || syMax < syMin)
    return scatterFieldError(
      'scaleYRange',
      'finite scaleYRange [min, max] with 0 < min <= max',
      options.scaleYRange,
    );
  if (options.densityFn !== undefined && typeof options.densityFn !== 'function')
    return scatterFieldError(
      'densityFn',
      'function (x, z, normal, layerWeight) => [0, 1]',
      options.densityFn,
    );
  if (options.accept !== undefined && typeof options.accept !== 'function')
    return scatterFieldError('accept', 'function (placement) => boolean', options.accept);
  if (
    options.layerIndex !== undefined &&
    (!Number.isInteger(options.layerIndex) ||
      options.layerIndex < 0 ||
      options.layerIndex >= source.layers.length)
  ) {
    return scatterFieldError(
      'layerIndex',
      `integer layerIndex in 0..${Math.max(0, source.layers.length - 1)}`,
      options.layerIndex,
      'terrain-layer-invalid',
    );
  }
  return undefined;
}

function validateScatterFilterParams(
  source: TerrainSource,
  options: TerrainScatterOptions,
): TerrainError | undefined {
  const slopeErr = validateScatterNumericRange(
    options.minSlope ?? 0,
    options.maxSlope ?? 1,
    0,
    1,
    'slope',
  );
  if (slopeErr !== undefined) return slopeErr;
  const minH = options.minHeight ?? -Infinity;
  const maxH = options.maxHeight ?? Infinity;
  if (Number.isNaN(minH) || Number.isNaN(maxH) || minH > maxH)
    return scatterFieldError('height', 'ordered non-NaN height range (minHeight <= maxHeight)', [
      minH,
      maxH,
    ]);
  const weightErr = validateScatterNumericRange(
    options.minLayerWeight ?? 0.25,
    options.maxLayerWeight ?? 1,
    0,
    1,
    'layerWeight',
  );
  return weightErr ?? validateScatterLayerAndScale(source, options);
}

function validateScatterSourceAndOrigin(
  source: TerrainSource,
  options: TerrainScatterOptions,
): TerrainError | undefined {
  if (
    !source ||
    source.columns < 2 ||
    source.rows < 2 ||
    !Number.isFinite(source.spacing) ||
    source.spacing <= 0
  )
    return scatterFieldError('source', 'valid TerrainSource', source);
  const origin = options.origin ?? [0, 0, 0];
  if (origin.length !== 3 || !origin.every(Number.isFinite))
    return scatterFieldError('origin', 'finite [x, y, z] terrain origin', origin);
  const yOffset = options.yOffset ?? 0;
  if (!Number.isFinite(yOffset))
    return scatterFieldError('yOffset', 'finite vertical offset in metres', yOffset);
  const maxInstances = options.maxInstances ?? 16384;
  if (!Number.isSafeInteger(maxInstances) || maxInstances < 1)
    return scatterFieldError('maxInstances', 'positive integer >= 1', maxInstances);
  return undefined;
}

function assembleScatterConfig(
  options: TerrainScatterOptions,
  origin: readonly [number, number, number],
  bounds: TerrainScatterBounds,
  exclude: readonly TerrainScatterExclusion[],
): NormalizedScatterConfig {
  const [scaleMin, scaleMax] = options.scaleRange ?? [1, 1];
  const [scaleYMin, scaleYMax] = options.scaleYRange ?? [1, 1];
  return {
    spacing: options.spacing,
    seed: (options.seed ?? 1) >>> 0,
    origin,
    jitter: options.jitter ?? 0.85,
    probability: options.probability ?? 1,
    layerIndex: options.layerIndex,
    minLayerWeight: options.minLayerWeight ?? 0.25,
    maxLayerWeight: options.maxLayerWeight ?? 1,
    minHeight: options.minHeight ?? -Infinity,
    maxHeight: options.maxHeight ?? Infinity,
    minSlope: options.minSlope ?? 0,
    maxSlope: options.maxSlope ?? 1,
    alignToNormal: options.alignToNormal ?? 0,
    normalMode: options.normalMode ?? 'smooth',
    randomYaw: options.randomYaw ?? true,
    scaleMin,
    scaleMax,
    scaleYMin,
    scaleYMax,
    weightAttenuatesScale: options.weightAttenuatesScale ?? false,
    yOffset: options.yOffset ?? 0,
    bounds,
    exclude,
    densityFn: options.densityFn,
    accept: options.accept,
    maxInstances: options.maxInstances ?? 16384,
  };
}

function resolveScatterBounds(
  source: TerrainSource,
  origin: readonly [number, number, number],
  reqBounds: TerrainScatterBounds | undefined,
): Result<TerrainScatterBounds, TerrainError> {
  if (
    reqBounds !== undefined &&
    (!Number.isFinite(reqBounds.minX) ||
      !Number.isFinite(reqBounds.minZ) ||
      !Number.isFinite(reqBounds.maxX) ||
      !Number.isFinite(reqBounds.maxZ) ||
      reqBounds.maxX < reqBounds.minX ||
      reqBounds.maxZ < reqBounds.minZ)
  ) {
    return terrainFailure(
      'terrain-input-invalid',
      'bounds',
      'finite ordered { minX, minZ, maxX, maxZ }',
    );
  }
  const terrainMinX = origin[0];
  const terrainMinZ = origin[2];
  const terrainMaxX = origin[0] + (source.columns - 1) * source.spacing;
  const terrainMaxZ = origin[2] + (source.rows - 1) * source.spacing;
  return ok({
    minX: Math.max(terrainMinX, reqBounds?.minX ?? terrainMinX),
    minZ: Math.max(terrainMinZ, reqBounds?.minZ ?? terrainMinZ),
    maxX: Math.min(terrainMaxX, reqBounds?.maxX ?? terrainMaxX),
    maxZ: Math.min(terrainMaxZ, reqBounds?.maxZ ?? terrainMaxZ),
  });
}

function normalizeScatterConfig(
  source: TerrainSource,
  options: TerrainScatterOptions,
): Result<NormalizedScatterConfig, TerrainError> {
  const err0 =
    validateScatterSourceAndOrigin(source, options) ??
    validateScatterSamplingParams(options) ??
    validateScatterFilterParams(source, options);
  if (err0 !== undefined) return err(err0);
  const origin = options.origin ?? [0, 0, 0];
  const exclRes = validateExclusions(options.exclude);
  if (!exclRes.ok) return exclRes;
  const boundsRes = resolveScatterBounds(source, origin, options.bounds);
  if (!boundsRes.ok) return boundsRes;
  return ok(assembleScatterConfig(options, origin, boundsRes.value, exclRes.value));
}

function isExcluded(wx: number, wz: number, exclude: readonly TerrainScatterExclusion[]): boolean {
  for (const zone of exclude) {
    const dx = wx - zone.center[0];
    const dz = wz - zone.center[1];
    if (dx * dx + dz * dz <= zone.radius * zone.radius) return true;
  }
  return false;
}

function sampleScatterScale(
  cfg: NormalizedScatterConfig,
  cx: number,
  cz: number,
  layerWeight: number,
): readonly [number, number, number] {
  let sMax = cfg.scaleMax;
  if (cfg.layerIndex !== undefined && cfg.weightAttenuatesScale) {
    const span = Math.max(1e-5, cfg.maxLayerWeight - cfg.minLayerWeight);
    const t = Math.max(0, Math.min(1, (layerWeight - cfg.minLayerWeight) / span));
    sMax = cfg.scaleMin + (cfg.scaleMax - cfg.scaleMin) * t;
  }
  const s = cfg.scaleMin + (sMax - cfg.scaleMin) * cellHash01(cfg.seed, cx, cz, 4);
  const syMult =
    cfg.scaleYMin === 1 && cfg.scaleYMax === 1
      ? 1
      : cfg.scaleYMin + (cfg.scaleYMax - cfg.scaleYMin) * cellHash01(cfg.seed, cx, cz, 6);
  return [s, s * syMult, s];
}

function passesScatterFilters(
  source: TerrainSource,
  cfg: NormalizedScatterConfig,
  cx: number,
  cz: number,
  lx: number,
  lz: number,
  wx: number,
  wz: number,
):
  | {
      readonly wy: number;
      readonly normal: readonly [number, number, number];
      readonly slope: number;
      readonly layerWeight: number;
    }
  | undefined {
  const localH = terrainHeight(source, lx, lz);
  if (localH === undefined) return undefined;
  const wy = cfg.origin[1] + localH;
  if (wy < cfg.minHeight || wy > cfg.maxHeight) return undefined;
  const normal = terrainNormal(source, lx, lz, cfg.normalMode);
  if (normal === undefined) return undefined;
  const slope = Math.max(0, Math.min(1, 1 - normal[1]));
  if (slope < cfg.minSlope || slope > cfg.maxSlope) return undefined;
  let layerWeight = 1;
  if (cfg.layerIndex !== undefined) {
    layerWeight = sampleLayerWeightScalar(source, lx, lz, cfg.layerIndex);
    if (layerWeight < cfg.minLayerWeight || layerWeight > cfg.maxLayerWeight) return undefined;
  }
  if (cfg.densityFn !== undefined) {
    const localDensity = cfg.densityFn(wx, wz, normal, layerWeight);
    if (!Number.isFinite(localDensity) || localDensity <= 0) return undefined;
    if (localDensity < 1 && cellHash01(cfg.seed, cx, cz, 5) >= localDensity) return undefined;
  }
  return { wy, normal, slope, layerWeight };
}

function evaluateScatterCell(
  source: TerrainSource,
  cfg: NormalizedScatterConfig,
  cx: number,
  cz: number,
): TerrainScatterPlacement | undefined {
  if (cfg.probability < 1 && cellHash01(cfg.seed, cx, cz, 0) >= cfg.probability) return undefined;
  const lx = (cx + 0.5 + (cellHash01(cfg.seed, cx, cz, 1) - 0.5) * cfg.jitter) * cfg.spacing;
  const lz = (cz + 0.5 + (cellHash01(cfg.seed, cx, cz, 2) - 0.5) * cfg.jitter) * cfg.spacing;
  const wx = cfg.origin[0] + lx;
  const wz = cfg.origin[2] + lz;
  if (
    wx < cfg.bounds.minX ||
    wx > cfg.bounds.maxX ||
    wz < cfg.bounds.minZ ||
    wz > cfg.bounds.maxZ ||
    isExcluded(wx, wz, cfg.exclude)
  ) {
    return undefined;
  }
  const hit = passesScatterFilters(source, cfg, cx, cz, lx, lz, wx, wz);
  if (hit === undefined) return undefined;
  const yaw = cfg.randomYaw ? cellHash01(cfg.seed, cx, cz, 3) * Math.PI * 2 : 0;
  const quat = placementQuat(hit.normal, cfg.alignToNormal, yaw);
  const scale = sampleScatterScale(cfg, cx, cz, hit.layerWeight);
  const placement: TerrainScatterPlacement = {
    pos: [wx, hit.wy + cfg.yOffset, wz],
    quat,
    scale,
    normal: hit.normal,
    slope: hit.slope,
    layerWeight: hit.layerWeight,
  };
  if (cfg.accept !== undefined && !cfg.accept(placement)) return undefined;
  return placement;
}

/**
 * Generates deterministic, grounded prop/foliage placements over a Terrain surface filtered by
 * layer weight, world elevation, slope, bounds, and circular exclusion zones.
 *
 * Each placement returns `{ pos, quat, scale, normal, slope, layerWeight }` and plugs directly
 * into `InstanceBatcher.add(p)` or ECS `Transform` spawning.
 */
export function scatterOnTerrain(
  source: TerrainSource,
  options: TerrainScatterOptions,
): Result<readonly TerrainScatterPlacement[], TerrainError> {
  const cfgRes = normalizeScatterConfig(source, options);
  if (!cfgRes.ok) return cfgRes;
  const cfg = cfgRes.value;
  if (cfg.bounds.maxX < cfg.bounds.minX || cfg.bounds.maxZ < cfg.bounds.minZ) return ok([]);

  const minCellX = Math.floor((cfg.bounds.minX - cfg.origin[0]) / cfg.spacing);
  const maxCellX = Math.floor((cfg.bounds.maxX - cfg.origin[0]) / cfg.spacing);
  const minCellZ = Math.floor((cfg.bounds.minZ - cfg.origin[2]) / cfg.spacing);
  const maxCellZ = Math.floor((cfg.bounds.maxZ - cfg.origin[2]) / cfg.spacing);
  const candidateCells = (maxCellX - minCellX + 1) * (maxCellZ - minCellZ + 1);
  if (!Number.isFinite(candidateCells) || candidateCells > MAX_SCATTER_CANDIDATE_CELLS) {
    return terrainFailure(
      'terrain-input-invalid',
      'spacing',
      `scatter candidate grid <= ${MAX_SCATTER_CANDIDATE_CELLS} cells`,
      { spacing: cfg.spacing, candidateCells },
    );
  }

  const out: TerrainScatterPlacement[] = [];
  for (let cz = minCellZ; cz <= maxCellZ; cz++) {
    for (let cx = minCellX; cx <= maxCellX; cx++) {
      if (out.length >= cfg.maxInstances) return ok(out);
      const placement = evaluateScatterCell(source, cfg, cx, cz);
      if (placement !== undefined) out.push(placement);
    }
  }
  return ok(out);
}
