// @forgeax/engine-geometry - reusable contour, sweep, and revolution meshes.
//
// These factories stay pure and use meshFromInterleaved as the one MeshAsset
// validation/tangent/AABB path. Invalid authored data fails before a browser or
// renderer is involved.

import type { AssetError, MeshAsset, Result } from '@forgeax/engine-types';
import { err, ok } from '@forgeax/engine-types';
import { FACTORY_FLOATS_PER_VERTEX, meshFromInterleaved } from './box';
import { geometryError } from './contour';
import { cross, dot, normalizeVec, sub } from './deformation-math';
import { writeQuadGrid } from './grid-indices';
import { recomputeNormals } from './mesh-ops';
import type { ProfileSweepOptions } from './profile-sweep';

export interface Vec2Point {
  readonly x: number;
  readonly y: number;
}

export type Vec3Point = readonly [number, number, number];

function invalid<T = never>(field: string, detail: string): Result<T, AssetError> {
  return err(geometryError(field, detail));
}

function finitePoint(point: Vec2Point): boolean {
  return Number.isFinite(point.x) && Number.isFinite(point.y);
}

function pushVertex(
  vertices: number[],
  position: readonly [number, number, number],
  normal: readonly [number, number, number],
  uv: readonly [number, number],
): number {
  const index = vertices.length / FACTORY_FLOATS_PER_VERTEX;
  vertices.push(
    position[0],
    position[1],
    position[2],
    normal[0],
    normal[1],
    normal[2],
    uv[0],
    uv[1],
  );
  return index;
}

/**
 * Ring X axis for a sweep row: the previous row's axis projected onto this
 * row's cross-section plane (discrete parallel transport), so rings never flip
 * when the tangent crosses an independent reference-axis threshold. The first
 * row, or a projection that collapses, derives it from a fixed world axis.
 */
function sweepRingNormal(t: Vec3Point, previous: Vec3Point | undefined): Vec3Point {
  if (previous !== undefined) {
    const d = dot(previous, t);
    const n: Vec3Point = [previous[0] - d * t[0], previous[1] - d * t[1], previous[2] - d * t[2]];
    const length = Math.hypot(...n);
    if (length > 1e-6) return [n[0] / length, n[1] / length, n[2] / length];
  }
  const n = cross(t, Math.abs(t[1]) < 0.95 ? [0, 1, 0] : [1, 0, 0]);
  const length = Math.hypot(...n) || 1;
  return [n[0] / length, n[1] / length, n[2] / length];
}

interface RingFrame {
  readonly center: Vec3Point;
  readonly tangent: Vec3Point;
  readonly first: number;
}

/**
 * Close one tube end with a fan whose normal is the outward path tangent. The
 * ring copies the tube positions bit-for-bit so the welded solid is watertight;
 * planar UVs map the unit disc into [0, 1]^2 for the shared tangent owner.
 */
function pushSweepCap(
  vertices: number[],
  indices: number[],
  frame: RingFrame,
  segments: number,
  outward: 1 | -1,
): void {
  const t = frame.tangent;
  const normal: Vec3Point = [t[0] * outward, t[1] * outward, t[2] * outward];
  const center = pushVertex(vertices, frame.center, normal, [0.5, 0.5]);
  for (let column = 0; column <= segments; column++) {
    const angle = ((column % segments) / segments) * Math.PI * 2;
    const source = (frame.first + column) * FACTORY_FLOATS_PER_VERTEX;
    pushVertex(
      vertices,
      [vertices[source] as number, vertices[source + 1] as number, vertices[source + 2] as number],
      normal,
      [0.5 + 0.5 * Math.cos(angle), 0.5 + 0.5 * Math.sin(angle) * outward],
    );
  }
  // The ring advances from the frame normal toward the binormal, a
  // counter-clockwise turn about +tangent; the start cap reverses it.
  for (let column = 0; column < segments; column++) {
    const a = center + 1 + column;
    if (outward > 0) indices.push(center, a, a + 1);
    else indices.push(center, a + 1, a);
  }
}

/**
 * Whether a finite sweep path is closed. A repeated path point makes the local
 * tangent undefined. A repeated first and last point is the explicit
 * closed-path form used by authored railings; retain that seam while rejecting
 * every other repeat before mesh creation.
 */
function sweepPathClosure(path: readonly Vec3Point[]): Result<boolean, AssetError> {
  const first = path[0] as Vec3Point;
  const last = path[path.length - 1] as Vec3Point;
  const closed =
    path.length > 3 &&
    Math.hypot(first[0] - last[0], first[1] - last[1], first[2] - last[2]) <= 1e-8;
  for (let left = 0; left < path.length; left++) {
    const a = path[left] as Vec3Point;
    for (let right = left + 1; right < path.length; right++) {
      const b = path[right] as Vec3Point;
      if (closed && left === 0 && right === path.length - 1) continue;
      if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) <= 1e-8)
        return err(geometryError('path', 'must not contain repeated points'));
    }
  }
  return ok(closed);
}

export interface SweepGeometryOptions extends Pick<ProfileSweepOptions, 'capped'> {
  /** Resample the control points through a centripetal Catmull-Rom spline. */
  readonly catmullRom?: boolean;
  /** Number of segments along the resampled Catmull-Rom curve (default `(segments) * 8`, min `4`). */
  readonly tubularSegments?: number;
  /**
   * **Absolute** base radius in meters at normalized arc-length `t` in `[0, 1]`,
   * overriding the positional `radius` argument.
   * Use `radiusScaleFn` for a dimensionless multiplier (`0.2..1.0`) on `radius`,
   * and `radialModulation(t, theta)` for angular cross-section modulation.
   */
  readonly radiusFn?: (t: number) => number;
  /**
   * Dimensionless multiplier at normalized arc-length `t` in `[0, 1]` applied
   * to the resolved base radius (`radius` or `radiusFn(t)`). Must return finite
   * values `>= 0` (e.g. `0.2..1.0` for tapering, or `0` for a pointed tip).
   */
  readonly radiusScaleFn?: (t: number) => number;
  /** Positive angular multiplier at `(t, theta)` applied to the base radius (e.g. fluted trunks/roots). */
  readonly radialModulation?: (t: number, theta: number) => number;
  /**
   * Scales local `[normal, binormal]` cross-section ellipse axes (default `[1, 1]`).
   * Example: `[1.0, 0.55]` for flattened clasping roots or architectural moldings.
   */
  readonly crossSectionScale?: readonly [number, number];
  /**
   * UV parameterization along the sweep:
   * - `'normalized'` (default): `u` in `[0, 1]`, `v` in `[0, 1]` along the path.
   * - `'world-length'`: isotropic meter-scaled UVs (`v` = arc length, `u` = circumference) to prevent texture stretching along long curves.
   */
  readonly uvMode?: 'normalized' | 'world-length';
  /** Positive multiplier applied to generated sweep UVs (default `1`). */
  readonly uvScale?: number;
  /** Explicitly treat the path as a closed loop (even without repeating the first point). */
  readonly closed?: boolean;
}

function lerp3(a: Vec3Point, b: Vec3Point, t: number): Vec3Point {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function dist3(a: Vec3Point, b: Vec3Point): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/** Centripetal Catmull-Rom (alpha = 0.5) evaluation on segment [p1, p2] at s in [0, 1]. */
function evalCatmullRom(
  p0: Vec3Point,
  p1: Vec3Point,
  p2: Vec3Point,
  p3: Vec3Point,
  s: number,
): Vec3Point {
  const dt0 = Math.sqrt(Math.max(dist3(p0, p1), 1e-12));
  const dt1 = Math.sqrt(Math.max(dist3(p1, p2), 1e-12));
  const dt2 = Math.sqrt(Math.max(dist3(p2, p3), 1e-12));
  const t0 = 0;
  const t1 = t0 + dt0;
  const t2 = t1 + dt1;
  const t3 = t2 + dt2;
  const t = t1 + s * (t2 - t1);

  const a1 = lerp3(p0, p1, (t - t0) / (t1 - t0));
  const a2 = lerp3(p1, p2, (t - t1) / (t2 - t1));
  const a3 = lerp3(p2, p3, (t - t2) / (t3 - t2));
  const b1 = lerp3(a1, a2, (t - t0) / (t2 - t0));
  const b2 = lerp3(a2, a3, (t - t1) / (t3 - t1));
  return lerp3(b1, b2, (t - t1) / (t2 - t1));
}

function sampleCatmullRomPath(
  controlPoints: readonly Vec3Point[],
  closed: boolean,
  tubularSegments: number,
): Vec3Point[] {
  const n = controlPoints.length;
  const segCount = closed ? n : n - 1;
  const sampled: Vec3Point[] = [];
  for (let i = 0; i <= tubularSegments; i++) {
    if (closed && i === tubularSegments) {
      sampled.push(controlPoints[0] as Vec3Point);
      continue;
    }
    const scaled = (i / tubularSegments) * segCount;
    const seg = Math.min(Math.floor(scaled), segCount - 1);
    const localS = i === tubularSegments && !closed ? 1 : scaled - seg;
    if (closed) {
      const p0 = controlPoints[(seg - 1 + n) % n] as Vec3Point;
      const p1 = controlPoints[seg % n] as Vec3Point;
      const p2 = controlPoints[(seg + 1) % n] as Vec3Point;
      const p3 = controlPoints[(seg + 2) % n] as Vec3Point;
      sampled.push(evalCatmullRom(p0, p1, p2, p3, localS));
    } else {
      const p1 = controlPoints[seg] as Vec3Point;
      const p2 = controlPoints[seg + 1] as Vec3Point;
      const p0: Vec3Point =
        seg > 0
          ? (controlPoints[seg - 1] as Vec3Point)
          : [2 * p1[0] - p2[0], 2 * p1[1] - p2[1], 2 * p1[2] - p2[2]];
      const p3: Vec3Point =
        seg + 2 < n
          ? (controlPoints[seg + 2] as Vec3Point)
          : [2 * p2[0] - p1[0], 2 * p2[1] - p1[1], 2 * p2[2] - p1[2]];
      sampled.push(evalCatmullRom(p0, p1, p2, p3, localS));
    }
  }
  return sampled;
}

function rotateAroundAxis(v: Vec3Point, axis: Vec3Point, angle: number): Vec3Point {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const cr = cross(axis, v);
  const d = dot(axis, v) * (1 - c);
  return [
    v[0] * c + cr[0] * s + axis[0] * d,
    v[1] * c + cr[1] * s + axis[1] * d,
    v[2] * c + cr[2] * s + axis[2] * d,
  ];
}

interface ValidatedSweepParams {
  readonly segments: number;
  readonly scaleN: number;
  readonly scaleB: number;
  readonly uvMode: 'normalized' | 'world-length';
  readonly uvScale: number;
  readonly refCircumference: number;
}

function resolveReferenceRadius(
  radius: number | ((t: number) => number),
): Result<number, AssetError> {
  if (typeof radius === 'number') {
    if (!Number.isFinite(radius) || radius <= 0) {
      return invalid('radius', 'must be positive and finite');
    }
    return ok(radius);
  }
  if (typeof radius === 'function') {
    const sample = radius(0.5);
    if (!Number.isFinite(sample) || sample <= 0) {
      return invalid('radius', 'radius function must return finite positive numbers');
    }
    return ok(sample);
  }
  return invalid('radius', 'must be a positive finite number or function');
}

function validateSweepInputs(
  path: readonly Vec3Point[],
  radius: number | ((t: number) => number),
  radialSegments: number,
  options: SweepGeometryOptions,
): Result<ValidatedSweepParams, AssetError> {
  const refRadiusRes = resolveReferenceRadius(radius);
  if (!refRadiusRes.ok) return refRadiusRes;
  const refRadius = refRadiusRes.value;
  const segments = radialSegments | 0;
  if (
    path.length < 2 ||
    path.some((point) => point.length !== 3 || point.some((value) => !Number.isFinite(value)))
  )
    return invalid('path', 'needs at least two finite 3D points');
  if (segments < 3) return invalid('radialSegments', 'must be at least 3');

  const crossScale = options.crossSectionScale ?? [1, 1];
  if (
    crossScale.length !== 2 ||
    !Number.isFinite(crossScale[0]) ||
    crossScale[0] <= 0 ||
    !Number.isFinite(crossScale[1]) ||
    crossScale[1] <= 0
  ) {
    return invalid('crossSectionScale', 'must be two finite positive numbers [scaleN, scaleB]');
  }
  const scaleN = crossScale[0];
  const scaleB = crossScale[1];

  const uvMode = options.uvMode ?? 'normalized';
  if (uvMode !== 'normalized' && uvMode !== 'world-length') {
    return invalid('uvMode', "must be 'normalized' or 'world-length'");
  }
  const uvScale = options.uvScale ?? 1;
  if (!Number.isFinite(uvScale) || uvScale <= 0) {
    return invalid('uvScale', 'must be positive and finite');
  }
  const ra = refRadius * scaleN;
  const rb = refRadius * scaleB;
  // Ramanujan ellipse perimeter approximation (exact 2*pi*r for circles).
  const refCircumference = Math.PI * (3 * (ra + rb) - Math.sqrt((3 * ra + rb) * (ra + 3 * rb)));
  return ok({ segments, scaleN, scaleB, uvMode, uvScale, refCircumference });
}

function resolveCatmullRomSweepPath(
  path: readonly Vec3Point[],
  repeatedEnd: boolean,
  wantsClosed: boolean,
  tubularSegments: number | undefined,
): Result<{ readonly workingPath: readonly Vec3Point[]; readonly closed: boolean }, AssetError> {
  const uniquePoints = repeatedEnd ? path.slice(0, -1) : path;
  if (wantsClosed && uniquePoints.length < 3) {
    return invalid('path', 'closed Catmull-Rom path needs at least three distinct points');
  }
  for (let i = 0; i < uniquePoints.length; i++) {
    const next = (i + 1) % uniquePoints.length;
    if (!wantsClosed && next === 0) continue;
    if (dist3(uniquePoints[i] as Vec3Point, uniquePoints[next] as Vec3Point) <= 1e-8) {
      return err(geometryError('path', 'must not contain consecutive repeated points'));
    }
  }
  const defaultSegs = Math.max(
    4,
    (wantsClosed ? uniquePoints.length : uniquePoints.length - 1) * 8,
  );
  const tubularSegs = tubularSegments ?? defaultSegs;
  if (!Number.isSafeInteger(tubularSegs) || tubularSegs < 2 || tubularSegs > 65536) {
    return invalid('tubularSegments', 'must be an integer in 2..65536');
  }
  return ok({
    workingPath: sampleCatmullRomPath(uniquePoints, wantsClosed, tubularSegs),
    closed: wantsClosed,
  });
}

function resolveSweepPath(
  path: readonly Vec3Point[],
  options: SweepGeometryOptions,
): Result<{ readonly workingPath: readonly Vec3Point[]; readonly closed: boolean }, AssetError> {
  const firstInput = path[0] as Vec3Point;
  const lastInput = path[path.length - 1] as Vec3Point;
  const repeatedEnd = path.length > 3 && dist3(firstInput, lastInput) <= 1e-8;
  const wantsClosed = options.closed === true || repeatedEnd;

  if (options.catmullRom) {
    return resolveCatmullRomSweepPath(path, repeatedEnd, wantsClosed, options.tubularSegments);
  }
  if (options.closed === true && !repeatedEnd) {
    if (path.length < 3) {
      return invalid('path', 'closed path needs at least three distinct points');
    }
    const extended = [...path, firstInput];
    const closure = sweepPathClosure(extended);
    if (!closure.ok) return closure;
    return ok({ workingPath: extended, closed: true });
  }
  const closure = sweepPathClosure(path);
  if (!closure.ok) return closure;
  return ok({ workingPath: path, closed: closure.value });
}

function computeSweepFrames(
  workingPath: readonly Vec3Point[],
  lengths: readonly number[],
  total: number,
  smoothClosedLoop: boolean,
): { readonly ringTangents: Vec3Point[]; readonly ringNormals: Vec3Point[] } {
  const ringTangents: Vec3Point[] = [];
  const ringNormals: Vec3Point[] = [];
  let carried: Vec3Point | undefined;
  for (let row = 0; row < workingPath.length; row++) {
    let previous: Vec3Point;
    let next: Vec3Point;
    if (smoothClosedLoop && (row === 0 || row === workingPath.length - 1)) {
      previous = workingPath[workingPath.length - 2] as Vec3Point;
      next = workingPath[1] as Vec3Point;
    } else {
      previous = workingPath[Math.max(0, row - 1)] as Vec3Point;
      next = workingPath[Math.min(workingPath.length - 1, row + 1)] as Vec3Point;
    }
    const tangent = normalizeVec(sub(next, previous));
    const normal = sweepRingNormal(tangent, carried);
    carried = normal;
    ringTangents.push(tangent);
    ringNormals.push(normal);
  }

  if (smoothClosedLoop) {
    const firstN = ringNormals[0] as Vec3Point;
    const lastN = ringNormals[ringNormals.length - 1] as Vec3Point;
    const firstT = ringTangents[0] as Vec3Point;
    const twist = Math.atan2(dot(firstT, cross(lastN, firstN)), dot(lastN, firstN));
    for (let row = 1; row < ringNormals.length; row++) {
      const frac = (lengths[row] as number) / total;
      ringNormals[row] = rotateAroundAxis(
        ringNormals[row] as Vec3Point,
        ringTangents[row] as Vec3Point,
        twist * frac,
      );
    }
    ringNormals[ringNormals.length - 1] = firstN;
  }
  return { ringTangents, ringNormals };
}

function resolveRowSweepRadius(
  radius: number | ((t: number) => number),
  options: SweepGeometryOptions,
  t: number,
): Result<number, AssetError> {
  let baseRadius: number;
  if (options.radiusFn !== undefined) {
    baseRadius = options.radiusFn(t);
    if (!Number.isFinite(baseRadius) || baseRadius <= 0) {
      return invalid('radiusFn', 'must return finite positive numbers');
    }
  } else if (typeof radius === 'function') {
    baseRadius = radius(t);
    if (!Number.isFinite(baseRadius) || baseRadius <= 0) {
      return invalid('radius', 'radius function must return finite positive numbers');
    }
  } else {
    baseRadius = radius;
  }

  if (options.radiusScaleFn !== undefined) {
    const scale = options.radiusScaleFn(t);
    if (!Number.isFinite(scale) || scale < 0) {
      return invalid('radiusScaleFn', 'must return finite non-negative numbers');
    }
    return ok(baseRadius * scale);
  }
  return ok(baseRadius);
}

function emitSweepVertices(
  workingPath: readonly Vec3Point[],
  lengths: readonly number[],
  total: number,
  ringTangents: readonly Vec3Point[],
  ringNormals: readonly Vec3Point[],
  radius: number | ((t: number) => number),
  params: ValidatedSweepParams,
  options: SweepGeometryOptions,
): Result<
  { readonly vertices: number[]; readonly frames: RingFrame[]; readonly ringRadii: number[] },
  AssetError
> {
  const { segments, scaleN, scaleB, uvMode, uvScale, refCircumference } = params;
  const vertices: number[] = [];
  const frames: RingFrame[] = [];
  const ringRadii: number[] = [];
  for (let row = 0; row < workingPath.length; row++) {
    const point = workingPath[row] as Vec3Point;
    const arcLen = lengths[row] as number;
    const t = arcLen / total;
    const vCoord = (uvMode === 'world-length' ? arcLen : t) * uvScale;
    const uSpan = (uvMode === 'world-length' ? refCircumference : 1) * uvScale;
    const baseRes = resolveRowSweepRadius(radius, options, t);
    if (!baseRes.ok) return baseRes;
    const baseRadius = baseRes.value;
    ringRadii.push(baseRadius);
    const tangent = ringTangents[row] as Vec3Point;
    const [nx, ny, nz] = ringNormals[row] as Vec3Point;
    const [bx, by, bz] = cross(tangent, [nx, ny, nz]);
    frames.push({
      center: point,
      tangent,
      first: vertices.length / FACTORY_FLOATS_PER_VERTEX,
    });
    for (let column = 0; column <= segments; column++) {
      // The seam column reuses angle 0 so both seam vertices share exact positions.
      const angle = ((column % segments) / segments) * Math.PI * 2;
      const mod = options.radialModulation !== undefined ? options.radialModulation(t, angle) : 1;
      if (!Number.isFinite(mod) || mod <= 0) {
        return invalid('radialModulation', 'must return finite positive numbers');
      }
      const localRadius = baseRadius * mod;
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      const offsetX = cosA * scaleN * nx + sinA * scaleB * bx;
      const offsetY = cosA * scaleN * ny + sinA * scaleB * by;
      const offsetZ = cosA * scaleN * nz + sinA * scaleB * bz;
      // Analytical outward normal of the scaled ellipse cross-section: (cosA/scaleN)*N + (sinA/scaleB)*B.
      const rawNx = (cosA / scaleN) * nx + (sinA / scaleB) * bx;
      const rawNy = (cosA / scaleN) * ny + (sinA / scaleB) * by;
      const rawNz = (cosA / scaleN) * nz + (sinA / scaleB) * bz;
      const nLen = Math.hypot(rawNx, rawNy, rawNz) || 1;
      pushVertex(
        vertices,
        [
          point[0] + offsetX * localRadius,
          point[1] + offsetY * localRadius,
          point[2] + offsetZ * localRadius,
        ],
        [rawNx / nLen, rawNy / nLen, rawNz / nLen],
        [(column / segments) * uSpan, vCoord],
      );
    }
  }
  return ok({ vertices, frames, ringRadii });
}

function readSweepPosition(vertices: readonly number[], index: number): Vec3Point {
  return [
    vertices[index * 8] as number,
    vertices[index * 8 + 1] as number,
    vertices[index * 8 + 2] as number,
  ];
}

function recomputeSweepProfileNormals(
  vertices: number[],
  workingPath: readonly Vec3Point[],
  segments: number,
  closed: boolean,
): void {
  const stride = segments + 1;
  const rowCount = workingPath.length;
  for (let row = 0; row < rowCount; row++) {
    const prevRow = row > 0 ? row - 1 : closed ? rowCount - 2 : 0;
    const nextRow = row < rowCount - 1 ? row + 1 : closed ? 1 : rowCount - 1;
    const center = workingPath[row] as Vec3Point;
    for (let column = 0; column <= segments; column++) {
      const colIdx = column % segments;
      const prevCol = (colIdx + segments - 1) % segments;
      const nextCol = (colIdx + 1) % segments;
      const dTheta = sub(
        readSweepPosition(vertices, row * stride + nextCol),
        readSweepPosition(vertices, row * stride + prevCol),
      );
      const dT = sub(
        readSweepPosition(vertices, nextRow * stride + colIdx),
        readSweepPosition(vertices, prevRow * stride + colIdx),
      );
      let surfN = cross(dTheta, dT);
      const surfLen = Math.hypot(...surfN);
      if (surfLen > 1e-8) {
        const radial = sub(readSweepPosition(vertices, row * stride + colIdx), center);
        const sign = dot(surfN, radial) >= 0 ? 1 : -1;
        surfN = [
          (surfN[0] / surfLen) * sign,
          (surfN[1] / surfLen) * sign,
          (surfN[2] / surfLen) * sign,
        ];
        const base = (row * stride + column) * FACTORY_FLOATS_PER_VERTEX;
        vertices[base + 3] = surfN[0];
        vertices[base + 4] = surfN[1];
        vertices[base + 5] = surfN[2];
      }
    }
  }
}

function emitSweepQuad(
  indices: number[],
  vertices: readonly number[],
  workingPath: readonly Vec3Point[],
  row: number,
  a: number,
  b: number,
  c: number,
  d: number,
): void {
  const pa = readSweepPosition(vertices, a);
  const pb = readSweepPosition(vertices, b);
  const pc = readSweepPosition(vertices, c);
  const pd = readSweepPosition(vertices, d);
  const n1 = cross(sub(pb, pa), sub(pc, pa));
  const n2 = cross(sub(pc, pa), sub(pd, pa));
  const area1 = Math.hypot(...n1);
  const area2 = Math.hypot(...n2);
  if (area1 <= 1e-12 && area2 <= 1e-12) return;
  const outward =
    area1 >= area2
      ? dot(n1, sub(pa, workingPath[row] as Vec3Point)) > 0
      : dot(n2, sub(pc, workingPath[row + 1] as Vec3Point)) > 0;
  if (area1 > 1e-12) {
    if (outward) indices.push(a, b, c);
    else indices.push(a, c, b);
  }
  if (area2 > 1e-12) {
    if (outward) indices.push(a, c, d);
    else indices.push(a, d, c);
  }
}

function buildSweepIndices(
  vertices: readonly number[],
  workingPath: readonly Vec3Point[],
  segments: number,
): number[] {
  const stride = segments + 1;
  const indices: number[] = [];
  for (let row = 0; row < workingPath.length - 1; row++) {
    for (let column = 0; column < segments; column++) {
      const a = row * stride + column;
      const b = a + 1;
      const c = (row + 1) * stride + column + 1;
      const d = (row + 1) * stride + column;
      emitSweepQuad(indices, vertices, workingPath, row, a, b, c, d);
    }
  }
  return indices;
}

/**
 * Sweep a circular (or radially modulated / tapered) profile along a 3D path.
 * Open paths are capped by default (`capped: false` leaves open tube ends);
 * closed paths never receive caps. Enable `catmullRom: true` to interpolate a
 * smooth centripetal Catmull-Rom tube through the control points.
 *
 * Radius semantics:
 * - `radius` may be a positive constant in meters or a function `(t) => number` returning **absolute** radius in meters.
 * - `options.radiusFn(t)` returns **absolute** radius in meters and overrides `radius`.
 * - `options.radiusScaleFn(t)` returns a **dimensionless multiplier** (`>= 0`, e.g. `0.2..1.0`) applied to the resolved base radius.
 * - `options.radialModulation(t, theta)` returns a positive angular multiplier applied around each ring.
 */
export function createSweepGeometry(
  path: readonly Vec3Point[],
  radius: number | ((t: number) => number),
  radialSegments = 12,
  options: SweepGeometryOptions = {},
): Result<MeshAsset, AssetError> {
  const paramsRes = validateSweepInputs(path, radius, radialSegments, options);
  if (!paramsRes.ok) return paramsRes;
  const params = paramsRes.value;

  const pathRes = resolveSweepPath(path, options);
  if (!pathRes.ok) return pathRes;
  const { workingPath, closed } = pathRes.value;

  const lengths = [0];
  for (let i = 1; i < workingPath.length; i++) {
    const previous = workingPath[i - 1] as Vec3Point;
    const current = workingPath[i] as Vec3Point;
    lengths.push((lengths[i - 1] as number) + dist3(current, previous));
  }
  const total = lengths[lengths.length - 1] as number;
  if (!(total > 0)) return invalid('path', 'must contain distinct points');

  const smoothClosedLoop = closed && (options.catmullRom === true || options.closed === true);
  const { ringTangents, ringNormals } = computeSweepFrames(
    workingPath,
    lengths,
    total,
    smoothClosedLoop,
  );

  const vertRes = emitSweepVertices(
    workingPath,
    lengths,
    total,
    ringTangents,
    ringNormals,
    radius,
    params,
    options,
  );
  if (!vertRes.ok) return vertRes;
  const { vertices, frames, ringRadii } = vertRes.value;

  // Recompute smooth analytical surface normals when radius varies along t or theta.
  if (
    typeof radius === 'function' ||
    options.radiusFn !== undefined ||
    options.radiusScaleFn !== undefined ||
    options.radialModulation !== undefined
  ) {
    recomputeSweepProfileNormals(vertices, workingPath, params.segments, closed);
  }

  const indices = buildSweepIndices(vertices, workingPath, params.segments);
  if (indices.length === 0) {
    return invalid('radiusScaleFn', 'must not collapse the entire sweep to zero radius');
  }
  if (!closed && (options.capped ?? true)) {
    if ((ringRadii[0] as number) > 1e-10) {
      pushSweepCap(vertices, indices, frames[0] as RingFrame, params.segments, -1);
    }
    if ((ringRadii[ringRadii.length - 1] as number) > 1e-10) {
      pushSweepCap(vertices, indices, frames[frames.length - 1] as RingFrame, params.segments, 1);
    }
  }
  return meshFromInterleaved(new Float32Array(vertices), new Uint32Array(indices));
}

/** Options for `createRevolutionGeometry`. */
export interface RevolutionGeometryOptions {
  /**
   * Optional azimuthal modulation evaluated at `(theta in [0, 2*PI), v in [0, 1])`.
   * Returns `[rScale, yOffset]` where `rScale` is a finite non-negative radial multiplier
   * and `yOffset` is a finite vertical offset in meters.
   */
  readonly modulate?: (theta: number, v: number) => readonly [rScale: number, yOffset: number];
  /** Optional crease threshold in radians (`[0, Math.PI]`) forwarded to `recomputeNormals`. */
  readonly creaseAngleRad?: number;
  /**
   * When `true`, inspects the generated radial orientation and automatically flips winding
   * outward so top-to-bottom profiles never produce inverted normals (default `false`).
   */
  readonly outwardWinding?: boolean;
  /** Optional positive `[uScale, vScale]` UV multiplier (default `[1, 1]`). */
  readonly uvScale?: readonly [number, number];
}

function validateRevolutionOptions(options: RevolutionGeometryOptions): Result<
  {
    readonly uScale: number;
    readonly vScale: number;
    readonly creaseAngleRad: number | undefined;
    readonly outwardWinding: boolean;
    readonly modulate:
      | ((theta: number, v: number) => readonly [rScale: number, yOffset: number])
      | undefined;
  },
  AssetError
> {
  if (options.modulate !== undefined && typeof options.modulate !== 'function') {
    return invalid('modulate', 'must be a function');
  }
  if (
    options.creaseAngleRad !== undefined &&
    (!Number.isFinite(options.creaseAngleRad) ||
      options.creaseAngleRad < 0 ||
      options.creaseAngleRad > Math.PI)
  ) {
    return invalid('creaseAngleRad', 'must be finite and in [0, Math.PI]');
  }
  const uvScale = options.uvScale ?? [1, 1];
  if (
    uvScale.length !== 2 ||
    !Number.isFinite(uvScale[0]) ||
    uvScale[0] <= 0 ||
    !Number.isFinite(uvScale[1]) ||
    uvScale[1] <= 0
  ) {
    return invalid('uvScale', 'must be two finite positive numbers [uScale, vScale]');
  }
  return ok({
    uScale: uvScale[0],
    vScale: uvScale[1],
    creaseAngleRad: options.creaseAngleRad,
    outwardWinding: options.outwardWinding === true,
    modulate: options.modulate,
  });
}

function cleanRevolutionProfile(
  profile: readonly Vec2Point[],
): Result<readonly Vec2Point[], AssetError> {
  if (profile.length < 2 || profile.some((point) => !finitePoint(point) || point.x < 0)) {
    return invalid('profile', 'needs at least two finite points with non-negative radius');
  }
  // Deduplicate consecutive coincident points (matching createShape2D().getPoints())
  // so zero-area ring strips are avoided while valid closed lathe profiles
  // (profile[0] === profile[n - 1]) remain supported.
  const cleaned: Vec2Point[] = [];
  for (let i = 0; i < profile.length; i++) {
    const point = profile[i] as Vec2Point;
    const prev = cleaned[cleaned.length - 1];
    if (prev === undefined || Math.hypot(point.x - prev.x, point.y - prev.y) > 1e-8) {
      cleaned.push(point);
    }
  }
  if (cleaned.length < 2) {
    return invalid('profile', 'needs at least two distinct finite points with non-negative radius');
  }
  const first = cleaned[0] as Vec2Point;
  if (!cleaned.some((point) => point.y !== first.y)) {
    return invalid('profile', 'must span a non-zero height');
  }
  return ok(cleaned);
}

function computeRevolutionRadialScore(vertices: readonly number[], indices: Uint32Array): number {
  let score = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const a = (indices[i] as number) * FACTORY_FLOATS_PER_VERTEX;
    const b = (indices[i + 1] as number) * FACTORY_FLOATS_PER_VERTEX;
    const c = (indices[i + 2] as number) * FACTORY_FLOATS_PER_VERTEX;
    const ax = vertices[a] as number;
    const ay = vertices[a + 1] as number;
    const az = vertices[a + 2] as number;
    const abx = (vertices[b] as number) - ax;
    const aby = (vertices[b + 1] as number) - ay;
    const abz = (vertices[b + 2] as number) - az;
    const acx = (vertices[c] as number) - ax;
    const acy = (vertices[c + 1] as number) - ay;
    const acz = (vertices[c + 2] as number) - az;
    const fnx = aby * acz - abz * acy;
    const fnz = abx * acy - aby * acx;
    const mx = (ax + (vertices[b] as number) + (vertices[c] as number)) / 3;
    const mz = (az + (vertices[b + 2] as number) + (vertices[c + 2] as number)) / 3;
    score += fnx * mx + fnz * mz;
  }
  return score;
}

function flipRevolutionWindingAndNormals(vertices: number[], indices: Uint32Array): void {
  for (let i = 0; i < indices.length; i += 3) {
    const tmp = indices[i + 1] as number;
    indices[i + 1] = indices[i + 2] as number;
    indices[i + 2] = tmp;
  }
  for (let i = 0; i < vertices.length; i += FACTORY_FLOATS_PER_VERTEX) {
    vertices[i + 3] = -(vertices[i + 3] as number);
    vertices[i + 4] = -(vertices[i + 4] as number);
    vertices[i + 5] = -(vertices[i + 5] as number);
  }
}

function emitRevolutionVertices(
  cleaned: readonly Vec2Point[],
  segments: number,
  uScale: number,
  vScale: number,
  modulate: ((theta: number, v: number) => readonly [rScale: number, yOffset: number]) | undefined,
): Result<number[], AssetError> {
  const vertices: number[] = [];
  for (let row = 0; row < cleaned.length; row++) {
    const point = cleaned[row] as Vec2Point;
    const previous = cleaned[Math.max(0, row - 1)] as Vec2Point;
    const next = cleaned[Math.min(cleaned.length - 1, row + 1)] as Vec2Point;
    let dr = next.x - previous.x;
    let dy = next.y - previous.y;
    let normalLength = Math.hypot(dy, dr);
    if (normalLength <= 1e-12) {
      dr = point.x - previous.x;
      dy = point.y - previous.y;
      normalLength = Math.hypot(dy, dr) || 1;
    }
    const v = row / (cleaned.length - 1);
    for (let column = 0; column <= segments; column++) {
      const u = column / segments;
      const seamAngle = ((column % segments) / segments) * Math.PI * 2;
      const angle = modulate !== undefined ? seamAngle : u * Math.PI * 2;
      let radius = point.x;
      let y = point.y;
      if (modulate !== undefined) {
        const mod = modulate(seamAngle, v);
        if (
          mod.length !== 2 ||
          !Number.isFinite(mod[0]) ||
          mod[0] < 0 ||
          !Number.isFinite(mod[1])
        ) {
          return invalid(
            'modulate',
            'must return [rScale, yOffset] with finite rScale >= 0 and finite yOffset',
          );
        }
        radius = point.x * mod[0];
        y = point.y + mod[1];
      }
      const c = Math.cos(angle);
      const s = Math.sin(angle);
      pushVertex(
        vertices,
        [radius * c, y, radius * s],
        [(c * dy) / normalLength, -dr / normalLength, (s * dy) / normalLength],
        [u * uScale, v * vScale],
      );
    }
  }
  return ok(vertices);
}

/**
 * Revolve a `(radius, height)` profile around the Y axis, with optional
 * azimuthal modulation (`modulate`), crease threshold (`creaseAngleRad`),
 * automatic outward winding (`outwardWinding`), and UV scaling (`uvScale`).
 */
export function createRevolutionGeometry(
  profile: readonly Vec2Point[],
  radialSegments = 24,
  options: RevolutionGeometryOptions = {},
): Result<MeshAsset, AssetError> {
  const segments = radialSegments | 0;
  if (segments < 3) return invalid('radialSegments', 'must be at least 3');
  const cleanedRes = cleanRevolutionProfile(profile);
  if (!cleanedRes.ok) return cleanedRes;
  const cleaned = cleanedRes.value;

  const optsRes = validateRevolutionOptions(options);
  if (!optsRes.ok) return optsRes;
  const opts = optsRes.value;

  const vertsRes = emitRevolutionVertices(
    cleaned,
    segments,
    opts.uScale,
    opts.vScale,
    opts.modulate,
  );
  if (!vertsRes.ok) return vertsRes;
  const vertices = vertsRes.value;

  const indices = new Uint32Array((cleaned.length - 1) * segments * 6);
  writeQuadGrid(indices, segments, cleaned.length - 1);

  if (opts.outwardWinding) {
    const score = computeRevolutionRadialScore(vertices, indices);
    const inverted =
      Math.abs(score) > 1e-12
        ? score < 0
        : (cleaned[cleaned.length - 1] as Vec2Point).y < (cleaned[0] as Vec2Point).y;
    if (inverted) {
      flipRevolutionWindingAndNormals(vertices, indices);
    }
  }

  const baseRes = meshFromInterleaved(new Float32Array(vertices), indices);
  if (!baseRes.ok) return baseRes;

  if (opts.modulate !== undefined || opts.creaseAngleRad !== undefined) {
    return recomputeNormals(
      baseRes.value,
      opts.creaseAngleRad !== undefined ? { creaseAngleRad: opts.creaseAngleRad } : {},
    );
  }
  return baseRes;
}
