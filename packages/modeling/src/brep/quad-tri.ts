import { err, ok, type Result } from '@forgeax/engine-types';
import { maxOf, minOf, pushAll } from '../arrays';
import { faceLoops } from './faces';
import { analyzeRect } from './quad-rect';
import type { Coedge, Curve, Edge, Face, Shape, Surface } from './types';
import { add3, cross3, dist3, dot3, len3, type P3, scale3, sub3, unit3 } from './vec';

/**
 * Structured multi-patch planar quad layouts: triangles (3-patch centre split), convex hexagons
 * (1-patch run split or 3-patch centre split), and rounded rectangles (core + 4 strips + 4 corner splits).
 */

type Step<T> = Result<T, string>;

export interface TriHost {
  readonly shape: Shape;
  readonly edgeSamples: (edge: number) => Step<number[]>;
  readonly position: (id: number) => P3;
  readonly vertex: (p: P3) => number;
}

export interface RoundHost extends TriHost {
  readonly size: number;
}

function coedgeEndpoints(shape: Shape, c: number): [P3, P3] {
  const co = shape.coedges[c] as Coedge;
  const e = shape.edges[co.edge] as Edge;
  return [
    (shape.vertices[co.reversed ? e.v1 : e.v0] as { p: P3 }).p,
    (shape.vertices[co.reversed ? e.v0 : e.v1] as { p: P3 }).p,
  ];
}

function isLineCoedge(shape: Shape, c: number): boolean {
  const e = shape.edges[(shape.coedges[c] as Coedge).edge];
  return e !== undefined && e.curve >= 0 && (shape.curves[e.curve] as Curve).kind === 'line';
}

function sampleLoopEdges(host: TriHost, outer: readonly number[]): Step<number[][]> {
  const seq: number[][] = [];
  for (const c of outer) {
    const co = host.shape.coedges[c] as Coedge;
    const sampled = host.edgeSamples(co.edge);
    if (!sampled.ok) return sampled;
    seq.push(co.reversed ? sampled.value.slice().reverse() : sampled.value.slice());
  }
  return ok(seq);
}

/** Sample ids of the straight run from sample `a` to sample `b` in `m` steps, new vertices between. */
export function sampleLine(
  host: Pick<TriHost, 'position' | 'vertex'>,
  a: number,
  b: number,
  m: number,
): number[] {
  const pa = host.position(a);
  const pb = host.position(b);
  const out = [a];
  for (let k = 1; k < m; k++) out.push(host.vertex(add3(pa, scale3(sub3(pb, pa), k / m))));
  out.push(b);
  return out;
}

/** Emit a rectangular lattice in column order, keeping only the last column of vertex ids. */
export function quadLattice(
  nu: number,
  nv: number,
  vertex: (i: number, j: number) => number,
): number[][] {
  const quads: number[][] = [];
  const column: number[] = [];
  for (let j = 0; j <= nv; j++) column.push(vertex(0, j));
  for (let i = 1; i <= nu; i++) {
    let left = column[0] as number;
    let right = vertex(i, 0);
    column[0] = right;
    for (let j = 1; j <= nv; j++) {
      const nextLeft = column[j] as number;
      const nextRight = vertex(i, j);
      quads.push([left, right, nextRight, nextLeft]);
      column[j] = nextRight;
      left = nextLeft;
      right = nextRight;
    }
  }
  return quads;
}

/** Transfinite four-sided quad patch sharing its corner samples. */
export function patchQuads(
  host: Pick<TriHost, 'position' | 'vertex'>,
  bottom: readonly number[],
  right: readonly number[],
  top: readonly number[],
  left: readonly number[],
): Step<number[][]> {
  const nu = bottom.length - 1;
  const nv = right.length - 1;
  if (top.length - 1 !== nu || left.length - 1 !== nv) return err('tri-patch-mismatch');
  const at = (ids: readonly number[], i: number): P3 => host.position(ids[i] as number);
  const corner = [at(bottom, 0), at(bottom, nu), at(right, nv), at(left, nv)] as [P3, P3, P3, P3];
  return ok(
    quadLattice(nu, nv, (i, j) => {
      if (j === 0) return bottom[i] as number;
      if (j === nv) return top[i] as number;
      if (i === 0) return left[j] as number;
      if (i === nu) return right[j] as number;
      const u = i / nu;
      const v = j / nv;
      const blend = add3(
        add3(scale3(at(bottom, i), 1 - v), scale3(at(top, i), v)),
        add3(scale3(at(left, j), 1 - u), scale3(at(right, j), u)),
      );
      const bil = add3(
        add3(scale3(corner[0], (1 - u) * (1 - v)), scale3(corner[1], u * (1 - v))),
        add3(scale3(corner[2], u * v), scale3(corner[3], (1 - u) * v)),
      );
      return host.vertex(sub3(blend, bil));
    }),
  );
}

// ---- triangles ----------------------------------------------------------------------

function planarLinePolygon(shape: Shape, f: number, sides: number): number[] | undefined {
  if ((shape.surfaces[(shape.faces[f] as Face).surface] as Surface).kind !== 'plane')
    return undefined;
  const { outer, holes } = faceLoops(shape, f);
  if (outer.length !== sides || holes.length > 0) return undefined;
  if (!outer.every((c) => isLineCoedge(shape, c))) return undefined;
  return outer.map((c) => (shape.coedges[c] as Coedge).edge);
}

/** Edge floors that give every straight planar triangle counts the centre split can use; empty when all fit. */
export function triRaises(shape: Shape, counts: ReadonlyMap<number, number>): Map<number, number> {
  const raises = new Map<number, number>();
  for (let f = 0; f < shape.faces.length; f++) {
    const edges = planarLinePolygon(shape, f, 3);
    if (edges === undefined) continue;
    const n = edges.map((e) => raises.get(e) ?? counts.get(e) ?? 0);
    if (n.some((x) => x <= 0)) continue;
    for (let guard = 0; guard < 64; guard++) {
      const [lo, mid, hi] = n.map((x, i) => [x, i] as const).sort((a, b) => a[0] - b[0]) as [
        readonly [number, number],
        readonly [number, number],
        readonly [number, number],
      ];
      if (hi[0] <= lo[0] + mid[0] - 2) break;
      n[lo[1]] = lo[0] + 2;
      raises.set(edges[lo[1]] as number, n[lo[1]] as number);
    }
  }
  return raises;
}

/** Quads of one triangle face wound with its outline, or an error when its counts do not fit the split. */
export function triQuads(host: TriHost, f: number): Step<number[][]> {
  if (planarLinePolygon(host.shape, f, 3) === undefined) return err('tri-shape');
  const seq = sampleLoopEdges(host, faceLoops(host.shape, f).outer);
  return seq.ok ? splitTriangle(host, seq.value) : seq;
}

/** Quads of a triangle whose three sides are sample id runs `seq[k]` joined end to start. */
export function splitTriangle(
  host: Pick<TriHost, 'position' | 'vertex'>,
  seq: readonly (readonly number[])[],
): Step<number[][]> {
  const n = seq.map((s) => s.length - 1);
  if (((n[0] as number) + (n[1] as number) + (n[2] as number)) % 2 !== 0) return err('tri-odd');
  const y = [0, 1, 2].map(
    (k) => ((n[(k + 1) % 3] as number) + (n[(k + 2) % 3] as number) - (n[k] as number)) / 2,
  );
  if (y.some((v) => v < 1)) return err('tri-inequality');
  const mid = [0, 1, 2].map((k) => (seq[k] as number[])[y[(k + 2) % 3] as number] as number);
  const centre = host.vertex(
    scale3(
      add3(
        add3(host.position(mid[0] as number), host.position(mid[1] as number)),
        host.position(mid[2] as number),
      ),
      1 / 3,
    ),
  );
  const spokes = [0, 1, 2].map((k) => sampleLine(host, mid[k] as number, centre, y[k] as number));
  const quads: number[][] = [];
  for (let k = 0; k < 3; k++) {
    const prev = (k + 2) % 3;
    const patch = patchQuads(
      host,
      (seq[k] as number[]).slice(0, (y[prev] as number) + 1),
      spokes[k] as number[],
      spokes[prev] as number[],
      (seq[prev] as number[]).slice(y[(prev + 2) % 3] as number).reverse(),
    );
    if (!patch.ok) return patch;
    pushAll(quads, patch.value);
  }
  return ok(quads);
}

// ---- convex planar hexagons ---------------------------------------------------------

/** Outline edges of a convex straight-sided hexagon in loop order, or undefined. */
export function hexEdges(shape: Shape, f: number): number[] | undefined {
  const edges = planarLinePolygon(shape, f, 6);
  if (edges === undefined) return undefined;
  const normal = unit3(
    (shape.surfaces[(shape.faces[f] as Face).surface] as Extract<Surface, { kind: 'plane' }>).frame
      .z,
  );
  const { outer } = faceLoops(shape, f);
  const dirs = outer.map((c) => {
    const [a, b] = coedgeEndpoints(shape, c);
    return sub3(b, a);
  });
  for (let k = 0; k < 6; k++) {
    if (dot3(cross3(dirs[k] as P3, dirs[(k + 1) % 6] as P3), normal) <= 0) return undefined;
  }
  return analyzeRect(shape, f) === undefined ? edges : undefined;
}

/** Quads of one hexagon face wound with its outline, or an error when no form reaches `floor`. */
export function hexQuads(
  host: TriHost,
  f: number,
  quality: (ids: readonly number[]) => number,
  floor: number,
): Step<number[][]> {
  if (hexEdges(host.shape, f) === undefined) return err('hex-shape');
  const seq = sampleLoopEdges(host, faceLoops(host.shape, f).outer);
  if (!seq.ok) return seq;
  let best: number[][] | undefined;
  let bestQuality = floor;
  for (const quads of [...hexRunPatches(host, seq.value), ...hexCentreSplits(host, seq.value)]) {
    const worst = minOf(quads.map((q) => quality(q)));
    if (worst >= bestQuality) {
      best = quads;
      bestQuality = worst;
    }
  }
  return best === undefined ? err('hex-no-layout') : ok(best);
}

function hexRunPatches(host: TriHost, seq: readonly number[][]): number[][][] {
  const out: number[][][] = [];
  const run = (from: number, to: number): number[] => {
    const ids: number[] = [];
    for (let k = from; k !== to; k = (k + 1) % 6) {
      const part = seq[k] as number[];
      pushAll(ids, ids.length === 0 ? part : part.slice(1));
    }
    return ids;
  };
  for (let a = 0; a < 6; a++) {
    for (let b = a + 1; b < 6; b++) {
      for (let c = b + 1; c < 6; c++) {
        for (let d = c + 1; d < 6; d++) {
          const sides = [run(a, b), run(b, c), run(c, d), run(d, a)];
          if (sides[0]?.length !== sides[2]?.length || sides[1]?.length !== sides[3]?.length)
            continue;
          const patch = patchQuads(
            host,
            sides[0] as number[],
            sides[1] as number[],
            (sides[2] as number[]).slice().reverse(),
            (sides[3] as number[]).slice().reverse(),
          );
          if (patch.ok) out.push(patch.value);
        }
      }
    }
  }
  return out;
}

function hexCentreSplits(host: TriHost, seq: readonly number[][]): number[][][] {
  const n = seq.map((s) => s.length - 1);
  for (let k = 0; k < 3; k++) if (n[k] !== n[k + 3]) return [];
  const out: number[][][] = [];
  for (const shift of [0, 1]) {
    const run = (k: number) => seq[(k + shift) % 6] as number[];
    const start = (k: number) => run(k)[0] as number;
    const centre = host.vertex(
      scale3(
        add3(add3(host.position(start(0)), host.position(start(2))), host.position(start(4))),
        1 / 3,
      ),
    );
    const spokes = [0, 1, 2].map((k) =>
      sampleLine(host, start(2 * k), centre, run(2 * k + 1).length - 1),
    );
    const quads: number[][] = [];
    let fits = true;
    for (let k = 0; k < 3 && fits; k++) {
      const patch = patchQuads(
        host,
        run(2 * k),
        run(2 * k + 1),
        (spokes[(k + 1) % 3] as number[]).slice().reverse(),
        spokes[k] as number[],
      );
      if (patch.ok) pushAll(quads, patch.value);
      else fits = false;
    }
    if (fits) out.push(quads);
  }
  return out;
}

// ---- rounded rectangles -------------------------------------------------------------

const AXIS_TOL = 1e-9;
const STRAIGHT_TOL = 1e-6;
const MAX_WIDTH = 160;

export interface RoundRect {
  readonly sides: readonly (readonly number[])[];
  readonly corners: readonly (readonly number[])[];
}

interface Frame4 {
  readonly u: readonly P3[];
  readonly q: readonly P3[];
  readonly a: readonly number[];
  readonly b: readonly number[];
}

function dirOf(shape: Shape, c: number): P3 {
  const [a, b] = coedgeEndpoints(shape, c);
  return sub3(b, a);
}

/** The four sides and corners of a holeless planar face that is a rounded rectangle, or undefined. */
export function roundRectOf(shape: Shape, f: number): RoundRect | undefined {
  const surface = shape.surfaces[(shape.faces[f] as Face).surface] as Surface;
  if (surface.kind !== 'plane') return undefined;
  const { outer, holes } = faceLoops(shape, f);
  const n = outer.length;
  if (holes.length > 0 || n < 8) return undefined;
  const normal = unit3(surface.frame.z);
  const dirs = outer.map((c) => dirOf(shape, c));
  let longest = -1;
  let best = 0;
  outer.forEach((c, i) => {
    const l = len3(dirs[i] as P3);
    if (isLineCoedge(shape, c) && l > best) {
      best = l;
      longest = i;
    }
  });
  if (longest < 0) return undefined;
  const d0 = unit3(dirs[longest] as P3);
  const perp = cross3(normal, d0);
  const arcs = outer.some((c) => !isLineCoedge(shape, c));
  const cls = outer.map((c, i) => {
    const d = dirs[i] as P3;
    const l = len3(d);
    if (!isLineCoedge(shape, c) || l === 0) return -1;
    if (arcs) return 0;
    const x = dot3(d, d0) / l;
    const y = dot3(d, perp) / l;
    if (Math.abs(y) <= AXIS_TOL) return x > 0 ? 0 : 2;
    if (Math.abs(x) <= AXIS_TOL) return y > 0 ? 1 : 3;
    return -1;
  });
  const first = cls.findIndex((c, i) => c >= 0 && cls[(i + n - 1) % n] !== c);
  if (first < 0) return undefined;
  const sides: number[][] = [];
  const corners: number[][] = [];
  const classes: number[] = [];
  for (let i = 0; i < n; ) {
    const c = cls[(first + i) % n] as number;
    const run: number[] = [];
    if (c >= 0) {
      while (i < n && cls[(first + i) % n] === c) run.push(outer[(first + i++) % n] as number);
      if (sides.length > corners.length) return undefined;
      sides.push(run);
      classes.push(c);
    } else {
      while (i < n && cls[(first + i) % n] === -1) run.push(outer[(first + i++) % n] as number);
      if (corners.length >= sides.length) return undefined;
      corners.push(run);
    }
  }
  if (sides.length !== 4 || corners.length !== 4) return undefined;
  if (!arcs && classes.some((c, k) => c !== ((classes[0] as number) + k) % 4)) return undefined;
  if (arcs && !straightSides(shape, sides, outer)) return undefined;
  const result: RoundRect = { sides, corners };
  return cornerFrames(shape, result, normal) === undefined ? undefined : result;
}

function straightSides(
  shape: Shape,
  sides: readonly (readonly number[])[],
  outer: readonly number[],
): boolean {
  for (const run of sides) {
    const d0 = unit3(dirOf(shape, run[0] as number));
    for (const c of run) {
      const d = dirOf(shape, c);
      if (len3(cross3(unit3(d), d0)) > STRAIGHT_TOL || dot3(d, d0) <= 0) return false;
    }
  }
  return outer.every((c) => {
    const e = shape.edges[(shape.coedges[c] as Coedge).edge] as Edge;
    return isLineCoedge(shape, c) || (shape.curves[e.curve] as Curve).kind === 'circle';
  });
}

function cornerFrames(shape: Shape, rr: RoundRect, normal: P3): Frame4 | undefined {
  const start = rr.sides.map((s) => coedgeEndpoints(shape, s[0] as number)[0]);
  const end = rr.sides.map((s) => coedgeEndpoints(shape, s[s.length - 1] as number)[1]);
  const u = rr.sides.map((_, k) => unit3(sub3(end[k] as P3, start[k] as P3)));
  const q: P3[] = [];
  const a = [0, 0, 0, 0];
  const b = [0, 0, 0, 0];
  const arcs = rr.corners.some((run) => run.some((c) => !isLineCoedge(shape, c)));
  for (let k = 0; k < 4; k++) {
    const next = (k + 1) % 4;
    const uk = u[k] as P3;
    const un = u[next] as P3;
    if (dot3(cross3(uk, un), normal) <= 0) return undefined;
    if (arcs) {
      const nk = cross3(normal, uk);
      const nn = cross3(normal, un);
      const dn = sub3(nk, nn);
      const radius = dot3(sub3(start[next] as P3, end[k] as P3), dn) / dot3(dn, dn);
      const centre = add3(end[k] as P3, scale3(nk, radius));
      if (
        radius <= 0 ||
        dist3(centre, add3(start[next] as P3, scale3(nn, radius))) > STRAIGHT_TOL
      ) {
        return undefined;
      }
      q.push(centre);
      a[next] = radius;
      b[k] = radius;
    } else {
      const gap = sub3(start[next] as P3, end[k] as P3);
      const along = dot3(gap, uk);
      const inward = dot3(gap, un);
      if (along <= 0 || inward <= 0) return undefined;
      q.push(add3(end[k] as P3, scale3(un, inward)));
      a[next] = along;
      b[k] = inward;
    }
  }
  return { u, q, a, b };
}

/** Opposite straight sides that are single edges must share their sample count. */
export function roundRectPairs(shape: Shape): [number, number][] {
  const pairs: [number, number][] = [];
  for (let f = 0; f < shape.faces.length; f++) {
    const rr = roundRectOf(shape, f);
    if (rr === undefined) continue;
    for (const k of [0, 1] as const) {
      const s0 = rr.sides[k] as number[];
      const s1 = rr.sides[k + 2] as number[];
      if (s0.length !== 1 || s1.length !== 1) continue;
      const e0 = (shape.coedges[s0[0] as number] as Coedge).edge;
      const e1 = (shape.coedges[s1[0] as number] as Coedge).edge;
      if (e0 !== e1) pairs.push([e0, e1]);
    }
  }
  return pairs;
}

/** Corner arc edges of arc-cornered faces: a one-sample arc cannot close a centre-split triangle. */
export function roundRectArcEdges(shape: Shape): number[] {
  const out: number[] = [];
  for (let f = 0; f < shape.faces.length; f++) {
    const rr = roundRectOf(shape, f);
    if (rr === undefined) continue;
    for (const run of rr.corners)
      for (const c of run) if (!isLineCoedge(shape, c)) out.push((shape.coedges[c] as Coedge).edge);
  }
  return out;
}

const feasibleWidth = (arc: number, w0: number, w1: number): boolean =>
  (arc + w0 + w1) % 2 === 0 && w0 + w1 >= arc + 2 && Math.abs(w0 - w1) <= arc - 2;

function stripWidths(arcs: readonly number[], ideal: readonly number[]): number[] | undefined {
  const top = Math.min(MAX_WIDTH, maxOf(arcs) + 6);
  let bestCost = Infinity;
  let best: number[] | undefined;
  for (let w0 = 1; w0 <= top; w0++) {
    let cost: number[] = new Array(top + 1).fill(Infinity);
    const d0 = w0 - (ideal[0] as number);
    cost[w0] = d0 * d0;
    const from: number[][] = [[]];
    for (let k = 1; k < 4; k++) {
      const next: number[] = new Array(top + 1).fill(Infinity);
      const back: number[] = new Array(top + 1).fill(0);
      for (let w = 1; w <= top; w++) {
        const dk = w - (ideal[k] as number);
        const sq = dk * dk;
        for (let p = 1; p <= top; p++) {
          if ((cost[p] as number) === Infinity || !feasibleWidth(arcs[k - 1] as number, p, w))
            continue;
          const c = (cost[p] as number) + sq;
          if (c < (next[w] as number)) {
            next[w] = c;
            back[w] = p;
          }
        }
      }
      cost = next;
      from.push(back);
    }
    for (let w = 1; w <= top; w++) {
      if ((cost[w] as number) === Infinity || !feasibleWidth(arcs[3] as number, w, w0)) continue;
      if ((cost[w] as number) < bestCost) {
        bestCost = cost[w] as number;
        const path = [w];
        for (let k = 3; k > 0; k--)
          path.unshift((from[k] as number[])[path[0] as number] as number);
        best = path;
      }
    }
  }
  return best;
}

/** Quads of one rounded-rectangle face wound with its outline, or an error when its counts do not fit. */
export function roundRectQuads(host: RoundHost, f: number): Step<number[][]> {
  const { shape } = host;
  const rr = roundRectOf(shape, f);
  if (rr === undefined) return err('rrect-shape');
  const frame = cornerFrames(
    shape,
    rr,
    unit3(
      (shape.surfaces[(shape.faces[f] as Face).surface] as Extract<Surface, { kind: 'plane' }>)
        .frame.z,
    ),
  );
  if (frame === undefined) return err('rrect-shape');
  const runOf = (cs: readonly number[]): Step<number[]> => {
    const seq = sampleLoopEdges(host, cs);
    if (!seq.ok) return seq;
    const ids: number[] = [];
    for (const part of seq.value) pushAll(ids, ids.length === 0 ? part : part.slice(1));
    return ok(ids);
  };
  const sides: number[][] = [];
  const arcs: number[][] = [];
  for (let k = 0; k < 4; k++) {
    const s = runOf(rr.sides[k] as number[]);
    if (!s.ok) return s;
    const c = runOf(rr.corners[k] as number[]);
    if (!c.ok) return c;
    sides.push(s.value);
    arcs.push(c.value);
  }
  const n = sides.map((s) => s.length - 1);
  if (n[0] !== n[2] || n[1] !== n[3]) return err('rrect-opposite-counts');
  const ideal = [0, 1, 2, 3].map((k) =>
    Math.max(1, Math.round(((frame.b[k] as number) + (frame.a[k] as number)) / 2 / host.size)),
  );
  const w = stripWidths(
    arcs.map((a) => a.length - 1),
    ideal,
  );
  if (w === undefined) return err('rrect-strip-widths');
  const q = frame.q.map((p) => host.vertex(p));
  const aLine = [0, 1, 2, 3].map((k) =>
    sampleLine(host, (sides[k] as number[])[0] as number, q[(k + 3) % 4] as number, w[k] as number),
  );
  const eLine = [0, 1, 2, 3].map((k) => {
    const side = sides[k] as number[];
    return sampleLine(host, side[side.length - 1] as number, q[k] as number, w[k] as number);
  });
  const inner = [0, 1, 2, 3].map((k) =>
    sampleLine(host, q[(k + 3) % 4] as number, q[k] as number, n[k] as number),
  );
  const quads: number[][] = [];
  const push = (patch: Step<number[][]>) => {
    if (!patch.ok) return patch;
    pushAll(quads, patch.value);
    return undefined;
  };
  for (let k = 0; k < 4; k++) {
    const strip = push(
      patchQuads(
        host,
        sides[k] as number[],
        eLine[k] as number[],
        inner[k] as number[],
        aLine[k] as number[],
      ),
    );
    if (strip !== undefined) return strip;
    const corner = push(
      splitTriangle(host, [
        arcs[k] as number[],
        aLine[(k + 1) % 4] as number[],
        (eLine[k] as number[]).slice().reverse(),
      ]),
    );
    if (corner !== undefined) return corner;
  }
  const core = push(
    patchQuads(
      host,
      inner[0] as number[],
      inner[1] as number[],
      (inner[2] as number[]).slice().reverse(),
      (inner[3] as number[]).slice().reverse(),
    ),
  );
  return core ?? ok(quads);
}
