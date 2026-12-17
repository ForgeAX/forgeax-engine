import { ok, type Result } from '@forgeax/engine-types';
import { pushAll } from '../../../arrays';
import type { ModelingError } from '../../../errors';
import type { EditResult, Provenance } from '../../edit';
import {
  brepFail,
  type Coedge,
  type Curve,
  deepFreeze,
  type Edge,
  type Face,
  type Shape,
  type Surface,
  type Vertex,
} from '../../types';

export type { EditResult, Provenance };

export interface DraftFace {
  surface: number;
  loops: number[];
  reversed: boolean;
  label: string;
  role: string;
}

/** A mutable copy of a Shape used by test/example damage builders; `compact` renumbers and freezes it. */
export interface Draft {
  readonly tol: number;
  readonly maxTol: number;
  vertices: Vertex[];
  curves: Curve[];
  surfaces: Surface[];
  edges: Edge[];
  coedges: Coedge[];
  loops: { coedges: number[]; outer: boolean }[];
  faces: DraftFace[];
  shells: number[][];
  vertexFrom: number[][];
  edgeFrom: number[][];
  faceFrom: number[][];
}

export function draftOf(shape: Shape): Draft {
  return {
    tol: shape.tol,
    maxTol: shape.maxTol,
    vertices: shape.vertices.slice(),
    curves: shape.curves.slice(),
    surfaces: shape.surfaces.slice(),
    edges: shape.edges.slice(),
    coedges: shape.coedges.slice(),
    loops: shape.loops.map((l) => ({ coedges: l.coedges.slice(), outer: l.outer })),
    faces: shape.faces.map((f) => ({ ...f, loops: f.loops.slice() })),
    shells: shape.shells.map((s) => s.faces.slice()),
    vertexFrom: shape.vertices.map((_, i) => [i]),
    edgeFrom: shape.edges.map((_, i) => [i]),
    faceFrom: shape.faces.map((_, i) => [i]),
  };
}

export interface DraftUse {
  readonly coedge: number;
  readonly face: number;
  readonly loop: number;
}

function liveFaces(d: Draft): number[] {
  const out: number[] = [];
  for (const s of d.shells) pushAll(out, s);
  return out.sort((a, b) => a - b);
}

/** Per edge, the uses by faces that are still in a shell. */
export function draftUses(d: Draft): Map<number, DraftUse[]> {
  const out = new Map<number, DraftUse[]>();
  for (const face of liveFaces(d)) {
    for (const loop of (d.faces[face] as DraftFace).loops) {
      for (const coedge of (d.loops[loop] as { coedges: number[] }).coedges) {
        const e = (d.coedges[coedge] as Coedge).edge;
        const list = out.get(e);
        if (list === undefined) out.set(e, [{ coedge, face, loop }]);
        else list.push({ coedge, face, loop });
      }
    }
  }
  return out;
}

interface ReachableSets {
  readonly faces: number[];
  readonly vs: number[];
  readonly cs: number[];
  readonly ss: number[];
  readonly es: number[];
  readonly cos: number[];
  readonly ls: number[];
}

function collectReachable(d: Draft): ReachableSets {
  const faces = liveFaces(d);
  const loopSet = new Set<number>();
  const coedgeSet = new Set<number>();
  const edgeSet = new Set<number>();
  const vertexSet = new Set<number>();
  const curveSet = new Set<number>();
  const surfaceSet = new Set<number>();
  for (const f of faces) {
    const face = d.faces[f] as DraftFace;
    surfaceSet.add(face.surface);
    for (const l of face.loops) {
      loopSet.add(l);
      for (const c of (d.loops[l] as { coedges: number[] }).coedges) {
        coedgeSet.add(c);
        const e = (d.coedges[c] as Coedge).edge;
        edgeSet.add(e);
        const edge = d.edges[e] as Edge;
        vertexSet.add(edge.v0);
        vertexSet.add(edge.v1);
        if (edge.curve >= 0) curveSet.add(edge.curve);
      }
    }
  }
  const order = (s: ReadonlySet<number>): number[] => [...s].sort((a, b) => a - b);
  return {
    faces,
    vs: order(vertexSet),
    cs: order(curveSet),
    ss: order(surfaceSet),
    es: order(edgeSet),
    cos: order(coedgeSet),
    ls: order(loopSet),
  };
}

/** Drop every entity no shell reaches, renumber the rest in ascending order, freeze. */
export function compact(d: Draft): Result<EditResult, ModelingError> {
  const { faces, vs, cs, ss, es, cos, ls } = collectReachable(d);
  const index = (ids: readonly number[]): Map<number, number> =>
    new Map(ids.map((id, i) => [id, i]));
  const vi = index(vs);
  const ci = index(cs);
  const si = index(ss);
  const ei = index(es);
  const coi = index(cos);
  const li = index(ls);
  const fi = index(faces);
  const at = (m: ReadonlyMap<number, number>, k: number): number => m.get(k) as number;
  const shells = d.shells
    .map((s) => ({ faces: s.map((f) => at(fi, f)).sort((a, b) => a - b) }))
    .filter((s) => s.faces.length > 0);
  if (shells.length === 0) {
    return brepFail('brep-bad-argument', 'an edit that leaves at least one face', {
      op: 'compact',
    });
  }
  const shape: Shape = deepFreeze({
    tol: d.tol,
    maxTol: d.maxTol,
    vertices: vs.map((v) => d.vertices[v] as Vertex),
    curves: cs.map((c) => d.curves[c] as Curve),
    surfaces: ss.map((s) => d.surfaces[s] as Surface),
    edges: es.map((e): Edge => {
      const edge = d.edges[e] as Edge;
      return {
        ...edge,
        curve: edge.curve < 0 ? -1 : at(ci, edge.curve),
        v0: at(vi, edge.v0),
        v1: at(vi, edge.v1),
      };
    }),
    coedges: cos.map((c): Coedge => {
      const co = d.coedges[c] as Coedge;
      return { ...co, edge: at(ei, co.edge) };
    }),
    loops: ls.map((l) => {
      const loop = d.loops[l] as { coedges: number[]; outer: boolean };
      return { coedges: loop.coedges.map((c) => at(coi, c)), outer: loop.outer };
    }),
    faces: faces.map((f): Face => {
      const face = d.faces[f] as DraftFace;
      return { ...face, surface: at(si, face.surface), loops: face.loops.map((l) => at(li, l)) };
    }),
    shells,
  });
  return ok({
    shape,
    provenance: {
      faces: faces.map((f) => (d.faceFrom[f] as number[]).slice()),
      edges: es.map((e) => (d.edgeFrom[e] as number[]).slice()),
      vertices: vs.map((v) => (d.vertexFrom[v] as number[]).slice()),
    },
  });
}
