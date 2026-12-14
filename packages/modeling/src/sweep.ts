import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustSweepDrawingErrorPayload,
  rustLoftPrepareRows,
  rustSweepOverlapCheck,
} from '@forgeax/modeling-kernel/poly';
import {
  type Frame,
  type FrameMode,
  type PathInput,
  pathFrames,
  pathLength,
  samplePath,
} from './curve';
import { atan2, cos, sin } from './dmath';
import {
  degenerateGeometry,
  failedPrecondition,
  invalidArgument,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import { add, cross, dot, length, normalize, scale, sub, type Tuple3 } from './geom';
import { kernelErrorToModelingError } from './mesh-store-rust';
import { requireFinite, requirePositive, requireSegments } from './ops';
import { signedArea as shoelace } from './polygon2d';
import { type Point2, readOutline, segmentsCross } from './primitives';

/** Fraction distance under which matched profile vertices count as the same position. */
const MATCH_EPSILON = 1e-6;

// ---- closed loops shared by sweep and loft ---------------------------------------

type Loop = readonly (readonly number[])[];

function edgeLengths(loop: Loop): number[] {
  return loop.map((p, i) => {
    const q = loop[(i + 1) % loop.length] as readonly number[];
    let sum = 0;
    for (let k = 0; k < p.length; k++) {
      const d = (q[k] as number) - (p[k] as number);
      sum += d * d;
    }
    return Math.sqrt(sum);
  });
}

function fractions(loop: Loop): { at: number[]; perimeter: number } {
  const lengths = edgeLengths(loop);
  const perimeter = lengths.reduce((a, b) => a + b, 0);
  const at: number[] = [];
  let run = 0;
  for (const l of lengths) {
    at.push(run / perimeter);
    run += l;
  }
  return { at, perimeter };
}

function pointAt(loop: Loop, at: readonly number[], u: number): number[] {
  let nearest = -1;
  for (let k = 0; k < at.length; k++) {
    if (Math.abs((at[k] as number) - u) <= MATCH_EPSILON) nearest = k;
  }
  if (nearest >= 0) return [...(loop[nearest] as readonly number[])];
  let k = 0;
  while (k + 1 < at.length && (at[k + 1] as number) <= u) k++;
  const f0 = at[k] as number;
  const f1 = k + 1 < at.length ? (at[k + 1] as number) : 1;
  const w = (u - f0) / (f1 - f0);
  const a = loop[k] as readonly number[];
  const b = loop[(k + 1) % loop.length] as readonly number[];
  return a.map((c, i) => c + ((b[i] as number) - c) * w);
}

/**
 * Resample closed loops onto one shared vertex count: every loop is evaluated at
 * the union of all loops' arc-length fractions, so each keeps its own corners.
 */
function matchLoops(loops: readonly Loop[]): number[][][] {
  const all = loops.map(fractions);
  const union = all.flatMap((f) => f.at).sort((a, b) => a - b);
  const merged: number[] = [];
  for (const u of union) {
    if (merged.length === 0 || u - (merged.at(-1) as number) > MATCH_EPSILON) merged.push(u);
  }
  return loops.map((loop, i) =>
    merged.map((u) => pointAt(loop, (all[i] as { at: number[] }).at, u)),
  );
}

/** Turning angle (radians) at each vertex of a closed loop. */
function turnAngles(loop: Loop): number[] {
  const n = loop.length;
  const v3 = (p: readonly number[]): Tuple3 => [
    p[0] as number,
    p[1] as number,
    (p[2] as number | undefined) ?? 0,
  ];
  return loop.map((p, i) => {
    const a = v3(loop[(i + n - 1) % n] as readonly number[]);
    const b = v3(p);
    const c = v3(loop[(i + 1) % n] as readonly number[]);
    const d1 = sub(b, a);
    const d2 = sub(c, b);
    return atan2(length(cross(d1, d2)), dot(d1, d2));
  });
}

function crossingEdges(points: readonly Point2[]): [number, number] | undefined {
  const n = points.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (
        segmentsCross(
          points[i] as Point2,
          points[i + 1] as Point2,
          points[j] as Point2,
          points[(j + 1) % n] as Point2,
        )
      ) {
        return [i, j];
      }
    }
  }
  return undefined;
}

/** Keep the first vertex and reverse the winding. */
function reversed<T>(loop: readonly T[]): T[] {
  return [loop[0] as T, ...loop.slice(1).reverse()];
}

function requireSimple(
  name: string,
  points: readonly Point2[],
  tolerance: number,
): Result<Point2[], ModelingError> {
  const area = shoelace(points);
  if (Math.abs(area) <= tolerance * tolerance) {
    return degenerateGeometry(
      `the ${name} encloses a non-zero area (its points are not colinear)`,
      { area },
    );
  }
  const crossing = crossingEdges(points);
  if (crossing !== undefined) {
    return invalidArgument(`the ${name} does not cross itself`, {
      edges: crossing,
    });
  }
  return ok(area < 0 ? reversed(points) : [...points]);
}

function readProfile(
  name: string,
  points: readonly Point2[],
  tolerance: number,
): Result<Point2[], ModelingError> {
  const outline = readOutline(name, points, 3);
  if (!outline.ok) return outline;
  return requireSimple(name, outline.value.points, tolerance);
}

function requireAngleDegrees(name: string, value: number): Result<number, ModelingError> {
  const finite = requireFinite(name, value);
  if (!finite.ok) return finite;
  if (value < 0 || value > 180) {
    return invalidArgument(`${name} is in degrees, within [0, 180]`, {
      [name]: value,
    });
  }
  return ok(value);
}

function ramp(
  name: string,
  value: number | readonly [number, number] | undefined,
  fallback: number,
): Result<[number, number], ModelingError> {
  const pair: [number, number] =
    value === undefined
      ? [fallback, fallback]
      : typeof value === 'number'
        ? name === 'twist'
          ? [0, value]
          : [value, value]
        : [value[0], value[1]];
  for (const v of pair) {
    const checked = name === 'scale' ? requirePositive(name, v) : requireFinite(name, v);
    if (!checked.ok) return checked;
  }
  return ok(pair);
}

// ---- tube assembly -----------------------------------------------------------------

export interface Tube {
  /** Rows of vertex positions, all of one length; consecutive rows are joined. */
  readonly rows: readonly (readonly Tuple3[])[];
  /** The last row joins the first. */
  readonly closed: boolean;
  readonly caps: boolean;
  /** u per column, with one extra entry for the wrap back to column 0. */
  readonly u: readonly number[];
  /** v per row, with one extra entry for the wrap when closed. */
  readonly v: readonly number[];
  /** Whether the edge of `column` across row span `span` is sharp. */
  readonly sharpColumn: (span: number, column: number) => boolean;
  readonly sharpRows: readonly boolean[];
  /** Cap corner UVs of row `row` (first or last). */
  readonly capUv: (row: number, column: number) => readonly [number, number];
}

// ---- sweep ---------------------------------------------------------------------------

export interface SweepOptions {
  /**
   * Closed `[x, y]` section in the frame plane (x along the frame's x axis, y along
   * its up axis), either winding; or several sections, morphed along the path by
   * arc length (resampled onto shared vertices).
   */
  readonly profile: readonly Point2[] | readonly (readonly Point2[])[];
  readonly path: PathInput;
  /** 'rmf' (default) rotation-minimizing frames; 'up' keeps the section's y toward `up`. */
  readonly frame?: FrameMode;
  /** Initial (rmf) or constant (up) section up direction (default +Y). */
  readonly up?: Tuple3;
  /**
   * A second path beside the first. The section's x axis points from each station toward the
   * rail point at the same share of arc length, so the rail steers the section's roll station
   * by station (a ribbon that turns from upright to flat). Replaces `frame` and `up`; `twist`
   * still adds to it. A closed sweep takes a closed rail.
   */
  readonly rail?: PathInput;
  /** Section rotation in degrees: the end value from 0, or [start, end], linear in arc length. */
  readonly twist?: number | readonly [number, number];
  /** Uniform section scale, or [start, end] linear in arc length (default 1). */
  readonly scale?: number | readonly [number, number];
  /** The path closes: the last station joins the first (a ring, no caps). */
  readonly closed?: boolean;
  /** n-gon caps at both ends of an open sweep (default true). */
  readonly caps?: boolean;
  /** Subdivisions of every sampled path span (default 1), for smooth twist and scale ramps. */
  readonly segments?: number;
  /** Section corners and path joints turning more than this many degrees get sharp edges (default 40). */
  readonly sharpAngle?: number;
}

function isProfileList(
  profile: SweepOptions['profile'],
): profile is readonly (readonly Point2[])[] {
  const first = profile[0] as unknown;
  return Array.isArray(first) && Array.isArray(first[0]);
}

function subdivide(points: readonly Tuple3[], closed: boolean, segments: number): Tuple3[] {
  if (segments === 1) return [...points];
  const out: Tuple3[] = [];
  const spans = closed ? points.length : points.length - 1;
  for (let i = 0; i < spans; i++) {
    const a = points[i] as Tuple3;
    const b = points[(i + 1) % points.length] as Tuple3;
    for (let k = 0; k < segments; k++) out.push(add(a, scale(sub(b, a), k / segments)));
  }
  if (!closed) out.push([...(points.at(-1) as Tuple3)]);
  return out;
}

/**
 * Frames whose x axis points at the rail: each station looks at the rail point at its own share
 * of arc length, with the part along the tangent removed.
 */
function railFrames(
  frames: readonly Frame[],
  rail: PathInput,
  closed: boolean,
  total: number,
  tolerance: number,
): Result<Frame[], ModelingError> {
  const sampled = samplePath(rail, closed, tolerance);
  if (!sampled.ok) return sampled;
  const points = sampled.value;
  const railTotal = pathLength(points, closed);
  const spans = closed ? points.length : points.length - 1;
  const at = (share: number): Tuple3 => {
    let left = share * railTotal;
    for (let i = 0; i < spans; i++) {
      const a = points[i] as Tuple3;
      const b = points[(i + 1) % points.length] as Tuple3;
      const span = length(sub(b, a));
      if (left <= span || i === spans - 1)
        return add(a, scale(sub(b, a), span === 0 ? 0 : left / span));
      left -= span;
    }
    return points[0] as Tuple3;
  };
  const out: Frame[] = [];
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i] as Frame;
    const toward = sub(at(frame.s / total), frame.point);
    const across = sub(toward, scale(frame.tangent, dot(toward, frame.tangent)));
    if (length(across) <= 1e-6 * Math.max(length(toward), tolerance)) {
      return invalidArgument(
        'the rail runs beside the path: at every station the rail point lies off the path and off its tangent line',
        { station: i, point: frame.point },
      );
    }
    const x = normalize(across);
    out.push({ ...frame, x, y: cross(frame.tangent, x) });
  }
  return ok(out);
}

/** Squared closest distance between segments ab and cd. */
export function segmentDistance(a: Tuple3, b: Tuple3, c: Tuple3, d: Tuple3): number {
  const d1 = sub(b, a);
  const d2 = sub(d, c);
  const r = sub(a, c);
  const aa = dot(d1, d1);
  const ee = dot(d2, d2);
  const f = dot(d2, r);
  const cc = dot(d1, r);
  const bb = dot(d1, d2);
  const denominator = aa * ee - bb * bb;
  let s = denominator > 1e-18 ? Math.min(1, Math.max(0, (bb * f - cc * ee) / denominator)) : 0;
  let t = (bb * s + f) / ee;
  if (t < 0) {
    t = 0;
    s = Math.min(1, Math.max(0, -cc / aa));
  } else if (t > 1) {
    t = 1;
    s = Math.min(1, Math.max(0, (bb - cc) / aa));
  }
  const p = add(a, scale(d1, s));
  const q = add(c, scale(d2, t));
  const gap = sub(p, q);
  return dot(gap, gap);
}

/** Crossing span pairs (and midpoints) a sweep overlap failure lists; the scan stops there. */
const OVERLAP_POINTS = 16;

function sweepErrorToModelingError(error: RustSweepDrawingErrorPayload): ModelingError {
  return modelingError(
    error.code as ModelingErrorCode,
    error.expected,
    error.detail,
    error.hint ?? undefined,
  );
}

/**
 * The first side-wall crossing between spans of the tube farther apart along the path
 * than a half turn of the section radius (nearer spans are the local fold check's), or
 * undefined. Delegated to `@forgeax/modeling-kernel` (`rustSweepOverlapCheck`).
 */
function overlapError(
  rows: readonly (readonly Tuple3[])[],
  frames: readonly Frame[],
  closed: boolean,
  total: number,
  radius: number,
  tolerance: number,
): ModelingError | undefined {
  const checked = rustSweepOverlapCheck(rows, {
    closed,
    tolerance,
    maxHits: OVERLAP_POINTS,
    stationS: frames.map((frame) => frame.s),
    totalLength: total,
    radius,
  });
  if (!checked.ok) return kernelErrorToModelingError(checked.error);
  if (checked.value === null) return undefined;
  return modelingError(
    'model-precondition',
    'distant parts of the tube do not cross each other',
    { spans: checked.value.spans, at: checked.value.at },
    'the path comes back within the section near detail.at (detail.spans pairs the path spans, the first 16 found); space the path out (a helix pitch above the section diameter) or shrink the section',
  );
}

/**
 * Sweep a closed section along a path. Each station places the section in its
 * frame, rotated by the twist ramp, scaled by the scale ramp, and stretched across
 * polyline joints (miter) so walls keep their width. Roles `side`, `start` and
 * `end`; uv0 holds the section perimeter (u) against path arc length (v) in meters.
 * A section that would fold over itself between two stations (a bend tighter than
 * the section) is `model-precondition`, and so is a tube whose distant parts cross.
 */
export function prepareSweep(
  options: SweepOptions,
  tolerance: number,
): Result<Tube, ModelingError> {
  const list = isProfileList(options.profile)
    ? options.profile
    : [options.profile as readonly Point2[]];
  if (list.length === 0) {
    return invalidArgument('profile has at least one section', {});
  }
  const sections: Point2[][] = [];
  for (const [i, raw] of list.entries()) {
    const read = readProfile(list.length === 1 ? 'profile' : `profile[${i}]`, raw, tolerance);
    if (!read.ok) return read;
    sections.push(read.value);
  }
  const matched = (sections.length === 1
    ? sections
    : matchLoops(sections)) as unknown as Point2[][];
  const closed = options.closed ?? false;
  if (closed && options.caps === true) {
    return invalidArgument('a closed sweep has no caps (caps: false or omitted)', {});
  }
  const caps = !closed && (options.caps ?? true);
  const twist = ramp('twist', options.twist, 0);
  if (!twist.ok) return twist;
  const sizes = ramp('scale', options.scale, 1);
  if (!sizes.ok) return sizes;
  const segments = options.segments ?? 1;
  const checkedSegments = requireSegments('segments', segments, 1);
  if (!checkedSegments.ok) return checkedSegments;
  const sharpAngle = requireAngleDegrees('sharpAngle', options.sharpAngle ?? 40);
  if (!sharpAngle.ok) return sharpAngle;
  const up = options.up ?? [0, 1, 0];
  for (const c of up) {
    const checked = requireFinite('up', c);
    if (!checked.ok) return checked;
  }
  if (length(up) === 0) return invalidArgument('up is a non-zero vector', { up });
  if (closed) {
    const [t0, t1] = twist.value;
    const [s0, s1] = sizes.value;
    if ((t1 - t0) % 360 !== 0 || s0 !== s1 || matched.length > 1) {
      return invalidArgument(
        'a closed sweep ends where it starts: twist changes by a multiple of 360, scale is constant and one section is used',
        { twist: twist.value, scale: sizes.value, sections: matched.length },
      );
    }
  }
  const sampled = samplePath(options.path, closed, tolerance);
  if (!sampled.ok) return sampled;
  const points = subdivide(sampled.value, closed, segments);
  const framed = pathFrames(points, closed, options.frame ?? 'rmf', up);
  if (!framed.ok) return framed;
  const total = pathLength(points, closed);
  let frames = framed.value;
  if (options.rail !== undefined) {
    const railed = railFrames(frames, options.rail, closed, total, tolerance);
    if (!railed.ok) return railed;
    frames = railed.value;
  }
  const n = (matched[0] as Point2[]).length;
  const sectionAt = (f: number): Point2[] => {
    if (matched.length === 1) return matched[0] as Point2[];
    const x = f * (matched.length - 1);
    const k = Math.min(Math.floor(x), matched.length - 2);
    const w = x - k;
    const a = matched[k] as Point2[];
    const b = matched[k + 1] as Point2[];
    return a.map((p, j) => [
      p[0] + ((b[j] as Point2)[0] - p[0]) * w,
      p[1] + ((b[j] as Point2)[1] - p[1]) * w,
    ]);
  };
  const [t0, t1] = twist.value;
  const [s0, s1] = sizes.value;
  const stationSections: Point2[][] = [];
  const rows: Tuple3[][] = frames.map((frame) => {
    const f = frame.s / total;
    const section = sectionAt(f).map(
      (p) => [p[0] * (s0 + (s1 - s0) * f), p[1] * (s0 + (s1 - s0) * f)] as Point2,
    );
    stationSections.push(section);
    const angle = (((t0 + (t1 - t0) * f) % 360) * Math.PI) / 180;
    const c = cos(angle);
    const s = sin(angle);
    const x = add(scale(frame.x, c), scale(frame.y, s));
    const y = sub(scale(frame.y, c), scale(frame.x, s));
    return section.map((p) => {
      const o = add(scale(x, p[0]), scale(y, p[1]));
      const stretched = add(o, scale(frame.miterAxis, (frame.miter - 1) * dot(o, frame.miterAxis)));
      return add(frame.point, stretched);
    });
  });
  const stations = rows.length;
  const spans = closed ? stations : stations - 1;
  // Every folding span is reported at once (the first 16, each with its worst vertex), so a path
  // with several tight turns is corrected in one edit instead of one failure per build.
  const folds: { span: number; profileVertex: number; advance: number; at: Tuple3 }[] = [];
  let folded = 0;
  for (let i = 0; i < spans; i++) {
    const a = frames[i] as Frame;
    const b = frames[(i + 1) % stations] as Frame;
    const direction = normalize(sub(b.point, a.point));
    let worst: { profileVertex: number; advance: number } | undefined;
    for (let j = 0; j < n; j++) {
      const advance = dot(
        sub(
          (rows[(i + 1) % stations] as Tuple3[])[j] as Tuple3,
          (rows[i] as Tuple3[])[j] as Tuple3,
        ),
        direction,
      );
      if (advance <= tolerance && (worst === undefined || advance < worst.advance))
        worst = { profileVertex: j, advance };
    }
    if (worst === undefined) continue;
    folded++;
    if (folds.length < 16) folds.push({ span: i, ...worst, at: a.point });
  }
  const first = folds[0];
  if (first !== undefined) {
    return failedPrecondition(
      'every section point advances along each path span (the tube does not fold over itself)',
      { ...first, folds, foldedSpans: folded, spans },
      'widen the path bends (bend radius larger than the section) or shrink the section; with a rail, a broad section turning about its own edge folds: spread the turn or the roll over more of the path (detail.folds lists every folding span)',
    );
  }
  let radius = 0;
  for (const section of stationSections)
    for (const p of section) radius = Math.max(radius, Math.sqrt(p[0] * p[0] + p[1] * p[1]));
  const overlap = overlapError(rows, frames, closed, total, radius, tolerance);
  if (overlap !== undefined) return err(overlap);
  const turns = matched.map((section) => turnAngles(section));
  const threshold = (sharpAngle.value * Math.PI) / 180;
  const sharp = (matched[0] as Point2[]).map((_, j) =>
    turns.some((t) => (t[j] as number) > threshold),
  );
  const base = matched[0] as Point2[];
  const lengths = edgeLengths(base);
  const u = [0];
  for (const l of lengths) u.push((u.at(-1) as number) + l);
  const v = frames.map((frame) => frame.s);
  if (closed) v.push(total);
  return ok({
    rows,
    closed,
    caps,
    u,
    v,
    sharpColumn: (_, j) => sharp[j] === true,
    sharpRows: frames.map((frame) => frame.turn > threshold),
    capUv: (row, column) => {
      const p = (stationSections[row] as Point2[])[column] as Point2;
      return row === 0 ? [-p[0], p[1]] : [p[0], p[1]];
    },
  });
}

// ---- loft ------------------------------------------------------------------------------

export type LoftMatch = 'index' | 'arclength';

export interface LoftOptions {
  /** Closed planar 3D sections in order (first == last point is accepted). */
  readonly profiles: readonly (readonly Tuple3[])[];
  /** The last section joins the first (a ring; at least three sections, no caps). */
  readonly closed?: boolean;
  /** n-gon caps on the first and last section of an open loft (default true). */
  readonly caps?: boolean;
  /**
   * 'arclength' (default): sections are rotated to the start that best follows the
   * previous one and resampled onto shared arc-length positions, keeping every
   * corner; 'index': vertex i joins vertex i (equal counts required).
   */
  readonly match?: LoftMatch;
  /** Rows per section span (default 1); more rows follow a Catmull-Rom curve through the sections. */
  readonly segments?: number;
  /** Section corners turning more than this many degrees get sharp edges (default 40). */
  readonly sharpAngle?: number;
}

/**
 * Loft through two or more closed planar sections, which may have different vertex
 * counts. Sections are wound consistently about the loft direction. Roles `side`,
 * `start` and `end`; uv0 holds the section perimeter fraction times the first
 * section's perimeter (u) against the distance between section centroids (v).
 */
export function prepareLoft(options: LoftOptions, tolerance: number): Result<Tube, ModelingError> {
  const closed = options.closed ?? false;
  if (closed && options.caps === true) {
    return invalidArgument('a closed loft has no caps (caps: false or omitted)', {});
  }
  const caps = !closed && (options.caps ?? true);
  const segments = options.segments ?? 1;
  const checkedSegments = requireSegments('segments', segments, 1);
  if (!checkedSegments.ok) return checkedSegments;
  const sharpAngle = requireAngleDegrees('sharpAngle', options.sharpAngle ?? 40);
  if (!sharpAngle.ok) return sharpAngle;
  const match = options.match ?? 'arclength';
  const preparedResult = rustLoftPrepareRows(options.profiles, {
    closed,
    caps,
    match,
    segments,
    sharpAngle: sharpAngle.value,
    tolerance,
  });
  if (!preparedResult.ok) return err(kernelErrorToModelingError(preparedResult.error));
  if (!preparedResult.value.ok) return err(sweepErrorToModelingError(preparedResult.value.error));
  const prepared = preparedResult.value.value;
  return ok({
    rows: prepared.rows,
    closed: prepared.closed,
    caps: prepared.caps,
    u: prepared.u,
    v: prepared.v,
    sharpColumn: (span, j) => prepared.sharpColumns[span]?.[j] === true,
    sharpRows: prepared.rows.map(() => false),
    capUv: (row, column) => {
      if (!prepared.caps) return [0, 0];
      const frame = row === 0 ? prepared.startFrame : prepared.endFrame;
      const d = sub((prepared.rows[row] as Tuple3[])[column] as Tuple3, frame.centroid);
      return row === 0
        ? [-dot(d, frame.e1), dot(d, frame.e2)]
        : [dot(d, frame.e1), dot(d, frame.e2)];
    },
  });
}
