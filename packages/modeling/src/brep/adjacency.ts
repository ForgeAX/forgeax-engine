import type { Coedge, Face, Loop, Shape } from './types';

/** One use of an edge by a face loop. `sense` is the traversal sense of the edge as seen from outside the solid. */
export interface EdgeUse {
  readonly coedge: number;
  readonly face: number;
  readonly loop: number;
  readonly sense: boolean;
}

/** Per edge, the uses by faces in coedge order; coedges outside every face loop are ignored. */
export function edgeUses(shape: Shape): EdgeUse[][] {
  const uses = shape.edges.map(() => [] as EdgeUse[]);
  shape.faces.forEach((f: Face, face) => {
    for (const l of f.loops) {
      for (const c of (shape.loops[l] as Loop).coedges) {
        const co = shape.coedges[c] as Coedge;
        (uses[co.edge] as EdgeUse[]).push({
          coedge: c,
          face,
          loop: l,
          sense: co.reversed !== f.reversed,
        });
      }
    }
  });
  return uses;
}

/** The shell index of every face. */
export function shellOfFaces(shape: Shape): number[] {
  const out = new Array<number>(shape.faces.length).fill(-1);
  shape.shells.forEach((s, i) => {
    for (const f of s.faces) out[f] = i;
  });
  return out;
}

/** Return the owned list for one incidence group, preserving its first-use order. */
export function groupMembers<K, V>(groups: Map<K, V[]>, key: K): V[] {
  let members = groups.get(key);
  if (members === undefined) {
    members = [];
    groups.set(key, members);
  }
  return members;
}

/** Incident edges in traversal order. A periodic edge contributes once at its single endpoint. */
export function groupEdgeAtVertices(
  at: Map<number, number[]>,
  id: number,
  v0: number,
  v1: number,
): void {
  groupMembers(at, v0).push(id);
  if (v0 !== v1) groupMembers(at, v1).push(id);
}

/** The two faces and coedges using edge `e`, in coedge order, or `undefined` when the edge is not manifold. */
export function edgeFaces(
  shape: Shape,
  e: number,
): { faces: [number, number]; coedges: [number, number] } | undefined {
  let firstFace = -1,
    firstCoedge = -1,
    secondFace = -1,
    secondCoedge = -1;
  for (let face = 0; face < shape.faces.length; face++) {
    for (const loop of (shape.faces[face] as Face).loops) {
      for (const coedge of (shape.loops[loop] as Loop).coedges) {
        if ((shape.coedges[coedge] as Coedge).edge !== e) continue;
        if (firstFace < 0) {
          firstFace = face;
          firstCoedge = coedge;
        } else if (secondFace < 0) {
          secondFace = face;
          secondCoedge = coedge;
        } else return undefined;
      }
    }
  }
  return secondFace < 0
    ? undefined
    : {
        faces: [firstFace, secondFace],
        coedges: [firstCoedge, secondCoedge],
      };
}
