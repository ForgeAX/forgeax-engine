import { maxOf, minOf } from '../arrays';
import { UnionFind } from '../mesh-topology';
import { faceLoops, type GridSide, gridOf } from './faces';
import type { Coedge, Curve, Face, Shape, Surface } from './types';
import { dot3, len3, type P3, scale3, sub3 } from './vec';

/** Opposite-side count solve: paired sides share the max forced count of their union class. */
export function solveSideCounts(
  forced: readonly number[],
  pairs: readonly (readonly [number, number])[],
): number[] {
  const groups = new UnionFind(forced.length);
  for (const [a, b] of pairs) groups.union(a, b);
  const classMax = new Array<number>(forced.length).fill(0);
  for (let i = 0; i < forced.length; i++) {
    const r = groups.find(i);
    classMax[r] = Math.max(classMax[r] as number, forced[i] as number);
  }
  return forced.map((_, i) => classMax[groups.find(i)] as number);
}

function isLineEdge(shape: Shape, e: number): boolean {
  const edge = shape.edges[e];
  return (
    edge !== undefined && edge.curve >= 0 && (shape.curves[edge.curve] as Curve).kind === 'line'
  );
}

/**
 * Edge pairs that must carry one sample count: opposite single-edge sides of each face. A gridded face
 * contributes its bottom/top and right/left sides; a planar four-line loop contributes its opposite edges.
 */
export function opposingEdgePairs(shape: Shape): [number, number][] {
  const pairs: [number, number][] = [];
  const edgeOf = (c: number): number => (shape.coedges[c] as Coedge).edge;
  const pairSides = (a: GridSide, b: GridSide): void => {
    if (a.degenerate || b.degenerate || a.coedges.length !== 1 || b.coedges.length !== 1) return;
    pairs.push([edgeOf(a.coedges[0] as number), edgeOf(b.coedges[0] as number)]);
  };
  for (let f = 0; f < shape.faces.length; f++) {
    const grid = gridOf(shape, f);
    if (grid.ok) {
      pairSides(grid.value.bottom, grid.value.top);
      pairSides(grid.value.right, grid.value.left);
      continue;
    }
    const surface = shape.surfaces[(shape.faces[f] as Face).surface] as Surface | undefined;
    if (surface?.kind !== 'plane') continue;
    const { outer, holes } = faceLoops(shape, f);
    if (holes.length > 0 || outer.length !== 4) continue;
    if (!outer.every((c) => isLineEdge(shape, edgeOf(c)))) continue;
    pairs.push([edgeOf(outer[0] as number), edgeOf(outer[2] as number)]);
    pairs.push([edgeOf(outer[1] as number), edgeOf(outer[3] as number)]);
  }
  return pairs;
}

/** A trimmed face whose boundary sample total must be even: triangle pairing needs it (T = B + 2I + 2h - 2). */
export interface RingConstraint {
  readonly id: string;
  readonly face: number;
  readonly edges: readonly number[];
}

export interface RingSatisfied {
  readonly id: string;
  readonly face: number;
  readonly total: number;
}

export type CountSolveReason = 'ring-count-parity' | 'constraint-unsatisfiable';

export interface CountSolveFailure {
  readonly reason: CountSolveReason;
  readonly constraint: string;
}

export interface RowCounts {
  readonly rowCounts: Map<number, number>;
  readonly satisfied: readonly RingSatisfied[];
}

export type CountSolveResult =
  | { readonly ok: true; readonly value: RowCounts }
  | { readonly ok: false; readonly error: CountSolveFailure };

export interface CountSolveOptions {
  readonly maxRaises?: number;
  readonly evenEdges?: Iterable<number>;
}

const edgeTotal = (edges: readonly number[], counts: readonly number[]): number =>
  edges.reduce((sum, e) => sum + (counts[e] as number), 0);

function cheapestRaise(
  edges: readonly number[],
  counts: readonly number[],
  forced: readonly number[],
): number {
  let best = -1;
  let bestCost = Infinity;
  for (const e of [...new Set(edges)].sort((a, b) => a - b)) {
    const c = Math.max(1, counts[e] as number);
    const cost = Math.max(1, forced[e] as number) / (c * (c + 1));
    if (cost < bestCost) {
      bestCost = cost;
      best = e;
    }
  }
  return best;
}

/**
 * The one owner of boundary counts. Opposite sides share one count (class maximum), then each odd ring total
 * raises its cheapest edge by one and the classes are re-solved.
 */
export function solveRowCounts(
  forced: readonly number[],
  pairs: readonly (readonly [number, number])[],
  rings: readonly RingConstraint[],
  options: CountSolveOptions = {},
): CountSolveResult {
  const cap = options.maxRaises ?? 2 * forced.length;
  const floor = forced.slice();
  for (const e of options.evenEdges ?? []) {
    if ((floor[e] as number) % 2 === 1) floor[e] = (floor[e] as number) + 1;
  }
  let counts = solveSideCounts(floor, pairs);
  for (let raises = 0; ; raises++) {
    const odd = rings.find((r) => edgeTotal(r.edges, counts) % 2 !== 0);
    if (odd === undefined) break;
    if (raises >= cap)
      return { ok: false, error: { reason: 'constraint-unsatisfiable', constraint: odd.id } };
    const edge = cheapestRaise(odd.edges, counts, forced);
    floor[edge] = (counts[edge] as number) + 1;
    counts = solveSideCounts(floor, pairs);
  }
  const rowCounts = new Map<number, number>();
  for (let e = 0; e < counts.length; e++) rowCounts.set(e, counts[e] as number);
  return {
    ok: true,
    value: {
      rowCounts,
      satisfied: rings.map((r) => ({ id: r.id, face: r.face, total: edgeTotal(r.edges, counts) })),
    },
  };
}

/** Fewest rows across a thin wall. */
export const THIN_MIN_ROWS = 2;

interface PlaneFace {
  readonly normal: P3;
  readonly origin: P3;
  readonly vertices: ReadonlySet<number>;
  readonly lo: P3;
  readonly hi: P3;
}

/** Edges that cross a thin planar wall (floored at THIN_MIN_ROWS, kept even). */
export function thinWallEdges(shape: Shape, size: number): Set<number> {
  const planes: PlaneFace[] = [];
  shape.faces.forEach((face: Face, f) => {
    const surface = shape.surfaces[face.surface] as Surface;
    if (surface.kind !== 'plane') return;
    const { outer, holes } = faceLoops(shape, f);
    if (outer.length === 0 || holes.length > 0) return;
    const vertices = new Set<number>();
    for (const c of outer) {
      const ei = (shape.coedges[c] as Coedge).edge;
      if (!isLineEdge(shape, ei)) return;
      const e = shape.edges[ei];
      if (e === undefined) return;
      vertices.add(e.v0);
      vertices.add(e.v1);
    }
    const pts = [...vertices].map((v) => shape.vertices[v]?.p as P3);
    const lo = [0, 1, 2].map((i) => minOf(pts.map((p) => p[i] as number))) as unknown as P3;
    const hi = [0, 1, 2].map((i) => maxOf(pts.map((p) => p[i] as number))) as unknown as P3;
    planes.push({
      normal: scale3(surface.frame.z, (face.reversed ? -1 : 1) / len3(surface.frame.z)),
      origin: surface.frame.o,
      vertices,
      lo,
      hi,
    });
  });
  const overlaps = (a: PlaneFace, b: PlaneFace): boolean =>
    [0, 1, 2].every(
      (i) =>
        Math.abs(a.normal[i] as number) > 0.5 ||
        Math.min(a.hi[i] as number, b.hi[i] as number) >
          Math.max(a.lo[i] as number, b.lo[i] as number),
    );
  const out = new Set<number>();
  for (let i = 0; i < planes.length; i++) {
    const a = planes[i] as PlaneFace;
    for (let j = i + 1; j < planes.length; j++) {
      const b = planes[j] as PlaneFace;
      if (dot3(a.normal, b.normal) > -1 + 1e-9) continue;
      const gap = dot3(sub3(a.origin, b.origin), a.normal);
      if (!(gap > 0) || gap >= THIN_MIN_ROWS * size || !overlaps(a, b)) continue;
      shape.edges.forEach((e, ei) => {
        if (!isLineEdge(shape, ei)) return;
        const across =
          (a.vertices.has(e.v0) && b.vertices.has(e.v1)) ||
          (a.vertices.has(e.v1) && b.vertices.has(e.v0));
        if (!across) return;
        const p0 = shape.vertices[e.v0]?.p as P3;
        const p1 = shape.vertices[e.v1]?.p as P3;
        if (Math.abs(dot3(sub3(p1, p0), a.normal)) > gap * (1 - 1e-6)) out.add(ei);
      });
    }
  }
  return out;
}
