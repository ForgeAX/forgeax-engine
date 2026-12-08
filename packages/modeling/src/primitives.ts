import { err, ok, type Result } from '@forgeax/engine-types';
import { pushAll } from './arrays';
import { mergeFlags } from './crease';
import { hypot2 } from './dmath';
import { type ModelingError, modelingError } from './errors';
import { facesVolume, orient2d, type SegmentsOrTolerance, type Tuple3 } from './geom';
import { EDGE_SEAM, EDGE_SHARP, type EditMesh, NONE } from './mesh';
import {
  type Attribution,
  addFaces,
  flagEdge,
  planarCapUv,
  type RoleCounts,
  requireFinite,
  requirePositive,
  requireSegments,
  setFaceUv,
} from './ops';
import { convexPartition } from './polygon2d';

/** A 2D point: `[x, y]` for outlines, `[radius, y]` for revolve profiles. */
export type Point2 = readonly [number, number];

type Place = (x: number, y: number, z: number) => Tuple3;

/**
 * Metric UV of a parametric producer, the convention of `sweep`: `'metric'` writes uv0 in meters of the
 * unplaced surface (u around the generator, v along it, counter-clockwise on the outward face) with the
 * seam edges flagged; omitted writes no uv0.
 */
export interface MetricUv {
  readonly uv?: 'metric';
}

/** `uv` is omitted or `'metric'`; anything else is a refused argument (the type alone does not guard JS callers). */
function requireMetricUv(uv: unknown): Result<boolean, ModelingError> {
  if (uv !== undefined && uv !== 'metric') {
    return err(modelingError('model-invalid-argument', "uv is omitted or 'metric'", { uv }));
  }
  return ok(uv === 'metric');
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

/**
 * Effect assertion of closed generators: the new faces enclose a positive volume.
 * A non-positive volume means the outline runs the wrong way or crosses itself.
 */
function requireOutwardShell(
  mesh: EditMesh,
  faces: readonly number[],
  hint: string,
): Result<void, ModelingError> {
  const volume = facesVolume(mesh, faces);
  if (volume > 0) return ok(undefined);
  return err(
    modelingError(
      'model-degenerate',
      'the closed surface faces outward (positive volume)',
      { volume },
      hint,
    ),
  );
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
    /** Segments around the tube cross-section (>= 3). */
    readonly radialSegments: number;
    /** Segments along the ring. */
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

/**
 * Extrude without bevel: caps at z = 0 (`bottom`) and z = depth
 * (`top`) with sharp rims, smooth `side` walls and, around each hole, smooth `hole`
 * walls. Without holes each cap is one n-gon; with holes each cap is a convex
 * partition of the domain (the same faces on both caps).
 */
export function appendExtrudePolygon(
  mesh: EditMesh,
  options: ExtrudePolygonOptions,
  attribution: Attribution,
  place: Place = (x, y, z) => [x, y, z],
): Result<RoleCounts, ModelingError> {
  const domain = readExtrusionDomain(options);
  if (!domain.ok) return domain;
  const depth = requirePositive('depth', options.depth);
  if (!depth.ok) return depth;
  const steps = options.steps ?? 1;
  const checkedSteps = requireSegments('steps', steps, 1);
  if (!checkedSteps.ok) return checkedSteps;
  const checkedUv = requireMetricUv(options.uv);
  if (!checkedUv.ok) return checkedUv;
  const metric = checkedUv.value;
  const { outline, holes } = domain.value;
  const loops = [outline, ...holes];
  const points = loops.flat();
  const starts: number[] = [];
  let offset = 0;
  for (const loop of loops) {
    starts.push(offset);
    offset += loop.length;
  }
  let caps: number[][] = [points.map((_, i) => i)];
  if (holes.length > 0) {
    const partition = convexPartition(
      points,
      outline.map((_, i) => i),
      holes.map((hole, h) => hole.map((_, i) => (starts[h + 1] as number) + i)),
    );
    if (!partition.ok) return partition;
    caps = partition.value;
  }
  const rings = Array.from({ length: steps + 1 }, (_, s) => {
    const z = s === steps ? options.depth : (options.depth * s) / steps;
    return points.map((p) => mesh.addVertex(...place(p[0], p[1], z)));
  });
  const bottom = rings[0] as number[];
  const top = rings[steps] as number[];
  const walls: number[][] = [];
  const holeWalls: number[][] = [];
  const wallUv: [number, number][][] = [];
  const holeWallUv: [number, number][][] = [];
  for (const [l, loop] of loops.entries()) {
    // u: distance along the loop from its first point; v: z. The seam is the first point's vertical edge.
    const along = [0];
    for (let i = 0; i < loop.length; i++) {
      const [p, q] = [loop[i] as Point2, loop[(i + 1) % loop.length] as Point2];
      along.push((along[i] as number) + hypot2(q[0] - p[0], q[1] - p[1]));
    }
    const base = starts[l] as number;
    const n = loop.length;
    for (let s = 0; s < steps; s++) {
      const lower = rings[s] as number[];
      const upper = rings[s + 1] as number[];
      for (let i = 0; i < n; i++) {
        const a = base + i;
        const b = base + ((i + 1) % n);
        (l === 0 ? walls : holeWalls).push([
          lower[a] as number,
          lower[b] as number,
          upper[b] as number,
          upper[a] as number,
        ]);
        if (metric) {
          const [u0, u1] = [along[i] as number, along[i + 1] as number];
          const [v0, v1] = [
            (options.depth * s) / steps,
            s + 1 === steps ? options.depth : (options.depth * (s + 1)) / steps,
          ];
          (l === 0 ? wallUv : holeWallUv).push([
            [u0, v0],
            [u1, v0],
            [u1, v1],
            [u0, v1],
          ]);
        }
      }
    }
  }
  const counts: RoleCounts = {};
  const faces: number[] = [];
  const uvs: [number, number][][] = [];
  const capUv = (flip: boolean) =>
    caps.map((cap) =>
      planarCapUv((flip ? [...cap].reverse() : cap).map((i) => points[i] as Point2)),
    );
  for (const [role, faceLoops, faceUv] of [
    ['side', walls, wallUv],
    ['hole', holeWalls, holeWallUv],
    ['top', caps.map((cap) => cap.map((i) => top[i] as number)), metric ? capUv(false) : []],
    [
      'bottom',
      caps.map((cap) => cap.map((i) => bottom[i] as number).reverse()),
      metric ? capUv(true) : [],
    ],
  ] as const) {
    if (faceLoops.length === 0) continue;
    const added = addFaces(mesh, faceLoops, attribution, role, counts);
    if (!added.ok) return added;
    pushAll(faces, added.value);
    pushAll(uvs, faceUv);
  }
  if (metric) {
    setFaceUv(mesh, faces, uvs);
    for (const first of starts) {
      for (let s = 0; s < steps; s++) {
        flagEdge(
          mesh,
          (rings[s] as number[])[first] as number,
          (rings[s + 1] as number[])[first] as number,
          EDGE_SEAM,
        );
      }
    }
  }
  for (const ring of [bottom, top]) {
    for (const [l, loop] of loops.entries()) {
      const base = starts[l] as number;
      for (let i = 0; i < loop.length; i++) {
        const h = mesh.findHalf(
          ring[base + i] as number,
          ring[base + ((i + 1) % loop.length)] as number,
        );
        if (h !== NONE) mesh.eFlags[h >> 1] = mergeFlags(mesh.eFlags[h >> 1] as number, EDGE_SHARP);
      }
    }
  }
  const outward = requireOutwardShell(mesh, faces, 'report this input');
  if (!outward.ok) return outward;
  return ok(counts);
}
