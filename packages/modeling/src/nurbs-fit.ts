import { err, type Result } from '@forgeax/engine-types';
import { rustNurbsFairSurface, rustNurbsFitSurface } from '@forgeax/modeling-kernel';
import { cos } from './dmath';
import { type ModelingError, modelingError } from './errors';
import type { Tuple3 } from './geom';
import {
  basisDerivatives,
  type NurbsCurve,
  type NurbsSurface,
  type Parametrization,
  unwrapNurbsResult,
} from './nurbs';
import { PATCH_SIDES, type PatchSide } from './nurbs-surface';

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

function invalid(expected: string, detail: Record<string, unknown> = {}): ModelingError {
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
    return invalid('a fit grid has at least 2 x 2 points in equal rows', { rows: rows?.length });
  }
  if (options.boundaries !== undefined) {
    for (const side of Object.keys(options.boundaries)) {
      if (!PATCH_SIDES.includes(side as PatchSide)) {
        return invalid("boundaries are keyed by 'u0', 'u1', 'v0' or 'v1'", { side });
      }
    }
  }
  if (options.net !== 'auto' && (!Array.isArray(options.net) || options.net.length !== 2)) {
    return invalid(
      'net holds two integers from degree + 1 to the grid size (larger nets need fair weights)',
      { net: options.net },
    );
  }
  if (
    options.maxNet !== undefined &&
    (!Array.isArray(options.maxNet) || options.maxNet.length !== 2)
  ) {
    return invalid('maxNet holds two integers >= degree + 1', { maxNet: options.maxNet });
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
