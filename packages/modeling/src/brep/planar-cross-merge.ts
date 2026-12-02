import { minOf, pushAll } from '../arrays';
import { groupMembers } from './adjacency';
import type { Curve, Shape, Surface } from './types';
import {
  add3,
  containsProjected,
  cross3,
  dist3,
  dot3,
  len3,
  orthoBasis,
  type P3,
  pointSegmentDist3,
  ringBoundaryDist3,
  scale3,
  sub3,
  unit3,
} from './vec';

// ---- Carried circular through-holes -------------------------------------------------

export interface CarriedLateral {
  readonly face: number;
  readonly probe: P3;
  readonly axis: P3;
  readonly centre: P3;
  readonly radius: number;
  readonly loops: readonly [number, number];
}

export interface CircleHole {
  readonly face: number;
  readonly loop: number;
  readonly centre: P3;
  readonly radius: number;
  readonly lateral: number;
}

export interface CarriedHoles {
  readonly laterals: readonly CarriedLateral[];
  readonly holes: readonly CircleHole[];
  readonly lateralFaces: ReadonlySet<number>;
  readonly holeLoops: ReadonlySet<number>;
}

type Circle = Extract<Curve, { kind: 'circle' }>;

function singleCircleLoop(shape: Shape, loop: number): { edge: number; curve: Circle } | null {
  const l = shape.loops[loop];
  if (l === undefined || l.outer || l.coedges.length !== 1) return null;
  const edge = shape.coedges[l.coedges[0] as number]?.edge ?? -1;
  const e = shape.edges[edge];
  const curve = e === undefined || e.curve < 0 ? undefined : shape.curves[e.curve];
  return curve?.kind === 'circle' ? { edge, curve } : null;
}

/** The carried holes of `shape`, or null when any curved face is not a drilled through hole. */
export function carriedHoles(shape: Shape): CarriedHoles | null {
  const holeByEdge = new Map<number, { face: number; loop: number; curve: Circle }>();
  for (let f = 0; f < shape.faces.length; f++) {
    const face = shape.faces[f] as Shape['faces'][number];
    if (shape.surfaces[face.surface]?.kind !== 'plane') continue;
    for (const loop of face.loops) {
      const c = singleCircleLoop(shape, loop);
      if (c !== null) holeByEdge.set(c.edge, { face: f, loop, curve: c.curve });
    }
  }
  const laterals: CarriedLateral[] = [];
  const holes: CircleHole[] = [];
  for (let f = 0; f < shape.faces.length; f++) {
    const face = shape.faces[f] as Shape['faces'][number];
    const surface = shape.surfaces[face.surface] as Surface;
    if (surface.kind === 'plane') continue;
    if (surface.kind !== 'cylinder' || face.loops.length !== 1) return null;
    const loop = shape.loops[face.loops[0] as number];
    if (loop === undefined || loop.coedges.length !== 4) return null;
    const ends: { face: number; loop: number; curve: Circle }[] = [];
    for (const ci of loop.coedges) {
      const edge = shape.coedges[ci]?.edge ?? -1;
      const e = shape.edges[edge];
      const curve = e === undefined || e.curve < 0 ? undefined : shape.curves[e.curve];
      if (curve?.kind === 'line') continue;
      const hole = holeByEdge.get(edge);
      if (hole === undefined) return null;
      ends.push(hole);
    }
    if (ends.length !== 2) return null;
    const [a, b] = ends as [(typeof ends)[number], (typeof ends)[number]];
    const axis = surface.frame.z;
    for (const end of ends) {
      const plane = shape.surfaces[shape.faces[end.face]?.surface ?? -1];
      if (plane?.kind !== 'plane' || Math.abs(Math.abs(dot3(plane.frame.z, axis)) - 1) > 1e-9)
        return null;
    }
    const mid = scale3(add3(a.curve.frame.o, b.curve.frame.o), 0.5);
    const lateral = laterals.length;
    laterals.push({
      face: f,
      probe: add3(mid, scale3(surface.frame.x, surface.radius)),
      axis,
      centre: a.curve.frame.o,
      radius: surface.radius,
      loops: [a.loop, b.loop],
    });
    for (const end of ends) {
      holes.push({
        face: end.face,
        loop: end.loop,
        centre: end.curve.frame.o,
        radius: end.curve.radius,
        lateral,
      });
    }
  }
  if (holes.length !== holeByEdge.size) return null;
  return {
    laterals,
    holes,
    lateralFaces: new Set(laterals.map((l) => l.face)),
    holeLoops: new Set(holes.map((h) => h.loop)),
  };
}

function originSegDist2(ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2));
  const px = ax + dx * t;
  const py = ay + dy * t;
  return Math.sqrt(px * px + py * py);
}

function windsAroundOrigin(ring: readonly (readonly [number, number])[]): boolean {
  let winding = 0;
  for (let i = 0; i < ring.length; i++) {
    const [ax, ay] = ring[i] as readonly [number, number];
    const [bx, by] = ring[(i + 1) % ring.length] as readonly [number, number];
    const turn = ax * by - ay * bx;
    if (ay <= 0) {
      if (by > 0 && turn > 0) winding += 1;
    } else if (by <= 0 && turn < 0) winding -= 1;
  }
  return winding !== 0;
}

function projectToBasis(pts: readonly P3[], origin: P3, u: P3, v: P3) {
  return pts.map((p) => {
    const w = sub3(p, origin);
    return [dot3(w, u), dot3(w, v)] as const;
  });
}

function clearsRing2(ring: readonly (readonly [number, number])[], minDist: number): boolean {
  for (let i = 0; i < ring.length; i++) {
    const [ax, ay] = ring[i] as readonly [number, number];
    const [bx, by] = ring[(i + 1) % ring.length] as readonly [number, number];
    if (!(originSegDist2(ax, ay, bx, by) > minDist)) return false;
  }
  return true;
}

export function clearOfFaces(
  lateral: CarriedLateral,
  polygons: readonly (readonly P3[])[],
  tol: number,
): boolean {
  const [u, v] = orthoBasis(lateral.axis);
  for (const polygon of polygons) {
    const ring = projectToBasis(polygon, lateral.centre, u, v);
    if (windsAroundOrigin(ring) || !clearsRing2(ring, lateral.radius + tol)) return false;
  }
  return true;
}

export function holdsCircle(
  rings: readonly (readonly P3[])[],
  hole: CircleHole,
  normal: P3,
  tol: number,
): 'inside' | 'outside' | 'touching' {
  const [u, v] = orthoBasis(normal);
  let inside = false;
  for (let k = 0; k < rings.length; k++) {
    const ring = projectToBasis(rings[k] as readonly P3[], hole.centre, u, v);
    if (!clearsRing2(ring, hole.radius + tol)) return 'touching';
    const winds = windsAroundOrigin(ring);
    if (k === 0) inside = winds;
    else if (winds) inside = false;
  }
  return inside ? 'inside' : 'outside';
}

// ---- Hole-bridging into simple polygons ---------------------------------------------

type Pt = readonly [number, number];
type Segment = readonly [P3, P3];
interface HoleRegion {
  readonly outer: readonly P3[];
  readonly holes: readonly (readonly P3[])[];
}

function projector(normal: P3): (p: P3) => Pt {
  const [nx, ny, nz] = [Math.abs(normal[0]), Math.abs(normal[1]), Math.abs(normal[2])];
  return nx >= ny && nx >= nz
    ? (q) => [q[1], q[2]]
    : ny >= nz
      ? (q) => [q[2], q[0]]
      : (q) => [q[0], q[1]];
}

const orient2 = (a: Pt, b: Pt, c: Pt) =>
  (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
const identityPoint = (p: P3): P3 => p;
const contains3 = (ring: readonly P3[], p: P3, normal: P3) =>
  containsProjected(ring, p, normal, identityPoint);

function signedArea3(ring: readonly P3[], normal: P3): number {
  const origin = ring[0] as P3;
  let s = 0;
  for (let i = 1; i + 1 < ring.length; i++) {
    s += dot3(normal, cross3(sub3(ring[i] as P3, origin), sub3(ring[i + 1] as P3, origin)));
  }
  return s / 2;
}

function visibleBridge(
  h: P3,
  o: P3,
  edges: readonly Segment[],
  region: HoleRegion,
  project: (p: P3) => Pt,
  normal: P3,
  tol: number,
): boolean {
  const [hp, op] = [project(h), project(o)];
  for (const [a, b] of edges) {
    const ends = [a, b].filter((p) => dist3(p, h) > tol && dist3(p, o) > tol);
    if (ends.some((p) => pointSegmentDist3(p, h, o) <= tol)) return false;
    if (dist3(a, h) <= tol || dist3(a, o) <= tol || dist3(b, h) <= tol || dist3(b, o) <= tol)
      continue;
    const [ap, bp] = [project(a), project(b)];
    if (
      orient2(hp, op, ap) * orient2(hp, op, bp) < 0 &&
      orient2(ap, bp, hp) * orient2(ap, bp, op) < 0
    )
      return false;
  }
  const mid: P3 = [(h[0] + o[0]) / 2, (h[1] + o[1]) / 2, (h[2] + o[2]) / 2];
  return (
    contains3(region.outer, mid, normal) &&
    !region.holes.some((hole) => contains3(hole, mid, normal))
  );
}

function ringArc(ring: readonly P3[], from: number, to: number): P3[] {
  const out: P3[] = [];
  for (let i = from; ; i = (i + 1) % ring.length) {
    out.push(ring[i] as P3);
    if (i === to) return out;
  }
}

function cutOnce(region: HoleRegion, normal: P3, tol: number): [HoleRegion, HoleRegion] | null {
  const project = projector(normal);
  const hole = region.holes[0] as readonly P3[];
  const edges = [region.outer, ...region.holes].flatMap((r) =>
    r.map((p, i) => [p, r[(i + 1) % r.length] as P3] as const),
  );
  const candidates: { hi: number; oi: number; length: number }[] = [];
  for (let hi = 0; hi < hole.length; hi++) {
    for (let oi = 0; oi < region.outer.length; oi++) {
      candidates.push({ hi, oi, length: dist3(hole[hi] as P3, region.outer[oi] as P3) });
    }
  }
  candidates.sort((x, y) => x.length - y.length);
  const usable = (c: { hi: number; oi: number }, extra: readonly Segment[]) =>
    visibleBridge(
      hole[c.hi] as P3,
      region.outer[c.oi] as P3,
      [...edges, ...extra],
      region,
      project,
      normal,
      tol,
    );
  const first = candidates.find((c) => usable(c, []));
  if (first === undefined) return null;
  const bridge: Segment = [hole[first.hi] as P3, region.outer[first.oi] as P3];
  const second = candidates.find(
    (c) => c.hi !== first.hi && c.oi !== first.oi && usable(c, [bridge]),
  );
  if (second === undefined) return null;
  const sideA = [
    ...ringArc(region.outer, first.oi, second.oi),
    ...ringArc(hole, second.hi, first.hi),
  ];
  const sideB = [
    ...ringArc(region.outer, second.oi, first.oi),
    ...ringArc(hole, first.hi, second.hi),
  ];
  const rest = region.holes.slice(1);
  const restA = rest.filter((other) => contains3(sideA, other[0] as P3, normal));
  const restB = rest.filter((other) => contains3(sideB, other[0] as P3, normal));
  if (restA.length + restB.length !== rest.length) return null;
  const areaA = signedArea3(sideA, normal);
  const areaB = signedArea3(sideB, normal);
  const total = signedArea3(region.outer, normal) + signedArea3(hole, normal);
  if (!(areaA > 0) || !(areaB > 0) || Math.abs(areaA + areaB - total) > tol * Math.abs(total) * 8)
    return null;
  return [
    { outer: sideA, holes: restA },
    { outer: sideB, holes: restB },
  ];
}

export function cutHolesIntoPolygons(
  outer: readonly P3[],
  holes: readonly (readonly P3[])[],
  normal: P3,
  tol: number,
): P3[][] | null {
  const ccw = (ring: readonly P3[], want: 1 | -1): P3[] =>
    signedArea3(ring, normal) * want >= 0 ? ring.slice() : ring.slice().reverse();
  const pending: HoleRegion[] = [{ outer: ccw(outer, 1), holes: holes.map((h) => ccw(h, -1)) }];
  const done: P3[][] = [];
  while (pending.length > 0) {
    const region = pending.pop() as HoleRegion;
    if (region.holes.length === 0) {
      done.push(region.outer.slice());
      continue;
    }
    const cut = cutOnce(region, normal, tol);
    if (cut === null) return null;
    pushAll(pending, cut);
  }
  return done;
}

// ---- Non-convex classification, ray location & components ---------------------------

export interface RayFace {
  readonly points: readonly P3[];
  readonly holes: readonly (readonly P3[])[];
  readonly origin: P3;
  readonly outward: P3;
}

export type RayLocation = 'inside' | 'outside' | 'on' | 'ambiguous';

function inTriangle(p: P3, a: P3, b: P3, c: P3, normal: P3): boolean {
  return (
    dot3(cross3(sub3(b, a), sub3(p, a)), normal) >= 0 &&
    dot3(cross3(sub3(c, b), sub3(p, b)), normal) >= 0 &&
    dot3(cross3(sub3(a, c), sub3(p, c)), normal) >= 0
  );
}

export function interiorPoint(poly: readonly P3[], normal: P3): P3 | null {
  const n = poly.length;
  const turns = poly.map((_, i) =>
    dot3(
      cross3(
        sub3(poly[(i + 1) % n] as P3, poly[i] as P3),
        sub3(poly[(i + 2) % n] as P3, poly[(i + 1) % n] as P3),
      ),
      normal,
    ),
  );
  if (turns.every((t) => t >= 0)) {
    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (const p of poly) {
      sx += p[0];
      sy += p[1];
      sz += p[2];
    }
    return [sx / n, sy / n, sz / n];
  }
  let best: P3 | null = null;
  let bestArea = 0;
  for (let i = 0; i < n; i++) {
    const a = poly[i] as P3;
    const b = poly[(i + 1) % n] as P3;
    const c = poly[(i + 2) % n] as P3;
    const area = turns[i] as number;
    if (!(area > bestArea)) continue;
    const blocked = poly.some(
      (p, k) => k !== i && k !== (i + 1) % n && k !== (i + 2) % n && inTriangle(p, a, b, c, normal),
    );
    if (blocked) continue;
    bestArea = area;
    best = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
  }
  return best;
}

const faceBoundaryDistance = (face: RayFace, p: P3) =>
  Math.min(
    ringBoundaryDist3(face.points, p),
    minOf(face.holes.map((h) => ringBoundaryDist3(h, p))),
  );
const faceContains = (face: RayFace, p: P3) =>
  contains3(face.points, p, face.outward) && !face.holes.some((h) => contains3(h, p, face.outward));

export function containingFaces(
  polygon: readonly P3[],
  point: P3,
  faces: readonly RayFace[],
  tol: number,
): RayFace[] {
  return faces.filter(
    (face) =>
      polygon.every((p) => Math.abs(dot3(sub3(p, face.origin), face.outward)) <= tol) &&
      faceContains(face, point),
  );
}

const RAYS: readonly P3[] = [
  unit3([0.5773, 0.3141, 0.7592]),
  unit3([-0.2718, 0.6928, 0.6671]),
  unit3([0.4142, -0.7173, 0.5736]),
  unit3([-0.8113, -0.2399, 0.5321]),
];

export function locateByRay(point: P3, faces: readonly RayFace[], tol: number): RayLocation {
  const band = tol * 10;
  for (const face of faces) {
    if (Math.abs(dot3(sub3(point, face.origin), face.outward)) > tol) continue;
    if (faceContains(face, point) || faceBoundaryDistance(face, point) <= band) return 'on';
  }
  for (const ray of RAYS) {
    let crossings = 0;
    let clean = true;
    for (const face of faces) {
      const denom = dot3(ray, face.outward);
      if (denom === 0) continue;
      const t = -dot3(sub3(point, face.origin), face.outward) / denom;
      if (t <= 0) continue;
      const hit: P3 = [point[0] + ray[0] * t, point[1] + ray[1] * t, point[2] + ray[2] * t];
      if (faceBoundaryDistance(face, hit) <= band) {
        clean = false;
        break;
      }
      if (faceContains(face, hit)) crossings += 1;
    }
    if (clean) return crossings % 2 === 1 ? 'inside' : 'outside';
  }
  return 'ambiguous';
}

export function componentCount(rings: readonly (readonly number[])[][]): number {
  const parent = rings.map((_, i) => i);
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r] as number;
    return r;
  };
  const owner = new Map<string, number>();
  rings.forEach((face, fi) => {
    for (const ring of face) {
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i] as number;
        const b = ring[(i + 1) % ring.length] as number;
        const key = a < b ? `${a}:${b}` : `${b}:${a}`;
        const seen = owner.get(key);
        if (seen === undefined) owner.set(key, fi);
        else parent[find(fi)] = find(seen);
      }
    }
  });
  return new Set(rings.map((_, i) => find(i))).size;
}

// ---- Coplanar cell merging ----------------------------------------------------------

export interface KeptCell {
  readonly group: number;
  readonly ring: readonly number[];
}

export interface MergedRegion {
  readonly group: number;
  readonly outer: readonly number[];
  readonly holes: readonly (readonly number[])[];
}

export interface MergeInput {
  readonly cells: readonly KeptCell[];
  readonly position: (id: number) => P3;
  readonly normalOf: (group: number) => P3;
}

function ringArea(ring: readonly number[], position: (id: number) => P3, normal: P3): number {
  const origin = position(ring[0] as number);
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = sub3(position(ring[i] as number), origin);
    const q = sub3(position(ring[(i + 1) % ring.length] as number), origin);
    s += dot3(normal, cross3(p, q));
  }
  return s / 2;
}

function mergeGroup(
  group: number,
  rings: readonly (readonly number[])[],
  position: (id: number) => P3,
  normal: P3,
): MergedRegion[] | null {
  const directed = new Set<string>();
  for (const ring of rings) {
    if (new Set(ring).size !== ring.length) return null;
    for (let i = 0; i < ring.length; i++) {
      const key = `${ring[i]}>${ring[(i + 1) % ring.length]}`;
      if (directed.has(key)) return null;
      directed.add(key);
    }
  }
  const next = new Map<number, number>();
  for (const key of directed) {
    const [a, b] = key.split('>').map(Number) as [number, number];
    if (directed.has(`${b}>${a}`)) continue;
    if (next.has(a)) return null;
    next.set(a, b);
  }
  const loops: number[][] = [];
  const seen = new Set<number>();
  for (const start of next.keys()) {
    if (seen.has(start)) continue;
    const loop: number[] = [];
    let at = start;
    while (!seen.has(at)) {
      seen.add(at);
      loop.push(at);
      const following = next.get(at);
      if (following === undefined) return null;
      at = following;
    }
    if (at !== start || loop.length < 3) return null;
    loops.push(loop);
  }
  const outers: { ring: number[]; area: number; holes: number[][] }[] = [];
  const holes: { ring: number[]; area: number }[] = [];
  for (const ring of loops) {
    const area = ringArea(ring, position, normal);
    if (area > 0) outers.push({ ring, area, holes: [] });
    else if (area < 0) holes.push({ ring, area });
    else return null;
  }
  for (const hole of holes) {
    const probe = position(hole.ring[0] as number);
    const host = outers
      .filter((outer) => containsProjected(outer.ring, probe, normal, position))
      .sort((x, y) => x.area - y.area)[0];
    if (host === undefined) return null;
    host.holes.push(hole.ring);
  }
  return outers.length === 0 ? null : outers.map((o) => ({ group, outer: o.ring, holes: o.holes }));
}

function straight(a: P3, v: P3, b: P3, band: number): boolean {
  const edge = sub3(b, a);
  const length = len3(edge);
  return (
    length !== 0 &&
    len3(cross3(edge, sub3(v, a))) / length <= band &&
    dot3(sub3(v, a), sub3(b, v)) > 0
  );
}

export function mergeCoplanarCells(input: MergeInput): MergedRegion[] {
  const { cells, position, normalOf } = input;
  const byGroup = new Map<number, (readonly number[])[]>();
  for (const cell of cells) groupMembers(byGroup, cell.group).push(cell.ring);
  const regions: MergedRegion[] = [];
  for (const [group, rings] of byGroup) {
    const merged = mergeGroup(group, rings, position, normalOf(group));
    if (merged !== null) pushAll(regions, merged);
    else for (const ring of rings) regions.push({ group, outer: ring, holes: [] });
  }
  let scale = 1;
  const allRings = regions.flatMap((r) => [r.outer, ...r.holes]);
  for (const ring of allRings) {
    for (const id of ring) {
      const p = position(id);
      scale = Math.max(scale, Math.abs(p[0]), Math.abs(p[1]), Math.abs(p[2]));
    }
  }
  const band = Number.EPSILON * scale * 64;
  const corners = new Set<number>();
  for (const ring of allRings) {
    for (let i = 0; i < ring.length; i++) {
      const id = ring[i] as number;
      const a = position(ring[(i + ring.length - 1) % ring.length] as number);
      const b = position(ring[(i + 1) % ring.length] as number);
      if (!straight(a, position(id), b, band)) corners.add(id);
    }
  }
  const trim = (ring: readonly number[]): number[] => ring.filter((id) => corners.has(id));
  const trimmed = regions.map((r) => ({
    group: r.group,
    outer: trim(r.outer),
    holes: r.holes.map(trim),
  }));
  return trimmed.some((r) => r.outer.length < 3 || r.holes.some((h) => h.length < 3))
    ? regions
    : trimmed;
}
