// @forgeax/engine-geometry - Deterministic geometric point distribution primitives.
//
// Pure general-purpose sampling (Bridson 2D Poisson-disk blue noise and
// area-weighted triangle-mesh surface scattering). Zero domain presets.

import { type AssetError, err, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import { geometryError } from './contour';
import {
  basisToQuaternion,
  buildAlignedBasis,
  composeBasisMat4,
  resolveTransformScale,
} from './frame-arrays';
import { copyMeshAttribute } from './mesh-storage';
import {
  type EllipsoidLobe,
  evaluateLobeFieldSdfAndGrad,
  evaluateSingleLobeSdf,
  type PreparedEllipsoidLobe,
  prepareEllipsoidLobes,
} from './normal-transfer';

const EPSILON = 1e-8;
const MAX_DENSE_GRID_CELLS = 4_000_000;

/** Options for `samplePoissonDisk2D`. */
export interface PoissonDisk2DOptions {
  /** Rectangular X span `[-width/2, +width/2]` (finite, `> 0`). Required unless `radius` is set. */
  readonly width?: number;
  /** Rectangular Z span `[-depth/2, +depth/2]` (finite, `> 0`). Required unless `radius` is set. */
  readonly depth?: number;
  /** Circular disk radius around `(0, 0)` (finite, `> 0`). May be combined with `width`/`depth`. */
  readonly radius?: number;
  /** Minimum Euclidean separation between any two points (finite, `> 0`). */
  readonly minDistance: number;
  /** Deterministic PRNG seed (default `1`). */
  readonly seed?: number;
  /** Optional acceptance filter `(x, z) => boolean`. */
  readonly accept?: (x: number, z: number) => boolean;
  /** Optional upper limit on returned points (integer `>= 1`). */
  readonly maxPoints?: number;
  /** Candidate draws per active point (integer `>= 1`, default `30`). */
  readonly attempts?: number;
}

/** One point sampled on a triangle `MeshAsset` by `scatterOnMesh`. */
export interface SurfaceScatterPoint {
  readonly position: readonly [number, number, number];
  readonly normal: readonly [number, number, number];
  readonly uv: readonly [number, number];
}

/** Options for `scatterOnMesh`. */
export interface ScatterOnMeshOptions {
  /** Target number of surface samples (integer `>= 0`). */
  readonly count: number;
  /** Optional minimum 3D Euclidean separation between samples (finite, `> 0`). */
  readonly minDistance?: number;
  /** Deterministic PRNG seed (default `1`). */
  readonly seed?: number;
  /** Optional slope filter: minimum `dot(normal, [0, 1, 0])` in `[-1, 1]`. */
  readonly minUpDot?: number;
  /** Optional minimum Y coordinate filter (finite). */
  readonly minY?: number;
  /** Optional maximum Y coordinate filter (finite, `>= minY` if both given). */
  readonly maxY?: number;
  /** Optional predicate receiving each candidate sample. */
  readonly accept?: (point: SurfaceScatterPoint) => boolean;
  /** Optional offset in meters applied along the sample normal (finite, default `0`). */
  readonly normalOffset?: number;
  /** Maximum attempts per requested sample when filters or `minDistance` reject candidates (default `16`). */
  readonly maxAttemptsPerSample?: number;
}

/** One point sampled on the outer visible hull of a smooth-union ellipsoid lobe field. */
export interface LobeFieldScatterPoint {
  readonly position: readonly [number, number, number];
  readonly normal: readonly [number, number, number];
  readonly lobeIndex: number;
}

/** Options for `scatterOnLobeField`. */
export interface ScatterOnLobeFieldOptions {
  /** Target number of outer-hull surface samples (integer `>= 0`). */
  readonly count: number;
  /** Smooth-union fillet radius in meters (`>= 0`, default `0.25`). */
  readonly smoothness?: number;
  /** Optional minimum 3D Euclidean separation between samples (finite, `> 0`). */
  readonly minDistance?: number;
  /** Deterministic PRNG seed (default `1`). */
  readonly seed?: number;
  /** Optional slope filter: minimum `dot(normal, [0, 1, 0])` in `[-1, 1]`. */
  readonly minUpDot?: number;
  /** Optional minimum Y coordinate filter (finite). */
  readonly minY?: number;
  /** Optional maximum Y coordinate filter (finite, `>= minY` if both given). */
  readonly maxY?: number;
  /** Optional offset in meters applied along the outward normal (finite, default `0`). */
  readonly normalOffset?: number;
  /** Optional predicate receiving each candidate sample. */
  readonly accept?: (point: LobeFieldScatterPoint) => boolean;
  /** Maximum attempts per requested sample when filters or interior rejections occur (default `24`). */
  readonly maxAttemptsPerSample?: number;
}

/** Options for converting a surface `{ position, normal }` frame into a 4x4 matrix or TRS transform. */
export interface SurfaceFrameTransformOptions {
  /** Uniform or per-axis `[sx, sy, sz]` scale (default `1`). */
  readonly scale?: number | readonly [number, number, number];
  /** Local axis aligned to `point.normal`: `'z'` (default) or `'y'`. */
  readonly alignAxis?: 'y' | 'z';
  /** Optional roll angle in radians around the aligned axis (default `0`). */
  readonly rollRad?: number;
  /** Optional world-space up hint `[x, y, z]` (default `[0, 1, 0]`, pole-singularity guarded). */
  readonly upHint?: readonly [number, number, number];
}

/** Position, unit quaternion `[x, y, z, w]`, and scale derived from a surface frame. */
export interface SurfaceFrameTrs {
  readonly position: readonly [number, number, number];
  readonly rotation: readonly [number, number, number, number];
  readonly scale: readonly [number, number, number];
}

function createMulberry32(seed: number): () => number {
  let state = Math.trunc(seed) >>> 0 || 1;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface ValidatedPoissonDomain {
  readonly halfW: number;
  readonly halfD: number;
  readonly radiusSq: number | undefined;
  readonly minDistance: number;
  readonly seed: number;
  readonly maxPoints: number;
  readonly attempts: number;
  readonly accept: ((x: number, z: number) => boolean) | undefined;
}

function isFinitePositive(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}

function validatePoissonBounds(
  options: PoissonDisk2DOptions,
  op: string,
): Result<
  { readonly halfW: number; readonly halfD: number; readonly radiusSq: number | undefined },
  AssetError
> {
  const hasRect = options.width !== undefined || options.depth !== undefined;
  const hasRadius = options.radius !== undefined;
  if (!hasRect && !hasRadius) {
    return err(
      geometryError('domain', 'provide either radius or both width and depth', { operation: op }),
    );
  }
  if (hasRect && (!isFinitePositive(options.width) || !isFinitePositive(options.depth))) {
    return err(
      geometryError('width/depth', 'both width and depth must be finite and positive', {
        operation: op,
      }),
    );
  }
  if (hasRadius && !isFinitePositive(options.radius)) {
    return err(geometryError('radius', 'must be finite and positive', { operation: op }));
  }
  const radius = options.radius;
  const halfW =
    options.width !== undefined
      ? Math.min(options.width * 0.5, radius ?? Infinity)
      : (radius as number);
  const halfD =
    options.depth !== undefined
      ? Math.min(options.depth * 0.5, radius ?? Infinity)
      : (radius as number);
  return ok({ halfW, halfD, radiusSq: radius !== undefined ? radius * radius : undefined });
}

function validatePoissonOptions(
  options: PoissonDisk2DOptions,
): Result<ValidatedPoissonDomain, AssetError> {
  const op = 'samplePoissonDisk2D';
  if (!isFinitePositive(options.minDistance)) {
    return err(geometryError('minDistance', 'must be finite and positive', { operation: op }));
  }
  const boundsRes = validatePoissonBounds(options, op);
  if (!boundsRes.ok) return boundsRes;

  const seed = options.seed ?? 1;
  if (!Number.isFinite(seed)) {
    return err(geometryError('seed', 'must be finite', { operation: op }));
  }
  const maxPoints = options.maxPoints ?? Number.MAX_SAFE_INTEGER;
  if (
    options.maxPoints !== undefined &&
    (!Number.isSafeInteger(options.maxPoints) || options.maxPoints < 1)
  ) {
    return err(geometryError('maxPoints', 'must be an integer >= 1', { operation: op }));
  }
  const attempts = options.attempts ?? 30;
  if (!Number.isSafeInteger(attempts) || attempts < 1) {
    return err(geometryError('attempts', 'must be an integer >= 1', { operation: op }));
  }

  return ok({
    ...boundsRes.value,
    minDistance: options.minDistance,
    seed,
    maxPoints,
    attempts,
    accept: options.accept,
  });
}

interface Grid2D {
  readonly cols: number;
  readonly rows: number;
  readonly dense: Int32Array | undefined;
  readonly sparse: Map<string, number> | undefined;
}

function createGrid2D(cols: number, rows: number): Grid2D {
  const total = cols * rows;
  if (total <= MAX_DENSE_GRID_CELLS) {
    return { cols, rows, dense: new Int32Array(total).fill(-1), sparse: undefined };
  }
  return { cols, rows, dense: undefined, sparse: new Map<string, number>() };
}

function grid2DGet(grid: Grid2D, cx: number, cz: number): number {
  if (grid.dense !== undefined) return grid.dense[cz * grid.cols + cx] as number;
  return grid.sparse?.get(`${cx},${cz}`) ?? -1;
}

function grid2DSet(grid: Grid2D, cx: number, cz: number, idx: number): void {
  if (grid.dense !== undefined) {
    grid.dense[cz * grid.cols + cx] = idx;
  } else {
    grid.sparse?.set(`${cx},${cz}`, idx);
  }
}

function fitsPoissonGrid(
  x: number,
  z: number,
  cx: number,
  cz: number,
  minDistSq: number,
  grid: Grid2D,
  points: readonly (readonly [number, number])[],
): boolean {
  const minX = Math.max(0, cx - 2);
  const maxX = Math.min(grid.cols - 1, cx + 2);
  const minZ = Math.max(0, cz - 2);
  const maxZ = Math.min(grid.rows - 1, cz + 2);
  for (let gz = minZ; gz <= maxZ; gz++) {
    for (let gx = minX; gx <= maxX; gx++) {
      const idx = grid2DGet(grid, gx, gz);
      if (idx < 0) continue;
      const existing = points[idx] as readonly [number, number];
      const dx = x - existing[0];
      const dz = z - existing[1];
      if (dx * dx + dz * dz < minDistSq) return false;
    }
  }
  return true;
}

function inPoissonDomain(x: number, z: number, cfg: ValidatedPoissonDomain): boolean {
  if (x < -cfg.halfW || x > cfg.halfW || z < -cfg.halfD || z > cfg.halfD) return false;
  if (cfg.radiusSq !== undefined && x * x + z * z > cfg.radiusSq) return false;
  if (cfg.accept !== undefined && !cfg.accept(x, z)) return false;
  return true;
}

function findInitialPoissonSeed(
  cfg: ValidatedPoissonDomain,
  rng: () => number,
): readonly [number, number] | undefined {
  const maxTries = Math.max(cfg.attempts * 4, 128);
  for (let i = 0; i < maxTries; i++) {
    const x = (rng() * 2 - 1) * cfg.halfW;
    const z = (rng() * 2 - 1) * cfg.halfD;
    if (inPoissonDomain(x, z, cfg)) return [x, z];
  }
  return undefined;
}

/**
 * Deterministic Bridson 2D Poisson-disk blue-noise sampler in the XZ plane.
 * Supports rectangular (`width`, `depth`) and/or circular (`radius`) domains,
 * optional `accept` mask, and optional `maxPoints` cap.
 */
export function samplePoissonDisk2D(
  options: PoissonDisk2DOptions,
): Result<readonly (readonly [number, number])[], AssetError> {
  const cfgRes = validatePoissonOptions(options);
  if (!cfgRes.ok) return cfgRes;
  const cfg = cfgRes.value;
  const rng = createMulberry32(cfg.seed);

  const first = findInitialPoissonSeed(cfg, rng);
  if (first === undefined) return ok([]);

  const cellSize = cfg.minDistance / Math.SQRT2;
  const invCellSize = 1 / cellSize;
  const cols = Math.max(1, Math.ceil(cfg.halfW * 2 * invCellSize) + 1);
  const rows = Math.max(1, Math.ceil(cfg.halfD * 2 * invCellSize) + 1);
  const grid = createGrid2D(cols, rows);
  const minDistSq = cfg.minDistance * cfg.minDistance;

  const points: (readonly [number, number])[] = [first];
  const active: number[] = [0];
  grid2DSet(
    grid,
    Math.floor((first[0] + cfg.halfW) * invCellSize),
    Math.floor((first[1] + cfg.halfD) * invCellSize),
    0,
  );

  while (active.length > 0 && points.length < cfg.maxPoints) {
    const activeSlot = Math.floor(rng() * active.length);
    const origin = points[active[activeSlot] as number] as readonly [number, number];
    let found = false;

    for (let k = 0; k < cfg.attempts; k++) {
      const angle = rng() * Math.PI * 2;
      const dist = cfg.minDistance * (1 + rng());
      const x = origin[0] + Math.cos(angle) * dist;
      const z = origin[1] + Math.sin(angle) * dist;
      if (!inPoissonDomain(x, z, cfg)) continue;

      const cx = Math.floor((x + cfg.halfW) * invCellSize);
      const cz = Math.floor((z + cfg.halfD) * invCellSize);
      if (!fitsPoissonGrid(x, z, cx, cz, minDistSq, grid, points)) continue;

      const idx = points.length;
      points.push([x, z]);
      active.push(idx);
      grid2DSet(grid, cx, cz, idx);
      found = true;
      break;
    }

    if (!found) {
      const last = active.pop() as number;
      if (activeSlot < active.length) active[activeSlot] = last;
    }
  }
  return ok(points);
}

interface ValidatedScatterOptions {
  readonly count: number;
  readonly minDistance: number | undefined;
  readonly seed: number;
  readonly minUpDot: number | undefined;
  readonly minY: number | undefined;
  readonly maxY: number | undefined;
  readonly normalOffset: number;
  readonly accept: ((point: SurfaceScatterPoint) => boolean) | undefined;
  readonly maxAttemptsPerSample: number;
}

function validateScatterFilters(
  options: {
    readonly minUpDot?: number;
    readonly minY?: number;
    readonly maxY?: number;
    readonly normalOffset?: number;
  },
  op: string,
): Result<number, AssetError> {
  if (
    options.minUpDot !== undefined &&
    (!Number.isFinite(options.minUpDot) || options.minUpDot < -1 || options.minUpDot > 1)
  ) {
    return err(geometryError('minUpDot', 'must be finite and in [-1, 1]', { operation: op }));
  }
  if (options.minY !== undefined && !Number.isFinite(options.minY)) {
    return err(geometryError('minY', 'must be finite', { operation: op }));
  }
  if (options.maxY !== undefined && !Number.isFinite(options.maxY)) {
    return err(geometryError('maxY', 'must be finite', { operation: op }));
  }
  if (options.minY !== undefined && options.maxY !== undefined && options.minY > options.maxY) {
    return err(geometryError('minY', 'must be <= maxY', { operation: op }));
  }
  const normalOffset = options.normalOffset ?? 0;
  if (!Number.isFinite(normalOffset)) {
    return err(geometryError('normalOffset', 'must be finite', { operation: op }));
  }
  return ok(normalOffset);
}

function validateScatterOptions(
  options: ScatterOnMeshOptions,
): Result<ValidatedScatterOptions, AssetError> {
  const op = 'scatterOnMesh';
  if (!Number.isSafeInteger(options.count) || options.count < 0) {
    return err(geometryError('count', 'must be an integer >= 0', { operation: op }));
  }
  if (options.minDistance !== undefined && !isFinitePositive(options.minDistance)) {
    return err(geometryError('minDistance', 'must be finite and positive', { operation: op }));
  }
  const seed = options.seed ?? 1;
  if (!Number.isFinite(seed)) {
    return err(geometryError('seed', 'must be finite', { operation: op }));
  }
  const filterRes = validateScatterFilters(options, op);
  if (!filterRes.ok) return filterRes;

  const maxAttemptsPerSample = options.maxAttemptsPerSample ?? 16;
  if (!Number.isSafeInteger(maxAttemptsPerSample) || maxAttemptsPerSample < 1) {
    return err(geometryError('maxAttemptsPerSample', 'must be an integer >= 1', { operation: op }));
  }
  return ok({
    count: options.count,
    minDistance: options.minDistance,
    seed,
    minUpDot: options.minUpDot,
    minY: options.minY,
    maxY: options.maxY,
    normalOffset: filterRes.value,
    accept: options.accept,
    maxAttemptsPerSample,
  });
}

interface TriangleSurfaceData {
  readonly positions: Float32Array;
  readonly normals: Float32Array | undefined;
  readonly uvs: Float32Array | undefined;
  readonly indices: Uint16Array | Uint32Array | undefined;
  readonly triCount: number;
  readonly cdf: Float64Array;
  readonly totalArea: number;
}

function prepareTriangleSurface(surface: MeshAsset): Result<TriangleSurfaceData, AssetError> {
  const op = 'scatterOnMesh';
  const positions = copyMeshAttribute(surface, 'position');
  if (positions === undefined || positions.length < 9 || positions.length % 3 !== 0) {
    return err(
      geometryError('surface', 'surface must contain at least one triangle of 3D positions', {
        operation: op,
      }),
    );
  }
  const vertexCount = positions.length / 3;
  const indices = surface.indices;
  const indexCount = indices !== undefined ? indices.length : vertexCount;
  if (indexCount < 3 || indexCount % 3 !== 0) {
    return err(
      geometryError('surface', 'surface topology must be a triangle list', { operation: op }),
    );
  }
  const triCount = indexCount / 3;
  const cdf = new Float64Array(triCount);
  let totalArea = 0;

  for (let t = 0; t < triCount; t++) {
    const i0 = indices !== undefined ? (indices[t * 3] as number) : t * 3;
    const i1 = indices !== undefined ? (indices[t * 3 + 1] as number) : t * 3 + 1;
    const i2 = indices !== undefined ? (indices[t * 3 + 2] as number) : t * 3 + 2;
    if (i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) {
      return err(geometryError('surface', 'triangle index out of bounds', { operation: op }));
    }
    const p0x = positions[i0 * 3] as number;
    const p0y = positions[i0 * 3 + 1] as number;
    const p0z = positions[i0 * 3 + 2] as number;
    const e1x = (positions[i1 * 3] as number) - p0x;
    const e1y = (positions[i1 * 3 + 1] as number) - p0y;
    const e1z = (positions[i1 * 3 + 2] as number) - p0z;
    const e2x = (positions[i2 * 3] as number) - p0x;
    const e2y = (positions[i2 * 3 + 1] as number) - p0y;
    const e2z = (positions[i2 * 3 + 2] as number) - p0z;
    const cx = e1y * e2z - e1z * e2y;
    const cy = e1z * e2x - e1x * e2z;
    const cz = e1x * e2y - e1y * e2x;
    const area = 0.5 * Math.hypot(cx, cy, cz);
    if (Number.isFinite(area) && area > 0) totalArea += area;
    cdf[t] = totalArea;
  }

  return ok({
    positions,
    normals: copyMeshAttribute(surface, 'normal'),
    uvs: copyMeshAttribute(surface, 'uv'),
    indices,
    triCount,
    cdf,
    totalArea,
  });
}

function selectTriangleByArea(cdf: Float64Array, target: number): number {
  let lo = 0;
  let hi = cdf.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((cdf[mid] as number) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function sampleTrianglePoint(
  surf: TriangleSurfaceData,
  triIndex: number,
  w0: number,
  w1: number,
  w2: number,
): SurfaceScatterPoint {
  const i0 = surf.indices !== undefined ? (surf.indices[triIndex * 3] as number) : triIndex * 3;
  const i1 =
    surf.indices !== undefined ? (surf.indices[triIndex * 3 + 1] as number) : triIndex * 3 + 1;
  const i2 =
    surf.indices !== undefined ? (surf.indices[triIndex * 3 + 2] as number) : triIndex * 3 + 2;

  const p0x = surf.positions[i0 * 3] as number;
  const p0y = surf.positions[i0 * 3 + 1] as number;
  const p0z = surf.positions[i0 * 3 + 2] as number;
  const p1x = surf.positions[i1 * 3] as number;
  const p1y = surf.positions[i1 * 3 + 1] as number;
  const p1z = surf.positions[i1 * 3 + 2] as number;
  const p2x = surf.positions[i2 * 3] as number;
  const p2y = surf.positions[i2 * 3 + 1] as number;
  const p2z = surf.positions[i2 * 3 + 2] as number;

  const position: readonly [number, number, number] = [
    p0x * w0 + p1x * w1 + p2x * w2,
    p0y * w0 + p1y * w1 + p2y * w2,
    p0z * w0 + p1z * w1 + p2z * w2,
  ];

  let nx: number;
  let ny: number;
  let nz: number;
  if (surf.normals !== undefined) {
    nx =
      (surf.normals[i0 * 3] as number) * w0 +
      (surf.normals[i1 * 3] as number) * w1 +
      (surf.normals[i2 * 3] as number) * w2;
    ny =
      (surf.normals[i0 * 3 + 1] as number) * w0 +
      (surf.normals[i1 * 3 + 1] as number) * w1 +
      (surf.normals[i2 * 3 + 1] as number) * w2;
    nz =
      (surf.normals[i0 * 3 + 2] as number) * w0 +
      (surf.normals[i1 * 3 + 2] as number) * w1 +
      (surf.normals[i2 * 3 + 2] as number) * w2;
  } else {
    const e1x = p1x - p0x;
    const e1y = p1y - p0y;
    const e1z = p1z - p0z;
    const e2x = p2x - p0x;
    const e2y = p2y - p0y;
    const e2z = p2z - p0z;
    nx = e1y * e2z - e1z * e2y;
    ny = e1z * e2x - e1x * e2z;
    nz = e1x * e2y - e1y * e2x;
  }
  const nLen = Math.hypot(nx, ny, nz);
  const normal: readonly [number, number, number] =
    nLen > EPSILON ? [nx / nLen, ny / nLen, nz / nLen] : [0, 1, 0];

  const uv: readonly [number, number] =
    surf.uvs !== undefined
      ? [
          (surf.uvs[i0 * 2] as number) * w0 +
            (surf.uvs[i1 * 2] as number) * w1 +
            (surf.uvs[i2 * 2] as number) * w2,
          (surf.uvs[i0 * 2 + 1] as number) * w0 +
            (surf.uvs[i1 * 2 + 1] as number) * w1 +
            (surf.uvs[i2 * 2 + 1] as number) * w2,
        ]
      : [0, 0];

  return { position, normal, uv };
}

function fitsSpatialHash3D(
  pos: readonly [number, number, number],
  minDistSq: number,
  invCell: number,
  cells: Map<string, number[]>,
  accepted: readonly { readonly position: readonly [number, number, number] }[],
): boolean {
  const gx = Math.floor(pos[0] * invCell);
  const gy = Math.floor(pos[1] * invCell);
  const gz = Math.floor(pos[2] * invCell);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = cells.get(`${gx + dx},${gy + dy},${gz + dz}`);
        if (list === undefined) continue;
        for (let k = 0; k < list.length; k++) {
          const other = (
            accepted[list[k] as number] as { readonly position: readonly [number, number, number] }
          ).position;
          const vx = pos[0] - other[0];
          const vy = pos[1] - other[1];
          const vz = pos[2] - other[2];
          if (vx * vx + vy * vy + vz * vz < minDistSq) return false;
        }
      }
    }
  }
  return true;
}

function insertSpatialHash3D(
  pos: readonly [number, number, number],
  index: number,
  invCell: number,
  cells: Map<string, number[]>,
): void {
  const key = `${Math.floor(pos[0] * invCell)},${Math.floor(pos[1] * invCell)},${Math.floor(pos[2] * invCell)}`;
  let list = cells.get(key);
  if (list === undefined) {
    list = [];
    cells.set(key, list);
  }
  list.push(index);
}

function passesScatterFilters(point: SurfaceScatterPoint, cfg: ValidatedScatterOptions): boolean {
  if (cfg.minY !== undefined && point.position[1] < cfg.minY) return false;
  if (cfg.maxY !== undefined && point.position[1] > cfg.maxY) return false;
  if (cfg.minUpDot !== undefined && point.normal[1] < cfg.minUpDot) return false;
  if (cfg.accept !== undefined && !cfg.accept(point)) return false;
  return true;
}

/**
 * Deterministically distribute area-weighted points across a triangle `MeshAsset`
 * surface (equivalent to Blender's Distribute Points on Faces), with optional
 * 3D `minDistance` separation, slope (`minUpDot`), height (`minY`/`maxY`), and
 * custom `accept` filters.
 */
export function scatterOnMesh(
  surface: MeshAsset,
  options: ScatterOnMeshOptions,
): Result<readonly SurfaceScatterPoint[], AssetError> {
  const cfgRes = validateScatterOptions(options);
  if (!cfgRes.ok) return cfgRes;
  const cfg = cfgRes.value;

  const surfRes = prepareTriangleSurface(surface);
  if (!surfRes.ok) return surfRes;
  const surf = surfRes.value;

  if (cfg.count === 0 || !(surf.totalArea > 0)) return ok([]);

  const rng = createMulberry32(cfg.seed);
  const results: SurfaceScatterPoint[] = [];
  const minDistSq = cfg.minDistance !== undefined ? cfg.minDistance * cfg.minDistance : 0;
  const invCell = cfg.minDistance !== undefined ? 1 / cfg.minDistance : 0;
  const hash = cfg.minDistance !== undefined ? new Map<string, number[]>() : undefined;
  const maxAttempts = cfg.count * cfg.maxAttemptsPerSample;

  for (let attempt = 0; attempt < maxAttempts && results.length < cfg.count; attempt++) {
    const tri = selectTriangleByArea(surf.cdf, rng() * surf.totalArea);
    const r1 = Math.sqrt(rng());
    const r2 = rng();
    const rawPoint = sampleTrianglePoint(surf, tri, 1 - r1, r1 * (1 - r2), r1 * r2);
    const point: SurfaceScatterPoint =
      cfg.normalOffset !== 0
        ? {
            position: [
              rawPoint.position[0] + rawPoint.normal[0] * cfg.normalOffset,
              rawPoint.position[1] + rawPoint.normal[1] * cfg.normalOffset,
              rawPoint.position[2] + rawPoint.normal[2] * cfg.normalOffset,
            ],
            normal: rawPoint.normal,
            uv: rawPoint.uv,
          }
        : rawPoint;

    if (!passesScatterFilters(point, cfg)) continue;
    if (
      hash !== undefined &&
      !fitsSpatialHash3D(point.position, minDistSq, invCell, hash, results)
    ) {
      continue;
    }

    const idx = results.length;
    results.push(point);
    if (hash !== undefined) insertSpatialHash3D(point.position, idx, invCell, hash);
  }
  return ok(results);
}

interface ValidatedLobeScatterOptions {
  readonly count: number;
  readonly smoothness: number;
  readonly minDistance: number | undefined;
  readonly seed: number;
  readonly minUpDot: number | undefined;
  readonly minY: number | undefined;
  readonly maxY: number | undefined;
  readonly normalOffset: number;
  readonly accept: ((point: LobeFieldScatterPoint) => boolean) | undefined;
  readonly maxAttemptsPerSample: number;
}

function validateLobeScatterOptions(
  options: ScatterOnLobeFieldOptions,
): Result<ValidatedLobeScatterOptions, AssetError> {
  const op = 'scatterOnLobeField';
  if (!Number.isSafeInteger(options.count) || options.count < 0) {
    return err(geometryError('count', 'must be an integer >= 0', { operation: op }));
  }
  const smoothness = options.smoothness ?? 0.25;
  if (!Number.isFinite(smoothness) || smoothness < 0) {
    return err(geometryError('smoothness', 'must be finite and >= 0', { operation: op }));
  }
  if (options.minDistance !== undefined && !isFinitePositive(options.minDistance)) {
    return err(geometryError('minDistance', 'must be finite and positive', { operation: op }));
  }
  const seed = options.seed ?? 1;
  if (!Number.isFinite(seed)) {
    return err(geometryError('seed', 'must be finite', { operation: op }));
  }
  const filterRes = validateScatterFilters(options, op);
  if (!filterRes.ok) return filterRes;

  const maxAttemptsPerSample = options.maxAttemptsPerSample ?? 24;
  if (!Number.isSafeInteger(maxAttemptsPerSample) || maxAttemptsPerSample < 1) {
    return err(geometryError('maxAttemptsPerSample', 'must be an integer >= 1', { operation: op }));
  }
  return ok({
    count: options.count,
    smoothness,
    minDistance: options.minDistance,
    seed,
    minUpDot: options.minUpDot,
    minY: options.minY,
    maxY: options.maxY,
    normalOffset: filterRes.value,
    accept: options.accept,
    maxAttemptsPerSample,
  });
}

function buildLobeAreaCdf(lobes: readonly PreparedEllipsoidLobe[]): {
  readonly cdf: Float64Array;
  readonly totalArea: number;
} {
  const p = 1.6075;
  const invP = 1 / p;
  const cdf = new Float64Array(lobes.length);
  let totalArea = 0;
  for (let i = 0; i < lobes.length; i++) {
    const l = lobes[i] as PreparedEllipsoidLobe;
    const term = ((l.rx * l.ry) ** p + (l.rx * l.rz) ** p + (l.ry * l.rz) ** p) / 3;
    totalArea += 4 * Math.PI * term ** invP;
    cdf[i] = totalArea;
  }
  return { cdf, totalArea };
}

function isBuriedInOtherLobe(
  px: number,
  py: number,
  pz: number,
  selfIndex: number,
  lobes: readonly PreparedEllipsoidLobe[],
): boolean {
  for (let j = 0; j < lobes.length; j++) {
    if (j === selfIndex) continue;
    if (evaluateSingleLobeSdf(px, py, pz, lobes[j] as PreparedEllipsoidLobe) < -1e-6) {
      return true;
    }
  }
  return false;
}

function projectToOuterHull(
  p0x: number,
  p0y: number,
  p0z: number,
  lobeIndex: number,
  lobes: readonly PreparedEllipsoidLobe[],
  smoothness: number,
  normalOffset: number,
): LobeFieldScatterPoint | undefined {
  if (isBuriedInOtherLobe(p0x, p0y, p0z, lobeIndex, lobes)) return undefined;

  const lobe = lobes[lobeIndex] as PreparedEllipsoidLobe;
  const maxStep = Math.max(lobe.rx, lobe.ry, lobe.rz, smoothness) * 0.5;
  let px = p0x;
  let py = p0y;
  let pz = p0z;
  let evalRes = evaluateLobeFieldSdfAndGrad(px, py, pz, lobes, smoothness);

  for (let iter = 0; iter < 10 && Math.abs(evalRes.value) > 1e-5; iter++) {
    const g2 = evalRes.gx * evalRes.gx + evalRes.gy * evalRes.gy + evalRes.gz * evalRes.gz;
    if (!(g2 > 1e-10)) return undefined;
    const step = Math.max(-maxStep, Math.min(maxStep, evalRes.value / g2));
    px -= step * evalRes.gx;
    py -= step * evalRes.gy;
    pz -= step * evalRes.gz;
    evalRes = evaluateLobeFieldSdfAndGrad(px, py, pz, lobes, smoothness);
  }
  if (Math.abs(evalRes.value) > 1e-3) return undefined;

  const gLen = Math.hypot(evalRes.gx, evalRes.gy, evalRes.gz);
  if (!(gLen > 1e-6) || !Number.isFinite(gLen)) return undefined;
  const nx = evalRes.gx / gLen;
  const ny = evalRes.gy / gLen;
  const nz = evalRes.gz / gLen;

  const probeEps = Math.max(1e-4, lobe.rEff * 1e-3);
  const probe = evaluateLobeFieldSdfAndGrad(
    px + nx * probeEps,
    py + ny * probeEps,
    pz + nz * probeEps,
    lobes,
    smoothness,
  );
  if (!(probe.value > 0)) return undefined;

  const position: readonly [number, number, number] =
    normalOffset !== 0
      ? [px + nx * normalOffset, py + ny * normalOffset, pz + nz * normalOffset]
      : [px, py, pz];
  return { position, normal: [nx, ny, nz], lobeIndex: evalRes.closestLobeIndex };
}

function passesLobeScatterFilters(
  point: LobeFieldScatterPoint,
  cfg: ValidatedLobeScatterOptions,
): boolean {
  if (cfg.minY !== undefined && point.position[1] < cfg.minY) return false;
  if (cfg.maxY !== undefined && point.position[1] > cfg.maxY) return false;
  if (cfg.minUpDot !== undefined && point.normal[1] < cfg.minUpDot) return false;
  if (cfg.accept !== undefined && !cfg.accept(point)) return false;
  return true;
}

/**
 * Deterministically sample blue-noise surface points strictly on the outer
 * visible hull (`SDF(p) == 0`) of a polynomial smooth-union ellipsoid lobe
 * field, rejecting buried interior regions and enforcing optional 3D
 * `minDistance`, slope (`minUpDot`), height (`minY`/`maxY`), `normalOffset`,
 * and custom `accept` filters.
 */
export function scatterOnLobeField(
  lobes: readonly EllipsoidLobe[],
  options: ScatterOnLobeFieldOptions,
): Result<readonly LobeFieldScatterPoint[], AssetError> {
  const op = 'scatterOnLobeField';
  const lobesRes = prepareEllipsoidLobes(lobes, op);
  if (!lobesRes.ok) return lobesRes;
  const preparedLobes = lobesRes.value;

  const cfgRes = validateLobeScatterOptions(options);
  if (!cfgRes.ok) return cfgRes;
  const cfg = cfgRes.value;
  if (cfg.count === 0) return ok([]);

  const { cdf, totalArea } = buildLobeAreaCdf(preparedLobes);
  const rng = createMulberry32(cfg.seed);
  const results: LobeFieldScatterPoint[] = [];
  const minDistSq = cfg.minDistance !== undefined ? cfg.minDistance * cfg.minDistance : 0;
  const invCell = cfg.minDistance !== undefined ? 1 / cfg.minDistance : 0;
  const hash = cfg.minDistance !== undefined ? new Map<string, number[]>() : undefined;
  const maxAttempts = cfg.count * cfg.maxAttemptsPerSample;

  for (let attempt = 0; attempt < maxAttempts && results.length < cfg.count; attempt++) {
    const lobeIndex = selectTriangleByArea(cdf, rng() * totalArea);
    const lobe = preparedLobes[lobeIndex] as PreparedEllipsoidLobe;
    const z = rng() * 2 - 1;
    const phi = rng() * Math.PI * 2;
    const r = Math.sqrt(Math.max(0, 1 - z * z));
    const p0x = lobe.cx + lobe.rx * r * Math.cos(phi);
    const p0y = lobe.cy + lobe.ry * z;
    const p0z = lobe.cz + lobe.rz * r * Math.sin(phi);

    const point = projectToOuterHull(
      p0x,
      p0y,
      p0z,
      lobeIndex,
      preparedLobes,
      cfg.smoothness,
      cfg.normalOffset,
    );
    if (point === undefined || !passesLobeScatterFilters(point, cfg)) continue;
    if (
      hash !== undefined &&
      !fitsSpatialHash3D(point.position, minDistSq, invCell, hash, results)
    ) {
      continue;
    }

    const idx = results.length;
    results.push(point);
    if (hash !== undefined) insertSpatialHash3D(point.position, idx, invCell, hash);
  }
  return ok(results);
}

/**
 * Convert a surface `{ position, normal }` frame into a right-handed
 * column-major 4x4 matrix aligning local `+Z` (default) or `+Y` along
 * `point.normal`, with pole-singularity guard and optional `rollRad`/`upHint`.
 */
export function surfaceFrameToMat4(
  point: {
    readonly position: readonly [number, number, number];
    readonly normal: readonly [number, number, number];
  },
  options: SurfaceFrameTransformOptions = {},
): Float32Array {
  const alignAxis = options.alignAxis ?? 'z';
  const basis = buildAlignedBasis(
    point.normal,
    undefined,
    alignAxis,
    options.upHint,
    options.rollRad,
  );
  const scale = resolveTransformScale(options.scale);
  return composeBasisMat4(point.position, basis, scale);
}

/**
 * Convert a surface `{ position, normal }` frame into `{ position, rotation, scale }`
 * with a unit quaternion `[x, y, z, w]` aligning local `+Z` (default) or `+Y`
 * along `point.normal`, with pole-singularity guard and optional `rollRad`/`upHint`.
 */
export function surfaceFrameToTrs(
  point: {
    readonly position: readonly [number, number, number];
    readonly normal: readonly [number, number, number];
  },
  options: SurfaceFrameTransformOptions = {},
): SurfaceFrameTrs {
  const alignAxis = options.alignAxis ?? 'z';
  const basis = buildAlignedBasis(
    point.normal,
    undefined,
    alignAxis,
    options.upHint,
    options.rollRad,
  );
  return {
    position: [point.position[0], point.position[1], point.position[2]],
    rotation: basisToQuaternion(basis.x, basis.y, basis.z),
    scale: resolveTransformScale(options.scale),
  };
}
