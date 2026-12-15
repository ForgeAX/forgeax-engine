import { ok, type Result } from '@forgeax/engine-types';
import { triangulatePolygonLoop } from '@forgeax/modeling-kernel/poly';
import { minOf } from './arrays';
import { atan2, hypot3 } from './dmath';
import { invalidArgument, type ModelingError, modelingError } from './errors';
import type { EditMesh } from './mesh';

/**
 * Robust orientation predicates (design §5.9). Each returns an approximate value
 * whose sign is exact: a floating-point filter with Shewchuk's error bounds answers
 * almost every call, and the rest are evaluated exactly with BigInt arithmetic.
 * Every finite double is a dyadic rational m * 2^e, so the exact determinant needs
 * no rounding at all.
 */

/** 2^-53, the unit roundoff of f64. */
const EPSILON = 1.110223_024625_1565e-16;
const CCW_ERR_BOUND = (3 + 16 * EPSILON) * EPSILON;
const O3D_ERR_BOUND = (7 + 56 * EPSILON) * EPSILON;

const view = new DataView(new ArrayBuffer(8));

function dyadic(x: number): { m: bigint; e: number } {
  if (x === 0) return { m: 0n, e: 0 };
  view.setFloat64(0, x);
  const hi = view.getUint32(0);
  const lo = view.getUint32(4);
  const exponent = (hi >>> 20) & 0x7ff;
  let mantissa = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let e = -1074;
  if (exponent !== 0) {
    mantissa |= 1n << 52n;
    e = exponent - 1075;
  }
  return { m: hi >>> 31 === 1 ? -mantissa : mantissa, e };
}

/** Scale all values to integers sharing one power of two (sign-preserving for determinants). */
function integers(values: readonly number[]): bigint[] {
  const parts = values.map(dyadic);
  const base = Math.min(minOf(parts.filter((p) => p.m !== 0n).map((p) => p.e)), 0);
  return parts.map((p) => (p.m === 0n ? 0n : p.m << BigInt(p.e - base)));
}

function sign(x: bigint): number {
  return x > 0n ? 1 : x < 0n ? -1 : 0;
}

/** Positive when a, b, c turn counter-clockwise, negative clockwise, zero when collinear. */
export function orient2d(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): number {
  const left = (ax - cx) * (by - cy);
  const right = (ay - cy) * (bx - cx);
  const det = left - right;
  if (Math.abs(det) > CCW_ERR_BOUND * (Math.abs(left) + Math.abs(right))) return det;
  // A shared coordinate or a repeated point makes the determinant exactly zero.
  if ((ax === cx && bx === cx) || (ay === cy && by === cy)) return 0;
  if ((ax === cx && ay === cy) || (bx === cx && by === cy) || (ax === bx && ay === by)) return 0;
  const [iax, iay, ibx, iby, icx, icy] = integers([ax, ay, bx, by, cx, cy]) as [
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
  ];
  const exact = sign((iax - icx) * (iby - icy) - (iay - icy) * (ibx - icx));
  return exact === 0 ? 0 : exact * Math.max(Math.abs(det), Number.MIN_VALUE);
}

type Point = readonly [number, number, number];

function same(p: Point, q: Point): boolean {
  return p[0] === q[0] && p[1] === q[1] && p[2] === q[2];
}

/**
 * Exact zeros the filter cannot certify, answered without BigInt: four points sharing
 * one coordinate (a zero column) or a repeated point (a zero or repeated row). Both are
 * the common cases of axis-aligned faces and triangles of one polygon.
 */
function exactlyCoplanar(a: Point, b: Point, c: Point, d: Point): boolean {
  for (let k = 0; k < 3; k++) {
    const x = d[k];
    if (a[k] === x && b[k] === x && c[k] === x) return true;
  }
  return same(a, d) || same(b, d) || same(c, d) || same(a, b) || same(b, c) || same(a, c);
}

// ---- floating-point expansions (Shewchuk), for determinants of exact differences ----

const SPLITTER = 134217729;
/** 2^-250 and 2^250: triple products and their error terms stay normal and finite. */
const STAGE_MIN = 5.527147_875260_445e-76;
const STAGE_MAX = 1.809251_394333_0656e75;

/** Whether `a - b` is exact (its Two-Diff tail is zero) and within the staged range. */
function stagedDifference(a: number, b: number): boolean {
  const x = a - b;
  const bvirt = a - x;
  const tail = a - (x + bvirt) + (bvirt - b);
  if (tail !== 0) return false;
  const m = Math.abs(x);
  return m === 0 || (m >= STAGE_MIN && m <= STAGE_MAX);
}

/** Scratch expansions (Shewchuk): one minor, one scaled minor and the running sum. */
const MINOR = new Float64Array(8);
const SCALED = new Float64Array(16);
const TOTAL = new Float64Array(64);

/** The exact product a * b: its head is `a * b`, the returned value its tail. */
function productTail(a: number, b: number): number {
  const x = a * b;
  let c = SPLITTER * a;
  const ahi = c - (c - a);
  const alo = a - ahi;
  c = SPLITTER * b;
  const bhi = c - (c - b);
  const blo = b - bhi;
  return alo * blo - (x - ahi * bhi - alo * bhi - ahi * blo);
}

/**
 * h = e + b for a nonoverlapping expansion `e` of length n in increasing magnitude,
 * zero-eliminated (Grow-Expansion); `h` may be `e`. Returns the length of h.
 */
function grow(e: Float64Array, n: number, b: number, h: Float64Array): number {
  let q = b;
  let m = 0;
  for (let i = 0; i < n; i++) {
    const enow = e[i] as number;
    const x = q + enow;
    const bvirt = x - q;
    const tail = q - (x - bvirt) + (enow - bvirt);
    if (tail !== 0) h[m++] = tail;
    q = x;
  }
  if (q !== 0 || m === 0) h[m++] = q;
  return m;
}

/** h = e * b (Scale-Expansion, zero-eliminated); `h` is not `e`. Returns the length of h. */
function __predicates_scale(e: Float64Array, n: number, b: number, h: Float64Array): number {
  let m = 0;
  let tail = productTail(e[0] as number, b);
  if (tail !== 0) h[m++] = tail;
  let q = (e[0] as number) * b;
  for (let i = 1; i < n; i++) {
    const product0 = productTail(e[i] as number, b);
    const product1 = (e[i] as number) * b;
    let x = q + product0;
    let bvirt = x - q;
    tail = q - (x - bvirt) + (product0 - bvirt);
    if (tail !== 0) h[m++] = tail;
    const sum = x;
    x = product1 + sum;
    bvirt = x - product1;
    tail = sum - bvirt;
    if (tail !== 0) h[m++] = tail;
    q = x;
  }
  if (q !== 0 || m === 0) h[m++] = q;
  return m;
}

/** MINOR = p * q - r * s exactly; returns its length. */
function minor(p: number, q: number, r: number, s: number): number {
  MINOR[0] = productTail(p, q);
  MINOR[1] = p * q;
  const n = grow(MINOR, 2, productTail(-r, s), MINOR);
  return grow(MINOR, n, -r * s, MINOR);
}

/** TOTAL += SCALED (the first n components); returns the new length of TOTAL. */
function accumulate(length: number, n: number): number {
  let out = length;
  for (let i = 0; i < n; i++) out = grow(TOTAL, out, SCALED[i] as number, TOTAL);
  return out;
}

/**
 * Exact sign of the orientation determinant when every coordinate difference is exact
 * and in range (Shewchuk's stage B, evaluated to the end in expansions); undefined
 * otherwise, for the BigInt evaluation.
 */
function exactDifferencesSign(
  adx: number,
  ady: number,
  adz: number,
  bdx: number,
  bdy: number,
  bdz: number,
  cdx: number,
  cdy: number,
  cdz: number,
  a: Point,
  b: Point,
  c: Point,
  d: Point,
): number | undefined {
  for (let k = 0; k < 3; k++) {
    if (
      !stagedDifference(a[k] as number, d[k] as number) ||
      !stagedDifference(b[k] as number, d[k] as number) ||
      !stagedDifference(c[k] as number, d[k] as number)
    ) {
      return undefined;
    }
  }
  let length = __predicates_scale(MINOR, minor(bdx, cdy, cdx, bdy), adz, TOTAL);
  length = accumulate(length, __predicates_scale(MINOR, minor(cdx, ady, adx, cdy), bdz, SCALED));
  length = accumulate(length, __predicates_scale(MINOR, minor(adx, bdy, bdx, ady), cdz, SCALED));
  return Math.sign(TOTAL[length - 1] as number);
}

/**
 * Positive when d lies below the plane through a, b, c (a, b, c counter-clockwise
 * seen from above), negative above, zero when the four points are coplanar.
 */
export function orient3d(a: Point, b: Point, c: Point, d: Point): number {
  const adx = a[0] - d[0];
  const ady = a[1] - d[1];
  const adz = a[2] - d[2];
  const bdx = b[0] - d[0];
  const bdy = b[1] - d[1];
  const bdz = b[2] - d[2];
  const cdx = c[0] - d[0];
  const cdy = c[1] - d[1];
  const cdz = c[2] - d[2];
  const bc = bdx * cdy - cdx * bdy;
  const ca = cdx * ady - adx * cdy;
  const ab = adx * bdy - bdx * ady;
  const det = adz * bc + bdz * ca + cdz * ab;
  const permanent =
    (Math.abs(bdx * cdy) + Math.abs(cdx * bdy)) * Math.abs(adz) +
    (Math.abs(cdx * ady) + Math.abs(adx * cdy)) * Math.abs(bdz) +
    (Math.abs(adx * bdy) + Math.abs(bdx * ady)) * Math.abs(cdz);
  if (Math.abs(det) > O3D_ERR_BOUND * permanent) return det;
  if (exactlyCoplanar(a, b, c, d)) return 0;
  const staged = exactDifferencesSign(adx, ady, adz, bdx, bdy, bdz, cdx, cdy, cdz, a, b, c, d);
  if (staged !== undefined) {
    return staged === 0 ? 0 : staged * Math.max(Math.abs(det), Number.MIN_VALUE);
  }
  const v = integers([...a, ...b, ...c, ...d]);
  const at = (i: number) => v[i] as bigint;
  const [ex, ey, ez] = [at(0) - at(9), at(1) - at(10), at(2) - at(11)];
  const [fx, fy, fz] = [at(3) - at(9), at(4) - at(10), at(5) - at(11)];
  const [gx, gy, gz] = [at(6) - at(9), at(7) - at(10), at(8) - at(11)];
  const exact = sign(
    ez * (fx * gy - gx * fy) + fz * (gx * ey - ex * gy) + gz * (ex * fy - fx * ey),
  );
  return exact === 0 ? 0 : exact * Math.max(Math.abs(det), Number.MIN_VALUE);
}

export type Tuple3 = [number, number, number];

export function emptyBounds() {
  return {
    min: [Infinity, Infinity, Infinity] as Tuple3,
    max: [-Infinity, -Infinity, -Infinity] as Tuple3,
  };
}

function includeVertex(mesh: EditMesh, v: number, box: ReturnType<typeof emptyBounds>): void {
  const offset = 3 * v;
  for (let axis = 0; axis < 3; axis++) {
    const x = mesh.pos[offset + axis] as number;
    box.min[axis] = Math.min(box.min[axis] as number, x);
    box.max[axis] = Math.max(box.max[axis] as number, x);
  }
}

/** Bounds of live vertices or a resolved vertex selection. An existing box accumulates operands. */
export function vertexBounds(mesh: EditMesh, vertices?: readonly number[], box = emptyBounds()) {
  if (vertices) for (const v of vertices) includeVertex(mesh, v, box);
  else
    for (let v = 0; v < mesh.vertexHighWater; v++)
      if (mesh.isVertexAlive(v)) includeVertex(mesh, v, box);
  return box;
}

export function sub(a: Readonly<Tuple3>, b: Readonly<Tuple3>): Tuple3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function add(a: Readonly<Tuple3>, b: Readonly<Tuple3>): Tuple3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function scale(a: Readonly<Tuple3>, s: number): Tuple3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}

export function dot(a: Readonly<Tuple3>, b: Readonly<Tuple3>): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross(a: Readonly<Tuple3>, b: Readonly<Tuple3>): Tuple3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function length(a: Readonly<Tuple3>): number {
  return hypot3(a[0], a[1], a[2]);
}

/** Area of triangle a, b, c. */
export function triangleArea(a: Tuple3, b: Tuple3, c: Tuple3): number {
  return length(cross(sub(b, a), sub(c, a))) / 2;
}

/**
 * Aspect of triangle a, b, c: longest edge squared over twice the area (1.155 for an
 * equilateral one, infinite for a degenerate one). The one definition every quality
 * measure and limit shares.
 */
export function triangleAspect(a: Tuple3, b: Tuple3, c: Tuple3): number {
  const area = triangleArea(a, b, c);
  if (!(area > 0)) return Number.POSITIVE_INFINITY;
  const ab = sub(b, a);
  const ac = sub(c, a);
  const bc = sub(c, b);
  return Math.max(dot(ab, ab), dot(ac, ac), dot(bc, bc)) / (2 * area);
}

export function normalize(a: Readonly<Tuple3>): Tuple3 {
  const l = length(a);
  return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
}

function accumulateNewell(
  n: Tuple3,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
): void {
  n[0] += (ay - by) * (az + bz);
  n[1] += (az - bz) * (ax + bx);
  n[2] += (ax - bx) * (ay + by);
}

/** Newell normal scaled by twice the polygon area; robust for non-planar loops. */
export function newell(points: readonly Tuple3[]): Tuple3 {
  const n: Tuple3 = [0, 0, 0];
  for (let i = 0; i < points.length; i++) {
    const a = points[i] as Tuple3;
    const b = points[(i + 1) % points.length] as Tuple3;
    accumulateNewell(n, a[0], a[1], a[2], b[0], b[1], b[2]);
  }
  return n;
}

export function firstFaceVertex(mesh: EditMesh, f: number): number {
  return mesh.hVert[mesh.fHalf[f] as number] as number;
}

export function facePoints(mesh: EditMesh, f: number): Tuple3[] {
  const start = mesh.fHalf[f] as number;
  let half = start;
  const points = new Array<Tuple3>(Math.max(0, mesh.fLen[f] ?? 0));
  let count = 0;
  do {
    points[count++] = mesh.position(mesh.hVert[half] as number);
    half = mesh.hNext[half] as number;
  } while (half !== start);
  if (count !== points.length) points.length = count;
  return points;
}

/** Accumulate the Newell vector in half-edge order without materializing the face. */
export function faceNewell(mesh: EditMesh, f: number): Tuple3 {
  const n: Tuple3 = [0, 0, 0];
  const { fHalf, hNext, hVert, pos } = mesh;
  const start = fHalf[f] as number;
  let half = start;
  let a = (hVert[half] as number) * 3;
  do {
    half = hNext[half] as number;
    const b = (hVert[half] as number) * 3;
    accumulateNewell(
      n,
      pos[a] as number,
      pos[a + 1] as number,
      pos[a + 2] as number,
      pos[b] as number,
      pos[b + 1] as number,
      pos[b + 2] as number,
    );
    a = b;
  } while (half !== start);
  return n;
}

export function faceNormal(mesh: EditMesh, f: number): Tuple3 {
  return normalize(faceNewell(mesh, f));
}

export function faceArea(mesh: EditMesh, f: number): number {
  return length(faceNewell(mesh, f)) / 2;
}

/** Total area of the given faces: each face's Newell area, exact for planar polygons. */
export function facesArea(mesh: EditMesh, faces: Iterable<number>): number {
  let area = 0;
  for (const f of faces) area += faceArea(mesh, f);
  return area;
}

export function faceCentroid(mesh: EditMesh, f: number): Tuple3 {
  const { fHalf, hNext, hVert, pos } = mesh;
  const start = fHalf[f] as number;
  let half = start;
  let x = 0;
  let y = 0;
  let z = 0;
  let count = 0;
  do {
    const i = (hVert[half] as number) * 3;
    x += pos[i] as number;
    y += pos[i + 1] as number;
    z += pos[i + 2] as number;
    count++;
    half = hNext[half] as number;
  } while (half !== start);
  const weight = 1 / count;
  return [x * weight, y * weight, z * weight];
}

/** Signed volume of a closed, consistently oriented mesh (outward normals give a positive value). */
export function meshVolume(mesh: EditMesh): number {
  return facesVolume(mesh, mesh.faces());
}

/**
 * Signed volume enclosed by the given faces; meaningful when they form a closed shell.
 * The tetrahedra share the apex `reference` (default: the first face's first point), not
 * the world origin, so a part far from the origin keeps its precision; an open set's
 * result depends on that apex.
 */
export function facesVolume(
  mesh: EditMesh,
  faces: readonly number[],
  reference: Tuple3 | undefined = faces.length === 0
    ? undefined
    : mesh.position(firstFaceVertex(mesh, faces[0] as number)),
): number {
  if (reference === undefined) return 0;
  let volume = 0;
  for (const f of faces) {
    const { fHalf, hNext, hVert, pos } = mesh;
    const start = fHalf[f] as number;
    const origin = (hVert[start] as number) * 3;
    const ox = (pos[origin] as number) - reference[0];
    const oy = (pos[origin + 1] as number) - reference[1];
    const oz = (pos[origin + 2] as number) - reference[2];
    let half = hNext[start] as number;
    let i = (hVert[half] as number) * 3;
    let ax = (pos[i] as number) - reference[0];
    let ay = (pos[i + 1] as number) - reference[1];
    let az = (pos[i + 2] as number) - reference[2];
    for (half = hNext[half] as number; half !== start; half = hNext[half] as number) {
      i = (hVert[half] as number) * 3;
      const bx = (pos[i] as number) - reference[0];
      const by = (pos[i + 1] as number) - reference[1];
      const bz = (pos[i + 2] as number) - reference[2];
      volume +=
        (ox * (ay * bz - az * by) + oy * (az * bx - ax * bz) + oz * (ax * by - ay * bx)) / 6;
      ax = bx;
      ay = by;
      az = bz;
    }
  }
  return volume;
}

export type Axis = 'x' | 'y' | 'z';
export type SignedAxis = '+x' | '-x' | '+y' | '-y' | '+z' | '-z';

export function axisVector(axis: SignedAxis | Axis): Tuple3 {
  const sign = axis.startsWith('-') ? -1 : 1;
  const name = axis.slice(-1) as Axis;
  return name === 'x' ? [sign, 0, 0] : name === 'y' ? [0, sign, 0] : [0, 0, sign];
}

export function axisIndex(axis: Axis): 0 | 1 | 2 {
  return axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
}

/** Local corner triples from the same kernel used to rewrite editable faces. */
export function triangulateLoop(
  points: readonly Tuple3[],
  _faceVector?: Tuple3,
): number[] | undefined {
  const result = triangulatePolygonLoop(points);
  if (!result.ok) {
    throw modelingError('model-capability-unavailable', result.error.reason, {
      field: result.error.field,
    });
  }
  return result.value;
}

/** Triple product below this share of the three edge lengths' product reads as "in the plane". */
const IN_PLANE = 1e-12;

/**
 * Generalized winding number of `faces` around `p` (Van Oosterom and Strackee solid angles).
 * A triangle whose plane holds `p` subtends nothing: off the triangle that is exact, on it
 * that is the mean of the two sides, so a point on a closed surface reads 0.5. Without this
 * the sign of a rounding residue decided between +2 pi and -2 pi, and a point beside a
 * concave face, in that face's plane, read as inside.
 */
export function windingNumber(mesh: EditMesh, faces: readonly number[], p: Tuple3): number {
  const { fHalf, hNext, hVert, pos } = mesh;
  const [px, py, pz] = p;
  let total = 0;
  for (const face of faces) {
    const first = fHalf[face] as number;
    const anchor = (hVert[first] as number) * 3;
    const ax = (pos[anchor] as number) - px;
    const ay = (pos[anchor + 1] as number) - py;
    const az = (pos[anchor + 2] as number) - pz;
    const la = hypot3(ax, ay, az);

    const second = hNext[first] as number;
    const next = (hVert[second] as number) * 3;
    let bx = (pos[next] as number) - px;
    let by = (pos[next + 1] as number) - py;
    let bz = (pos[next + 2] as number) - pz;
    let lb = hypot3(bx, by, bz);
    for (let half = hNext[second] as number; half !== first; half = hNext[half] as number) {
      const corner = (hVert[half] as number) * 3;
      const cx = (pos[corner] as number) - px;
      const cy = (pos[corner + 1] as number) - py;
      const cz = (pos[corner + 2] as number) - pz;
      const lc = hypot3(cx, cy, cz);
      const num = ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
      if (!(Math.abs(num) <= IN_PLANE * la * lb * lc)) {
        const den =
          la * lb * lc +
          (ax * bx + ay * by + az * bz) * lc +
          (ax * cx + ay * cy + az * cz) * lb +
          (bx * cx + by * cy + bz * cz) * la;
        total += 2 * atan2(num, den);
      }
      bx = cx;
      by = cy;
      bz = cz;
      lb = lc;
    }
  }
  return total / (4 * Math.PI);
}

/**
 * Segments of a full circle whose chord sagitta stays within `tolerance`:
 * `max(minimum, ceil(pi / acos(1 - tolerance / radius)))`, with the arc cosine taken
 * through `atan2` so every realm computes the same count.
 */
export function segmentsFor(
  radius: number,
  tolerance: number,
  minimum = 3,
): Result<number, ModelingError> {
  if (!Number.isFinite(radius) || radius <= 0) {
    return invalidArgument('radius is greater than 0', { radius });
  }
  if (!Number.isFinite(tolerance) || tolerance <= 0 || tolerance >= 2 * radius) {
    return invalidArgument(
      'tolerance is greater than 0 and less than the diameter',
      { tolerance, radius },
      'tolerance is the largest chord sagitta in meters; use a value well below the radius',
    );
  }
  const e = tolerance / radius;
  return ok(Math.max(minimum, Math.ceil(Math.PI / atan2(Math.sqrt(e * (2 - e)), 1 - e))));
}

/** Either an explicit segment count or a chord `tolerance` (meters), never both. */
export type SegmentsOrTolerance<S extends object> =
  | (S & { readonly tolerance?: never })
  | (Partial<Record<keyof S, never>> & { readonly tolerance: number });

/** The explicit count, or the one `tolerance` derives for `radius`; giving both or neither is invalid. */
export function resolveSegments(
  name: string,
  explicit: number | undefined,
  tolerance: number | undefined,
  radius: number,
  minimum: number,
): Result<number, ModelingError> {
  if ((explicit === undefined) === (tolerance === undefined)) {
    return invalidArgument(
      `exactly one of ${name} and tolerance is given`,
      { [name]: explicit, tolerance },
      'tolerance couples the resolution to the size; the segment count stays explicit',
    );
  }
  return tolerance === undefined ? ok(explicit as number) : segmentsFor(radius, tolerance, minimum);
}

/** A count that follows from `tolerance` is not also given. */
export function rejectDerived(
  name: string,
  value: unknown,
  tolerance: number | undefined,
  rule: string,
): Result<void, ModelingError> {
  if (tolerance === undefined || value === undefined) return ok(undefined);
  return invalidArgument(`${name} follows from tolerance: ${rule}`, {
    [name]: value,
    tolerance,
  });
}
