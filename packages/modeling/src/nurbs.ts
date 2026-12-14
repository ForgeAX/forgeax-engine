import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustFfDomainOutcome,
  type RustFfErrorPayload,
  type RustNurbsDomainOutcome,
  type RustNurbsErrorPayload,
  rustFfFillN,
  rustNurbsApproximate,
  rustNurbsBirailSurface,
  rustNurbsCheckCurve,
  rustNurbsCheckSurface,
  rustNurbsCompatibleCurves,
  rustNurbsElevateCurve,
  rustNurbsFairSurface,
  rustNurbsFitSurface,
  rustNurbsInsertKnot,
  rustNurbsInterpolate,
  rustNurbsInterpolateGrid,
  rustNurbsLoftSurface,
  rustNurbsMatchSurfaces,
  rustNurbsNetworkSurface,
  rustNurbsNormalizeCurve,
  rustNurbsOffsetSurface,
  rustNurbsRefineCurve,
  rustNurbsSplitCurve,
  rustNurbsSurfaceClosest,
  rustNurbsSurfaceCompatible,
  rustNurbsSurfaceElevate,
  rustNurbsSurfaceExtend,
  rustNurbsSurfaceInsertKnot,
  rustNurbsSurfaceRefine,
  rustNurbsSurfaceSplit,
  rustNurbsSurfaceTranspose,
  rustNurbsSweepSurface,
} from '@forgeax/modeling-kernel/poly';
import { cos } from './dmath';
import {
  MODELING_ERROR_HINTS,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import type { Tuple3 } from './geom';
import { kernelErrorToModelingError } from './mesh-store-rust';
import { type EdgeResidual, measureEdge } from './surface-analysis';

/**
 * Surface algebra (The NURBS Book chapter 5 applied per direction): knot insertion,
 * refinement, degree elevation, isoparametric split, extension and compatibility. Every
 * operation except `extend` keeps the shape exactly; each acts on the control lines
 * running along one parameter direction and leaves the other direction untouched.
 */
export type SurfaceDirection = 'u' | 'v';

/** A boundary of a patch: `u0` is the isoparm u = u-min (it runs along v). */
export const PATCH_SIDES = ['u0', 'u1', 'v0', 'v1'] as const;
export type PatchSide = (typeof PATCH_SIDES)[number];

/** Cross-edge derivative order for each supported geometric continuity grade. */
export const CONTINUITY_ORDER = { G0: 0, G1: 1, G2: 2, G3: 3 } as const;
export type Continuity = keyof typeof CONTINUITY_ORDER;

/** Parameters (u, v) of normalized position `f` along a side. */
export function sideParameters(s: NurbsSurface, side: PatchSide, f: number): [number, number] {
  const [[u0, u1], [v0, v1]] = surfaceDomain(s);
  const u = u0 + (u1 - u0) * f;
  const v = v0 + (v1 - v0) * f;
  switch (side) {
    case 'u0':
      return [u0, v];
    case 'u1':
      return [u1, v];
    case 'v0':
      return [u, v0];
    case 'v1':
      return [u, v1];
  }
}

export function sidePoint(s: NurbsSurface, side: PatchSide, f: number): Tuple3 {
  const [u, v] = sideParameters(s, side, f);
  return surfacePoint(s, u, v);
}

export interface ExtendOptions {
  /**
   * 'G2' (default) continues the boundary span's own polynomial, so the extension is as
   * smooth as the patch; 'G1' continues along the cross-boundary tangent (ruled).
   */
  readonly continuity?: 'G1' | 'G2';
}

function invalid(expected: string, detail: Record<string, unknown> = {}): ModelingError {
  return modelingError('model-invalid-argument', expected, detail);
}

/** Insert knot `t` along `dir` up to `times` times (multiplicity stops at the degree). */
export function surfaceInsertKnot(
  s: NurbsSurface,
  dir: SurfaceDirection,
  t: number,
  times = 1,
): Result<NurbsSurface, ModelingError> {
  return unwrapNurbsResult(rustNurbsSurfaceInsertKnot(s, dir, t, times)) as Result<
    NurbsSurface,
    ModelingError
  >;
}

/** Insert every knot of the non-decreasing list `knots` along `dir` that is missing. */
export function surfaceRefine(
  s: NurbsSurface,
  dir: SurfaceDirection,
  knots: readonly number[],
): Result<NurbsSurface, ModelingError> {
  if (!Array.isArray(knots)) {
    return err(invalid('knots is a non-decreasing list inside the domain', { dir }));
  }
  return unwrapNurbsResult(rustNurbsSurfaceRefine(s, dir, knots)) as Result<
    NurbsSurface,
    ModelingError
  >;
}

/**
 * Raise the degree along `dir` by `by` exactly (A5.9 on each line; end knots are
 * clamped first). Interior knots keep their multiplicity plus `by`.
 */
export function surfaceElevate(
  s: NurbsSurface,
  dir: SurfaceDirection,
  by = 1,
): Result<NurbsSurface, ModelingError> {
  return unwrapNurbsResult(rustNurbsSurfaceElevate(s, dir, by)) as Result<
    NurbsSurface,
    ModelingError
  >;
}

/**
 * Split at the isoparm `dir` = `t` (strictly inside the domain) into the part before and
 * the part after. Both keep the original parametrization; they are one polynomial, so
 * the seam is exactly as smooth as the patch there.
 */
export function surfaceSplit(
  s: NurbsSurface,
  dir: SurfaceDirection,
  t: number,
): Result<readonly [NurbsSurface, NurbsSurface], ModelingError> {
  return unwrapNurbsResult(rustNurbsSurfaceSplit(s, dir, t)) as Result<
    readonly [NurbsSurface, NurbsSurface],
    ModelingError
  >;
}

/**
 * Make surfaces compatible along `dir`: domain [0, 1], one degree (the highest) and one
 * knot vector (the union), each exactly the same shape as before.
 */
export function surfaceCompatible(
  surfaces: readonly NurbsSurface[],
  dir: SurfaceDirection,
): Result<NurbsSurface[], ModelingError> {
  if (!Array.isArray(surfaces)) {
    return err(invalid('compatible takes at least one surface', {}));
  }
  return unwrapNurbsResult(rustNurbsSurfaceCompatible(surfaces, dir)) as Result<
    NurbsSurface[],
    ModelingError
  >;
}

/**
 * Extend the patch past `side` by about `length` meters (the mean distance between the
 * old and the new side). The original domain keeps its shape; the new domain grows by
 * the extension's parameter length.
 */
export function surfaceExtend(
  s: NurbsSurface,
  side: PatchSide,
  length: number,
  options: ExtendOptions = {},
): Result<NurbsSurface, ModelingError> {
  return unwrapNurbsResult(rustNurbsSurfaceExtend(s, side, length, options)) as Result<
    NurbsSurface,
    ModelingError
  >;
}

/**
 * Least-squares surface fitting with variational fairing terms: a grid of points is
 * approximated by a control net much smaller than the grid, optionally with fixed
 * boundary curves, and the net can grow span by span until it reaches an error bound.
 */
export interface FitSurfaceOptions {
  /** Degrees along u and v (default [3, 3]). Primary panels use 5 to 7. */
  readonly degree?: readonly [number, number];
  /**
   * Control points along u and v, or 'auto': start with one span per direction and add
   * spans (where the error is largest) until `maxError` holds or `maxNet` is reached.
   */
  readonly net: readonly [number, number] | 'auto';
  /** Largest point error for 'auto', meters. */
  readonly maxError?: number;
  /** Net limit for 'auto' (default [8, 8], the primary limit). */
  readonly maxNet?: readonly [number, number];
  /**
   * Fairing weights (dimensionless; the energies integrate squared first, second and third
   * derivatives over the unit parameter square, the data term is the mean squared error):
   * `stretch` tightens the surface, `bend` reduces curvature, `rate` its variation.
   */
  readonly fair?: { readonly stretch?: number; readonly bend?: number; readonly rate?: number };
  /**
   * Fixed boundary curves: the side's control row becomes exactly the curve (raised to the
   * fit degree; its domain maps onto the side). `u0` and `u1` run along v.
   */
  readonly boundaries?: Partial<Readonly<Record<PatchSide, NurbsCurve>>>;
  /** Grid parameters (default 'chord', averaged over rows and columns). */
  readonly parametrization?: Parametrization;
  /** Explicit increasing parameters from 0 to 1 per grid direction. */
  readonly parameters?: { readonly u: readonly number[]; readonly v: readonly number[] };
}

export interface FitSurfaceResult {
  readonly surface: NurbsSurface;
  /** Root mean square and largest distance between a grid point and its surface point, m. */
  readonly rms: number;
  readonly max: number;
  /** Where `max` occurs: grid indices and the grid point. */
  readonly at: { readonly i: number; readonly j: number; readonly point: Tuple3 };
  readonly net: readonly [number, number];
  /** False when 'auto' stopped at `maxNet` above `maxError`. */
  readonly converged: boolean;
}

function __nurbs_fit_invalid(
  expected: string,
  detail: Record<string, unknown> = {},
): ModelingError {
  return modelingError('model-invalid-argument', expected, detail);
}

/** Gauss-Legendre nodes and weights on [-1, 1] (Newton on the Legendre recurrence). */
function gaussLegendre(n: number): { x: number[]; w: number[] } {
  const x: number[] = [];
  const w: number[] = [];
  for (let i = 1; i <= n; i++) {
    let z = cos((Math.PI * (i - 0.25)) / (n + 0.5));
    let dp = 1;
    for (let it = 0; it < 100; it++) {
      let p0 = 1;
      let p1 = z;
      for (let k = 2; k <= n; k++) {
        const p2 = ((2 * k - 1) * z * p1 - (k - 1) * p0) / k;
        p0 = p1;
        p1 = p2;
      }
      const pn = n === 1 ? z : p1;
      const pm = n === 1 ? 1 : p0;
      dp = (n * (z * pn - pm)) / (z * z - 1);
      const step = pn / dp;
      z -= step;
      if (Math.abs(step) < 1e-16) break;
    }
    x.push(z);
    w.push(2 / ((1 - z * z) * dp * dp));
  }
  return { x, w };
}

/** Gram matrix of the `order`-th derivatives of the basis on its domain, row-major. */
function gram(p: number, knots: readonly number[], count: number, order: number): Float64Array {
  const G = new Float64Array(count * count);
  if (order > p) return G;
  const { x, w } = gaussLegendre(p + 1);
  for (let s = p; s < count; s++) {
    const a = knots[s] as number;
    const b = knots[s + 1] as number;
    if (!(b > a)) continue;
    for (const [q, xi] of x.entries()) {
      const t = a + ((b - a) * (xi + 1)) / 2;
      const d = basisDerivatives(s, t, p, order, knots)[order] as number[];
      const wq = ((w[q] as number) * (b - a)) / 2;
      for (let r = 0; r <= p; r++)
        for (let c = 0; c <= p; c++) {
          const o = (s - p + r) * count + (s - p + c);
          G[o] = (G[o] as number) + wq * (d[r] as number) * (d[c] as number);
        }
    }
  }
  return G;
}

/** Fairing weights: integrated squared first (stretch), second (bend) and third (rate) derivatives. */
export interface Fairing {
  readonly stretch: number;
  readonly bend: number;
  readonly rate: number;
}

/**
 * @internal The fairing energy of a tensor net (p, U) x (q, V) as the quadratic form
 * sum g P[ki] P[kj] over control keys `i * nv + j`; `visit` receives every non-zero term in
 * a fixed order. Used by `fillN`.
 */
export function forEachFairing(
  p: number,
  U: readonly number[],
  q: number,
  V: readonly number[],
  fair: Fairing,
  visit: (ki: number, kj: number, g: number) => void,
): void {
  const nu = U.length - p - 1;
  const nv = V.length - q - 1;
  const terms: [number, number, number][] = [];
  if (fair.stretch > 0) terms.push([1, 0, fair.stretch], [0, 1, fair.stretch]);
  if (fair.bend > 0) terms.push([2, 0, fair.bend], [1, 1, 2 * fair.bend], [0, 2, fair.bend]);
  if (fair.rate > 0)
    terms.push([3, 0, fair.rate], [2, 1, 3 * fair.rate], [1, 2, 3 * fair.rate], [0, 3, fair.rate]);
  for (const [a, b, weight] of terms) {
    const Gu = gram(p, U, nu, a);
    const Gv = gram(q, V, nv, b);
    for (let i = 0; i < nu; i++)
      for (let k = 0; k < nu; k++) {
        const gu = Gu[i * nu + k] as number;
        if (gu === 0) continue;
        for (let j = 0; j < nv; j++)
          for (let l = 0; l < nv; l++) {
            const g = weight * gu * (Gv[j * nv + l] as number);
            if (g !== 0) visit(i * nv + j, k * nv + l, g);
          }
      }
  }
}

function validateFitShape(
  rows: readonly (readonly Tuple3[])[],
  options: FitSurfaceOptions,
): ModelingError | undefined {
  if (!Array.isArray(rows) || rows.length < 2 || (rows[0]?.length ?? 0) < 2) {
    return __nurbs_fit_invalid('a fit grid has at least 2 x 2 points in equal rows', {
      rows: rows?.length,
    });
  }
  if (options.boundaries !== undefined) {
    for (const side of Object.keys(options.boundaries)) {
      if (!PATCH_SIDES.includes(side as PatchSide)) {
        return __nurbs_fit_invalid("boundaries are keyed by 'u0', 'u1', 'v0' or 'v1'", { side });
      }
    }
  }
  if (options.net !== 'auto' && (!Array.isArray(options.net) || options.net.length !== 2)) {
    return __nurbs_fit_invalid(
      'net holds two integers from degree + 1 to the grid size (larger nets need fair weights)',
      { net: options.net },
    );
  }
  if (
    options.maxNet !== undefined &&
    (!Array.isArray(options.maxNet) || options.maxNet.length !== 2)
  ) {
    return __nurbs_fit_invalid('maxNet holds two integers >= degree + 1', {
      maxNet: options.maxNet,
    });
  }
  return undefined;
}

/**
 * Fit a grid of points `rows[i][j]` (i along u, j along v) with a smaller control net:
 * least squares plus optional fairing and fixed boundary curves. With
 * `net: 'auto'` the fit starts from one span per direction and adds spans
 * until `maxError` holds.
 */
export function fitSurface(
  rows: readonly (readonly Tuple3[])[],
  options: FitSurfaceOptions,
): Result<FitSurfaceResult, ModelingError> {
  const shapeErr = validateFitShape(rows, options);
  if (shapeErr !== undefined) return err(shapeErr);
  return unwrapNurbsResult(rustNurbsFitSurface(rows, options)) as Result<
    FitSurfaceResult,
    ModelingError
  >;
}

export interface FairSurfaceOptions {
  /** Fairing weights against the mean squared control-point move (the `fitSurface` scale). */
  readonly fair: { readonly stretch?: number; readonly bend?: number; readonly rate?: number };
  /** Control rows that stay put (default 'boundary': the four outer rows). */
  readonly keep?: 'boundary' | 'none';
}

/**
 * Fair a non-rational surface (equal weights count as non-rational; the result has none)
 * in place of its knots: the control net minimizing the mean
 * squared move plus the `fitSurface` fairing energy, solved sparse (Jacobi-preconditioned
 * CG, started at the input net, so a net already at the minimum comes back unchanged).
 */
export function fairSurface(
  s: NurbsSurface,
  options: FairSurfaceOptions,
): Result<NurbsSurface, ModelingError> {
  return unwrapNurbsResult(rustNurbsFairSurface(s, options)) as Result<NurbsSurface, ModelingError>;
}

/**
 * Boundary matching (G0 to G3 matching): move the control rows of patch `a`
 * next to `sideA` so it meets `b`'s `sideB` with G0 to G3 continuity. Both sides are made
 * compatible along the edge first (same degree and knots, exact); then rows 0..level
 * of `a` (counted from the edge) are set from `b`'s cross-edge derivatives under a
 * constant reparametrization chosen to move `a` least. No other control point changes.
 */
export type MatchLevel = Continuity;

export interface MatchOptions {
  readonly level: MatchLevel;
  /** 'a' (default) moves only `a`; 'both' moves both patches toward a common edge. */
  readonly modify?: 'a' | 'both';
  /** Keep `a`'s edge row (and `b`'s, with 'both') where it is; match only the derivatives. */
  readonly lockPosition?: boolean;
  /**
   * Continuity `a`'s opposite side must keep (its rows stay fixed): default 'G0', the
   * opposite edge does not move; 'none' lets the match move it.
   */
  readonly opposite?: MatchLevel | 'none';
  /**
   * Spread the last matched row's displacement over the free rows behind it, fading
   * linearly to zero (0, the default: only the matched rows move; 1: across all free rows).
   */
  readonly influence?: number;
  /** Residual samples along the edge (default 32). */
  readonly samples?: number;
  /**
   * Where the constant reparametrization is fit: 'fit' (default) to every control column,
   * 'ends' to the two end columns only, so a side whose ends lie on fixed curves (pieces of
   * the same feature lines as the master's adjacent sides) keeps them exactly.
   */
  readonly scale?: 'fit' | 'ends';
}

export interface MatchResult {
  readonly a: NurbsSurface;
  readonly b: NurbsSurface;
  /** Measured on the result along the edge. */
  readonly residual: EdgeResidual;
  /** Control rows of `a` that changed, counted from the edge. */
  readonly rows: number;
}

/**
 * Match `a`'s `sideA` to `b`'s `sideB` (see the module comment). Fails with
 * `model-precondition` when `a` lacks the rows or degree the level needs, when the
 * patches fold over at the edge, or for rational patches.
 */
export function matchSurfaces(
  a: NurbsSurface,
  sideA: PatchSide,
  b: NurbsSurface,
  sideB: PatchSide,
  options: MatchOptions,
): Result<MatchResult, ModelingError> {
  const matched = unwrapNurbsResult(rustNurbsMatchSurfaces(a, sideA, b, sideB, options));
  if (!matched.ok) return matched;
  const outA = matched.value.a as NurbsSurface;
  const outB = (options.modify ?? 'a') === 'both' ? (matched.value.b as NurbsSurface) : b;
  const residual = measureEdge(outA, sideA, outB, sideB, options.samples ?? 32);
  if (!residual.ok) return residual;
  return ok({ a: outA, b: outB, residual: residual.value, rows: matched.value.rows });
}

/** Approximation controls for a free-form surface offset. */
export interface OffsetSurfaceOptions {
  /** Largest independently measured offset error in meters (default 1e-5). */
  readonly tolerance?: number;
  /** Maximum fitted control points in u and v (default [32, 32]). */
  readonly maxNet?: readonly [number, number];
}

/** Fitted offset and independently measured geometric error. */
export interface OffsetSurfaceResult {
  /** The output knot domains map affinely to the input domains, preserving parameter correspondence. */
  readonly surface: NurbsSurface;
  /** Largest of the off-grid pointwise and true-distance errors, in meters. */
  readonly max: number;
  /** RMS of off-grid pointwise errors, including true-distance checks at the independent subset. */
  readonly rms: number;
  readonly net: readonly [number, number];
  /** True when the independent off-grid maximum is no greater than the requested tolerance. */
  readonly converged: boolean;
  /** Smallest sampled radius on the side toward which the offset moves; Infinity when none exists. */
  readonly minRadius: number;
}

/** Fit the exact normal offset of a NURBS patch, rejecting sampled focal-distance folds. */
export function offsetSurface(
  s: NurbsSurface,
  distance: number,
  options: OffsetSurfaceOptions = {},
): Result<OffsetSurfaceResult, ModelingError> {
  if (
    options.maxNet !== undefined &&
    (!Array.isArray(options.maxNet) || options.maxNet.length !== 2)
  ) {
    return err(
      modelingError(
        'model-invalid-argument',
        'maxNet holds two integers >= the surface degrees + 1',
        { maxNet: options.maxNet },
      ),
    );
  }
  const res = unwrapNurbsResult(rustNurbsOffsetSurface(s, distance, options)) as Result<
    OffsetSurfaceResult,
    ModelingError
  >;
  if (!res.ok || distance !== 0) return res;
  return ok({ ...res.value, surface: s });
}

/** Options for an arc-length rail sweep. */
export interface RailSweepOptions {
  /** Normalized arc-length station of each section, increasing from 0 to 1. */
  readonly parameters?: readonly number[];
  /** Rotation-minimizing frame (default) or a frame aligned to a fixed up direction. */
  readonly frame?: 'rmf' | { readonly up: Tuple3 };
  /** Maximum measured between-station deviation in meters (default 1e-5). */
  readonly tolerance?: number;
  /** Maximum loft stations (default 65). */
  readonly maxStations?: number;
  /** Degree along the rail (default 3). */
  readonly degree?: number;
}

/** A rail-sweep surface and its between-station convergence evidence. */
export interface RailSweepResult {
  readonly surface: NurbsSurface;
  readonly stations: number;
  readonly deviation: number;
  readonly converged: boolean;
}

/** Options for a two-rail sweep. */
export interface BirailOptions extends Omit<RailSweepOptions, 'frame'> {
  /** Uniformly scale the section by chord ratio (default), or scale only its width. */
  readonly scale?: 'uniform' | 'width';
}

/** A two-rail sweep and the maximum sampled mismatch at each rail. */
export interface BirailResult extends RailSweepResult {
  readonly railGap: readonly [number, number];
}

function validateSweepFrame(frame: RailSweepOptions['frame']): ModelingError | undefined {
  if (frame === undefined || frame === 'rmf') return undefined;
  if (
    typeof frame !== 'object' ||
    frame === null ||
    !Array.isArray(frame.up) ||
    frame.up.length !== 3
  ) {
    return modelingError('model-invalid-argument', "frame is 'rmf' or has a finite up vector", {
      frame,
    });
  }
  return undefined;
}

/** Sweep compatible sections along a rail using a transported or fixed-up frame. */
export function sweepSurface(
  rail: NurbsCurve,
  sections: readonly NurbsCurve[],
  options: RailSweepOptions = {},
): Result<RailSweepResult, ModelingError> {
  const frameErr = validateSweepFrame(options.frame);
  if (frameErr !== undefined) return err(frameErr);
  return unwrapNurbsResult(rustNurbsSweepSurface(rail, sections, options)) as Result<
    RailSweepResult,
    ModelingError
  >;
}

/** Build a surface between two rails, with sections constrained to both rails. */
export function birailSurface(
  railA: NurbsCurve,
  railB: NurbsCurve,
  sections: readonly NurbsCurve[],
  options: BirailOptions = {},
): Result<BirailResult, ModelingError> {
  return unwrapNurbsResult(rustNurbsBirailSurface(railA, railB, sections, options)) as Result<
    BirailResult,
    ModelingError
  >;
}

/**
 * N-sided hole filling by the midpoint scheme, solved as one plate: the
 * center O sits on the boundary's normal, n quads [O, e(k-1), c(k), e(k)] join the side
 * midpoints e and hole corners c, and all quads are faired together under penalty
 * continuity rows, outer `n . S_cross = 0` and spoke `X_l + X_r = 2 cos(2 pi / n)(1 - t) T`.
 */
export type FillBoundary =
  | {
      readonly surface: NurbsSurface;
      readonly side: PatchSide;
      /** Normalized sub-range of the side (default [0, 1]). */
      readonly range?: readonly [number, number];
    }
  /** A bare curve bounds the fill with G0 only. */
  | { readonly curve: NurbsCurve };

export interface FillOptions {
  /**
   * The hole sides in loop order (3 to 8). A side is one boundary, or an array of
   * consecutive boundaries joined G1 (face isoparm + blend end + face isoparm). A piece may
   * run either way; each must end where the next begins.
   */
  readonly boundaries: readonly (FillBoundary | readonly FillBoundary[])[];
  /** 'G1' (default) everywhere; 'G2' to the neighbours along the outer sides (spokes stay G1). */
  readonly continuity?: 'G0' | 'G1' | 'G2';
  /** Loop closure tolerance, meters (default 1e-6). */
  readonly tolerance?: number;
}

/** Residual of one outer side (against its neighbours) or spoke (between two quads). */
export interface FillResidual extends EdgeResidual {
  readonly edge: 'side' | 'spoke';
  /** Index of the side in `boundaries`; spoke k ends at the midpoint of side k. */
  readonly index: number;
}

export interface FillResult {
  /** One quad per hole corner, normals oriented with the neighbour surfaces. */
  readonly patches: readonly NurbsSurface[];
  readonly residual: readonly FillResidual[];
  /**
   * Largest angle between a quad normal and the boundary-oriented reference (the bilinear
   * blend of the normals at the quad corners), degrees, over a 41 x 41 grid per quad; a fold
   * exceeds 90 and fails with `model-degenerate`.
   */
  readonly normalSpread: number;
}

function __surface_fill_invalid(
  expected: string,
  detail: Record<string, unknown> = {},
): ModelingError {
  return modelingError('model-invalid-argument', expected, detail);
}

function ffErrorToModelingError(error: RustFfErrorPayload): ModelingError {
  return modelingError(
    error.code as ModelingErrorCode,
    error.expected || error.message,
    error.detail,
    error.hint ?? undefined,
  );
}

function unwrapFf<T>(res: KernelResult<RustFfDomainOutcome<T>>): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(ffErrorToModelingError(res.value.error));
  return ok(res.value.value);
}

function validatePiece(piece: unknown, side: number): ModelingError | undefined {
  if (piece === null || typeof piece !== 'object')
    return __surface_fill_invalid('each boundary has a surface and side, or a curve', { side });
  if ('curve' in piece) {
    const c = (piece as { curve?: unknown }).curve as Partial<NurbsCurve> | undefined;
    if (c === null || typeof c !== 'object' || !Array.isArray(c.points) || !Array.isArray(c.knots))
      return __surface_fill_invalid('each boundary curve is a valid NURBS curve', { side });
    return undefined;
  }
  const b = piece as Partial<Extract<FillBoundary, { readonly surface: NurbsSurface }>>;
  const s = b.surface as Partial<NurbsSurface> | undefined;
  if (
    s === null ||
    typeof s !== 'object' ||
    !Array.isArray(s.points) ||
    !Array.isArray(s.knotsU) ||
    !Array.isArray(s.knotsV)
  )
    return __surface_fill_invalid('each boundary has a surface and side, or a curve', { side });
  return undefined;
}

function validateFillOptions(options: FillOptions): ModelingError | undefined {
  if (options === null || typeof options !== 'object' || !Array.isArray(options.boundaries))
    return __surface_fill_invalid('options.boundaries lists the hole sides');
  for (let i = 0; i < options.boundaries.length; i++) {
    const entry = options.boundaries[i];
    const pieces = Array.isArray(entry) ? entry : [entry];
    for (const piece of pieces) {
      const bad = validatePiece(piece, i);
      if (bad !== undefined) return bad;
    }
  }
  return undefined;
}

/**
 * Fill an n-sided hole (3 to 8 sides) bounded by patch sides or curves with n quads that
 * meet the neighbours G1 (or G2 along the outer sides) and each other G1, solved
 * simultaneously so the spokes close around the center. Residuals are measured on the
 * result per outer side and spoke; spans grow until every G1 angle is <= 0.1 deg. A quad
 * folding against the boundary orientation is `model-degenerate`; a G1 angle still above
 * 0.1 deg after the last span count (neighbour normals that disagree at a corner) is
 * `model-precondition` with the residuals.
 */
export function fillN(options: FillOptions): Result<FillResult, ModelingError> {
  const bad = validateFillOptions(options);
  if (bad !== undefined) return err(bad);
  return unwrapFf(rustFfFillN(options));
}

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

function __nurbs_invalid(expected: string, detail: Record<string, unknown> = {}): ModelingError {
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
      return err(__nurbs_invalid('curve points are finite [x, y, z]', { point: p }));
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
    return err(__nurbs_invalid('surface control rows have equal length', {}));
  }
  if (
    s.weights !== undefined &&
    (s.weights.length !== nu || s.weights.some((r) => r.length !== nv))
  ) {
    return err(__nurbs_invalid('surface has one weight per control point', {}));
  }
  for (let i = 0; i < nu; i++) {
    const row = s.points[i] as readonly Tuple3[];
    for (let j = 0; j < nv; j++) {
      const p = row[j];
      if (!Array.isArray(p) || p.length !== 3) {
        return err(__nurbs_invalid('surface points are finite [x, y, z]', { point: p }));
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
