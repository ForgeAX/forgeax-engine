import { ok, type Result } from '@forgeax/engine-types';
import { atan2, cos, sin } from './dmath';
import {
  degenerateGeometry,
  failedPrecondition,
  invalidArgument,
  type ModelingError,
} from './errors';
import {
  type Axis,
  add,
  axisIndex,
  cross,
  dot,
  length,
  normalize,
  resolveSegments,
  type SegmentsOrTolerance,
  scale,
  sub,
  type Tuple3,
} from './geom';
import { requireFinite, requirePositive, requireSegments } from './ops';

/** Corner rounding of a polyline: each corner becomes a circular arc of `radius`. */
export type PathBend = {
  readonly radius: number;
} & SegmentsOrTolerance<{
  /** Arc segments per corner (>= 1). */
  readonly segments?: number;
}>;

/** Helix rising along `axis` from `center`: springs and threads. */
export type HelixPath = {
  readonly radius: number;
  /** Rise per turn along the axis (meters, > 0). */
  readonly pitch: number;
  /** Number of turns (> 0, fractional allowed). */
  readonly turns: number;
  readonly axis?: Axis;
  readonly center?: Tuple3;
  readonly startAngle?: number;
  /** 'right' (default) turns right-handed about the rising axis. */
  readonly handedness?: 'right' | 'left';
} & SegmentsOrTolerance<{
  /** Samples per turn (>= 3). */
  readonly segments: number;
}>;

export interface ParametricCurveOptions {
  /** Parameter interval `[t0, t1]` (default `[0, 1]`). */
  readonly domain?: readonly [number, number];
  /** Geometric chord tolerance in meters (default 1e-4). */
  readonly tolerance?: number;
  /** Initial uniform subdivisions before adaptive refinement (default 32). */
  readonly segments?: number;
}

/**
 * Explicit knot parametrization for Catmull-Rom splines.
 *
 * - `'centripetal'` (default in `curve.ts`): Barry-Goldman knots (`alpha = 0.5`), preventing
 *   cusps and self-loops within a span on non-uniform control point spacing.
 * - `'uniform'`: evenly spaced knots (`alpha = 0`), matching legacy uniform sampling.
 */
export type CatmullRomParametrization = 'centripetal' | 'uniform';

/**
 * A 3D path specification. Smooth kinds can be sampled by an explicit segment count
 * or adaptively by geometric chord tolerance, decoupled from display mesh density.
 */
export type PathSpec =
  | {
      readonly kind: 'polyline';
      readonly points: readonly Tuple3[];
      readonly bend?: PathBend;
    }
  | {
      /** Catmull-Rom spline through `points` (defaults to `'centripetal'`). */
      readonly kind: 'catmullRom';
      readonly points: readonly Tuple3[];
      /** Samples per control span (>= 1); omit to sample by geometric tolerance. */
      readonly segments?: number;
      /** Geometric chord tolerance in meters when `segments` is omitted. */
      readonly tolerance?: number;
      /** Explicit knot strategy (`'centripetal'` default or `'uniform'`). */
      readonly parametrization?: CatmullRomParametrization;
    }
  | {
      /** Circular arc about `axis` through `center`, right-handed by default. */
      readonly kind: 'arc';
      readonly radius: number;
      /** Degrees, within (0, 360]. */
      readonly angle: number;
      /** Segments along the arc (>= 1); omit to sample by geometric tolerance. */
      readonly segments?: number;
      /** Geometric chord tolerance in meters when `segments` is omitted. */
      readonly tolerance?: number;
      readonly axis?: Axis;
      readonly center?: Tuple3;
      /** Degrees; 0 lies on the axis after `axis` in x, y, z order (z for 'y'). */
      readonly startAngle?: number;
      readonly handedness?: 'right' | 'left';
    }
  | ({ readonly kind: 'helix' } & HelixPath)
  | ({
      readonly kind: 'curve';
      readonly evaluate: (t: number) => Tuple3;
    } & ParametricCurveOptions)
  | {
      readonly kind: 'reverse';
      readonly path: PathInput;
    };

/** A cross-section frame at one path station; `x`, `y` and `tangent` are right-handed (`x = y x tangent`). */
export interface Frame {
  readonly point: Tuple3;
  readonly tangent: Tuple3;
  readonly x: Tuple3;
  readonly y: Tuple3;
  /** Arc length in meters from the first station. */
  readonly s: number;
  /** Turning angle of the path at this station (radians). */
  readonly turn: number;
  /** Unit direction in the section plane along which a miter stretches the section. */
  readonly miterAxis: Tuple3;
  /** Stretch along `miterAxis` that keeps the section width across a joint (1 = none). */
  readonly miter: number;
  /** True when this station is an explicit sharp polyline corner with distinct incoming/outgoing tangents. */
  readonly corner?: boolean;
}

export type FrameMode = 'rmf' | 'up';

export interface PathSampleOptions {
  /** Whether the path closes back to its first station (default false). */
  readonly closed?: boolean;
  /** Frame transport mode: rotation-minimizing ('rmf', default) or fixed up reference ('up'). */
  readonly frame?: FrameMode;
  /** Initial ('rmf') or reference ('up') section Y direction (default [0, 1, 0]). */
  readonly up?: Tuple3;
  /** Optional secondary rail steering section X toward the matching arc-length share on `rail`. */
  readonly rail?: PathInput;
  /** Geometric chord tolerance in meters for smooth curve table construction (default 1e-4). */
  readonly tolerance?: number;
}

export interface FrameAtOptions {
  /**
   * Limit side required when querying directly on an explicit sharp polyline corner:
   * `'in'` selects the incoming segment frame, `'out'` selects the outgoing segment frame.
   */
  readonly side?: 'in' | 'out';
}

export type PathStationsOptions =
  | {
      readonly count: number;
      readonly start?: number;
      readonly end?: number;
      readonly side?: 'in' | 'out';
    }
  | {
      readonly spacing: number;
      readonly start?: number;
      readonly end?: number;
      readonly side?: 'in' | 'out';
    };

/**
 * Reusable sampled path evaluation table holding cumulative arc length `s`, positions,
 * tangents and orthonormal section frames `(x, y, tangent)` for shared consumption by
 * `model().sweep` and project part placement.
 */
export interface SampledPath {
  readonly kind: 'sampled';
  /** Total arc length in meters. */
  readonly length: number;
  readonly closed: boolean;
  readonly tolerance: number;
  readonly mode: FrameMode;
  readonly up: Tuple3;
  /** True when every span comes from a smooth curve (no unfilleted sharp corners). */
  readonly smooth: boolean;
  /** Underlying station frames of the arc-length table. */
  readonly frames: readonly Frame[];
  /** Optional sampled guide rail when this path's section frames are steered by a rail. */
  readonly rail?: SampledPath;
  /** Evaluate position, tangent and orthonormal section frame at `distance` meters along the path. */
  frameAt(distance: number, options?: FrameAtOptions): Result<Frame, ModelingError>;
  /** Evaluate multiple placement frames along the path; closed paths never duplicate start/end at the seam. */
  stations(options: PathStationsOptions): Result<Frame[], ModelingError>;
}

/** A path input: a declarative spec, a bare point list (polyline), or an already-sampled `SampledPath`. */
export type PathInput = PathSpec | readonly Tuple3[] | SampledPath;

export function isSampledPath(input: PathInput): input is SampledPath {
  return !Array.isArray(input) && (input as { readonly kind?: string }).kind === 'sampled';
}

const DEFAULT_SAMPLE_TOLERANCE = 1e-4;
const SHARP_CORNER_RADIANS = 1e-4;
const MAX_ADAPTIVE_DEPTH = 12;
const MAX_ADAPTIVE_POINTS = 65_536;
const MAX_STATIONS = 100_000;
const ADAPTIVE_INTERIOR_PROBES = [0.17, 0.37, 0.5, 0.68, 0.83] as const;

interface RawSampledTable {
  readonly points: Tuple3[];
  /** Parameter value in `[0, 1]` per point for error range reporting. */
  readonly params: number[];
  /** Per-span smoothness (`true` = smooth curve span, `false` = straight polyline chord). */
  readonly smoothSpan: boolean[];
  /** Per-station explicit sharp-corner marker (`true` = unfilleted polyline vertex). */
  readonly explicitVertex: boolean[];
}

interface CornerLimits {
  readonly isCorner: boolean;
  readonly inTangent: Tuple3;
  readonly outTangent: Tuple3;
  inY: Tuple3;
  outY: Tuple3;
}

function requirePoint(name: string, p: Tuple3): Result<void, ModelingError> {
  if (!Array.isArray(p) || p.length < 3) {
    return invalidArgument(`${name} is a 3D point [x, y, z]`, { value: p });
  }
  for (let k = 0; k < 3; k++) {
    const checked = requireFinite(name, p[k] as number);
    if (!checked.ok) return checked;
  }
  return ok(undefined);
}

function requirePoints(
  name: string,
  points: readonly Tuple3[],
  minimum: number,
): Result<void, ModelingError> {
  if (points.length < minimum) {
    return invalidArgument(`${name} has at least ${minimum} points`, {
      count: points.length,
    });
  }
  for (const p of points) {
    const checked = requirePoint(name, p);
    if (!checked.ok) return checked;
  }
  return ok(undefined);
}

function same(a: Tuple3, b: Tuple3): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function lerp3(a: Tuple3, b: Tuple3, t: number): Tuple3 {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/** Unit vectors (u, w) of the plane about `axis`, right-handed: u x w = axis. */
function planeAxes(axis: Axis): [Tuple3, Tuple3, Tuple3] {
  const k = axisIndex(axis);
  const e = (i: number): Tuple3 => [i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0];
  return [e((k + 1) % 3), e((k + 2) % 3), e(k)];
}

function perpendicular(v: Tuple3, t: Tuple3): Tuple3 {
  return sub(v, scale(t, dot(v, t)));
}

function rotateAbout(v: Tuple3, axis: Tuple3, angle: number): Tuple3 {
  const c = cos(angle);
  const s = sin(angle);
  return add(add(scale(v, c), scale(cross(axis, v), s)), scale(axis, dot(axis, v) * (1 - c)));
}

function doubleReflectTransport(r: Tuple3, p0: Tuple3, t0: Tuple3, p1: Tuple3, t1: Tuple3): Tuple3 {
  const v1 = sub(p1, p0);
  const c1 = dot(v1, v1);
  if (c1 <= 1e-24) {
    const axis = cross(t0, t1);
    const axisLen = length(axis);
    if (axisLen <= 1e-12) return normalize(perpendicular(r, t1));
    const angle = atan2(axisLen, dot(t0, t1));
    return normalize(perpendicular(rotateAbout(r, scale(axis, 1 / axisLen), angle), t1));
  }
  const rL = sub(r, scale(v1, (2 / c1) * dot(v1, r)));
  const tL = sub(t0, scale(v1, (2 / c1) * dot(v1, t0)));
  const v2 = sub(t1, tL);
  const c2 = dot(v2, v2);
  const next = c2 <= 1e-24 ? rL : sub(rL, scale(v2, (2 / c2) * dot(v2, rL)));
  return normalize(perpendicular(next, t1));
}

interface AdaptiveSpanCheck {
  readonly tm: number;
  readonly pm: Tuple3;
  readonly maxSagitta: number;
  readonly minBendCos: number;
  readonly hasInflection: boolean;
}

function measureAdaptiveSpan(
  evalAt: (t: number) => Result<Tuple3, ModelingError>,
  ta: number,
  pa: Tuple3,
  tb: number,
  pb: Tuple3,
  sagittaLimit: number,
): Result<AdaptiveSpanCheck, ModelingError> {
  const chain: Tuple3[] = [pa];
  const devs: Tuple3[] = [];
  let pm: Tuple3 = pa;
  let maxSagitta = 0;
  for (let k = 0; k < ADAPTIVE_INTERIOR_PROBES.length; k++) {
    const u = ADAPTIVE_INTERIOR_PROBES[k] as number;
    const t = ta + (tb - ta) * u;
    const pRes = evalAt(t);
    if (!pRes.ok) return pRes;
    const pt = pRes.value;
    if (k === 2) pm = pt;
    chain.push(pt);
    const dev = sub(pt, lerp3(pa, pb, u));
    const sag = length(dev);
    if (sag > maxSagitta) maxSagitta = sag;
    if (sag > sagittaLimit) devs.push(dev);
  }
  chain.push(pb);

  let hasInflection = false;
  for (let i = 1; i < devs.length; i++) {
    if (dot(devs[0] as Tuple3, devs[i] as Tuple3) < 0) {
      hasInflection = true;
      break;
    }
  }

  let minBendCos = 1;
  for (let i = 1; i < chain.length - 1; i++) {
    const da = sub(chain[i] as Tuple3, chain[i - 1] as Tuple3);
    const db = sub(chain[i + 1] as Tuple3, chain[i] as Tuple3);
    const la = length(da);
    const lb = length(db);
    if (la > 1e-12 && lb > 1e-12) {
      const c = dot(da, db) / (la * lb);
      if (c < minBendCos) minBendCos = c;
    }
  }
  return ok({ tm: 0.5 * (ta + tb), pm, maxSagitta, minBendCos, hasInflection });
}

/**
 * Adaptive 1D parametric curve sampler with multi-point asymmetric interior probes and
 * inflection detection. Note: any finite black-box sampler probes finitely many parameter
 * positions per initial segment; features narrower than all initial probe intervals still
 * require `segments` commensurate with the curve's oscillation count.
 */
function adaptiveSample1D(
  evalAt: (t: number) => Result<Tuple3, ModelingError>,
  t0: number,
  t1: number,
  initialSegments: number,
  sagittaLimit: number,
  closed: boolean,
): Result<{ points: Tuple3[]; params: number[] }, ModelingError> {
  const outPts: Tuple3[] = [];
  const outParams: number[] = [];

  const subdivideSpan = (
    ta: number,
    pa: Tuple3,
    tb: number,
    pb: Tuple3,
    depth: number,
  ): Result<void, ModelingError> => {
    const checked = measureAdaptiveSpan(evalAt, ta, pa, tb, pb, sagittaLimit);
    if (!checked.ok) return checked;
    const { tm, pm, maxSagitta, minBendCos, hasInflection } = checked.value;
    const needsSplit = maxSagitta > sagittaLimit || hasInflection || minBendCos < 0.999;
    if (needsSplit) {
      if (depth >= MAX_ADAPTIVE_DEPTH || outPts.length >= MAX_ADAPTIVE_POINTS) {
        if (maxSagitta > sagittaLimit || minBendCos < 0.99) {
          return failedPrecondition(
            'adaptive curve sampling reached the subdivision limit before meeting tolerance',
            {
              reason: 'curve-subdivision-limit',
              maxDepth: MAX_ADAPTIVE_DEPTH,
              maxPoints: MAX_ADAPTIVE_POINTS,
              range: [ta, tb],
              measuredDeviation: maxSagitta,
              sagittaLimit,
            },
            'increase initial path.curve segments, relax tolerance, or split discontinuous / high-frequency intervals',
          );
        }
      } else {
        const left = subdivideSpan(ta, pa, tm, pm, depth + 1);
        if (!left.ok) return left;
        return subdivideSpan(tm, pm, tb, pb, depth + 1);
      }
    }
    outPts.push(pb);
    outParams.push(tb);
    return ok(undefined);
  };

  const pStart = evalAt(t0);
  if (!pStart.ok) return pStart;
  outPts.push(pStart.value);
  outParams.push(t0);
  let prevT = t0;
  let prevP = pStart.value;

  for (let i = 1; i <= initialSegments; i++) {
    const nextT = i === initialSegments ? t1 : t0 + ((t1 - t0) * i) / initialSegments;
    const nextPRes = evalAt(nextT);
    if (!nextPRes.ok) return nextPRes;
    const step = subdivideSpan(prevT, prevP, nextT, nextPRes.value, 0);
    if (!step.ok) return step;
    prevT = nextT;
    prevP = nextPRes.value;
  }

  if (closed && outPts.length > 1) {
    outPts.pop();
    outParams.pop();
  }
  return ok({ points: outPts, params: outParams });
}

function computeCornerReaches(
  points: readonly Tuple3[],
  closed: boolean,
  bendRadius: number,
  defaultTolerance: number,
): Result<number[], ModelingError> {
  const n = points.length;
  const at = (i: number) => points[(i + n) % n] as Tuple3;
  const reach: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!closed && (i === 0 || i === n - 1)) {
      reach.push(0);
      continue;
    }
    const vIn = sub(at(i), at(i - 1));
    const vOut = sub(at(i + 1), at(i));
    if (length(vIn) <= defaultTolerance || length(vOut) <= defaultTolerance) {
      return degenerateGeometry(
        'consecutive path points are farther apart than the tolerance',
        {
          reason: 'zero-length-span',
          span: i === 0 ? n - 1 : i - 1,
          range: [(i - 1) / n, (i + 1) / n],
          tolerance: defaultTolerance,
        },
        'remove repeated path points',
      );
    }
    const d1 = normalize(vIn);
    const d2 = normalize(vOut);
    if (length(add(d1, d2)) <= 1e-9) {
      return degenerateGeometry('the path does not reverse on itself', {
        reason: 'tangent-reversal',
        station: i,
        range: [(i - 1) / n, (i + 1) / n],
      });
    }
    const turn = atan2(length(cross(d1, d2)), dot(d1, d2));
    reach.push(turn <= 1e-9 ? 0 : (bendRadius * sin(turn / 2)) / cos(turn / 2));
  }
  const totalSpans = closed ? n : n - 1;
  for (let i = 0; i < totalSpans; i++) {
    const span = length(sub(at(i + 1), at(i)));
    const needed = (reach[i] as number) + (reach[(i + 1) % n] as number);
    if (needed > span) {
      return invalidArgument(
        'neighbouring corner bends fit on the span between them',
        { span: i, length: span, needed },
        'reduce bend.radius or move the corners apart',
      );
    }
  }
  return ok(reach);
}

function filletCornersTable(
  points: readonly Tuple3[],
  closed: boolean,
  bend: PathBend,
  defaultTolerance: number,
): Result<RawSampledTable, ModelingError> {
  const radius = requirePositive('bend.radius', bend.radius);
  if (!radius.ok) return radius;
  const resolvedSegs = resolveSegments(
    'bend.segments',
    bend.segments,
    bend.segments === undefined ? (bend.tolerance ?? defaultTolerance) : bend.tolerance,
    bend.radius,
    1,
  );
  if (!resolvedSegs.ok) return resolvedSegs;
  const arcSegs = requireSegments('bend.segments', resolvedSegs.value, 1);
  if (!arcSegs.ok) return arcSegs;
  const segCount = arcSegs.value;
  const reaches = computeCornerReaches(points, closed, bend.radius, defaultTolerance);
  if (!reaches.ok) return reaches;
  const reach = reaches.value;

  const n = points.length;
  const totalSpans = Math.max(1, closed ? n : n - 1);
  const at = (i: number) => points[(i + n) % n] as Tuple3;
  const out: Tuple3[] = [];
  const params: number[] = [];
  const smoothSpan: boolean[] = [];
  const explicitVertex: boolean[] = [];

  for (let i = 0; i < n; i++) {
    const t = reach[i] as number;
    const baseParam = i / totalSpans;
    if (t === 0) {
      if (out.length > 0) smoothSpan.push(false);
      out.push([...at(i)]);
      params.push(baseParam);
      explicitVertex.push(false);
      continue;
    }
    const d1 = normalize(sub(at(i), at(i - 1)));
    const d2 = normalize(sub(at(i + 1), at(i)));
    const turn = atan2(length(cross(d1, d2)), dot(d1, d2));
    const start = sub(at(i), scale(d1, t));
    const center = add(at(i), scale(normalize(sub(d2, d1)), bend.radius / cos(turn / 2)));
    const u0 = sub(start, center);
    const normal = normalize(cross(d1, d2));
    const v0 = cross(normal, u0);
    for (let k = 0; k <= segCount; k++) {
      const phi = (turn * k) / segCount;
      const pt = add(center, add(scale(u0, cos(phi)), scale(v0, sin(phi))));
      if (out.length > 0 && same(out.at(-1) as Tuple3, pt)) continue;
      if (out.length > 0) smoothSpan.push(k > 0);
      out.push(pt);
      params.push(baseParam);
      explicitVertex.push(false);
    }
  }
  if (closed && out.length > 2 && same(out[0] as Tuple3, out.at(-1) as Tuple3)) {
    out.pop();
    params.pop();
    explicitVertex.pop();
    smoothSpan.pop();
  }
  if (closed) smoothSpan.push(false);
  return ok({ points: out, params, smoothSpan, explicitVertex });
}

/**
 * Evaluate a single 3D Catmull-Rom span `[p1, p2]` at `u` in `[0, 1]` using an explicit
 * knot parametrization strategy (`'centripetal'` or `'uniform'`).
 */
export function evalCatmullRomPoint(
  p0: Tuple3,
  p1: Tuple3,
  p2: Tuple3,
  p3: Tuple3,
  u: number,
  parametrization: CatmullRomParametrization = 'centripetal',
): Result<Tuple3, ModelingError> {
  if (!Number.isFinite(u)) {
    return invalidArgument('Catmull-Rom parameter u must be finite', { u });
  }
  if (parametrization === 'uniform') {
    const t2 = u * u;
    const t3 = t2 * u;
    const coord = (c: 0 | 1 | 2): number =>
      0.5 *
      (2 * p1[c] +
        (-p0[c] + p2[c]) * u +
        (2 * p0[c] - 5 * p1[c] + 4 * p2[c] - p3[c]) * t2 +
        (-p0[c] + 3 * p1[c] - 3 * p2[c] + p3[c]) * t3);
    return ok([coord(0), coord(1), coord(2)]);
  }
  const t1 = Math.sqrt(length(sub(p1, p0)));
  const t2 = t1 + Math.sqrt(length(sub(p2, p1)));
  const t3 = t2 + Math.sqrt(length(sub(p3, p2)));
  if (t1 === 0 || t2 === t1 || t3 === t2) {
    return degenerateGeometry('consecutive path points differ', {
      reason: 'zero-length-span',
    });
  }
  if (u <= 0) return ok([...p1]);
  if (u >= 1) return ok([...p2]);
  const lerp = (a: Tuple3, b: Tuple3, ta: number, tb: number, t: number): Tuple3 =>
    add(scale(a, (tb - t) / (tb - ta)), scale(b, (t - ta) / (tb - ta)));
  const t = t1 + (t2 - t1) * u;
  const a1 = lerp(p0, p1, 0, t1, t);
  const a2 = lerp(p1, p2, t1, t2, t);
  const a3 = lerp(p2, p3, t2, t3, t);
  const b1 = lerp(a1, a2, 0, t2, t);
  const b2 = lerp(a2, a3, t1, t3, t);
  return ok(lerp(b1, b2, t1, t2, t));
}

/**
 * Sample an open or closed 3D Catmull-Rom spline with `segments` samples per control span
 * using an explicit parametrization strategy. Single authority shared by `curve.ts` and
 * composable `Solid` path builders.
 */
export function sampleCatmullRomPoints(
  points: readonly Tuple3[],
  closed: boolean,
  segments: number,
  parametrization: CatmullRomParametrization = 'centripetal',
): Result<readonly (readonly [number, number, number])[], ModelingError> {
  const checkedPts = requirePoints('path.points', points, closed ? 3 : 2);
  if (!checkedPts.ok) return checkedPts;
  const checkedSegs = requireSegments('path.segments', segments, 1);
  if (!checkedSegs.ok) return checkedSegs;
  const table = catmullRomTable(
    points,
    closed,
    checkedSegs.value,
    DEFAULT_SAMPLE_TOLERANCE,
    parametrization,
  );
  if (!table.ok) return table;
  return ok(
    Object.freeze(table.value.points.map((p) => Object.freeze([p[0], p[1], p[2]] as const))),
  );
}

function catmullRomTable(
  points: readonly Tuple3[],
  closed: boolean,
  segments: number | undefined,
  tolerance: number,
  parametrization: CatmullRomParametrization = 'centripetal',
): Result<RawSampledTable, ModelingError> {
  const n = points.length;
  const spans = closed ? n : n - 1;
  const control = (i: number): Tuple3 => {
    if (closed) return points[(i + n) % n] as Tuple3;
    if (i < 0) return sub(scale(points[0] as Tuple3, 2), points[1] as Tuple3);
    if (i >= n) return sub(scale(points[n - 1] as Tuple3, 2), points[n - 2] as Tuple3);
    return points[i] as Tuple3;
  };

  const evalSpan = (i: number, u: number): Result<Tuple3, ModelingError> => {
    const res = evalCatmullRomPoint(
      control(i - 1),
      control(i),
      control(i + 1),
      control(i + 2),
      u,
      parametrization,
    );
    if (!res.ok) {
      return degenerateGeometry('consecutive path points differ', {
        reason: 'zero-length-span',
        span: i,
        range: [i / spans, (i + 1) / spans],
      });
    }
    return res;
  };

  if (segments !== undefined) {
    const checkedSegs = requireSegments('path.segments', segments, 1);
    if (!checkedSegs.ok) return checkedSegs;
    const out: Tuple3[] = [];
    const params: number[] = [];
    for (let i = 0; i < spans; i++) {
      const last = !closed && i === spans - 1 ? segments : segments - 1;
      for (let k = 0; k <= last; k++) {
        const pt = evalSpan(i, k / segments);
        if (!pt.ok) return pt;
        out.push(pt.value);
        params.push((i + k / segments) / spans);
      }
    }
    const spanCount = closed ? out.length : out.length - 1;
    return ok({
      points: out,
      params,
      smoothSpan: new Array<boolean>(spanCount).fill(true),
      explicitVertex: new Array<boolean>(out.length).fill(false),
    });
  }

  for (let i = 0; i < spans; i++) {
    const check = evalSpan(i, 0);
    if (!check.ok) return check;
  }
  const adaptive = adaptiveSample1D(
    (g) => {
      const scaled = Math.min(spans, Math.max(0, g * spans));
      const idx = Math.min(spans - 1, Math.floor(scaled));
      return evalSpan(idx, scaled - idx);
    },
    0,
    1,
    Math.max(8, spans * 4),
    Math.max(1e-7, tolerance * 0.25),
    closed,
  );
  if (!adaptive.ok) return adaptive;
  const spanCount = closed ? adaptive.value.points.length : adaptive.value.points.length - 1;
  return ok({
    points: adaptive.value.points,
    params: adaptive.value.params,
    smoothSpan: new Array<boolean>(spanCount).fill(true),
    explicitVertex: new Array<boolean>(adaptive.value.points.length).fill(false),
  });
}

function sampleReverseSpec(
  spec: Extract<PathSpec, { readonly kind: 'reverse' }>,
  closed: boolean,
  tolerance: number,
  preferTolerance: boolean,
): Result<RawSampledTable, ModelingError> {
  const sp = spec.path;
  const inner: Result<RawSampledTable, ModelingError> = isSampledPath(sp)
    ? ok({
        points: sp.frames.map((f) => [...f.point] as Tuple3),
        params: sp.frames.map((f) => (sp.length > 0 ? f.s / sp.length : 0)),
        smoothSpan: new Array<boolean>(closed ? sp.frames.length : sp.frames.length - 1).fill(
          sp.smooth,
        ),
        explicitVertex: sp.frames.map((f) => f.corner === true),
      })
    : sampleInputTable(sp, closed, tolerance, preferTolerance);
  if (!inner.ok) return inner;
  const pts = [...inner.value.points];
  const prs = inner.value.params.map((t) => 1 - t);
  const exp = [...inner.value.explicitVertex];
  const sm = [...inner.value.smoothSpan];
  if (closed) {
    return ok({
      points: [pts[0] as Tuple3, ...pts.slice(1).reverse()],
      params: [0, ...prs.slice(1).reverse()],
      smoothSpan: [...sm].reverse(),
      explicitVertex: [exp[0] as boolean, ...exp.slice(1).reverse()],
    });
  }
  return ok({
    points: pts.reverse(),
    params: prs.reverse(),
    smoothSpan: sm.reverse(),
    explicitVertex: exp.reverse(),
  });
}

function samplePolylineSpec(
  spec: Extract<PathSpec, { readonly kind: 'polyline' }>,
  closed: boolean,
  tolerance: number,
): Result<RawSampledTable, ModelingError> {
  const checked = requirePoints('path.points', spec.points, closed ? 3 : 2);
  if (!checked.ok) return checked;
  let points = spec.points.map((p) => [...p] as Tuple3);
  if (closed && points.length > 3 && same(points[0] as Tuple3, points.at(-1) as Tuple3)) {
    points = points.slice(0, -1);
  }
  if (spec.bend !== undefined) {
    return filletCornersTable(points, closed, spec.bend, tolerance);
  }
  const spanCount = closed ? points.length : points.length - 1;
  const denom = Math.max(1, spanCount);
  return ok({
    points,
    params: points.map((_, i) => i / denom),
    smoothSpan: new Array<boolean>(spanCount).fill(false),
    explicitVertex: points.map((_, i) => closed || (i > 0 && i < points.length - 1)),
  });
}

function sampleCatmullRomSpec(
  spec: Extract<PathSpec, { readonly kind: 'catmullRom' }>,
  closed: boolean,
  tolerance: number,
  preferTolerance: boolean,
): Result<RawSampledTable, ModelingError> {
  const checked = requirePoints('path.points', spec.points, closed ? 3 : 2);
  if (!checked.ok) return checked;
  if (spec.tolerance !== undefined) {
    const checkedTol = requirePositive('path.tolerance', spec.tolerance);
    if (!checkedTol.ok) return checkedTol;
  }
  const useTolerance =
    spec.segments === undefined || (preferTolerance && spec.tolerance !== undefined);
  return catmullRomTable(
    spec.points,
    closed,
    useTolerance ? undefined : spec.segments,
    spec.tolerance ?? tolerance,
    spec.parametrization ?? 'centripetal',
  );
}

function resolveArcSegmentCount(
  spec: Extract<PathSpec, { readonly kind: 'arc' }>,
  tolerance: number,
): Result<number, ModelingError> {
  if (spec.segments !== undefined) {
    return requireSegments('path.segments', spec.segments, 1);
  }
  const tol = spec.tolerance ?? tolerance;
  const checkedTol = requirePositive('path.tolerance', tol);
  if (!checkedTol.ok) return checkedTol;
  const rad = (spec.angle * Math.PI) / 180;
  const maxStep =
    tol >= 2 * spec.radius
      ? Math.PI / 4
      : (() => {
          const c = Math.max(-1, Math.min(1, 1 - (tol * 0.25) / spec.radius));
          return 2 * atan2(Math.sqrt(Math.max(0, 1 - c * c)), c);
        })();
  return ok(Math.max(4, Math.ceil(rad / Math.max(1e-4, Math.min(maxStep, Math.PI / 16)))));
}

function sampleArcSpec(
  spec: Extract<PathSpec, { readonly kind: 'arc' }>,
  closed: boolean,
  tolerance: number,
): Result<RawSampledTable, ModelingError> {
  const radius = requirePositive('path.radius', spec.radius);
  if (!radius.ok) return radius;
  const angle = requireFinite('path.angle', spec.angle);
  if (!angle.ok) return angle;
  if (spec.angle <= 0 || spec.angle > 360) {
    return invalidArgument('path.angle is in degrees, within (0, 360]', {
      angle: spec.angle,
      range: [0, 360],
    });
  }
  const segsRes = resolveArcSegmentCount(spec, tolerance);
  if (!segsRes.ok) return segsRes;
  const segCount = segsRes.value;
  const center = spec.center ?? [0, 0, 0];
  const centered = requirePoint('path.center', center);
  if (!centered.ok) return centered;
  const [u, w] = planeAxes(spec.axis ?? 'y');
  const sign = spec.handedness === 'left' ? -1 : 1;
  const count = spec.angle === 360 && closed ? segCount : segCount + 1;
  const startDeg = spec.startAngle ?? 0;
  const out: Tuple3[] = [];
  const params: number[] = [];
  for (let k = 0; k < count; k++) {
    const frac = k / segCount;
    const phi = ((startDeg + (sign * spec.angle * k) / segCount) * Math.PI) / 180;
    out.push(add(center, add(scale(u, spec.radius * cos(phi)), scale(w, spec.radius * sin(phi)))));
    params.push(frac);
  }
  return ok({
    points: out,
    params,
    smoothSpan: new Array<boolean>(closed ? out.length : out.length - 1).fill(true),
    explicitVertex: new Array<boolean>(out.length).fill(false),
  });
}

function sampleHelixSpec(
  spec: Extract<PathSpec, { readonly kind: 'helix' }>,
  closed: boolean,
  tolerance: number,
  preferTolerance: boolean,
): Result<RawSampledTable, ModelingError> {
  if (closed) {
    return invalidArgument('a helix path is open (closed: false)', { reason: 'closed-helix' });
  }
  for (const name of ['radius', 'pitch', 'turns'] as const) {
    const checked = requirePositive(`path.${name}`, spec[name]);
    if (!checked.ok) return checked;
  }
  const perTurn = resolveSegments(
    'segments',
    spec.segments,
    spec.segments === undefined
      ? (spec.tolerance ?? (preferTolerance ? tolerance : undefined))
      : spec.tolerance,
    spec.radius,
    3,
  );
  if (!perTurn.ok) return perTurn;
  const segments = requireSegments('path.segments', perTurn.value, 3);
  if (!segments.ok) return segments;
  const center = spec.center ?? [0, 0, 0];
  const centered = requirePoint('path.center', center);
  if (!centered.ok) return centered;
  const [u, w, a] = planeAxes(spec.axis ?? 'y');
  const steps = Math.max(1, Math.ceil(spec.turns * perTurn.value - 1e-9));
  const sign = spec.handedness === 'left' ? -1 : 1;
  const startRad = ((spec.startAngle ?? 0) * Math.PI) / 180;
  const out: Tuple3[] = [];
  const params: number[] = [];
  for (let k = 0; k <= steps; k++) {
    const frac = k / steps;
    const turns = (spec.turns * k) / steps;
    const phi = startRad + sign * 2 * Math.PI * turns;
    const ring = add(scale(u, spec.radius * cos(phi)), scale(w, spec.radius * sin(phi)));
    out.push(add(center, add(ring, scale(a, spec.pitch * turns))));
    params.push(frac);
  }
  return ok({
    points: out,
    params,
    smoothSpan: new Array<boolean>(out.length - 1).fill(true),
    explicitVertex: new Array<boolean>(out.length).fill(false),
  });
}

function sampleFunctionalCurveSpec(
  spec: Extract<PathSpec, { readonly kind: 'curve' }>,
  closed: boolean,
  tolerance: number,
  preferTolerance: boolean,
): Result<RawSampledTable, ModelingError> {
  if (typeof spec.evaluate !== 'function') {
    return invalidArgument('path.curve requires an evaluate(t) function', {});
  }
  const [t0, t1] = spec.domain ?? [0, 1];
  const c0 = requireFinite('path.domain[0]', t0);
  if (!c0.ok) return c0;
  const c1 = requireFinite('path.domain[1]', t1);
  if (!c1.ok) return c1;
  if (t0 === t1) {
    return invalidArgument('path.domain spans a non-zero interval', {
      domain: [t0, t1],
      range: [t0, t1],
    });
  }
  const tol = spec.tolerance ?? tolerance;
  const checkedTol = requirePositive('path.tolerance', tol);
  if (!checkedTol.ok) return checkedTol;
  const initSegs = spec.segments ?? 32;
  const checkedSegs = requireSegments('path.segments', initSegs, 2);
  if (!checkedSegs.ok) return checkedSegs;

  const evalChecked = (t: number): Result<Tuple3, ModelingError> => {
    const p = spec.evaluate(t);
    const valid = requirePoint('path.curve(t)', p);
    if (!valid.ok) return valid;
    return ok([p[0], p[1], p[2]]);
  };

  if (spec.segments !== undefined && spec.tolerance === undefined && !preferTolerance) {
    const count = closed ? initSegs : initSegs + 1;
    const out: Tuple3[] = [];
    const params: number[] = [];
    for (let k = 0; k < count; k++) {
      const frac = k / initSegs;
      const t = t0 + (t1 - t0) * frac;
      const pt = evalChecked(t);
      if (!pt.ok) return pt;
      out.push(pt.value);
      params.push(t);
    }
    return ok({
      points: out,
      params,
      smoothSpan: new Array<boolean>(closed ? out.length : out.length - 1).fill(true),
      explicitVertex: new Array<boolean>(out.length).fill(false),
    });
  }

  const adaptive = adaptiveSample1D(evalChecked, t0, t1, initSegs, tol * 0.25, closed);
  if (!adaptive.ok) return adaptive;
  const pts = adaptive.value.points;
  return ok({
    points: pts,
    params: adaptive.value.params,
    smoothSpan: new Array<boolean>(closed ? pts.length : pts.length - 1).fill(true),
    explicitVertex: new Array<boolean>(pts.length).fill(false),
  });
}

function sampleSpecTable(
  spec: PathSpec,
  closed: boolean,
  tolerance: number,
  preferTolerance: boolean,
): Result<RawSampledTable, ModelingError> {
  switch (spec.kind) {
    case 'reverse':
      return sampleReverseSpec(spec, closed, tolerance, preferTolerance);
    case 'polyline':
      return samplePolylineSpec(spec, closed, tolerance);
    case 'catmullRom':
      return sampleCatmullRomSpec(spec, closed, tolerance, preferTolerance);
    case 'arc':
      return sampleArcSpec(spec, closed, tolerance);
    case 'helix':
      return sampleHelixSpec(spec, closed, tolerance, preferTolerance);
    case 'curve':
      return sampleFunctionalCurveSpec(spec, closed, tolerance, preferTolerance);
  }
}

function sampleInputTable(
  input: PathInput,
  closed: boolean,
  tolerance: number,
  preferTolerance: boolean,
): Result<RawSampledTable, ModelingError> {
  if (isSampledPath(input)) {
    if (input.closed !== closed) {
      return invalidArgument('sampled path closed flag matches the consumer closed option', {
        reason: 'closed-mismatch',
        sampledClosed: input.closed,
        requestedClosed: closed,
      });
    }
    const pts = input.frames.map((f) => [...f.point] as Tuple3);
    const spanCount = closed ? pts.length : pts.length - 1;
    return ok({
      points: pts,
      params: input.frames.map((f) => (input.length > 0 ? f.s / input.length : 0)),
      smoothSpan: new Array<boolean>(spanCount).fill(input.smooth),
      explicitVertex: input.frames.map((f) => f.corner === true),
    });
  }
  const spec: PathSpec = Array.isArray(input)
    ? { kind: 'polyline', points: input as readonly Tuple3[] }
    : (input as PathSpec);
  const sampled = sampleSpecTable(spec, closed, tolerance, preferTolerance);
  if (!sampled.ok) return sampled;
  const { points, params } = sampled.value;
  let total = 0;
  const spans = closed ? points.length : points.length - 1;
  for (let i = 0; i < spans; i++) {
    const j = (i + 1) % points.length;
    const d = length(sub(points[j] as Tuple3, points[i] as Tuple3));
    total += d;
    if (d <= tolerance) {
      const pA = params[i] ?? i / Math.max(1, spans);
      const pB = j === 0 ? 1 : (params[j] ?? (i + 1) / Math.max(1, spans));
      return degenerateGeometry(
        'consecutive path points are farther apart than the tolerance',
        { reason: 'zero-length-span', span: i, range: [pA, pB], distance: d, tolerance },
        'remove repeated path points',
      );
    }
  }
  if (total <= tolerance) {
    return degenerateGeometry('the path has non-zero length', {
      reason: 'zero-length-path',
      length: total,
      range: [params[0] ?? 0, params.at(-1) ?? 1],
    });
  }
  return sampled;
}

/** Sample a path into distinct points; a closed path does not repeat its first point. */
export function samplePath(
  input: PathInput,
  closed: boolean,
  tolerance: number,
): Result<Tuple3[], ModelingError> {
  const table = sampleInputTable(input, closed, tolerance, false);
  if (!table.ok) return table;
  return ok(table.value.points);
}

function extrapolateOpenEndTangent(
  points: readonly Tuple3[],
  isStart: boolean,
  smoothSpan: readonly boolean[] | undefined,
  fallback: Tuple3,
): Tuple3 {
  const n = points.length;
  if (n < 3 || smoothSpan === undefined) return fallback;
  if (isStart && smoothSpan[0] === true && smoothSpan[1] === true) {
    const v0 = sub(points[1] as Tuple3, points[0] as Tuple3);
    const v1 = sub(points[2] as Tuple3, points[1] as Tuple3);
    const ds0 = length(v0);
    const ds1 = length(v1);
    const ext = sub(
      scale(normalize(v0), (2 * ds0 + ds1) / (ds0 + ds1)),
      scale(normalize(v1), ds0 / (ds0 + ds1)),
    );
    return length(ext) > 1e-9 ? normalize(ext) : fallback;
  }
  if (!isStart && smoothSpan[n - 2] === true && smoothSpan[n - 3] === true) {
    const vLast = sub(points[n - 1] as Tuple3, points[n - 2] as Tuple3);
    const vPrev = sub(points[n - 2] as Tuple3, points[n - 3] as Tuple3);
    const dsLast = length(vLast);
    const dsPrev = length(vPrev);
    const ext = sub(
      scale(normalize(vLast), (2 * dsLast + dsPrev) / (dsLast + dsPrev)),
      scale(normalize(vPrev), dsLast / (dsLast + dsPrev)),
    );
    return length(ext) > 1e-9 ? normalize(ext) : fallback;
  }
  return fallback;
}

interface StationTangentsData {
  readonly s: number[];
  readonly totalLength: number;
  readonly tangents: Tuple3[];
  readonly turns: number[];
  readonly miterAxes: Tuple3[];
  readonly miters: number[];
  readonly limits: CornerLimits[];
}

function computeStationTangents(
  points: readonly Tuple3[],
  closed: boolean,
  explicitVertex?: readonly boolean[],
  smoothSpan?: readonly boolean[],
): Result<StationTangentsData, ModelingError> {
  const n = points.length;
  const at = (i: number) => points[(i + n) % n] as Tuple3;
  const s: number[] = [0];
  for (let i = 1; i < n; i++) s.push((s[i - 1] as number) + length(sub(at(i), at(i - 1))));
  const totalLength = closed
    ? (s[n - 1] as number) + length(sub(at(0), at(n - 1)))
    : (s[n - 1] as number);

  const tangents: Tuple3[] = [];
  const turns: number[] = [];
  const miterAxes: Tuple3[] = [];
  const miters: number[] = [];
  const limits: CornerLimits[] = [];

  for (let i = 0; i < n; i++) {
    if (!closed && (i === 0 || i === n - 1)) {
      const chord = i === 0 ? normalize(sub(at(1), at(0))) : normalize(sub(at(n - 1), at(n - 2)));
      const endT = extrapolateOpenEndTangent(points, i === 0, smoothSpan, chord);
      tangents.push(chord);
      turns.push(0);
      miterAxes.push([0, 0, 0]);
      miters.push(1);
      limits.push({
        isCorner: false,
        inTangent: endT,
        outTangent: endT,
        inY: [0, 1, 0],
        outY: [0, 1, 0],
      });
      continue;
    }
    const vIn = sub(at(i), at(i - 1));
    const vOut = sub(at(i + 1), at(i));
    const dIn = normalize(vIn);
    const dOut = normalize(vOut);
    const sum = add(dIn, dOut);
    const half = length(sum) / 2;
    if (half <= 1e-9) {
      const sPrev = i > 0 ? (s[i - 1] as number) : 0;
      const sNext = i + 1 < n ? (s[i + 1] as number) : totalLength;
      return degenerateGeometry('the path does not reverse on itself', {
        reason: 'tangent-reversal',
        station: i,
        range: [sPrev, sNext],
      });
    }
    const turn = atan2(length(cross(dIn, dOut)), dot(dIn, dOut));
    const bisectorTangent = scale(sum, 1 / (2 * half));
    let curveTangent = bisectorTangent;
    if (
      smoothSpan !== undefined &&
      smoothSpan[(((i - 1) % n) + n) % n] === true &&
      smoothSpan[i % smoothSpan.length] === true
    ) {
      const weighted = add(scale(dIn, length(vOut)), scale(dOut, length(vIn)));
      if (length(weighted) > 1e-12) curveTangent = normalize(weighted);
    }
    tangents.push(bisectorTangent);
    turns.push(turn);
    const bend = sub(dOut, dIn);
    miterAxes.push(length(bend) <= 1e-12 ? [0, 0, 0] : normalize(bend));
    miters.push(1 / half);
    const isCorner = explicitVertex?.[i] === true && turn > SHARP_CORNER_RADIANS;
    limits.push({
      isCorner,
      inTangent: isCorner ? dIn : curveTangent,
      outTangent: isCorner ? dOut : curveTangent,
      inY: [0, 1, 0],
      outY: [0, 1, 0],
    });
  }
  return ok({ s, totalLength, tangents, turns, miterAxes, miters, limits });
}

function computeUpStationAxes(
  tangents: readonly Tuple3[],
  limits: CornerLimits[],
  s: readonly number[],
  up: Tuple3,
): Result<Tuple3[], ModelingError> {
  const upLen = length(up);
  const projectUp = (tg: Tuple3, station: number): Result<Tuple3, ModelingError> => {
    const y = perpendicular(up, tg);
    if (length(y) <= 1e-6 * upLen) {
      return degenerateGeometry(
        "the path never runs parallel to 'up' in frame mode 'up'",
        {
          reason: 'parallel-to-up',
          station,
          range: [s[station] as number, s[station] as number],
          up,
        },
        "use frame: 'rmf' for paths that run along the up direction",
      );
    }
    return ok(normalize(y));
  };
  const ys: Tuple3[] = [];
  for (let i = 0; i < tangents.length; i++) {
    const mainY = projectUp(tangents[i] as Tuple3, i);
    if (!mainY.ok) return mainY;
    ys.push(mainY.value);
    const lim = limits[i] as CornerLimits;
    if (!lim.isCorner) {
      lim.inY = mainY.value;
      lim.outY = mainY.value;
      continue;
    }
    const inY = projectUp(lim.inTangent, i);
    if (!inY.ok) return inY;
    const outY = projectUp(lim.outTangent, i);
    if (!outY.ok) return outY;
    lim.inY = inY.value;
    lim.outY = outY.value;
  }
  return ok(ys);
}

function rotateAxisToTangent(yAxis: Tuple3, fromT: Tuple3, targetT: Tuple3): Tuple3 {
  const axis = cross(fromT, targetT);
  const al = length(axis);
  if (al <= 1e-12) return normalize(perpendicular(yAxis, targetT));
  const ang = atan2(al, dot(fromT, targetT));
  return normalize(perpendicular(rotateAbout(yAxis, scale(axis, 1 / al), ang), targetT));
}

/**
 * Single RMF frame transport + closed-loop seam residual twist distribution shared by
 * `pathFrames`, `prepareSweep` and `path.sample` (`R0-03`).
 */
function computeRmfStationAxes(
  points: readonly Tuple3[],
  tangents: readonly Tuple3[],
  limits: CornerLimits[],
  s: readonly number[],
  totalLength: number,
  closed: boolean,
  up: Tuple3,
): Tuple3[] {
  const n = points.length;
  const at = (i: number) => points[(i + n) % n] as Tuple3;
  const t0 = tangents[0] as Tuple3;
  let y0 = perpendicular(up, t0);
  for (const fallback of [
    [0, 0, 1],
    [1, 0, 0],
  ] as Tuple3[]) {
    if (length(y0) > 1e-6) break;
    y0 = perpendicular(fallback, t0);
  }
  const ys: Tuple3[] = [normalize(y0)];
  const steps = closed ? n : n - 1;
  for (let i = 0; i < steps; i++) {
    ys.push(
      doubleReflectTransport(
        ys[i] as Tuple3,
        at(i),
        tangents[i] as Tuple3,
        at(i + 1),
        tangents[(i + 1) % n] as Tuple3,
      ),
    );
  }
  if (closed) {
    const end = ys.pop() as Tuple3;
    const start = ys[0] as Tuple3;
    const mismatch = atan2(dot(cross(end, start), t0), dot(end, start));
    for (let i = 1; i < n; i++) {
      const angle = (mismatch * (s[i] as number)) / totalLength;
      ys[i] = normalize(rotateAbout(ys[i] as Tuple3, tangents[i] as Tuple3, angle));
    }
  }
  for (let i = 0; i < n; i++) {
    const lim = limits[i] as CornerLimits;
    const yi = ys[i] as Tuple3;
    const ti = tangents[i] as Tuple3;
    lim.inY = lim.isCorner ? rotateAxisToTangent(yi, ti, lim.inTangent) : yi;
    lim.outY = lim.isCorner ? rotateAxisToTangent(yi, ti, lim.outTangent) : yi;
  }
  return ys;
}

function computeFramesWithLimits(
  points: readonly Tuple3[],
  closed: boolean,
  mode: FrameMode,
  up: Tuple3,
  explicitVertex?: readonly boolean[],
  smoothSpan?: readonly boolean[],
): Result<{ frames: Frame[]; limits: CornerLimits[]; totalLength: number }, ModelingError> {
  const st = computeStationTangents(points, closed, explicitVertex, smoothSpan);
  if (!st.ok) return st;
  const { s, totalLength, tangents, turns, miterAxes, miters, limits } = st.value;

  let ys: Tuple3[];
  if (mode === 'up') {
    const upRes = computeUpStationAxes(tangents, limits, s, up);
    if (!upRes.ok) return upRes;
    ys = upRes.value;
  } else {
    ys = computeRmfStationAxes(points, tangents, limits, s, totalLength, closed, up);
  }

  const frames: Frame[] = points.map((point, i) => {
    const tangent = tangents[i] as Tuple3;
    const y = ys[i] as Tuple3;
    const lim = limits[i] as CornerLimits;
    return {
      point: [...point] as Tuple3,
      tangent,
      x: cross(y, tangent),
      y,
      s: s[i] as number,
      turn: turns[i] as number,
      miterAxis: miterAxes[i] as Tuple3,
      miter: miters[i] as number,
      ...(lim.isCorner ? { corner: true } : {}),
    };
  });
  return ok({ frames, limits, totalLength });
}

/**
 * Frames along sampled points. `rmf` transports the initial frame with the
 * double-reflection rotation-minimizing method and spreads the closing mismatch of
 * a closed path evenly by arc length; `up` keeps the section's y axis toward `up`.
 */
export function pathFrames(
  points: readonly Tuple3[],
  closed: boolean,
  mode: FrameMode,
  up: Tuple3,
): Result<Frame[], ModelingError> {
  const computed = computeFramesWithLimits(points, closed, mode, up);
  if (!computed.ok) return computed;
  return ok(computed.value.frames);
}

/** Total arc length of sampled points (including the closing span when closed). */
export function pathLength(points: readonly Tuple3[], closed: boolean): number {
  let total = 0;
  const spans = closed ? points.length : points.length - 1;
  for (let i = 0; i < spans; i++) {
    total += length(sub(points[(i + 1) % points.length] as Tuple3, points[i] as Tuple3));
  }
  return total;
}

function orientFrameTowardRail(
  frame: Frame,
  railEval: SampledPath,
  totalLength: number,
  tolerance: number,
  station?: number,
): Result<Frame, ModelingError> {
  const share = totalLength > 0 ? frame.s / totalLength : 0;
  const targetRes = railEval.frameAt(share * railEval.length, { side: 'out' });
  if (!targetRes.ok) return targetRes;
  const toward = sub(targetRes.value.point, frame.point);
  const across = sub(toward, scale(frame.tangent, dot(toward, frame.tangent)));
  if (length(across) <= 1e-6 * Math.max(length(toward), tolerance)) {
    return invalidArgument(
      'the rail runs beside the path: at every station the rail point lies off the path and off its tangent line',
      {
        reason: 'rail-collinear',
        ...(station === undefined ? { distance: frame.s } : { station }),
        point: frame.point,
        range: [frame.s, frame.s],
      },
    );
  }
  const x = normalize(across);
  const y = normalize(cross(frame.tangent, x));
  return ok({ ...frame, x, y });
}

function enrichTableWithRailStations(
  basePoints: readonly Tuple3[],
  baseSmoothSpan: readonly boolean[],
  baseExplicitVertex: readonly boolean[],
  baseFrames: readonly Frame[],
  baseLimits: readonly CornerLimits[],
  totalLength: number,
  railEval: SampledPath,
  closed: boolean,
  tolerance: number,
): { points: Tuple3[]; smoothSpan: boolean[]; explicitVertex: boolean[] } {
  if (totalLength <= 0 || railEval.length <= 0 || railEval.frames.length <= 2) {
    return {
      points: [...basePoints],
      smoothSpan: [...baseSmoothSpan],
      explicitVertex: [...baseExplicitVertex],
    };
  }
  const n = baseFrames.length;
  const spanCount = closed ? n : n - 1;
  const cumulative = [...baseFrames.map((f) => f.s), totalLength];
  const minGap = Math.max(tolerance, 1e-6);
  const insertsBySpan: number[][] = Array.from({ length: spanCount }, () => []);

  for (const rf of railEval.frames) {
    const d = (rf.s / railEval.length) * totalLength;
    if (d <= minGap || totalLength - d <= minGap) continue;
    const spanIdx = upperBoundSpan(cumulative, d, spanCount);
    const s0 = cumulative[spanIdx] as number;
    const s1 = cumulative[spanIdx + 1] as number;
    if (d - s0 <= minGap || s1 - d <= minGap) continue;
    const bucket = insertsBySpan[spanIdx] as number[];
    if (bucket.every((existing) => Math.abs(existing - d) > minGap)) {
      bucket.push(d);
    }
  }

  if (insertsBySpan.every((b) => b.length === 0)) {
    return {
      points: [...basePoints],
      smoothSpan: [...baseSmoothSpan],
      explicitVertex: [...baseExplicitVertex],
    };
  }

  const points: Tuple3[] = [];
  const smoothSpan: boolean[] = [];
  const explicitVertex: boolean[] = [];
  for (let i = 0; i < spanCount; i++) {
    const isSmooth = baseSmoothSpan[i] === true;
    points.push(basePoints[i] as Tuple3);
    explicitVertex.push(baseExplicitVertex[i] === true);
    const bucket = (insertsBySpan[i] as number[]).sort((a, b) => a - b);
    const s0 = cumulative[i] as number;
    const s1 = cumulative[i + 1] as number;
    const ds = s1 - s0;
    const nextIdx = (i + 1) % n;
    for (const d of bucket) {
      smoothSpan.push(isSmooth);
      const u = ds <= 1e-18 ? 0 : (d - s0) / ds;
      const mid = evaluateSpanInterior(
        baseFrames[i] as Frame,
        baseFrames[nextIdx] as Frame,
        baseLimits[i] as CornerLimits,
        baseLimits[nextIdx] as CornerLimits,
        u,
        ds,
        isSmooth,
        undefined,
        d,
      );
      points.push(mid.point);
      explicitVertex.push(false);
    }
    smoothSpan.push(isSmooth);
  }
  if (!closed) {
    points.push(basePoints[n - 1] as Tuple3);
    explicitVertex.push(baseExplicitVertex[n - 1] === true);
  }
  return { points, smoothSpan, explicitVertex };
}

function applyRailToFrames(
  frames: readonly Frame[],
  limits: CornerLimits[],
  railEval: SampledPath,
  total: number,
  tolerance: number,
): Result<Frame[], ModelingError> {
  const out: Frame[] = [];
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i] as Frame;
    const oriented = orientFrameTowardRail(frame, railEval, total, tolerance, i);
    if (!oriented.ok) return oriented;
    const y = oriented.value.y;
    const lim = limits[i] as CornerLimits;
    lim.inY = normalize(perpendicular(y, lim.inTangent));
    lim.outY = normalize(perpendicular(y, lim.outTangent));
    out.push(oriented.value);
  }
  return ok(out);
}

function upperBoundSpan(
  cumulative: readonly number[],
  distance: number,
  spanCount: number,
): number {
  let lo = 0;
  let hi = spanCount - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if ((cumulative[mid] as number) <= distance) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function orthonormalFrame(point: Tuple3, rawTangent: Tuple3, rawY: Tuple3, sVal: number): Frame {
  const tangent = normalize(rawTangent);
  let perpY = perpendicular(rawY, tangent);
  if (length(perpY) <= 1e-12) {
    for (const fallback of [
      [0, 1, 0],
      [0, 0, 1],
      [1, 0, 0],
    ] as Tuple3[]) {
      perpY = perpendicular(fallback, tangent);
      if (length(perpY) > 1e-6) break;
    }
  }
  const y = normalize(perpY);
  const x = normalize(cross(y, tangent));
  return {
    point,
    tangent,
    x,
    y,
    s: sVal,
    turn: 0,
    miterAxis: [0, 0, 0],
    miter: 1,
  };
}

function normalizeQueryDistance(
  distance: number,
  closed: boolean,
  totalLength: number,
  eps: number,
): Result<number, ModelingError> {
  const checkedDist = requireFinite('distance', distance);
  if (!checkedDist.ok) return checkedDist;
  if (closed) {
    let d = ((distance % totalLength) + totalLength) % totalLength;
    if (totalLength - d <= eps) d = 0;
    return ok(d);
  }
  if (distance < -eps || distance > totalLength + eps) {
    return invalidArgument('distance lies within [0, path.length] on an open path', {
      reason: 'distance-out-of-range',
      distance,
      range: [0, totalLength],
    });
  }
  return ok(Math.min(totalLength, Math.max(0, distance)));
}

function evaluateSpanInterior(
  f0: Frame,
  f1: Frame,
  lim0: CornerLimits,
  lim1: CornerLimits,
  u: number,
  ds: number,
  isSmooth: boolean,
  fixedUp: Tuple3 | undefined,
  reportedS: number,
): Frame {
  const refY = fixedUp ?? lerp3(lim0.outY, lim1.inY, u);
  if (!isSmooth) {
    const pt = lerp3(f0.point, f1.point, u);
    const chord = normalize(sub(f1.point, f0.point));
    return orthonormalFrame(pt, chord, refY, reportedS);
  }
  const u2 = u * u;
  const u3 = u2 * u;
  const m0 = scale(lim0.outTangent, ds);
  const m1 = scale(lim1.inTangent, ds);
  const pt = add(
    add(scale(f0.point, 2 * u3 - 3 * u2 + 1), scale(m0, u3 - 2 * u2 + u)),
    add(scale(f1.point, -2 * u3 + 3 * u2), scale(m1, u3 - u2)),
  );
  let deriv = add(
    add(scale(f0.point, 6 * u2 - 6 * u), scale(m0, 3 * u2 - 4 * u + 1)),
    add(scale(f1.point, -6 * u2 + 6 * u), scale(m1, 3 * u2 - 2 * u)),
  );
  if (length(deriv) <= 1e-12) deriv = lerp3(lim0.outTangent, lim1.inTangent, u);
  return orthonormalFrame(pt, normalize(deriv), refY, reportedS);
}

function buildCountStationDistances(
  countInput: number,
  start: number,
  end: number,
  closed: boolean,
): Result<number[], ModelingError> {
  const checkedCount = requireSegments('count', countInput, 1);
  if (!checkedCount.ok) return checkedCount;
  const count = checkedCount.value;
  if (count > MAX_STATIONS) {
    return invalidArgument(`station count across [start, end] does not exceed ${MAX_STATIONS}`, {
      reason: 'too-many-stations',
      count,
      maxStations: MAX_STATIONS,
      start,
      end,
      range: [start, end],
    });
  }
  const span = end - start;
  const distances: number[] = [];
  if (closed) {
    for (let k = 0; k < count; k++) distances.push(start + (span * k) / count);
  } else if (count === 1) {
    distances.push(start + span * 0.5);
  } else {
    for (let k = 0; k < count; k++) distances.push(start + (span * k) / (count - 1));
  }
  return ok(distances);
}

function buildSpacingStationDistances(
  spacingInput: number,
  start: number,
  end: number,
  closed: boolean,
): Result<number[], ModelingError> {
  const checkedSpacing = requirePositive('spacing', spacingInput);
  if (!checkedSpacing.ok) return checkedSpacing;
  const spacing = checkedSpacing.value;
  const span = end - start;
  if (span === 0) {
    return ok([start]);
  }
  const anchor = Math.max(Math.abs(start), Math.abs(end), span);
  if (anchor + spacing <= anchor || start + spacing <= start || end - spacing >= end) {
    return invalidArgument(
      'spacing is large enough to advance in floating-point arithmetic across [start, end]',
      {
        reason: 'spacing-underflow',
        spacing,
        start,
        end,
        range: [start, end],
      },
    );
  }
  const rawSteps = span / spacing;
  if (!Number.isFinite(rawSteps) || rawSteps > MAX_STATIONS) {
    return invalidArgument(`station count across [start, end] does not exceed ${MAX_STATIONS}`, {
      reason: 'too-many-stations',
      spacing,
      start,
      end,
      estimatedCount: rawSteps,
      maxStations: MAX_STATIONS,
      range: [start, end],
    });
  }
  const maxK = Math.floor(rawSteps + 1e-9);
  const pad = Math.min(1e-7, spacing * 1e-4);
  const lastK = closed && end - (start + maxK * spacing) <= pad ? maxK - 1 : maxK;
  const distances: number[] = [];
  for (let k = 0; k <= lastK; k++) {
    const d = start + k * spacing;
    distances.push(closed ? d : Math.min(end, d));
  }
  return ok(distances);
}

function buildStationDistances(
  stationOpts: PathStationsOptions,
  closed: boolean,
  totalLength: number,
): Result<number[], ModelingError> {
  const start = stationOpts.start ?? 0;
  const end = stationOpts.end ?? totalLength;
  const checkedStart = requireFinite('start', start);
  if (!checkedStart.ok) return checkedStart;
  const checkedEnd = requireFinite('end', end);
  if (!checkedEnd.ok) return checkedEnd;
  if (end < start) {
    return invalidArgument('end is greater than or equal to start', {
      reason: 'invalid-station-range',
      start,
      end,
      range: [start, end],
    });
  }
  if ('count' in stationOpts) {
    return buildCountStationDistances(stationOpts.count, start, end, closed);
  }
  return buildSpacingStationDistances(stationOpts.spacing, start, end, closed);
}

function resolveSampleConfig(
  input: PathInput,
  options: PathSampleOptions,
): Result<
  {
    readonly closed: boolean;
    readonly tolerance: number;
    readonly mode: FrameMode;
    readonly up: Tuple3;
    readonly effectiveRail: PathInput | undefined;
    readonly canReuseDirect: boolean;
  },
  ModelingError
> {
  const sampled = isSampledPath(input);
  const closed = options.closed ?? (sampled ? input.closed : false);
  const tolerance = options.tolerance ?? (sampled ? input.tolerance : DEFAULT_SAMPLE_TOLERANCE);
  const checkedTol = requirePositive('tolerance', tolerance);
  if (!checkedTol.ok) return checkedTol;
  const mode: FrameMode = options.frame ?? (sampled ? input.mode : 'rmf');
  const up: Tuple3 = options.up ?? (sampled ? input.up : [0, 1, 0]);
  const checkedUp = requirePoint('up', up);
  if (!checkedUp.ok) return checkedUp;
  if (length(up) === 0) {
    return invalidArgument('up is a non-zero vector', { reason: 'zero-up', up });
  }
  const { effectiveRail, canReuseDirect } = sampled
    ? checkSampledPathReuse(input, options, closed, mode, up)
    : { effectiveRail: options.rail, canReuseDirect: false };
  return ok({ closed, tolerance, mode, up, effectiveRail, canReuseDirect });
}

function checkSampledPathReuse(
  input: SampledPath,
  options: PathSampleOptions,
  closed: boolean,
  mode: FrameMode,
  up: Tuple3,
): { readonly effectiveRail: PathInput | undefined; readonly canReuseDirect: boolean } {
  const keepSavedOrientation = options.frame === undefined && options.up === undefined;
  const effectiveRail = options.rail ?? (keepSavedOrientation ? input.rail : undefined);
  if (options.rail !== undefined || input.closed !== closed) {
    return { effectiveRail, canReuseDirect: false };
  }
  const sameTol = options.tolerance === undefined || options.tolerance === input.tolerance;
  const sameOrient =
    input.rail !== undefined ? keepSavedOrientation : input.mode === mode && same(input.up, up);
  return { effectiveRail, canReuseDirect: sameTol && sameOrient };
}

function buildCornerStationFrame(
  stationIdx: number,
  distance: number,
  reportedS: number,
  side: 'in' | 'out' | undefined,
  frames: readonly Frame[],
  limits: readonly CornerLimits[],
  cumulative: readonly number[],
  closed: boolean,
  totalLength: number,
): Result<Frame, ModelingError> {
  const base = frames[stationIdx] as Frame;
  const lim = limits[stationIdx] as CornerLimits;
  if (!lim.isCorner) {
    const smoothFrame = orthonormalFrame(
      [...base.point] as Tuple3,
      lim.outTangent,
      lim.outY,
      reportedS,
    );
    return ok(smoothFrame);
  }
  if (side !== 'in' && side !== 'out') {
    const turnDeg =
      (atan2(length(cross(lim.inTangent, lim.outTangent)), dot(lim.inTangent, lim.outTangent)) *
        180) /
      Math.PI;
    const prevS =
      stationIdx > 0
        ? (cumulative[stationIdx - 1] as number)
        : closed
          ? (cumulative[frames.length - 1] as number) - totalLength
          : 0;
    const nextS = cumulative[stationIdx + 1] ?? totalLength;
    return invalidArgument(
      "explicit sharp path corner requires side: 'in' or 'out' (silent averaging is forbidden)",
      {
        reason: 'ambiguous-corner',
        distance,
        station: stationIdx,
        s: base.s,
        range: [prevS, nextS],
        turnDegrees: turnDeg,
      },
      "pass { side: 'in' } for the incoming segment frame or { side: 'out' } for the outgoing segment frame",
    );
  }
  const tg = side === 'in' ? lim.inTangent : lim.outTangent;
  const chosenY = side === 'in' ? lim.inY : lim.outY;
  return ok({
    point: [...base.point] as Tuple3,
    tangent: tg,
    x: normalize(cross(chosenY, tg)),
    y: chosenY,
    s: reportedS,
    turn: base.turn,
    miterAxis: base.miterAxis,
    miter: base.miter,
    corner: true,
  });
}

function prepareRailAndFrames(
  rawTable: RawSampledTable,
  closed: boolean,
  mode: FrameMode,
  up: Tuple3,
  effectiveRail: PathInput | undefined,
  tolerance: number,
  preferTolerance: boolean,
): Result<
  {
    readonly frames: Frame[];
    readonly limits: CornerLimits[];
    readonly totalLength: number;
    readonly smoothSpan: boolean[];
    readonly railEval: SampledPath | undefined;
  },
  ModelingError
> {
  let { points, smoothSpan, explicitVertex } = rawTable;
  let computed = computeFramesWithLimits(points, closed, mode, up, explicitVertex, smoothSpan);
  if (!computed.ok) return computed;

  if (effectiveRail === undefined) {
    return ok({
      frames: computed.value.frames,
      limits: computed.value.limits,
      totalLength: computed.value.totalLength,
      smoothSpan,
      railEval: undefined,
    });
  }

  const railRes =
    isSampledPath(effectiveRail) && effectiveRail.closed === closed
      ? ok(effectiveRail)
      : samplePathWithFrames(effectiveRail, { closed, tolerance }, preferTolerance);
  if (!railRes.ok) return railRes;
  const railEval = railRes.value;

  const enriched = enrichTableWithRailStations(
    points,
    smoothSpan,
    explicitVertex,
    computed.value.frames,
    computed.value.limits,
    computed.value.totalLength,
    railEval,
    closed,
    tolerance,
  );
  if (enriched.points.length !== points.length) {
    points = enriched.points;
    smoothSpan = enriched.smoothSpan;
    explicitVertex = enriched.explicitVertex;
    computed = computeFramesWithLimits(points, closed, mode, up, explicitVertex, smoothSpan);
    if (!computed.ok) return computed;
  }

  const railed = applyRailToFrames(
    computed.value.frames,
    computed.value.limits,
    railEval,
    computed.value.totalLength,
    tolerance,
  );
  if (!railed.ok) return railed;
  return ok({
    frames: railed.value,
    limits: computed.value.limits,
    totalLength: computed.value.totalLength,
    smoothSpan,
    railEval,
  });
}

export function samplePathWithFrames(
  input: PathInput,
  options: PathSampleOptions = {},
  preferTolerance = true,
): Result<SampledPath, ModelingError> {
  const cfgRes = resolveSampleConfig(input, options);
  if (!cfgRes.ok) return cfgRes;
  const { closed, tolerance, mode, up, effectiveRail, canReuseDirect } = cfgRes.value;
  if (canReuseDirect) return ok(input as SampledPath);

  const rawRes = sampleInputTable(input, closed, tolerance, preferTolerance);
  if (!rawRes.ok) return rawRes;

  const prepared = prepareRailAndFrames(
    rawRes.value,
    closed,
    mode,
    up,
    effectiveRail,
    tolerance,
    preferTolerance,
  );
  if (!prepared.ok) return prepared;
  const { frames, limits, totalLength, smoothSpan, railEval } = prepared.value;

  const n = frames.length;
  const spanCount = closed ? n : n - 1;
  const cumulative = [...frames.map((f) => f.s), totalLength];
  const allSmooth = smoothSpan.every(Boolean) && limits.every((l) => !l.isCorner);
  const eps = Math.min(1e-8, tolerance * 1e-2);
  const fixedUp = mode === 'up' && railEval === undefined ? up : undefined;

  const frameAt = (
    distance: number,
    evalOptions: FrameAtOptions = {},
  ): Result<Frame, ModelingError> => {
    const normRes = normalizeQueryDistance(distance, closed, totalLength, eps);
    if (!normRes.ok) return normRes;
    const d = normRes.value;
    const spanIdx = upperBoundSpan(cumulative, d, spanCount);
    const s0 = cumulative[spanIdx] as number;
    const s1 = cumulative[spanIdx + 1] as number;
    const nextIdx = (spanIdx + 1) % n;

    let baseRes: Result<Frame, ModelingError>;
    if (Math.abs(d - s0) <= eps) {
      baseRes = buildCornerStationFrame(
        spanIdx,
        distance,
        d,
        evalOptions.side,
        frames,
        limits,
        cumulative,
        closed,
        totalLength,
      );
    } else if (Math.abs(d - s1) <= eps) {
      baseRes = buildCornerStationFrame(
        nextIdx,
        distance,
        d,
        evalOptions.side,
        frames,
        limits,
        cumulative,
        closed,
        totalLength,
      );
    } else {
      const ds = s1 - s0;
      const u = ds <= 1e-18 ? 0 : (d - s0) / ds;
      baseRes = ok(
        evaluateSpanInterior(
          frames[spanIdx] as Frame,
          frames[nextIdx] as Frame,
          limits[spanIdx] as CornerLimits,
          limits[nextIdx] as CornerLimits,
          u,
          ds,
          smoothSpan[spanIdx] === true,
          fixedUp,
          d,
        ),
      );
    }
    if (!baseRes.ok || railEval === undefined) return baseRes;
    return orientFrameTowardRail(baseRes.value, railEval, totalLength, tolerance);
  };

  const stations = (stationOpts: PathStationsOptions): Result<Frame[], ModelingError> => {
    const dists = buildStationDistances(stationOpts, closed, totalLength);
    if (!dists.ok) return dists;
    const sideOpt = stationOpts.side === undefined ? undefined : { side: stationOpts.side };
    const out: Frame[] = [];
    for (const d of dists.value) {
      const fr = frameAt(d, sideOpt);
      if (!fr.ok) return fr;
      out.push(fr.value);
    }
    return ok(out);
  };

  return ok({
    kind: 'sampled',
    length: totalLength,
    closed,
    tolerance,
    mode,
    up: [...up] as Tuple3,
    smooth: allSmooth,
    frames,
    ...(railEval === undefined ? {} : { rail: railEval }),
    frameAt,
    stations,
  });
}

/** Builders and shared arc-length sampler for 3D paths. */
export const path = {
  polyline: (points: readonly Tuple3[], bend?: PathBend): PathSpec =>
    bend === undefined ? { kind: 'polyline', points } : { kind: 'polyline', points, bend },
  catmullRom: (
    points: readonly Tuple3[],
    segmentsOrOptions?:
      | number
      | {
          readonly segments?: number;
          readonly tolerance?: number;
          readonly parametrization?: CatmullRomParametrization;
        },
  ): PathSpec => {
    if (typeof segmentsOrOptions === 'number') {
      return { kind: 'catmullRom', points, segments: segmentsOrOptions };
    }
    return {
      kind: 'catmullRom',
      points,
      ...(segmentsOrOptions?.segments === undefined
        ? {}
        : { segments: segmentsOrOptions.segments }),
      ...(segmentsOrOptions?.tolerance === undefined
        ? {}
        : { tolerance: segmentsOrOptions.tolerance }),
      ...(segmentsOrOptions?.parametrization === undefined
        ? {}
        : { parametrization: segmentsOrOptions.parametrization }),
    };
  },
  arc: (options: Omit<Extract<PathSpec, { kind: 'arc' }>, 'kind'>): PathSpec => ({
    kind: 'arc',
    ...options,
  }),
  helix: (options: HelixPath): PathSpec => ({
    kind: 'helix',
    ...options,
  }),
  curve: (evaluate: (t: number) => Tuple3, options: ParametricCurveOptions = {}): PathSpec => ({
    kind: 'curve',
    evaluate,
    ...options,
  }),
  reverse: (target: PathInput): PathSpec => ({
    kind: 'reverse',
    path: target,
  }),
  sample: (input: PathInput, options?: PathSampleOptions): Result<SampledPath, ModelingError> =>
    samplePathWithFrames(input, options),
};
