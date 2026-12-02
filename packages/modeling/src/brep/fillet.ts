import { err, ok, type Result } from '@forgeax/engine-types';
import { atan2, cos, sin } from '../dmath';
import type { ModelingError } from '../errors';
import { twiceSignedArea } from '../polygon2d';
import { edgeFaces } from './adjacency';
import { type LoopEdge, ShapeAssembler } from './assembler';
import { type BlendSide, type Section, sectionOf, sideOf, sweptCurve } from './blend';
import { filletCorner, normalAt, partial } from './section';
import type { ToleranceOptions } from './tolerance';
import { brepFail, type Curve, type Edge, type Frame, type Shape, type Surface } from './types';
import { cross3, dot3, HALF_PI, madd3, type P2, type P3, scale3, sub3, unit3 } from './vec';

/**
 * Closed-form blend geometry of one edge: the blend surface with its orientation, the spine (the
 * ball-center path, or the corner for a chamfer) and the two contact curves, all parameterized by the
 * edge parameter. `section` keeps the 2D solution for topology rebuilds.
 */
export interface EdgeBlend {
  readonly family: Section['family'];
  readonly convex: boolean;
  readonly surface: Surface;
  /** The blend face's outward normal is the surface normal flipped. */
  readonly reversed: boolean;
  /** Fillet: ball-center curve, absent when it collapses onto the axis (a sphere cap). Chamfer: the original edge. */
  readonly spine?: Curve;
  readonly contactA: Curve;
  readonly contactB: Curve;
  readonly section: Section;
  /** Section coordinates of the spine (center) and the two contacts. */
  readonly center: P2;
  readonly a: P2;
  readonly b: P2;
}

const ON_AXIS = 1e-9;
const TWO_PI = 2 * Math.PI;
const AXES: readonly P3[] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
const badArg = (why: string, ids?: Record<string, unknown>) =>
  brepFail('brep-bad-argument', why, ids);

/**
 * The constant-radius rolling-ball fillet of an edge between faces `a` and `b` (sides as seen at edge
 * parameter `t`).
 */
export function filletBetween(
  edge: Curve,
  t: number,
  a: BlendSide,
  b: BlendSide,
  radius: number,
  tol: number,
): Result<EdgeBlend, ModelingError> {
  if (!(Number.isFinite(radius) && radius > 2 * tol)) {
    return badArg('a fillet radius greater than twice the tolerance', { radius, tol });
  }
  const s = sectionOf(edge, t, a, b);
  if (!s.ok) return s;
  const sec = s.value;
  const corner = filletCorner(sec.a, sec.ta, sec.b, sec.tb, sec.at, radius, tol);
  if (!corner.ok) return corner;
  const { center, convex, a: pa, b: pb } = corner.value;
  let surface: Surface;
  let spine: Curve | undefined;
  if (sec.family === 'extrusion') {
    const line = sweptCurve(sec, center) as Curve & { kind: 'line' };
    surface = { kind: 'cylinder', frame: { o: line.o, x: sec.x, y: sec.y, z: sec.axis }, radius };
    spine = line;
  } else {
    const f = (edge as Curve & { kind: 'circle' }).frame;
    const frame = { ...f, o: madd3(f.o, f.z, center[1]) };
    if (Math.abs(center[0]) <= ON_AXIS * Math.max(1, radius)) {
      surface = { kind: 'sphere', frame, radius };
    } else if (center[0] > radius) {
      surface = { kind: 'torus', frame, major: center[0], minor: radius };
      spine = sweptCurve(sec, center);
    } else {
      return partial('blend-spindle', 'a ball center farther from the axis than the radius', {
        center: center[0],
        radius,
      });
    }
  }
  const out = normalAt(sec.a, pa);
  const reversed = (pa[0] - center[0]) * out[0] + (pa[1] - center[1]) * out[1] < 0;
  return ok({
    family: sec.family,
    convex,
    surface,
    reversed,
    ...(spine === undefined ? {} : { spine }),
    contactA: sweptCurve(sec, pa),
    contactB: sweptCurve(sec, pb),
    section: sec,
    center,
    a: pa,
    b: pb,
  });
}

/** The two sides of a manifold edge of a shape, at the edge's mid parameter. */
export function edgeSides(
  shape: Shape,
  e: number,
): Result<{ edge: Curve; t: number; a: BlendSide; b: BlendSide }, ModelingError> {
  const edge = shape.edges[e] as Edge | undefined;
  if (edge === undefined || edge.curve < 0) return badArg('a regular edge index', { edge: e });
  const uses = edgeFaces(shape, e);
  if (uses === undefined) {
    return brepFail('brep-edge-use', 'an edge shared by exactly two faces', { edge: e });
  }
  const t = (edge.t0 + edge.t1) / 2;
  return ok({
    edge: shape.curves[edge.curve] as Curve,
    t,
    a: sideOf(shape, uses.faces[0], uses.coedges[0], t),
    b: sideOf(shape, uses.faces[1], uses.coedges[1], t),
  });
}

/** `filletBetween` for edge `e` of a shape. */
export function filletEdgeGeometry(
  shape: Shape,
  e: number,
  radius: number,
): Result<EdgeBlend, ModelingError> {
  const sides = edgeSides(shape, e);
  if (!sides.ok) return sides;
  const { edge, t, a, b } = sides.value;
  return filletBetween(edge, t, a, b, radius, shape.tol);
}

// ---- Closed-form filleted primitives (box, cylinder, prism) -------------------------

function addLoopFace(
  asm: ShapeAssembler,
  faces: number[],
  surface: number,
  edges: readonly LoopEdge[],
  reversed: boolean,
  name: string,
): ModelingError | undefined {
  const l = asm.loop(surface, edges, true);
  if (!l.ok) return l.error;
  faces.push(asm.face(surface, [l.value], reversed, name));
  return undefined;
}

function cachedEdge(map: Map<string, number>, key: string, make: () => number): LoopEdge {
  let edge = map.get(key);
  if (edge === undefined) {
    edge = make();
    map.set(key, edge);
  }
  return { edge };
}

export interface FilletBoxOptions extends ToleranceOptions {
  /** Full edge lengths along the world x, y and z. */
  readonly size: P3;
  /** Radius of every edge fillet and vertex sphere; the box is centred on the origin. */
  readonly radius: number;
  readonly label?: string;
}

/** A box with all twelve edges filleted by one radius (6 planes, 12 quarter cylinders, 8 octant spheres). */
export function filletBox(options: FilletBoxOptions): Result<Shape, ModelingError> {
  const { size, radius: r } = options;
  if (!Array.isArray(size) || size.length !== 3) return badArg('size is [x, y, z]');
  if (!size.every((s) => Number.isFinite(s) && s > 0)) {
    return badArg('size components are finite and greater than 0');
  }
  if (!(Number.isFinite(r) && r > 0)) return badArg('radius is a finite number greater than 0');
  const H: P3 = [size[0] / 2, size[1] / 2, size[2] / 2];
  if (H.some((h) => !(r < h))) {
    return badArg('radius below half of every size component', { reason: 'radius-too-large' });
  }
  const I: P3 = [H[0] - r, H[1] - r, H[2] - r];
  const diag = Math.sqrt(size[0] * size[0] + size[1] * size[1] + size[2] * size[2]);
  const made = ShapeAssembler.create(diag, options);
  if (!made.ok) return made;
  const asm = made.value;
  const label = options.label ?? 'filleted-box';
  const comp = (v: P3, i: number): number => v[i] as number;
  const axis = (k: number): P3 => AXES[k] as P3;
  const arcs = new Map<string, number>();
  const arc = (center: P3, pa: P3, pb: P3): LoopEdge => {
    const va = asm.vertex(pa);
    const vb = asm.vertex(pb);
    return cachedEdge(arcs, va < vb ? `${va}:${vb}` : `${vb}:${va}`, () => {
      const sa = sub3(pa, center);
      const normal = unit3(cross3(sa, sub3(pb, center)));
      const x = unit3(sa);
      const frame: Frame = { o: center, x, y: cross3(normal, x), z: normal };
      return asm.edge(asm.curve({ kind: 'circle', frame, radius: r }), 0, HALF_PI);
    });
  };
  const faces: number[] = [];
  for (let k = 0; k < 3; k++) {
    const i = (k + 1) % 3;
    const j = (k + 2) % 3;
    for (const s of [1, -1]) {
      const center = scale3(axis(k), s * comp(H, k));
      const x = axis(i);
      const z = scale3(axis(k), s);
      const y = cross3(z, x);
      const pt = (a: number, b: number): P3 =>
        madd3(madd3(center, x, a * comp(I, i)), y, b * comp(I, j));
      const corners = [pt(-1, -1), pt(1, -1), pt(1, 1), pt(-1, 1)];
      const surface = asm.surface({ kind: 'plane', frame: { o: center, x, y, z } });
      const loop = corners.map((p, n) => asm.line(p, corners[(n + 1) % 4] as P3));
      const fail = addLoopFace(
        asm,
        faces,
        surface,
        loop,
        false,
        `${label}.p${k}${s > 0 ? '+' : '-'}`,
      );
      if (fail !== undefined) return err(fail);
    }
    for (const si of [1, -1]) {
      for (const sj of [1, -1]) {
        const o = madd3(scale3(axis(i), si * comp(I, i)), axis(j), sj * comp(I, j));
        const x2 = scale3(axis(i), si);
        const y2 = scale3(axis(j), sj);
        const surface = asm.surface({
          kind: 'cylinder',
          frame: { o, x: x2, y: y2, z: cross3(x2, y2) },
          radius: r,
        });
        const ax = axis(k);
        const pt = (d: P3, sk: number): P3 => madd3(madd3(o, d, r), ax, sk * comp(I, k));
        const loop = [
          asm.line(pt(x2, -1), pt(x2, 1)),
          arc(madd3(o, ax, comp(I, k)), pt(x2, 1), pt(y2, 1)),
          asm.line(pt(y2, 1), pt(y2, -1)),
          arc(madd3(o, ax, -comp(I, k)), pt(y2, -1), pt(x2, -1)),
        ];
        const fail = addLoopFace(asm, faces, surface, loop, false, `${label}.e${k}${si}${sj}`);
        if (fail !== undefined) return err(fail);
      }
    }
  }
  for (const sx of [1, -1]) {
    for (const sy of [1, -1]) {
      for (const sz of [1, -1]) {
        const c: P3 = [sx * comp(I, 0), sy * comp(I, 1), sz * comp(I, 2)];
        const A = madd3(c, axis(0), sx * r);
        const B = madd3(c, axis(1), sy * r);
        const C = madd3(c, axis(2), sz * r);
        const z = scale3(axis(2), sz);
        const x = scale3(axis(0), sx);
        const y = cross3(z, x);
        const surface = asm.surface({ kind: 'sphere', frame: { o: c, x, y, z }, radius: r });
        const pole = {
          edge: asm.degenerateEdge(asm.vertex(C)),
          span: [-HALF_PI, 0] as [number, number],
        };
        const ab = arc(c, A, B);
        const bc = arc(c, B, C);
        const ca = arc(c, C, A);
        const loop: LoopEdge[] = dot3(sub3(B, c), y) > 0 ? [ab, bc, pole, ca] : [ca, pole, bc, ab];
        const fail = addLoopFace(asm, faces, surface, loop, false, `${label}.c${sx}${sy}${sz}`);
        if (fail !== undefined) return err(fail);
      }
    }
  }
  asm.shell(faces);
  return asm.finish();
}

export interface FilletCylinderOptions extends ToleranceOptions {
  /** Cylinder radius about the z axis. */
  readonly radius: number;
  /** Height from z = 0 to z = height. */
  readonly height: number;
  /** Radius of the rounded circular edge at both the bottom and the top rim. */
  readonly fillet: number;
  readonly label?: string;
}

/** A solid cylinder with both circular rim edges rounded by one radius. */
export function filletCylinder(options: FilletCylinderOptions): Result<Shape, ModelingError> {
  const { radius: R, height: H, fillet: r } = options;
  if (!(Number.isFinite(R) && R > 0)) return badArg('radius is a finite number greater than 0');
  if (!(Number.isFinite(H) && H > 0)) return badArg('height is a finite number greater than 0');
  if (!(Number.isFinite(r) && r > 0)) return badArg('fillet is a finite number greater than 0');
  if (!(r < R)) return badArg('fillet is less than radius', { reason: 'fillet-too-large' });
  if (!(2 * r < H)) return badArg('fillet leaves a straight side', { reason: 'fillet-too-large' });

  const a = R - r;
  const made = ShapeAssembler.create(2 * (R + H), options);
  if (!made.ok) return made;
  const asm = made.value;
  const label = options.label ?? 'filleted-cylinder';
  const cache = new Map<string, number>();
  const up: Frame = { o: [0, 0, 0], x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
  const atZ = (z: number): Frame => ({ ...up, o: [0, 0, z] });
  const circle = (key: string, z: number, radius: number) =>
    cachedEdge(cache, `c:${key}`, () =>
      asm.edge(asm.curve({ kind: 'circle', frame: atZ(z), radius }), 0, TWO_PI),
    );
  const seam = cachedEdge(cache, 'seam', () =>
    asm.edge(asm.curve({ kind: 'line', o: [R, 0, r], d: [0, 0, 1] }), 0, H - 2 * r),
  );
  const faces: number[] = [];
  const failures: (ModelingError | undefined)[] = [
    addLoopFace(
      asm,
      faces,
      asm.surface({
        kind: 'plane',
        frame: { o: [0, 0, 0], x: [1, 0, 0], y: [0, -1, 0], z: [0, 0, -1] },
      }),
      [circle('z0-a', 0, a)],
      false,
      `${label}.bottom`,
    ),
    addLoopFace(
      asm,
      faces,
      asm.surface({ kind: 'plane', frame: atZ(H) }),
      [circle(`z${H}-a`, H, a)],
      false,
      `${label}.top`,
    ),
    addLoopFace(
      asm,
      faces,
      asm.surface({ kind: 'cylinder', frame: atZ(r), radius: R }),
      [circle(`z${r}-R`, r, R), seam, circle(`z${H - r}-R`, H - r, R), seam],
      false,
      `${label}.side`,
    ),
  ];
  for (const [zc, sign, name, zRim, zEquator] of [
    [r, -1, 'bottom', 0, r],
    [H - r, 1, 'top', H, H - r],
  ] as const) {
    const torus = asm.surface({ kind: 'torus', frame: atZ(zc), major: a, minor: r });
    const rim = cachedEdge(cache, `m:${name}`, () =>
      asm.edge(
        asm.curve({
          kind: 'circle',
          frame: { o: [a, 0, zc], x: [1, 0, 0], y: [0, 0, sign], z: [0, -sign, 0] },
          radius: r,
        }),
        0,
        HALF_PI,
      ),
    );
    failures.push(
      addLoopFace(
        asm,
        faces,
        torus,
        [circle(`z${zEquator}-R`, zEquator, R), rim, circle(`z${zRim}-a`, zRim, a), rim],
        false,
        `${label}.${name}-fillet`,
      ),
    );
  }
  const first = failures.find((f) => f !== undefined);
  if (first !== undefined) return err(first);
  asm.shell(faces);
  return asm.finish();
}

export interface FilletPrismOptions extends ToleranceOptions {
  /** Simple polygon in the world xy plane, either winding, without collinear vertices. */
  readonly profile: readonly P2[];
  /** Extent along +z from z = 0 to z = height. */
  readonly height: number;
  /** One radius per profile vertex; 0 leaves that vertex sharp. Reflex vertices get a concave fillet. */
  readonly radii: readonly number[];
  readonly label?: string;
}

interface PrismCorner {
  readonly r: number;
  readonly delta: number;
  readonly tin: P2;
  readonly tout: P2;
  readonly centre: P2;
  readonly axis: P2;
}

const sub2 = (a: P2, b: P2): P2 => [a[0] - b[0], a[1] - b[1]];
const len2 = (a: P2): number => Math.sqrt(a[0] * a[0] + a[1] * a[1]);
const unit2 = (a: P2): P2 => {
  const l = len2(a);
  return [a[0] / l, a[1] / l];
};
const lift = (p: P2, z: number): P3 => [p[0], p[1], z];

/** A prism whose selected vertical edges are rounded by per-vertex radii. */
export function filletPrism(options: FilletPrismOptions): Result<Shape, ModelingError> {
  const { profile, height: H } = options;
  if (!(Number.isFinite(H) && H > 0)) return badArg('height is a finite number greater than 0');
  if (!Array.isArray(profile) || profile.length < 3) return badArg('profile of at least 3 points');
  if (!profile.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))) {
    return badArg('profile points are finite');
  }
  if (!Array.isArray(options.radii) || options.radii.length !== profile.length) {
    return badArg('one radius per profile vertex');
  }
  if (!options.radii.every((r) => Number.isFinite(r) && r >= 0)) {
    return badArg('radii are finite and not negative');
  }
  const twiceArea = twiceSignedArea(profile);
  if (twiceArea === 0) return badArg('profile with non-zero area');
  const ccw: P2[] = twiceArea > 0 ? [...profile] : [...profile].reverse();
  const radii: number[] = twiceArea > 0 ? [...options.radii] : [...options.radii].reverse();
  const n = ccw.length;
  const at = (i: number): P2 => ccw[((i % n) + n) % n] as P2;

  const corners: PrismCorner[] = [];
  for (let i = 0; i < n; i++) {
    const v = at(i);
    const ein = unit2(sub2(v, at(i - 1)));
    const eout = unit2(sub2(at(i + 1), v));
    const delta = atan2(ein[0] * eout[1] - ein[1] * eout[0], ein[0] * eout[0] + ein[1] * eout[1]);
    if (Math.abs(delta) < 1e-12)
      return badArg('profile without collinear vertices', { reason: 'profile-not-convex' });
    const r = radii[i] as number;
    const t = r > 0 ? (r * Math.abs(sin(delta / 2))) / cos(delta / 2) : 0;
    const tin: P2 = [v[0] - t * ein[0], v[1] - t * ein[1]];
    const tout: P2 = [v[0] + t * eout[0], v[1] + t * eout[1]];
    const s = delta > 0 ? 1 : -1;
    const centre: P2 = [tin[0] - s * r * ein[1], tin[1] + s * r * ein[0]];
    corners.push({ r, delta, tin, tout, centre, axis: unit2(sub2(tin, centre)) });
  }
  for (let i = 0; i < n; i++) {
    const c = corners[i] as PrismCorner;
    const d = corners[(i + 1) % n] as PrismCorner;
    if (len2(sub2(at(i), c.tout)) + len2(sub2(d.tin, at(i + 1))) >= len2(sub2(at(i + 1), at(i)))) {
      return badArg('fillets overlap along an edge', { reason: 'fillet-too-large' });
    }
  }

  const label = options.label ?? 'filleted-prism';
  let lo = at(0);
  let hi = lo;
  for (const p of ccw) {
    lo = [Math.min(lo[0], p[0]), Math.min(lo[1], p[1])];
    hi = [Math.max(hi[0], p[0]), Math.max(hi[1], p[1])];
  }
  const ex = hi[0] - lo[0];
  const ey = hi[1] - lo[1];
  const made = ShapeAssembler.create(Math.sqrt(ex * ex + ey * ey + H * H), options);
  if (!made.ok) return made;
  const asm = made.value;
  const arcs = new Map<string, number>();
  const arc = (k: number, h: number): LoopEdge =>
    cachedEdge(arcs, `${k}:${h}`, () => {
      const c = corners[k] as PrismCorner;
      const sigma = c.delta > 0 ? 1 : -1;
      const frame: Frame = {
        o: [c.centre[0], c.centre[1], h],
        x: [c.axis[0], c.axis[1], 0],
        y: [-sigma * c.axis[1], sigma * c.axis[0], 0],
        z: [0, 0, sigma],
      };
      return asm.edge(asm.curve({ kind: 'circle', frame, radius: c.r }), 0, Math.abs(c.delta));
    });

  const faces: number[] = [];
  const failures: (ModelingError | undefined)[] = [];
  const top: LoopEdge[] = [];
  const bottom: LoopEdge[] = [];
  for (let i = 0; i < n; i++) {
    const c = corners[i] as PrismCorner;
    const d = corners[(i + 1) % n] as PrismCorner;
    top.push(asm.line(lift(c.tout, H), lift(d.tin, H)));
    bottom.push(asm.line(lift(c.tout, 0), lift(d.tin, 0)));
    if (d.r > 0) {
      top.push(arc((i + 1) % n, H));
      bottom.push(arc((i + 1) % n, 0));
    }
  }
  failures.push(
    addLoopFace(
      asm,
      faces,
      asm.surface({
        kind: 'plane',
        frame: { o: [0, 0, H], x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] },
      }),
      top,
      false,
      `${label}.top`,
    ),
    addLoopFace(
      asm,
      faces,
      asm.surface({
        kind: 'plane',
        frame: { o: [0, 0, 0], x: [1, 0, 0], y: [0, -1, 0], z: [0, 0, -1] },
      }),
      [...bottom].reverse(),
      false,
      `${label}.bottom`,
    ),
  );
  for (let i = 0; i < n; i++) {
    const c = corners[i] as PrismCorner;
    const d = corners[(i + 1) % n] as PrismCorner;
    const p = lift(c.tout, 0);
    const q = lift(d.tin, 0);
    const dir = unit3(sub3(q, p));
    failures.push(
      addLoopFace(
        asm,
        faces,
        asm.surface({
          kind: 'plane',
          frame: { o: p, x: dir, y: [0, 0, 1], z: cross3(dir, [0, 0, 1]) },
        }),
        [
          asm.line(p, q),
          asm.line(q, lift(d.tin, H)),
          asm.line(lift(d.tin, H), lift(c.tout, H)),
          asm.line(lift(c.tout, H), p),
        ],
        false,
        `${label}.side${i}`,
      ),
    );
  }
  for (let k = 0; k < n; k++) {
    const c = corners[k] as PrismCorner;
    if (c.r === 0) continue;
    const surface = asm.surface({
      kind: 'cylinder',
      frame: {
        o: [c.centre[0], c.centre[1], 0],
        x: [c.axis[0], c.axis[1], 0],
        y: [-c.axis[1], c.axis[0], 0],
        z: [0, 0, 1],
      },
      radius: c.r,
    });
    failures.push(
      addLoopFace(
        asm,
        faces,
        surface,
        [
          arc(k, 0),
          asm.line(lift(c.tout, 0), lift(c.tout, H)),
          arc(k, H),
          asm.line(lift(c.tin, H), lift(c.tin, 0)),
        ],
        c.delta < 0,
        `${label}.round${k}`,
      ),
    );
  }
  const first = failures.find((f) => f !== undefined);
  if (first !== undefined) return err(first);
  asm.shell(faces);
  return asm.finish();
}
