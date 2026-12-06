import { err, ok, type Result } from '@forgeax/engine-types';
import {
  createRustSurfaceLocator,
  type KernelResult,
  type RustNurbsDomainOutcome,
  type RustNurbsErrorPayload,
  rustNurbsApproximate,
  rustNurbsCheckCurve,
  rustNurbsCheckSurface,
  rustNurbsCompatibleCurves,
  rustNurbsElevateCurve,
  rustNurbsFitKnots,
  rustNurbsInsertKnot,
  rustNurbsInterpolate,
  rustNurbsInterpolateGrid,
  rustNurbsLoftSurface,
  rustNurbsNetworkSurface,
  rustNurbsNormalizeCurve,
  rustNurbsRefineCurve,
  rustNurbsSolveDense,
  rustNurbsSplitCurve,
  rustNurbsSurfaceClosest,
  rustNurbsSurfaceTranspose,
} from '@forgeax/modeling-kernel';
import {
  degenerateGeometry,
  MODELING_ERROR_HINTS,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import type { Tuple3 } from './geom';
import { kernelErrorToModelingError } from './mesh-store-rust';
import { fairSurface, fitSurface } from './nurbs-fit';
import { matchSurfaces } from './nurbs-match';
import { offsetSurface } from './nurbs-offset';
import {
  surfaceCompatible,
  surfaceElevate,
  surfaceExtend,
  surfaceInsertKnot,
  surfaceRefine,
  surfaceSplit,
} from './nurbs-surface';
import { birailSurface, sweepSurface } from './nurbs-sweep';
import { fillN } from './surface-fill';

/**
 * NURBS curves and tensor-product surfaces (The NURBS Book, Piegl and Tiller): basis
 * functions, rational points and derivatives, knot insertion and refinement, degree
 * elevation, and construction by interpolation, approximation, skinning and Gordon
 * networks. Values are plain data; every constructor validates and returns a Result.
 * Algorithm numbers (A2.1 ...) refer to the book.
 */
export interface NurbsCurve {
  readonly degree: number;
  readonly points: readonly Tuple3[];
  /** One positive weight per point; absent means 1 (non-rational). */
  readonly weights?: readonly number[];
  /** Non-decreasing, `points.length + degree + 1` values. */
  readonly knots: readonly number[];
}

/** Control net `points[i][j]`: i runs along u, j along v. */
export interface NurbsSurface {
  readonly degreeU: number;
  readonly degreeV: number;
  readonly points: readonly (readonly Tuple3[])[];
  readonly weights?: readonly (readonly number[])[];
  readonly knotsU: readonly number[];
  readonly knotsV: readonly number[];
}

export type Parametrization = 'uniform' | 'chord' | 'centripetal';

export interface InterpolateOptions {
  /** Default 3, clamped to the point count - 1. */
  readonly degree?: number;
  /** Default 'centripetal'. */
  readonly parametrization?: Parametrization;
  /** Explicit increasing parameters, one per point, from 0 to 1 (overrides `parametrization`). */
  readonly parameters?: readonly number[];
}

export interface ApproximateOptions extends InterpolateOptions {
  /** Control points of the fit (degree + 1 ..= point count). */
  readonly controlPoints: number;
}

/** Homogeneous control points: [wx, wy, wz, w] per point. */
export type H = Float64Array;

const VALID_ERROR_CODES = new Set<string>(Object.keys(MODELING_ERROR_HINTS));

function invalid(expected: string, detail: Record<string, unknown> = {}): ModelingError {
  return modelingError('model-invalid-argument', expected, detail);
}

/** @internal Convert a structured Rust NURBS domain error into a `ModelingError`. */
export function nurbsDomainError(payload: RustNurbsErrorPayload): ModelingError {
  const code: ModelingErrorCode = VALID_ERROR_CODES.has(payload.code)
    ? (payload.code as ModelingErrorCode)
    : 'model-internal';
  return modelingError(
    code,
    payload.expected || payload.message || 'NURBS operation failed',
    payload.detail,
    payload.hint ?? undefined,
  );
}

/** @internal Unwrap a Rust NURBS kernel + domain outcome into a `Result<T, ModelingError>`. */
export function unwrapNurbsResult<T>(
  res: KernelResult<RustNurbsDomainOutcome<T>>,
): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(nurbsDomainError(res.value.error));
  return ok(res.value.value);
}

/** @internal Unwrap an infallible Rust NURBS kernel + domain outcome, throwing on kernel error. */
export function unwrapNurbsOrThrow<T>(res: KernelResult<RustNurbsDomainOutcome<T>>): T {
  const out = unwrapNurbsResult(res);
  if (!out.ok) throw out.error;
  return out.value;
}

const curveCache = new WeakMap<NurbsCurve, H>();
const surfaceCache = new WeakMap<NurbsSurface, H>();

function writeControl(h: H, offset: number, p: Tuple3, w: number): void {
  h[offset] = p[0] * w;
  h[offset + 1] = p[1] * w;
  h[offset + 2] = p[2] * w;
  h[offset + 3] = w;
}

function curveH(curve: NurbsCurve): H {
  const cached = curveCache.get(curve);
  if (cached !== undefined) return cached;
  const n = curve.points.length;
  const h = new Float64Array(4 * n);
  for (let i = 0; i < n; i++) {
    const p = curve.points[i] as Tuple3;
    const w = curve.weights?.[i] ?? 1;
    writeControl(h, 4 * i, p, w);
  }
  curveCache.set(curve, h);
  return h;
}

export function surfaceH(s: NurbsSurface): H {
  const cached = surfaceCache.get(s);
  if (cached !== undefined) return cached;
  const nu = s.points.length;
  const nv = (s.points[0] as readonly Tuple3[]).length;
  const h = new Float64Array(4 * nu * nv);
  for (let i = 0; i < nu; i++) {
    for (let j = 0; j < nv; j++) {
      const p = (s.points[i] as readonly Tuple3[])[j] as Tuple3;
      const w = s.weights?.[i]?.[j] ?? 1;
      writeControl(h, 4 * (i * nv + j), p, w);
    }
  }
  surfaceCache.set(s, h);
  return h;
}

// ---- validation (delegated to Rust/WASM) ------------------------------------------------

export function checkCurve(curve: NurbsCurve): Result<NurbsCurve, ModelingError> {
  for (let i = 0; i < curve.points.length; i++) {
    const p = curve.points[i];
    if (!Array.isArray(p) || p.length !== 3) {
      return err(invalid('curve points are finite [x, y, z]', { point: p }));
    }
  }
  const res = unwrapNurbsResult(rustNurbsCheckCurve(curve));
  if (!res.ok) return res;
  return ok(curve);
}

export function checkSurface(s: NurbsSurface): Result<NurbsSurface, ModelingError> {
  const nu = s.points.length;
  const nv = s.points[0]?.length ?? 0;
  if (s.points.some((row) => row.length !== nv)) {
    return err(invalid('surface control rows have equal length', {}));
  }
  if (
    s.weights !== undefined &&
    (s.weights.length !== nu || s.weights.some((r) => r.length !== nv))
  ) {
    return err(invalid('surface has one weight per control point', {}));
  }
  for (let i = 0; i < nu; i++) {
    const row = s.points[i] as readonly Tuple3[];
    for (let j = 0; j < nv; j++) {
      const p = row[j];
      if (!Array.isArray(p) || p.length !== 3) {
        return err(invalid('surface points are finite [x, y, z]', { point: p }));
      }
    }
  }
  const res = unwrapNurbsResult(rustNurbsCheckSurface(s));
  if (!res.ok) return res;
  return ok(s);
}

// ---- basis (A2.1-A2.3) ------------------------------------------------------------------

/** Knot span index of `u` (A2.1); `n` is the control point count. */
export function findSpan(n: number, p: number, u: number, knots: readonly number[]): number {
  if (u >= (knots[n] as number)) {
    let span = n - 1;
    while (span > p && (knots[span] as number) === (knots[span + 1] as number)) span--;
    return span;
  }
  if (u <= (knots[p] as number)) return p;
  let low = p;
  let high = n;
  let mid = (low + high) >> 1;
  while (u < (knots[mid] as number) || u >= (knots[mid + 1] as number)) {
    if (u < (knots[mid] as number)) high = mid;
    else low = mid;
    mid = (low + high) >> 1;
  }
  return mid;
}

/** Non-zero basis functions N[span-p..span] at `u` (A2.2). */
export function basisFunctions(
  span: number,
  u: number,
  p: number,
  knots: readonly number[],
): number[] {
  const N = new Array<number>(p + 1).fill(0);
  const left = new Array<number>(p + 1).fill(0);
  const right = new Array<number>(p + 1).fill(0);
  N[0] = 1;
  for (let j = 1; j <= p; j++) {
    left[j] = u - (knots[span + 1 - j] as number);
    right[j] = (knots[span + j] as number) - u;
    let saved = 0;
    for (let r = 0; r < j; r++) {
      const temp = (N[r] as number) / ((right[r + 1] as number) + (left[j - r] as number));
      N[r] = saved + (right[r + 1] as number) * temp;
      saved = (left[j - r] as number) * temp;
    }
    N[j] = saved;
  }
  return N;
}

function buildNduTable(span: number, u: number, p: number, knots: readonly number[]): number[][] {
  const ndu = Array.from({ length: p + 1 }, () => new Array<number>(p + 1).fill(0));
  const left = new Array<number>(p + 1).fill(0);
  const right = new Array<number>(p + 1).fill(0);
  (ndu[0] as number[])[0] = 1;
  for (let j = 1; j <= p; j++) {
    left[j] = u - (knots[span + 1 - j] as number);
    right[j] = (knots[span + j] as number) - u;
    let saved = 0;
    for (let r = 0; r < j; r++) {
      (ndu[j] as number[])[r] = (right[r + 1] as number) + (left[j - r] as number);
      const temp = ((ndu[r] as number[])[j - 1] as number) / ((ndu[j] as number[])[r] as number);
      (ndu[r] as number[])[j] = saved + (right[r + 1] as number) * temp;
      saved = (left[j - r] as number) * temp;
    }
    (ndu[j] as number[])[j] = saved;
  }
  return ndu;
}

/** Basis functions and their derivatives up to order `n`: ders[k][j] (A2.3). */
export function basisDerivatives(
  span: number,
  u: number,
  p: number,
  n: number,
  knots: readonly number[],
): number[][] {
  if (n === 0) return [basisFunctions(span, u, p, knots)];
  const ndu = buildNduTable(span, u, p, knots);
  const ders = Array.from({ length: n + 1 }, () => new Array<number>(p + 1).fill(0));
  for (let j = 0; j <= p; j++) (ders[0] as number[])[j] = (ndu[j] as number[])[p] as number;
  const a = [new Array<number>(p + 1).fill(0), new Array<number>(p + 1).fill(0)];
  for (let r = 0; r <= p; r++) {
    let s1 = 0;
    let s2 = 1;
    (a[0] as number[])[0] = 1;
    for (let k = 1; k <= n; k++) {
      let d = 0;
      const rk = r - k;
      const pk = p - k;
      const as1 = a[s1] as number[];
      const as2 = a[s2] as number[];
      if (r >= k) {
        as2[0] = (as1[0] as number) / ((ndu[pk + 1] as number[])[rk] as number);
        d = (as2[0] as number) * ((ndu[rk] as number[])[pk] as number);
      }
      const j1 = rk >= -1 ? 1 : -rk;
      const j2 = r - 1 <= pk ? k - 1 : p - r;
      for (let j = j1; j <= j2; j++) {
        as2[j] =
          ((as1[j] as number) - (as1[j - 1] as number)) /
          ((ndu[pk + 1] as number[])[rk + j] as number);
        d += (as2[j] as number) * ((ndu[rk + j] as number[])[pk] as number);
      }
      if (r <= pk) {
        as2[k] = -(as1[k - 1] as number) / ((ndu[pk + 1] as number[])[r] as number);
        d += (as2[k] as number) * ((ndu[r] as number[])[pk] as number);
      }
      (ders[k] as number[])[r] = d;
      const t = s1;
      s1 = s2;
      s2 = t;
    }
  }
  let factor = p;
  for (let k = 1; k <= n; k++) {
    for (let j = 0; j <= p; j++)
      (ders[k] as number[])[j] = ((ders[k] as number[])[j] as number) * factor;
    factor *= p - k;
  }
  return ders;
}

export function binomial(n: number, k: number): number {
  let out = 1;
  for (let i = 1; i <= k; i++) out = (out * (n - k + i)) / i;
  return out;
}

// ---- evaluation (A4.1-A4.4) -------------------------------------------------------------

export function domain(curve: NurbsCurve): readonly [number, number] {
  return [curve.knots[curve.degree] as number, curve.knots[curve.points.length] as number];
}

export function surfaceDomain(
  s: NurbsSurface,
): readonly [readonly [number, number], readonly [number, number]] {
  return [
    [s.knotsU[s.degreeU] as number, s.knotsU[s.points.length] as number],
    [s.knotsV[s.degreeV] as number, s.knotsV[(s.points[0] as readonly Tuple3[]).length] as number],
  ];
}

/** Weighted control points in one parametric direction, in increasing basis order. */
function combineH(
  net: H,
  source: number,
  stride: number,
  basis: readonly number[],
  out: H,
  dest: number,
): void {
  let x = 0,
    y = 0,
    z = 0,
    w = 0;
  for (const b of basis) {
    x += b * (net[source] as number);
    y += b * (net[source + 1] as number);
    z += b * (net[source + 2] as number);
    w += b * (net[source + 3] as number);
    source += stride;
  }
  out[dest] = x;
  out[dest + 1] = y;
  out[dest + 2] = z;
  out[dest + 3] = w;
}

function rationalPoint(h: H, offset = 0): Tuple3 {
  const w = h[offset + 3] as number;
  return [(h[offset] as number) / w, (h[offset + 1] as number) / w, (h[offset + 2] as number) / w];
}

function curveHomogeneous(curve: NurbsCurve, t: number, n: number): H {
  const p = curve.degree;
  const h = curveH(curve);
  const span = findSpan(curve.points.length, p, t, curve.knots);
  const ders = basisDerivatives(span, t, p, Math.min(n, p), curve.knots);
  const out = new Float64Array(4 * (n + 1));
  for (let k = 0; k < ders.length; k++)
    combineH(h, 4 * (span - p), 4, ders[k] as number[], out, 4 * k);
  return out;
}

/** Point and derivatives up to order n (A4.2). */
export function curveDerivatives(curve: NurbsCurve, t: number, n = 1): Tuple3[] {
  const h = curveHomogeneous(curve, t, n);
  const out = [rationalPoint(h)];
  for (let k = 1; k <= n; k++) {
    const offset = 4 * k;
    const v: Tuple3 = [h[offset] as number, h[offset + 1] as number, h[offset + 2] as number];
    for (let i = 1; i <= k; i++) {
      const b = binomial(k, i) * (h[4 * i + 3] as number);
      const c = out[k - i] as Tuple3;
      v[0] -= b * c[0];
      v[1] -= b * c[1];
      v[2] -= b * c[2];
    }
    for (let axis = 0; axis < 3; axis++) v[axis] = (v[axis] as number) / (h[3] as number);
    out.push(v);
  }
  return out;
}

export function curvePoint(curve: NurbsCurve, t: number): Tuple3 {
  return rationalPoint(curveHomogeneous(curve, t, 0));
}

/** Tensor-product homogeneous derivatives, reusing the intermediate row for each u order. */
function surfaceHomogeneous(s: NurbsSurface, u: number, v: number, n: number): H {
  const p = s.degreeU,
    q = s.degreeV;
  const h = surfaceH(s);
  const nv = (s.points[0] as readonly Tuple3[]).length;
  const su = findSpan(s.points.length, p, u, s.knotsU);
  const sv = findSpan(nv, q, v, s.knotsV);
  const Nu = basisDerivatives(su, u, p, Math.min(n, p), s.knotsU);
  const Nv = basisDerivatives(sv, v, q, Math.min(n, q), s.knotsV);
  const row = new Float64Array(4 * (q + 1));
  const orders = Math.floor(n) + 1;
  const out = new Float64Array(4 * orders * orders);
  const start = 4 * ((su - p) * nv + sv - q);
  for (let k = 0; k < Nu.length; k++) {
    const basis = Nu[k] as number[];
    for (let j = 0; j <= q; j++) combineH(h, start + 4 * j, 4 * nv, basis, row, 4 * j);
    for (let l = 0; l <= Math.min(n - k, q); l++)
      combineH(row, 0, 4, Nv[l] as number[], out, 4 * (k * orders + l));
  }
  return out;
}

/**
 * Surface point and partial derivatives: `out[k][l]` is the derivative k times in u
 * and l times in v, for k + l <= n (A3.6 with Eq. 4.20).
 */
export function surfaceDerivatives(s: NurbsSurface, u: number, v: number, n = 1): Tuple3[][] {
  const h = surfaceHomogeneous(s, u, v, n);
  const SKL: Tuple3[][] = Array.from({ length: n + 1 }, () => []);
  const orders = SKL.length;
  const w00 = h[3] as number;
  const wOf = (k: number, l: number) => h[4 * (k * orders + l) + 3] as number;
  for (let k = 0; k <= n; k++) {
    for (let l = 0; l <= n - k; l++) {
      const offset = 4 * (k * orders + l);
      const v3: Tuple3 = [h[offset] as number, h[offset + 1] as number, h[offset + 2] as number];
      const sub = (scale: number, p3: Tuple3) => {
        v3[0] -= scale * p3[0];
        v3[1] -= scale * p3[1];
        v3[2] -= scale * p3[2];
      };
      for (let j = 1; j <= l; j++)
        sub(binomial(l, j) * wOf(0, j), (SKL[k] as Tuple3[])[l - j] as Tuple3);
      for (let i = 1; i <= k; i++) {
        sub(binomial(k, i) * wOf(i, 0), (SKL[k - i] as Tuple3[])[l] as Tuple3);
        for (let j = 1; j <= l; j++)
          sub(
            binomial(k, i) * binomial(l, j) * wOf(i, j),
            (SKL[k - i] as Tuple3[])[l - j] as Tuple3,
          );
      }
      for (let axis = 0; axis < 3; axis++) v3[axis] = (v3[axis] as number) / w00;
      (SKL[k] as Tuple3[])[l] = v3;
    }
  }
  return SKL;
}

export function surfacePoint(s: NurbsSurface, u: number, v: number): Tuple3 {
  return rationalPoint(surfaceHomogeneous(s, u, v, 0));
}

// ---- knot insertion, refinement, elevation (delegated to Rust/WASM) ---------------------

/** Insert knot `t` up to `times` times (multiplicity stops at the degree). */
export function insertKnot(curve: NurbsCurve, t: number, times = 1): NurbsCurve {
  return unwrapNurbsOrThrow(rustNurbsInsertKnot(curve, t, times)) as NurbsCurve;
}

/**
 * Split at `t` (strictly inside the domain) into the curve before and the curve after,
 * each on its original parameters; they are one polynomial, so the joint is exact.
 */
export function splitCurve(
  curve: NurbsCurve,
  t: number,
): Result<readonly [NurbsCurve, NurbsCurve], ModelingError> {
  return unwrapNurbsResult(rustNurbsSplitCurve(curve, t)) as Result<
    readonly [NurbsCurve, NurbsCurve],
    ModelingError
  >;
}

export function refine(curve: NurbsCurve, knots: readonly number[]): NurbsCurve {
  return unwrapNurbsOrThrow(rustNurbsRefineCurve(curve, knots)) as NurbsCurve;
}

export function elevate(curve: NurbsCurve, by = 1): NurbsCurve {
  return unwrapNurbsOrThrow(rustNurbsElevateCurve(curve, by)) as NurbsCurve;
}

/** The same curve on the parameter domain [0, 1] with clamped end knots. */
export function normalizeCurve(curve: NurbsCurve): NurbsCurve {
  return unwrapNurbsOrThrow(rustNurbsNormalizeCurve(curve)) as NurbsCurve;
}

// ---- linear algebra (delegated to Rust/WASM) --------------------------------------------

/** Solve A X = B (A n x n row-major, B n x m) by Gaussian elimination with partial pivoting. */
export function solve(
  A: Float64Array,
  B: Float64Array,
  n: number,
  m: number,
): Result<Float64Array, ModelingError> {
  return unwrapNurbsResult(rustNurbsSolveDense(A, B, n, m));
}

// ---- fitting & construction (delegated to Rust/WASM) ------------------------------------

function distanceNd(a: readonly number[], b: readonly number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++)
    s += ((a[i] as number) - (b[i] as number)) * ((a[i] as number) - (b[i] as number));
  return Math.sqrt(s);
}

/** Parameters in [0, 1] for rows of data (each row a point of any dimension). */
export function parametersOf(
  rows: readonly (readonly number[])[],
  kind: Parametrization,
): Result<number[], ModelingError> {
  const n = rows.length;
  if (kind === 'uniform') return ok(rows.map((_, i) => i / (n - 1)));
  const steps: number[] = [];
  for (let i = 1; i < n; i++) {
    const d = distanceNd(rows[i] as readonly number[], rows[i - 1] as readonly number[]);
    steps.push(kind === 'chord' ? d : Math.sqrt(d));
  }
  const total = steps.reduce((x, y) => x + y, 0);
  if (!(total > 0)) return degenerateGeometry('the points are not all coincident', {});
  if (steps.some((d) => d === 0)) {
    return degenerateGeometry('consecutive points are distinct', {
      at: steps.indexOf(0) + 1,
    });
  }
  const out = [0];
  let acc = 0;
  for (let i = 0; i < n - 2; i++) {
    acc += steps[i] as number;
    out.push(acc / total);
  }
  out.push(1);
  return ok(out);
}

/** The curve through `points` (global interpolation, A9.1), parameter domain [0, 1]. */
export function interpolate(
  points: readonly Tuple3[],
  options: InterpolateOptions = {},
): Result<NurbsCurve, ModelingError> {
  return unwrapNurbsResult(rustNurbsInterpolate(points, options)) as Result<
    NurbsCurve,
    ModelingError
  >;
}

/**
 * Least-squares curve with `controlPoints` control points through the end points and
 * near the others (A9.7), parameter domain [0, 1].
 */
export function approximate(
  points: readonly Tuple3[],
  options: ApproximateOptions,
): Result<NurbsCurve, ModelingError> {
  return unwrapNurbsResult(rustNurbsApproximate(points, options)) as Result<
    NurbsCurve,
    ModelingError
  >;
}

/**
 * Least-squares fit on a given clamped knot vector (end points interpolated): the core of
 * `approximate`, for callers that place knots themselves.
 * @internal
 */
export function fitKnots(
  points: readonly Tuple3[],
  params: readonly number[],
  p: number,
  knots: readonly number[],
): Result<NurbsCurve, ModelingError> {
  return unwrapNurbsResult(rustNurbsFitKnots(points, params, p, knots)) as Result<
    NurbsCurve,
    ModelingError
  >;
}

// ---- surfaces: grid interpolation, skinning, Gordon (delegated to Rust/WASM) ------------

/** Make curves compatible: same degree, clamped [0, 1] domain and one shared knot vector. */
export function compatibleCurves(curves: readonly NurbsCurve[]): NurbsCurve[] {
  return unwrapNurbsOrThrow(rustNurbsCompatibleCurves(curves)) as NurbsCurve[];
}

export interface LoftSurfaceOptions {
  /** Degree across the sections (default 3, clamped to section count - 1). */
  readonly degree?: number;
  readonly parametrization?: Parametrization;
  /** Explicit section parameters from 0 to 1. */
  readonly parameters?: readonly number[];
}

/**
 * Skinned surface through section curves (A10.3): u runs along the sections, v across
 * them; section k is the isoparm v = parameter k. Curves are made compatible first.
 */
export function loftSurface(
  curves: readonly NurbsCurve[],
  options: LoftSurfaceOptions = {},
): Result<NurbsSurface, ModelingError> {
  return unwrapNurbsResult(rustNurbsLoftSurface(curves, options)) as Result<
    NurbsSurface,
    ModelingError
  >;
}

/** Surface through a grid of points `rows[i][j]` (i along u, j along v), A9.4. */
export function interpolateGrid(
  rows: readonly (readonly Tuple3[])[],
  options: {
    readonly degreeU?: number;
    readonly degreeV?: number;
    readonly parametrization?: Parametrization;
  } = {},
): Result<NurbsSurface, ModelingError> {
  return unwrapNurbsResult(rustNurbsInterpolateGrid(rows, options)) as Result<
    NurbsSurface,
    ModelingError
  >;
}

/** Swap the u and v directions. */
export function transpose(s: NurbsSurface): NurbsSurface {
  return unwrapNurbsOrThrow(rustNurbsSurfaceTranspose(s)) as NurbsSurface;
}

export interface NetworkOptions {
  /** Degree of the refit network curves and of the skins (default 3). */
  readonly degree?: number;
  /** Samples per network curve for the refit (default 32 per span between intersections). */
  readonly samples?: number;
  /** Intersection tolerance (default 1e-6 of the network size, at least 1e-9). */
  readonly tolerance?: number;
}

/**
 * Gordon surface through a curve network (Section 10.5): `uCurves` run along u and
 * cross every `vCurves` member. Each curve is refit with shared parameters so the
 * intersections land on common isoparms; the surface is skin(u) + skin(v) - grid.
 * Returns `model-precondition` when a pair does not intersect within tolerance.
 */
export function networkSurface(
  uCurves: readonly NurbsCurve[],
  vCurves: readonly NurbsCurve[],
  options: NetworkOptions = {},
): Result<NurbsSurface, ModelingError> {
  return unwrapNurbsResult(rustNurbsNetworkSurface(uCurves, vCurves, options)) as Result<
    NurbsSurface,
    ModelingError
  >;
}

/** The closest point of a surface to a query point: parameters, the point and its distance. */
export interface SurfaceFoot {
  readonly u: number;
  readonly v: number;
  readonly point: Tuple3;
  readonly distance: number;
}

/**
 * Point inversion against one surface for many query points (Section 6.1): the start grid and
 * the seam tests are evaluated once in Rust/WASM, then each query takes the nearest grid sample
 * and runs Newton steps on the distance gradient, clamped to the domain.
 * @internal
 */
export function surfaceLocator(s: NurbsSurface, samples = 24): (p: Tuple3) => SurfaceFoot {
  const locator = unwrapNurbsOrThrow(createRustSurfaceLocator(s, samples));
  return (p: Tuple3): SurfaceFoot => {
    const res = locator.locate(p);
    if (!res.ok) throw kernelErrorToModelingError(res.error);
    return res.value as SurfaceFoot;
  };
}

/** Closest surface point to `p` (point inversion, Section 6.1); see `surfaceLocator` for many points. */
export function surfaceClosest(s: NurbsSurface, p: Tuple3, samples = 24): SurfaceFoot {
  return unwrapNurbsOrThrow(rustNurbsSurfaceClosest(s, p, samples)) as SurfaceFoot;
}

/** Differential geometry of a surface point (Do Carmo 3.3): unit normal along Su x Sv. */
export interface SurfaceCurvature {
  readonly point: Tuple3;
  readonly su: Tuple3;
  readonly sv: Tuple3;
  readonly normal: Tuple3;
  /** First (E, F, G) and second (L, M, N) fundamental forms. */
  readonly first: readonly [number, number, number];
  readonly second: readonly [number, number, number];
  readonly gaussian: number;
  readonly mean: number;
  /** Principal curvatures, `k1 >= k2`. */
  readonly k1: number;
  readonly k2: number;
}

/** Curvatures at (u, v), or undefined where the parametrization is singular (poles). */
export function surfaceCurvature(
  s: NurbsSurface,
  u: number,
  v: number,
): SurfaceCurvature | undefined {
  const d = surfaceDerivatives(s, u, v, 2);
  const point = (d[0] as Tuple3[])[0] as Tuple3;
  const su = (d[1] as Tuple3[])[0] as Tuple3;
  const sv = (d[0] as Tuple3[])[1] as Tuple3;
  const suu = (d[2] as Tuple3[])[0] as Tuple3;
  const suv = (d[1] as Tuple3[])[1] as Tuple3;
  const svv = (d[0] as Tuple3[])[2] as Tuple3;
  const dot = (a: Tuple3, b: Tuple3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const c: Tuple3 = [
    su[1] * sv[2] - su[2] * sv[1],
    su[2] * sv[0] - su[0] * sv[2],
    su[0] * sv[1] - su[1] * sv[0],
  ];
  const E = dot(su, su);
  const F = dot(su, sv);
  const G = dot(sv, sv);
  const area = Math.sqrt(dot(c, c));
  if (!(area > 1e-12 * (E + G)) || !(area > 0)) return undefined;
  const normal: Tuple3 = [c[0] / area, c[1] / area, c[2] / area];
  const L = dot(suu, normal);
  const M = dot(suv, normal);
  const N = dot(svv, normal);
  const det = E * G - F * F;
  const gaussian = (L * N - M * M) / det;
  const mean = (E * N - 2 * F * M + G * L) / (2 * det);
  const root = Math.sqrt(Math.max(0, mean * mean - gaussian));
  return {
    point,
    su,
    sv,
    normal,
    first: [E, F, G],
    second: [L, M, N],
    gaussian,
    mean,
    k1: mean + root,
    k2: mean - root,
  };
}

/** Normal curvature of `c` along the tangent direction `w` (projected onto the tangent plane). */
export function normalCurvature(c: SurfaceCurvature, w: Tuple3): number {
  const dot = (a: Tuple3, b: Tuple3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const [E, F, G] = c.first;
  const [L, M, N] = c.second;
  const p = dot(c.su, w);
  const q = dot(c.sv, w);
  const det = E * G - F * F;
  const a = (G * p - F * q) / det;
  const b = (E * q - F * p) / det;
  const length2 = E * a * a + 2 * F * a * b + G * b * b;
  return length2 > 0 ? (L * a * a + 2 * M * a * b + N * b * b) / length2 : 0;
}

/** Curvature of a curve at `t`: unit tangent, curvature and the binormal (C' x C'' direction). */
export function curveCurvature(
  curve: NurbsCurve,
  t: number,
): {
  readonly point: Tuple3;
  readonly tangent: Tuple3;
  readonly speed: number;
  readonly curvature: number;
  readonly binormal: Tuple3;
  /** Unit principal normal (toward the center of curvature); zero on straight parts. */
  readonly normal: Tuple3;
} {
  const [point, d1, d2] = curveDerivatives(curve, t, 2) as [Tuple3, Tuple3, Tuple3];
  const speed = Math.sqrt(d1[0] * d1[0] + d1[1] * d1[1] + d1[2] * d1[2]);
  const b: Tuple3 = [
    d1[1] * d2[2] - d1[2] * d2[1],
    d1[2] * d2[0] - d1[0] * d2[2],
    d1[0] * d2[1] - d1[1] * d2[0],
  ];
  const bl = Math.sqrt(b[0] * b[0] + b[1] * b[1] + b[2] * b[2]);
  const tangent: Tuple3 = speed > 0 ? [d1[0] / speed, d1[1] / speed, d1[2] / speed] : [0, 0, 0];
  if (!(speed > 0) || !(bl > 0))
    return { point, tangent, speed, curvature: 0, binormal: [0, 0, 0], normal: [0, 0, 0] };
  const binormal: Tuple3 = [b[0] / bl, b[1] / bl, b[2] / bl];
  return {
    point,
    tangent,
    speed,
    curvature: bl / (speed * speed * speed),
    binormal,
    normal: [
      binormal[1] * tangent[2] - binormal[2] * tangent[1],
      binormal[2] * tangent[0] - binormal[0] * tangent[2],
      binormal[0] * tangent[1] - binormal[1] * tangent[0],
    ],
  };
}

/** Builders and evaluators; everything here is pure. */
export const nurbs = {
  check: checkCurve,
  checkSurface,
  point: curvePoint,
  derivatives: curveDerivatives,
  domain,
  surfacePoint,
  surfaceDerivatives,
  surfaceDomain,
  closest: surfaceClosest,
  curvature: surfaceCurvature,
  normalCurvature,
  curveCurvature,
  insertKnot,
  refine,
  elevate,
  split: splitCurve,
  normalize: normalizeCurve,
  compatible: compatibleCurves,
  interpolate,
  approximate,
  loft: loftSurface,
  grid: interpolateGrid,
  network: networkSurface,
  /** One rail and one or more sections; a rotation-minimizing frame carries the sections along the rail. */
  sweep: sweepSurface,
  /** Two rails; each section is placed and scaled to span them. */
  birail: birailSurface,
  /** Constant normal offset, fitted to a tolerance; rejects distances at or past the focal radius. */
  offset: offsetSurface,
  fitSurface,
  match: matchSurfaces,
  transpose,
  /** Surface algebra along one direction ('u' or 'v'); every operation returns a Result. */
  surface: {
    insertKnot: surfaceInsertKnot,
    refine: surfaceRefine,
    elevate: surfaceElevate,
    split: surfaceSplit,
    extend: surfaceExtend,
    compatible: surfaceCompatible,
    fillN,
    fair: fairSurface,
  },
};
