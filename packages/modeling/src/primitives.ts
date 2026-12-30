import { err, ok, type Result } from '@forgeax/engine-types';
import { cos, sin } from './dmath';
import { type ModelingError, modelingError } from './errors';
import { orient2d, type SegmentsOrTolerance, type Tuple3 } from './geom';
import { requireFinite } from './ops';

/** A 2D point: `[x, y]` for outlines, `[radius, y]` for revolve profiles. */
export type Point2 = readonly [number, number];

/** Point at polar coordinates `(r, angle)` around `center`. */
export function polar(r: number, angle: number, center: Point2 = [0, 0]): Point2 {
  return [center[0] + r * cos(angle), center[1] + r * sin(angle)];
}

/** `n` points of a circle, counter-clockwise from angle `phase` (radians). */
export function circle(radius: number, n: number, center: Point2 = [0, 0], phase = 0): Point2[] {
  return Array.from({ length: n }, (_, i) => polar(radius, phase + (2 * Math.PI * i) / n, center));
}

/**
 * Metric UV of a parametric producer, the convention of `sweep`: `'metric'` writes uv0 in meters of the
 * unplaced surface (u around the generator, v along it, counter-clockwise on the outward face) with the
 * seam edges flagged; omitted writes no uv0.
 */
export interface MetricUv {
  readonly uv?: 'metric';
}

function samePoint(a: Point2, b: Point2): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

/**
 * Validate a 2D point list. A last point equal to the first closes the outline and
 * is dropped; consecutive duplicates are degenerate.
 */
export function readOutline(
  name: string,
  points: readonly Point2[],
  minimum: number,
): Result<{ points: Point2[]; closed: boolean }, ModelingError> {
  for (const p of points) {
    for (const c of p) {
      const checked = requireFinite(name, c);
      if (!checked.ok) return checked;
    }
  }
  const closed = points.length > minimum && samePoint(points[0] as Point2, points.at(-1) as Point2);
  const out = closed ? points.slice(0, -1) : [...points];
  if (out.length < minimum) {
    return err(
      modelingError('model-invalid-argument', `${name} has at least ${minimum} distinct points`, {
        count: out.length,
      }),
    );
  }
  const wraps = closed ? out.length : out.length - 1;
  for (let i = 0; i < wraps; i++) {
    if (samePoint(out[i] as Point2, out[(i + 1) % out.length] as Point2)) {
      return err(
        modelingError('model-degenerate', `consecutive ${name} points differ`, {
          index: i,
          point: out[i],
        }),
      );
    }
  }
  return ok({ points: out, closed });
}

// ---- box, plane, polygon --------------------------------------------------------------

export interface BoxOptions {
  readonly size: Tuple3;
  readonly center?: Tuple3;
  readonly segments?: readonly [number, number, number];
}

export interface PlaneOptions {
  /** Extent along X. */
  readonly width: number;
  /** Extent along Y. */
  readonly height: number;
  readonly widthSegments?: number;
  readonly heightSegments?: number;
  readonly center?: Tuple3;
}

export interface PolygonOptions {
  /** Counter-clockwise outline seen from the face normal side. */
  readonly points: readonly Tuple3[];
}

// ---- revolved primitives ------------------------------------------------------------------

export interface RevolveOptions extends MetricUv {
  /** `[radius, y]` profile, bottom to top for an outward surface; first == last closes it. */
  readonly points: readonly Point2[];
  readonly segments: number;
  /** Swept angle in degrees (default 360). */
  readonly angle?: number;
}

export type CylinderOptions = {
  readonly radiusTop: number;
  readonly radiusBottom: number;
  readonly height: number;
  readonly heightSegments?: number;
  /** Omit the caps (default false). */
  readonly openEnded?: boolean;
  readonly center?: Tuple3;
} & MetricUv &
  SegmentsOrTolerance<{ readonly radialSegments: number }>;

export type ConeOptions = {
  readonly radius: number;
  readonly height: number;
  readonly heightSegments?: number;
  readonly openEnded?: boolean;
  readonly center?: Tuple3;
} & MetricUv &
  SegmentsOrTolerance<{ readonly radialSegments: number }>;

export type SphereOptions = {
  readonly radius: number;
  readonly center?: Tuple3;
} & MetricUv &
  SegmentsOrTolerance<{
    /** Segments around +Y (>= 3). */
    readonly widthSegments: number;
    /** Segments from pole to pole (>= 2). */
    readonly heightSegments: number;
  }>;

/**
 * Canonical torus discretization contract removing ambiguity between major ring and minor tube
 * cross-section axes.
 *
 * Legacy mapping (preserved without silently swapping existing callers):
 * - `ringSegments` maps to legacy `tubularSegments` (major ring path; also composable `SolidTorusOptions.tubeSegments`).
 * - `sectionSegments` maps to legacy `radialSegments` (minor tube cross-section; also composable `SolidTorusOptions.segments`).
 */
export interface CanonicalTorusSegments {
  /** Segments around the major ring path (`>= 3` for full 360 deg, `>= 1` for partial arcs). */
  readonly ringSegments: number;
  /** Segments around the minor tube cross-section (`>= 3`). */
  readonly sectionSegments: number;
}

export interface TorusSegmentInput {
  readonly ringSegments?: number;
  readonly sectionSegments?: number;
  /** Legacy alias for `sectionSegments` (minor tube cross-section). */
  readonly radialSegments?: number;
  /** Legacy alias for `ringSegments` (major ring path). */
  readonly tubularSegments?: number;
}

/**
 * Resolve canonical torus segment counts without ever silently swapping axes.
 * Rejects mixing conflicting canonical and legacy aliases for the same axis.
 */
export function resolveTorusSegments(
  input: TorusSegmentInput,
  defaults: CanonicalTorusSegments = { ringSegments: 24, sectionSegments: 16 },
): Result<CanonicalTorusSegments, ModelingError> {
  if (input.ringSegments !== undefined && input.tubularSegments !== undefined) {
    return err(
      modelingError(
        'model-invalid-argument',
        'specify ringSegments or legacy tubularSegments, not both',
        { ringSegments: input.ringSegments, tubularSegments: input.tubularSegments },
      ),
    );
  }
  if (input.sectionSegments !== undefined && input.radialSegments !== undefined) {
    return err(
      modelingError(
        'model-invalid-argument',
        'specify sectionSegments or legacy radialSegments, not both',
        { sectionSegments: input.sectionSegments, radialSegments: input.radialSegments },
      ),
    );
  }
  const ringSegments = input.ringSegments ?? input.tubularSegments ?? defaults.ringSegments;
  const sectionSegments = input.sectionSegments ?? input.radialSegments ?? defaults.sectionSegments;
  if (!Number.isInteger(ringSegments) || ringSegments < 3) {
    return err(
      modelingError('model-invalid-argument', 'ringSegments must be an integer >= 3', {
        ringSegments,
      }),
    );
  }
  if (!Number.isInteger(sectionSegments) || sectionSegments < 3) {
    return err(
      modelingError('model-invalid-argument', 'sectionSegments must be an integer >= 3', {
        sectionSegments,
      }),
    );
  }
  return ok({ ringSegments, sectionSegments });
}

export type TorusOptions = {
  /** Distance from the center to the middle of the tube. */
  readonly radius: number;
  /** Tube radius; less than `radius`. */
  readonly tube: number;
  /** Swept ring angle in degrees (default 360), starting at +X toward +Y. */
  readonly angle?: number;
  readonly center?: Tuple3;
} & MetricUv &
  SegmentsOrTolerance<{
    /**
     * Segments around the minor tube cross-section (`>= 3`).
     * Canonical name in new APIs: `sectionSegments`.
     */
    readonly radialSegments: number;
    /**
     * Segments along the major ring path (`>= 3` for full torus).
     * Canonical name in new APIs: `ringSegments`.
     */
    readonly tubularSegments: number;
  }>;

// ---- extruded outline ------------------------------------------------------------------------

export interface ExtrudePolygonOptions extends MetricUv {
  /** `[x, y]` outline in the XY plane, either winding; first == last is accepted. */
  readonly points: readonly Point2[];
  /** Outlines of through holes strictly inside `points`, either winding. */
  readonly holes?: readonly (readonly Point2[])[];
  /** Extent along +Z from z = 0. */
  readonly depth: number;
  /** Segments along the depth (default 1). */
  readonly steps?: number;
}

export function segmentsCross(a: Point2, b: Point2, c: Point2, d: Point2): boolean {
  if (
    Math.max(a[0], b[0]) < Math.min(c[0], d[0]) ||
    Math.max(c[0], d[0]) < Math.min(a[0], b[0]) ||
    Math.max(a[1], b[1]) < Math.min(c[1], d[1]) ||
    Math.max(c[1], d[1]) < Math.min(a[1], b[1])
  ) {
    return false;
  }
  const d1 = orient2d(a[0], a[1], b[0], b[1], c[0], c[1]);
  const d2 = orient2d(a[0], a[1], b[0], b[1], d[0], d[1]);
  const d3 = orient2d(c[0], c[1], d[0], d[1], a[0], a[1]);
  const d4 = orient2d(c[0], c[1], d[0], d[1], b[0], b[1]);
  if (d1 * d2 < 0 && d3 * d4 < 0) return true;
  const within = (p: Point2, q: Point2, r: Point2) =>
    Math.min(p[0], q[0]) <= r[0] &&
    r[0] <= Math.max(p[0], q[0]) &&
    Math.min(p[1], q[1]) <= r[1] &&
    r[1] <= Math.max(p[1], q[1]);
  return (
    (d1 === 0 && within(a, b, c)) ||
    (d2 === 0 && within(a, b, d)) ||
    (d3 === 0 && within(c, d, a)) ||
    (d4 === 0 && within(c, d, b))
  );
}

function signedArea(points: readonly Point2[]): number {
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i] as Point2;
    const b = points[(i + 1) % points.length] as Point2;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area;
}

function insideOutline(outline: readonly Point2[], p: Point2): boolean {
  let inside = false;
  for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
    const a = outline[i] as Point2;
    const b = outline[j] as Point2;
    if (
      a[1] > p[1] !== b[1] > p[1] &&
      p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]
    )
      inside = !inside;
  }
  return inside;
}

/**
 * Validate the outline and its holes as one material domain: no loop crosses itself
 * or another, and every hole lies inside the outline and outside the other holes.
 * Returns the outline counter-clockwise and the holes clockwise.
 */
export function readExtrusionDomain(
  options: ExtrudePolygonOptions,
): Result<{ outline: Point2[]; holes: Point2[][] }, ModelingError> {
  const loops: Point2[][] = [];
  for (const [index, source] of [options.points, ...(options.holes ?? [])].entries()) {
    const read = readOutline(index === 0 ? 'points' : 'holes', source, 3);
    if (!read.ok) return read;
    loops.push(read.value.points);
  }
  const segments = loops.flatMap((loop, l) =>
    loop.map((_, i) => ({
      l,
      i,
      n: loop.length,
      a: loop[i] as Point2,
      b: loop[(i + 1) % loop.length] as Point2,
    })),
  );
  for (let s = 0; s < segments.length; s++) {
    const p = segments[s] as (typeof segments)[number];
    for (let t = s + 1; t < segments.length; t++) {
      const q = segments[t] as (typeof segments)[number];
      if (
        Math.max(p.a[0], p.b[0]) < Math.min(q.a[0], q.b[0]) ||
        Math.max(q.a[0], q.b[0]) < Math.min(p.a[0], p.b[0]) ||
        Math.max(p.a[1], p.b[1]) < Math.min(q.a[1], q.b[1]) ||
        Math.max(q.a[1], q.b[1]) < Math.min(p.a[1], p.b[1])
      )
        continue;
      if (p.l === q.l && ((q.i - p.i + p.n) % p.n <= 1 || (p.i - q.i + p.n) % p.n <= 1)) continue;
      if (segmentsCross(p.a, p.b, q.a, q.b)) {
        return err(
          modelingError(
            'model-invalid-argument',
            p.l === q.l
              ? 'the outline does not cross itself'
              : 'outline and holes do not cross or touch',
            p.l === q.l && p.l === 0
              ? { edges: [p.i, q.i] }
              : { loops: [p.l, q.l], edges: [p.i, q.i] },
          ),
        );
      }
    }
  }
  for (const [l, loop] of loops.entries()) {
    if (signedArea(loop) === 0) {
      return err(
        modelingError('model-degenerate', 'the outline has non-zero area', {
          ...(l === 0 ? {} : { hole: l - 1 }),
          points: loop,
        }),
      );
    }
  }
  const [outline, ...holes] = loops as [Point2[], ...Point2[][]];
  for (const [h, hole] of holes.entries()) {
    const probe = hole[0] as Point2;
    if (
      !insideOutline(outline, probe) ||
      holes.some((other, k) => k !== h && insideOutline(other, probe))
    ) {
      return err(
        modelingError(
          'model-invalid-argument',
          'every hole lies inside the outline and outside the other holes',
          {
            hole: h,
          },
        ),
      );
    }
  }
  return ok({
    outline: signedArea(outline) < 0 ? [...outline].reverse() : outline,
    holes: holes.map((hole) => (signedArea(hole) > 0 ? [...hole].reverse() : hole)),
  });
}
