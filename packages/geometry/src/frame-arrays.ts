// @forgeax/engine-geometry - Pure parametric placement-frame array generators
// and right-handed basis-to-transform converters.
//
// Zero domain presets: consumers generate deterministic right-handed frames
// along phyllotaxis/whorl spirals or arbitrary 3D polylines and convert them
// into column-major 4x4 matrices or unit-quaternion TRS transforms.

import { type AssetError, err, ok, type Result } from '@forgeax/engine-types';
import { geometryError } from './contour';
import { cross, dot, normalizeVec, sub } from './deformation-math';
import type { Vec3Point } from './procedural';

const GOLDEN_ANGLE_RAD = Math.PI * (3 - Math.sqrt(5));
const EPSILON = 1e-8;
const POLE_DOT_LIMIT = 0.999;

/** One deterministic right-handed orthonormal placement frame (`cross(tangent, normal) === binormal`). */
export interface PlacementFrame {
  readonly position: readonly [number, number, number];
  readonly tangent: readonly [number, number, number];
  readonly normal: readonly [number, number, number];
  readonly binormal: readonly [number, number, number];
  /** Normalized station parameter in `[0, 1]`. */
  readonly t: number;
  /** Sequential zero-based frame index. */
  readonly index: number;
  /** Lateral side sign: `0` for centerline/radial frames, `-1` or `+1` for bilateral pairs. */
  readonly side: -1 | 0 | 1;
  /** Positive per-frame scale multiplier. */
  readonly scale: number;
}

/** Azimuthal layout mode for `generatePhyllotaxisFrames`. */
export type PhyllotaxisDistributionMode = 'phyllotaxis' | 'whorl';

/** Options for `generatePhyllotaxisFrames`. */
export interface PhyllotaxisFramesOptions {
  /** Number of frames to generate (integer `>= 0`). */
  readonly count: number;
  /** Azimuthal layout mode: `'phyllotaxis'` (golden angle, default) or `'whorl'` (discrete rings). */
  readonly mode?: PhyllotaxisDistributionMode;
  /** Frames per ring when `mode === 'whorl'` (integer `>= 1`, defaults to `count`). */
  readonly whorlSize?: number;
  /** Radial offset in meters from `origin` in XZ at `t in [0, 1]` (default `() => 0`). */
  readonly radiusFn?: (t: number) => number;
  /** Vertical offset in meters along `+Y` from `origin` at `t in [0, 1]` (default `() => 0`). */
  readonly heightFn?: (t: number) => number;
  /** Polar pitch angle in radians from `+Y` toward radial outward at `t in [0, 1]` (default `() => Math.PI / 4`). */
  readonly pitchFn?: (t: number) => number;
  /** Positive scale multiplier at `t in [0, 1]` (default `() => 1`). */
  readonly scaleFn?: (t: number) => number;
  /** Starting azimuthal angle in radians (default `0`). */
  readonly baseAngle?: number;
  /** Optional angular jitter amplitude in radians (`>= 0`, default `0`). */
  readonly jitter?: number;
  /** Deterministic PRNG seed (default `1`). */
  readonly seed?: number;
  /** World-space origin `[x, y, z]` (default `[0, 0, 0]`). */
  readonly origin?: readonly [number, number, number];
}

/** Options for `generatePolylineFrames`. */
export interface PolylineFramesOptions {
  /** Number of stations along the polyline (integer `>= 0`). When `bilateral: true`, emits `2 * count` frames. */
  readonly count: number;
  /** Start arc-length ratio in `[0, 1]` (default `0`). */
  readonly startRatio?: number;
  /** End arc-length ratio in `[0, 1]` (`>= startRatio`, default `1`). */
  readonly endRatio?: number;
  /** Emit paired mirrored lateral frames (`side: -1` and `side: +1`) at each station (default `false`). */
  readonly bilateral?: boolean;
  /** Pitch rotation in radians around local binormal at `t in [0, 1]` (default `() => 0`). */
  readonly pitchFn?: (t: number) => number;
  /** Yaw rotation in radians around local normal at `t in [0, 1]` (mirrored by `side` when `bilateral`, default `() => 0`). */
  readonly yawFn?: (t: number) => number;
  /** Roll rotation in radians around local tangent at `t in [0, 1]` (mirrored by `side` when `bilateral`, default `() => 0`). */
  readonly rollFn?: (t: number) => number;
  /** Positive per-frame scale multiplier at `t in [0, 1]` (default `() => 1`). */
  readonly scaleFn?: (t: number) => number;
  /** Optional world-space up hint `[x, y, z]` seeding the initial parallel-transport normal (default `[0, 1, 0]`). */
  readonly upHint?: readonly [number, number, number];
}

/** Options for converting a `PlacementFrame` into a 4x4 matrix or TRS transform. */
export interface PlacementFrameTransformOptions {
  /** Additional uniform or per-axis `[sx, sy, sz]` scale multiplied by `frame.scale` (default `1`). */
  readonly scale?: number | readonly [number, number, number];
  /** Local axis aligned to `frame.tangent`: `'y'` (default, matches `createRibbonGeometry`) or `'z'`. */
  readonly alignAxis?: 'y' | 'z';
  /** Optional roll angle in radians around the aligned axis (default `0`). */
  readonly rollRad?: number;
  /** Optional world-space up hint `[x, y, z]` overriding frame secondary orientation (pole-singularity guarded). */
  readonly upHint?: readonly [number, number, number];
}

/** Position, unit quaternion `[x, y, z, w]`, and scale derived from a frame. */
export interface PlacementFrameTrs {
  readonly position: readonly [number, number, number];
  readonly rotation: readonly [number, number, number, number];
  readonly scale: readonly [number, number, number];
}

/** Right-handed 3x3 orthonormal basis vectors (`det([x, y, z]) === +1`). */
export interface OrthonormalBasis3 {
  readonly x: Vec3Point;
  readonly y: Vec3Point;
  readonly z: Vec3Point;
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

function isFiniteTriple(
  value: readonly number[] | undefined,
): value is readonly [number, number, number] {
  return (
    value !== undefined &&
    value.length === 3 &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1]) &&
    Number.isFinite(value[2])
  );
}

function normalizeSafe(v: Vec3Point, fallback: Vec3Point): Vec3Point {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len > EPSILON && Number.isFinite(len)) {
    return [v[0] / len, v[1] / len, v[2] / len];
  }
  return fallback;
}

function orthogonalFallbackAxis(axis: Vec3Point, preferZ: boolean): Vec3Point {
  if (preferZ) {
    return Math.abs(axis[2]) < POLE_DOT_LIMIT ? [0, 0, 1] : [1, 0, 0];
  }
  return Math.abs(axis[0]) < POLE_DOT_LIMIT ? [1, 0, 0] : [0, 0, 1];
}

function projectPerpendicular(vec: Vec3Point, axis: Vec3Point): Vec3Point | undefined {
  const d = dot(vec, axis);
  const px = vec[0] - d * axis[0];
  const py = vec[1] - d * axis[1];
  const pz = vec[2] - d * axis[2];
  const len = Math.hypot(px, py, pz);
  if (!(len > 1e-6) || !Number.isFinite(len)) return undefined;
  return [px / len, py / len, pz / len];
}

/** @internal Rotate a right-handed basis around its aligned `'y'` or `'z'` axis. */
export function applyBasisRoll(
  basis: OrthonormalBasis3,
  alignAxis: 'y' | 'z',
  rollRad: number | undefined,
): OrthonormalBasis3 {
  if (rollRad === undefined || rollRad === 0 || !Number.isFinite(rollRad)) return basis;
  const c = Math.cos(rollRad);
  const s = Math.sin(rollRad);
  if (alignAxis === 'z') {
    const x: Vec3Point = [
      c * basis.x[0] + s * basis.y[0],
      c * basis.x[1] + s * basis.y[1],
      c * basis.x[2] + s * basis.y[2],
    ];
    const y: Vec3Point = [
      -s * basis.x[0] + c * basis.y[0],
      -s * basis.x[1] + c * basis.y[1],
      -s * basis.x[2] + c * basis.y[2],
    ];
    return { x, y, z: basis.z };
  }
  const x: Vec3Point = [
    c * basis.x[0] - s * basis.z[0],
    c * basis.x[1] - s * basis.z[1],
    c * basis.x[2] - s * basis.z[2],
  ];
  const z: Vec3Point = [
    s * basis.x[0] + c * basis.z[0],
    s * basis.x[1] + c * basis.z[1],
    s * basis.x[2] + c * basis.z[2],
  ];
  return { x, y: basis.y, z };
}

/**
 * @internal Build a right-handed basis (`det = +1`) aligning `'y'` or `'z'` to `primary`,
 * using `upHint` (or `secondaryNormal`) with pole-singularity guard and optional `rollRad`.
 */
export function buildAlignedBasis(
  primary: Vec3Point,
  secondaryNormal: Vec3Point | undefined,
  alignAxis: 'y' | 'z',
  upHint: Vec3Point | undefined,
  rollRad: number | undefined,
): OrthonormalBasis3 {
  const axis = normalizeSafe(primary, alignAxis === 'z' ? [0, 0, 1] : [0, 1, 0]);
  const hint =
    upHint !== undefined
      ? normalizeSafe(upHint, [0, 1, 0])
      : secondaryNormal !== undefined
        ? normalizeSafe(secondaryNormal, [0, 1, 0])
        : ([0, 1, 0] as const);

  let basis: OrthonormalBasis3;
  if (alignAxis === 'z') {
    if (upHint === undefined && secondaryNormal !== undefined) {
      // Preserve explicit frame orientation: +Z = tangent, +X = orthoN, +Y = binormal.
      const n =
        projectPerpendicular(hint, axis) ??
        projectPerpendicular(orthogonalFallbackAxis(axis, false), axis) ??
        ([1, 0, 0] as const);
      const b = normalizeVec(cross(axis, n));
      basis = { x: n, y: b, z: axis };
    } else {
      // Align +Z to primary, +Y toward upHint (pole-singularity guarded).
      const y =
        projectPerpendicular(hint, axis) ??
        projectPerpendicular(orthogonalFallbackAxis(axis, false), axis) ??
        ([0, 1, 0] as const);
      const x = normalizeVec(cross(y, axis));
      basis = { x, y, z: axis };
    }
  } else {
    // Align +Y to primary, +Z toward secondaryNormal or upHint (pole-singularity guarded).
    const z =
      projectPerpendicular(hint, axis) ??
      (secondaryNormal !== undefined ? projectPerpendicular(secondaryNormal, axis) : undefined) ??
      projectPerpendicular(orthogonalFallbackAxis(axis, true), axis) ??
      ([0, 0, 1] as const);
    const x = normalizeVec(cross(axis, z));
    basis = { x, y: axis, z };
  }
  return applyBasisRoll(basis, alignAxis, rollRad);
}

/** @internal Convert a right-handed orthonormal 3x3 basis into a unit quaternion `[x, y, z, w]`. */
export function basisToQuaternion(
  x: Vec3Point,
  y: Vec3Point,
  z: Vec3Point,
): readonly [number, number, number, number] {
  const m00 = x[0];
  const m10 = x[1];
  const m20 = x[2];
  const m01 = y[0];
  const m11 = y[1];
  const m21 = y[2];
  const m02 = z[0];
  const m12 = z[1];
  const m22 = z[2];
  const trace = m00 + m11 + m22;
  let qx: number;
  let qy: number;
  let qz: number;
  let qw: number;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    qw = 0.25 * s;
    qx = (m21 - m12) / s;
    qy = (m02 - m20) / s;
    qz = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    qw = (m21 - m12) / s;
    qx = 0.25 * s;
    qy = (m01 + m10) / s;
    qz = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    qw = (m02 - m20) / s;
    qx = (m01 + m10) / s;
    qy = 0.25 * s;
    qz = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    qw = (m10 - m01) / s;
    qx = (m02 + m20) / s;
    qy = (m12 + m21) / s;
    qz = 0.25 * s;
  }
  const len = Math.hypot(qx, qy, qz, qw) || 1;
  return [qx / len, qy / len, qz / len, qw / len];
}

/** @internal Resolve uniform or per-axis scale multiplied by an optional base scale factor. */
export function resolveTransformScale(
  scale: number | readonly [number, number, number] | undefined,
  baseFactor = 1,
): readonly [number, number, number] {
  if (scale === undefined) return [baseFactor, baseFactor, baseFactor];
  if (typeof scale === 'number') {
    const s = scale * baseFactor;
    return [s, s, s];
  }
  return [scale[0] * baseFactor, scale[1] * baseFactor, scale[2] * baseFactor];
}

/** @internal Assemble a column-major 4x4 Float32Array matrix from position, basis, and scale. */
export function composeBasisMat4(
  position: Vec3Point,
  basis: OrthonormalBasis3,
  scale: readonly [number, number, number],
): Float32Array {
  const [sx, sy, sz] = scale;
  const [px, py, pz] = position;
  return new Float32Array([
    basis.x[0] * sx,
    basis.x[1] * sx,
    basis.x[2] * sx,
    0,
    basis.y[0] * sy,
    basis.y[1] * sy,
    basis.y[2] * sy,
    0,
    basis.z[0] * sz,
    basis.z[1] * sz,
    basis.z[2] * sz,
    0,
    px,
    py,
    pz,
    1,
  ]);
}

function validatePhyllotaxisOptions(options: PhyllotaxisFramesOptions): Result<
  {
    readonly count: number;
    readonly mode: PhyllotaxisDistributionMode;
    readonly whorlSize: number;
    readonly baseAngle: number;
    readonly jitter: number;
    readonly seed: number;
    readonly origin: Vec3Point;
  },
  AssetError
> {
  const op = 'generatePhyllotaxisFrames';
  if (!Number.isSafeInteger(options.count) || options.count < 0) {
    return err(geometryError('count', 'must be an integer >= 0', { operation: op }));
  }
  const mode = options.mode ?? 'phyllotaxis';
  if (mode !== 'phyllotaxis' && mode !== 'whorl') {
    return err(geometryError('mode', "must be 'phyllotaxis' or 'whorl'", { operation: op }));
  }
  const whorlSize = options.whorlSize ?? Math.max(1, options.count);
  if (
    options.whorlSize !== undefined &&
    (!Number.isSafeInteger(options.whorlSize) || options.whorlSize < 1)
  ) {
    return err(geometryError('whorlSize', 'must be an integer >= 1', { operation: op }));
  }
  const baseAngle = options.baseAngle ?? 0;
  if (!Number.isFinite(baseAngle)) {
    return err(geometryError('baseAngle', 'must be finite', { operation: op }));
  }
  const jitter = options.jitter ?? 0;
  if (!Number.isFinite(jitter) || jitter < 0) {
    return err(geometryError('jitter', 'must be finite and >= 0', { operation: op }));
  }
  const seed = options.seed ?? 1;
  if (!Number.isFinite(seed)) {
    return err(geometryError('seed', 'must be finite', { operation: op }));
  }
  const origin: Vec3Point = options.origin ?? [0, 0, 0];
  if (!isFiniteTriple(origin)) {
    return err(geometryError('origin', 'must be 3 finite numbers', { operation: op }));
  }
  return ok({ count: options.count, mode, whorlSize, baseAngle, jitter, seed, origin });
}

function phyllotaxisStationAngle(
  index: number,
  count: number,
  mode: PhyllotaxisDistributionMode,
  whorlSize: number,
  baseAngle: number,
): { readonly t: number; readonly azimuth: number } {
  if (mode === 'whorl') {
    const totalRings = Math.ceil(count / whorlSize);
    const ringIndex = Math.floor(index / whorlSize);
    const inRing = index % whorlSize;
    const ringCount = Math.min(whorlSize, count - ringIndex * whorlSize);
    const t = totalRings <= 1 ? 0 : ringIndex / (totalRings - 1);
    const azimuth = baseAngle + ringIndex * GOLDEN_ANGLE_RAD + (inRing / ringCount) * Math.PI * 2;
    return { t, azimuth };
  }
  const t = count <= 1 ? 0 : index / (count - 1);
  return { t, azimuth: baseAngle + index * GOLDEN_ANGLE_RAD };
}

function buildPhyllotaxisFrame(
  index: number,
  t: number,
  rawAzimuth: number,
  origin: Vec3Point,
  jitter: number,
  rng: () => number,
  options: PhyllotaxisFramesOptions,
): Result<PlacementFrame, AssetError> {
  const op = 'generatePhyllotaxisFrames';
  const radius = options.radiusFn !== undefined ? options.radiusFn(t) : 0;
  const height = options.heightFn !== undefined ? options.heightFn(t) : 0;
  const rawPitch = options.pitchFn !== undefined ? options.pitchFn(t) : Math.PI * 0.25;
  const scale = options.scaleFn !== undefined ? options.scaleFn(t) : 1;

  if (!Number.isFinite(radius) || !Number.isFinite(height) || !Number.isFinite(rawPitch)) {
    return err(
      geometryError('evalFn', 'radiusFn, heightFn, and pitchFn must return finite numbers', {
        operation: op,
        pointIndex: index,
      }),
    );
  }
  if (!Number.isFinite(scale) || scale <= 0) {
    return err(
      geometryError('scaleFn', 'must return finite positive numbers', {
        operation: op,
        pointIndex: index,
      }),
    );
  }

  const azimuth = jitter > 0 ? rawAzimuth + (rng() * 2 - 1) * jitter : rawAzimuth;
  const pitch = jitter > 0 ? rawPitch + (rng() * 2 - 1) * jitter * 0.5 : rawPitch;
  const cosA = Math.cos(azimuth);
  const sinA = Math.sin(azimuth);
  const sinP = Math.sin(pitch);
  const cosP = Math.cos(pitch);

  const position: Vec3Point = [
    origin[0] + cosA * radius,
    origin[1] + height,
    origin[2] + sinA * radius,
  ];
  const tangent = normalizeSafe([cosA * sinP, cosP, sinA * sinP], [0, 1, 0]);
  const binormal: Vec3Point = [-sinA, 0, cosA];
  const normal = normalizeSafe(cross(binormal, tangent), [0, 1, 0]);
  return ok({ position, tangent, normal, binormal, t, index, side: 0, scale });
}

/**
 * Generate `count` deterministic right-handed `PlacementFrame` values arranged
 * along a golden-angle spiral (`'phyllotaxis'`) or discrete rings (`'whorl'`).
 */
export function generatePhyllotaxisFrames(
  options: PhyllotaxisFramesOptions,
): Result<readonly PlacementFrame[], AssetError> {
  const cfgRes = validatePhyllotaxisOptions(options);
  if (!cfgRes.ok) return cfgRes;
  const cfg = cfgRes.value;
  if (cfg.count === 0) return ok([]);

  const rng = createMulberry32(cfg.seed);
  const frames: PlacementFrame[] = [];
  for (let i = 0; i < cfg.count; i++) {
    const { t, azimuth } = phyllotaxisStationAngle(
      i,
      cfg.count,
      cfg.mode,
      cfg.whorlSize,
      cfg.baseAngle,
    );
    const frameRes = buildPhyllotaxisFrame(i, t, azimuth, cfg.origin, cfg.jitter, rng, options);
    if (!frameRes.ok) return frameRes;
    frames.push(frameRes.value);
  }
  return ok(frames);
}

interface PolylineSegmentData {
  readonly start: Vec3Point;
  readonly end: Vec3Point;
  readonly startDist: number;
  readonly length: number;
  readonly tangent: Vec3Point;
  readonly normal: Vec3Point;
  readonly binormal: Vec3Point;
}

function validatePolylineInputs(
  points: readonly Vec3Point[],
  options: PolylineFramesOptions,
): Result<
  {
    readonly count: number;
    readonly startRatio: number;
    readonly endRatio: number;
    readonly bilateral: boolean;
    readonly upHint: Vec3Point;
  },
  AssetError
> {
  const op = 'generatePolylineFrames';
  if (points.length < 2 || points.some((p) => !isFiniteTriple(p))) {
    return err(geometryError('points', 'needs at least two finite 3D points', { operation: op }));
  }
  if (!Number.isSafeInteger(options.count) || options.count < 0) {
    return err(geometryError('count', 'must be an integer >= 0', { operation: op }));
  }
  const startRatio = options.startRatio ?? 0;
  const endRatio = options.endRatio ?? 1;
  if (
    !Number.isFinite(startRatio) ||
    !Number.isFinite(endRatio) ||
    startRatio < 0 ||
    endRatio > 1 ||
    startRatio > endRatio
  ) {
    return err(
      geometryError('startRatio', 'startRatio and endRatio must lie in [0, 1] with start <= end', {
        operation: op,
      }),
    );
  }
  const upHint = options.upHint ?? [0, 1, 0];
  if (!isFiniteTriple(upHint) || Math.hypot(upHint[0], upHint[1], upHint[2]) <= EPSILON) {
    return err(
      geometryError('upHint', 'must be 3 finite numbers with non-zero length', { operation: op }),
    );
  }
  return ok({
    count: options.count,
    startRatio,
    endRatio,
    bilateral: options.bilateral === true,
    upHint: normalizeVec(upHint),
  });
}

function buildParallelTransportSegments(
  points: readonly Vec3Point[],
  upHint: Vec3Point,
): Result<
  { readonly segments: readonly PolylineSegmentData[]; readonly totalLength: number },
  AssetError
> {
  const op = 'generatePolylineFrames';
  const segments: PolylineSegmentData[] = [];
  let accum = 0;
  let carriedNormal: Vec3Point | undefined;

  for (let i = 0; i < points.length - 1; i++) {
    const start = points[i] as Vec3Point;
    const end = points[i + 1] as Vec3Point;
    const delta = sub(end, start);
    const length = Math.hypot(delta[0], delta[1], delta[2]);
    if (!(length > EPSILON)) continue;

    const tangent: Vec3Point = [delta[0] / length, delta[1] / length, delta[2] / length];
    const normal =
      (carriedNormal !== undefined ? projectPerpendicular(carriedNormal, tangent) : undefined) ??
      projectPerpendicular(upHint, tangent) ??
      projectPerpendicular(orthogonalFallbackAxis(tangent, true), tangent) ??
      ([0, 1, 0] as const);
    const binormal = normalizeVec(cross(tangent, normal));
    carriedNormal = normal;
    segments.push({ start, end, startDist: accum, length, tangent, normal, binormal });
    accum += length;
  }

  if (segments.length === 0 || !(accum > EPSILON)) {
    return err(
      geometryError('points', 'polyline must have positive arc length', { operation: op }),
    );
  }
  return ok({ segments, totalLength: accum });
}

function locateSegmentAtDistance(
  segments: readonly PolylineSegmentData[],
  dist: number,
): PolylineSegmentData {
  let lo = 0;
  let hi = segments.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const seg = segments[mid] as PolylineSegmentData;
    if (seg.startDist + seg.length < dist) lo = mid + 1;
    else hi = mid;
  }
  return segments[lo] as PolylineSegmentData;
}

function rotateFrameYawPitchRoll(
  tangent: Vec3Point,
  normal: Vec3Point,
  binormal: Vec3Point,
  yaw: number,
  pitch: number,
  roll: number,
): { readonly tangent: Vec3Point; readonly normal: Vec3Point; readonly binormal: Vec3Point } {
  let t = tangent;
  let n = normal;
  let b = binormal;

  if (yaw !== 0) {
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    const nextT: Vec3Point = [cy * t[0] + sy * b[0], cy * t[1] + sy * b[1], cy * t[2] + sy * b[2]];
    const nextB: Vec3Point = [
      -sy * t[0] + cy * b[0],
      -sy * t[1] + cy * b[1],
      -sy * t[2] + cy * b[2],
    ];
    t = nextT;
    b = nextB;
  }
  if (pitch !== 0) {
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    const nextT: Vec3Point = [cp * t[0] + sp * n[0], cp * t[1] + sp * n[1], cp * t[2] + sp * n[2]];
    const nextN: Vec3Point = [
      -sp * t[0] + cp * n[0],
      -sp * t[1] + cp * n[1],
      -sp * t[2] + cp * n[2],
    ];
    t = nextT;
    n = nextN;
  }
  if (roll !== 0) {
    const cr = Math.cos(roll);
    const sr = Math.sin(roll);
    const nextN: Vec3Point = [cr * n[0] + sr * b[0], cr * n[1] + sr * b[1], cr * n[2] + sr * b[2]];
    const nextB: Vec3Point = [
      -sr * n[0] + cr * b[0],
      -sr * n[1] + cr * b[1],
      -sr * n[2] + cr * b[2],
    ];
    n = nextN;
    b = nextB;
  }
  const uT = normalizeVec(t);
  const uN = normalizeVec(n);
  return { tangent: uT, normal: uN, binormal: normalizeVec(cross(uT, uN)) };
}

function evaluatePolylineStation(
  stationIndex: number,
  t: number,
  options: PolylineFramesOptions,
): Result<
  {
    readonly pitch: number;
    readonly yaw: number;
    readonly roll: number;
    readonly scale: number;
  },
  AssetError
> {
  const op = 'generatePolylineFrames';
  const pitch = options.pitchFn !== undefined ? options.pitchFn(t) : 0;
  const yaw = options.yawFn !== undefined ? options.yawFn(t) : 0;
  const roll = options.rollFn !== undefined ? options.rollFn(t) : 0;
  const scale = options.scaleFn !== undefined ? options.scaleFn(t) : 1;
  if (!Number.isFinite(pitch) || !Number.isFinite(yaw) || !Number.isFinite(roll)) {
    return err(
      geometryError('angleFn', 'pitchFn, yawFn, and rollFn must return finite numbers', {
        operation: op,
        pointIndex: stationIndex,
      }),
    );
  }
  if (!Number.isFinite(scale) || scale <= 0) {
    return err(
      geometryError('scaleFn', 'must return finite positive numbers', {
        operation: op,
        pointIndex: stationIndex,
      }),
    );
  }
  return ok({ pitch, yaw, roll, scale });
}

/**
 * Sample `count` parallel-transport orthonormal `PlacementFrame` stations along
 * any 3D polyline. Enable `bilateral: true` to emit paired mirrored `-1`/`+1`
 * lateral frames at each station.
 */
export function generatePolylineFrames(
  points: readonly Vec3Point[],
  options: PolylineFramesOptions,
): Result<readonly PlacementFrame[], AssetError> {
  const cfgRes = validatePolylineInputs(points, options);
  if (!cfgRes.ok) return cfgRes;
  const cfg = cfgRes.value;

  const segRes = buildParallelTransportSegments(points, cfg.upHint);
  if (!segRes.ok) return segRes;
  if (cfg.count === 0) return ok([]);

  const { segments, totalLength } = segRes.value;
  const sides: readonly (-1 | 0 | 1)[] = cfg.bilateral ? [-1, 1] : [0];
  const frames: PlacementFrame[] = [];

  for (let i = 0; i < cfg.count; i++) {
    const u = cfg.count === 1 ? 0.5 : i / (cfg.count - 1);
    const t = cfg.startRatio + (cfg.endRatio - cfg.startRatio) * u;
    const dist = t * totalLength;
    const seg = locateSegmentAtDistance(segments, dist);
    const localT = Math.max(0, Math.min(1, (dist - seg.startDist) / seg.length));
    const position: Vec3Point = [
      seg.start[0] + (seg.end[0] - seg.start[0]) * localT,
      seg.start[1] + (seg.end[1] - seg.start[1]) * localT,
      seg.start[2] + (seg.end[2] - seg.start[2]) * localT,
    ];

    const evalRes = evaluatePolylineStation(i, t, options);
    if (!evalRes.ok) return evalRes;
    const { pitch, yaw, roll, scale } = evalRes.value;

    for (const side of sides) {
      const sign = side === 0 ? 1 : side;
      const oriented = rotateFrameYawPitchRoll(
        seg.tangent,
        seg.normal,
        seg.binormal,
        yaw * sign,
        pitch,
        roll * sign,
      );
      frames.push({
        position,
        tangent: oriented.tangent,
        normal: oriented.normal,
        binormal: oriented.binormal,
        t,
        index: frames.length,
        side,
        scale,
      });
    }
  }
  return ok(frames);
}

/**
 * Convert a `PlacementFrame` into a right-handed column-major 4x4 matrix
 * aligning local `+Y` (default) or `+Z` along `frame.tangent` and multiplying
 * `frame.scale` by optional `options.scale`.
 */
export function placementFrameToMat4(
  frame: PlacementFrame,
  options: PlacementFrameTransformOptions = {},
): Float32Array {
  const alignAxis = options.alignAxis ?? 'y';
  const basis = buildAlignedBasis(
    frame.tangent,
    frame.normal,
    alignAxis,
    options.upHint,
    options.rollRad,
  );
  const scale = resolveTransformScale(options.scale, frame.scale);
  return composeBasisMat4(frame.position, basis, scale);
}

/**
 * Convert a `PlacementFrame` into `{ position, rotation, scale }` with a unit
 * quaternion `[x, y, z, w]` and `frame.scale` multiplied by optional `options.scale`.
 */
export function placementFrameToTrs(
  frame: PlacementFrame,
  options: PlacementFrameTransformOptions = {},
): PlacementFrameTrs {
  const alignAxis = options.alignAxis ?? 'y';
  const basis = buildAlignedBasis(
    frame.tangent,
    frame.normal,
    alignAxis,
    options.upHint,
    options.rollRad,
  );
  return {
    position: [frame.position[0], frame.position[1], frame.position[2]],
    rotation: basisToQuaternion(basis.x, basis.y, basis.z),
    scale: resolveTransformScale(options.scale, frame.scale),
  };
}
