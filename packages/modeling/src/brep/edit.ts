import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustBrepEditResult,
  rustBrepDeleteFaces,
  rustBrepHoleLoops,
  rustBrepMergeEdges,
  rustBrepMergeFaces,
  rustBrepRemoveHole,
  rustBrepReplaceFace,
  rustBrepSimplify,
  rustBrepSplitEdge,
  rustBrepSplitFace,
} from '@forgeax/modeling-kernel';
import type { ModelingError } from '../errors';
import { unwrapBrepDomain } from './ops';
import { precheckJsShape } from './structure';
import { brepError, brepFail, deepFreeze, type PCurve, type Shape, type Surface } from './types';

/** For every entity of an edited Shape, the ids in the input Shape it derives from (empty: created by the edit). */
export interface Provenance {
  readonly faces: readonly (readonly number[])[];
  readonly edges: readonly (readonly number[])[];
  readonly vertices: readonly (readonly number[])[];
}

export interface EditResult {
  readonly shape: Shape;
  readonly provenance: Provenance;
}

function badEdit(op: string, reason: string, ids?: Record<string, unknown>): ModelingError {
  return brepError('brep-bad-argument', 'a valid edit request', { op, reason, ...ids });
}

function faceIndex(shape: Shape, f: number, op: string): ModelingError | undefined {
  return Number.isInteger(f) && f >= 0 && f < shape.faces.length
    ? undefined
    : badEdit(op, 'face-out-of-range', { face: f });
}

function edgeIndex(shape: Shape, e: number, op: string): ModelingError | undefined {
  return Number.isInteger(e) && e >= 0 && e < shape.edges.length
    ? undefined
    : badEdit(op, 'edge-out-of-range', { edge: e });
}

function freezeEdit(
  res: ReturnType<typeof unwrapBrepDomain<RustBrepEditResult>>,
): Result<EditResult, ModelingError> {
  if (!res.ok) return res;
  return ok({
    shape: deepFreeze(res.value.shape as Shape),
    provenance: res.value.provenance,
  });
}

function guardShape(shape: Shape): Result<never, ModelingError> | undefined {
  const g = precheckJsShape(shape);
  return g === undefined ? undefined : err(brepError(g.code, g.message, g.ids));
}

/** Remove faces from their shells; the result is an open shell wherever a deleted face had a neighbor. */
export function deleteFaces(
  shape: Shape,
  faces: readonly number[],
): Result<EditResult, ModelingError> {
  const badShape = guardShape(shape);
  if (badShape !== undefined) return badShape;
  if (faces.length === 0) return err(badEdit('deleteFaces', 'no-faces'));
  for (const f of faces) {
    const bad = faceIndex(shape, f, 'deleteFaces');
    if (bad !== undefined) return err(bad);
  }
  return freezeEdit(unwrapBrepDomain(rustBrepDeleteFaces(shape, faces)));
}

/** Merge two adjacent faces sharing the same carrier surface into one face. */
export function mergeFaces(
  shape: Shape,
  faceA: number,
  faceB: number,
): Result<EditResult, ModelingError> {
  const badShape = guardShape(shape);
  if (badShape !== undefined) return badShape;
  const badA = faceIndex(shape, faceA, 'mergeFaces');
  if (badA !== undefined) return err(badA);
  const badB = faceIndex(shape, faceB, 'mergeFaces');
  if (badB !== undefined) return err(badB);
  return freezeEdit(unwrapBrepDomain(rustBrepMergeFaces(shape, faceA, faceB)));
}

/** Merge two colinear/co-circular edges meeting at a degree-2 vertex into one edge. */
export function mergeEdges(
  shape: Shape,
  edgeA: number,
  edgeB: number,
): Result<EditResult, ModelingError> {
  const badShape = guardShape(shape);
  if (badShape !== undefined) return badShape;
  const badA = edgeIndex(shape, edgeA, 'mergeEdges');
  if (badA !== undefined) return err(badA);
  const badB = edgeIndex(shape, edgeB, 'mergeEdges');
  if (badB !== undefined) return err(badB);
  return freezeEdit(unwrapBrepDomain(rustBrepMergeEdges(shape, edgeA, edgeB)));
}

/** Split an edge at interior parameter `t`, updating every face that uses it. */
export function splitEdge(
  shape: Shape,
  edge: number,
  t: number,
): Result<EditResult, ModelingError> {
  const badShape = guardShape(shape);
  if (badShape !== undefined) return badShape;
  const badE = edgeIndex(shape, edge, 'splitEdge');
  if (badE !== undefined) return err(badE);
  return freezeEdit(unwrapBrepDomain(rustBrepSplitEdge(shape, edge, t)));
}

/** Iso-parameter split specification for `splitFace`. */
export interface SplitFaceOptions {
  readonly axis: 'u' | 'v';
  readonly at: number;
}

/** Split a face along a constant `u` or `v` isoline into two faces. */
export function splitFace(
  shape: Shape,
  face: number,
  options: SplitFaceOptions,
): Result<EditResult, ModelingError> {
  const badShape = guardShape(shape);
  if (badShape !== undefined) return badShape;
  const badF = faceIndex(shape, face, 'splitFace');
  if (badF !== undefined) return err(badF);
  if (options.axis !== 'u' && options.axis !== 'v') {
    return err(badEdit('splitFace', 'bad-axis', { axis: options.axis }));
  }
  return freezeEdit(unwrapBrepDomain(rustBrepSplitFace(shape, face, options)));
}

/** Replace the surface under a face's boundary; pcurves come from closed forms unless given per coedge. */
export interface ReplaceFaceOptions {
  readonly surface: Surface;
  /** Required for a NURBS surface (and any edge without a closed form), keyed by input coedge index. */
  readonly pcurves?: Readonly<Record<number, PCurve>>;
}

/**
 * Move a face onto another surface that contains its boundary. The outward normal is kept: when the new frame
 * mirrors the old (u, v) winding, every coedge and the face flag flip together.
 */
export function replaceFace(
  shape: Shape,
  face: number,
  options: ReplaceFaceOptions,
): Result<EditResult, ModelingError> {
  const badShape = guardShape(shape);
  if (badShape !== undefined) return badShape;
  const badF = faceIndex(shape, face, 'replaceFace');
  if (badF !== undefined) return err(badF);
  return freezeEdit(unwrapBrepDomain(rustBrepReplaceFace(shape, face, options)));
}

/** The hole loops of a face as shape loop indices. */
export function holeLoops(shape: Shape, face: number): number[] {
  if (!Number.isInteger(face) || face < 0 || face >= shape.faces.length) return [];
  const res = unwrapBrepDomain(rustBrepHoleLoops(shape, face));
  return res.ok ? [...res.value] : [];
}

/**
 * Fill a hole: drop the hole loop, delete the faces that make its wall (everything reached across the loop's
 * edges), and drop the matching hole loop on the far side of a through hole. A wall that meets any outer
 * boundary is not a hole and the edit fails.
 */
export function removeHole(
  shape: Shape,
  face: number,
  loop: number,
): Result<EditResult, ModelingError> {
  const badShape = guardShape(shape);
  if (badShape !== undefined) return badShape;
  const badF = faceIndex(shape, face, 'removeHole');
  if (badF !== undefined) return err(badF);
  if (!Number.isInteger(loop) || loop < 0 || loop >= shape.loops.length) {
    return err(badEdit('removeHole', 'loop-not-on-face', { face, loop }));
  }
  return freezeEdit(unwrapBrepDomain(rustBrepRemoveHole(shape, face, loop)));
}

/** Repeatedly merge redundant faces and edges until a fixed point is reached. */
export function simplify(shape: Shape): Result<EditResult, ModelingError> {
  const badShape = guardShape(shape);
  if (badShape !== undefined) return badShape;
  if (shape.faces.length === 0) {
    return brepFail('brep-bad-argument', 'a shape with faces to simplify', {});
  }
  return freezeEdit(unwrapBrepDomain(rustBrepSimplify(shape)));
}
