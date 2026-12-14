import { ok, type Result } from '@forgeax/engine-types';
import {
  rustBrepBoundarySites,
  rustBrepSplitFaceAlongChord,
  rustBrepSplitFaceAtVertices,
} from '@forgeax/modeling-kernel';
import type { ModelingError } from '../../../errors';
import { unwrapBrepDomain } from '../../ops';
import { brepFail, type Shape } from '../../types';
import type { P3 } from '../../vec';

/** A point on a boundary edge, by the edge's own parameter. */
export interface EdgeSite {
  readonly edge: number;
  readonly t: number;
}

/** Two faces that replace the split one, in the shape they come back in. */
export interface FaceChordSplit {
  readonly shape: Shape;
  readonly faces: readonly [number, number];
}

function checkFace(shape: Shape, faceIndex: number): Result<never, ModelingError> | undefined {
  if (!Number.isInteger(faceIndex) || faceIndex < 0 || faceIndex >= shape.faces.length) {
    return brepFail('brep-index-range', 'a face index inside the shape', { faceIndex });
  }
  return undefined;
}

/**
 * Where the infinite section line `o + s d` (unit d) crosses the straight boundary of planar face
 * `faceIndex`. Exactly two crossings at interior edge points are required; a crossing at an edge
 * end (a vertex) or any curved boundary edge is refused, as is a section collinear with an edge.
 */
export function boundarySites(
  shape: Shape,
  faceIndex: number,
  section: { readonly o: P3; readonly d: P3 },
): Result<readonly [EdgeSite, EdgeSite], ModelingError> {
  const bad = checkFace(shape, faceIndex);
  if (bad !== undefined) return bad;
  return unwrapBrepDomain(rustBrepBoundarySites(shape, faceIndex, section));
}

/**
 * Split planar face `faceIndex` along the chord between two boundary sites. The shape is rebuilt
 * without the old face and its loop; the two pieces are appended, and every shell that held the
 * old face now holds both. Any invalid chord (leaving the face, touching a corner, degenerate
 * piece) is refused by the polygon split and nothing is returned.
 */
export function splitFaceAlongChord(
  shape: Shape,
  faceIndex: number,
  a: EdgeSite,
  c: EdgeSite,
): Result<FaceChordSplit, ModelingError> {
  const bad = checkFace(shape, faceIndex);
  if (bad !== undefined) return bad;
  if (!Number.isInteger(a.edge) || a.edge < 0 || a.edge >= shape.edges.length) {
    return brepFail('brep-index-range', 'an edge index inside the shape', { edge: a.edge });
  }
  if (!Number.isInteger(c.edge) || c.edge < 0 || c.edge >= shape.edges.length) {
    return brepFail('brep-index-range', 'an edge index inside the shape', { edge: c.edge });
  }
  const res = unwrapBrepDomain(rustBrepSplitFaceAlongChord(shape, faceIndex, a, c));
  if (!res.ok) return res;
  return ok({ shape: res.value.shape as Shape, faces: res.value.faces });
}

/**
 * Split planar face `faceIndex` along a chord between two vertices already on its outer loop.
 * The vertices may come from earlier edge splits (a shared vertical edge split once serves both
 * faces it bounds); the chord line is the straight segment between them.
 */
export function splitFaceAtVertices(
  split: Shape,
  faceIndex: number,
  va: number,
  vb: number,
): Result<FaceChordSplit, ModelingError> {
  const bad = checkFace(split, faceIndex);
  if (bad !== undefined) return bad;
  if (!Number.isInteger(va) || va < 0 || !Number.isInteger(vb) || vb < 0) {
    return brepFail('brep-ssi-unsupported', 'chord-vertex-not-on-loop', {
      reason: 'face-chord',
      faceIndex,
    });
  }
  const res = unwrapBrepDomain(rustBrepSplitFaceAtVertices(split, faceIndex, va, vb));
  if (!res.ok) return res;
  return ok({ shape: res.value.shape as Shape, faces: res.value.faces });
}
