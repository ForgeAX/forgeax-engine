import { maxOf, minOf } from '../../../arrays';
import type { Coedge, Curve, Face, Shape, Surface } from '../../types';
import { dot3, len3, type P3, scale3, sub3 } from '../../vec';
import { faceLoops } from './faces';

function isLineEdge(shape: Shape, e: number): boolean {
  const edge = shape.edges[e];
  return (
    edge !== undefined && edge.curve >= 0 && (shape.curves[edge.curve] as Curve).kind === 'line'
  );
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
