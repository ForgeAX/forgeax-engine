import { ok, type Result } from '@forgeax/engine-types';
import { rustBrepSplitEdgeAt } from '@forgeax/modeling-kernel';
import type { ModelingError } from '../../../errors';
import { unwrapBrepDomain } from '../../ops';
import { brepFail, type Shape } from '../../types';

/**
 * E1d B1: insert a vertex in the interior of one edge. Pure: the input Shape is never mutated and
 * every face that uses the edge is split in the same result, so both sides stay conforming.
 */
export interface EdgeSplit {
  readonly shape: Shape;
  /** Index of the inserted vertex in `shape.vertices`. */
  readonly vertex: number;
}

export function splitEdgeAt(
  shape: Shape,
  edge: number,
  t: number,
): Result<EdgeSplit, ModelingError> {
  if (!Number.isInteger(edge) || edge < 0 || edge >= shape.edges.length) {
    return brepFail('brep-index-range', 'an edge index inside the shape', { edge });
  }
  const res = unwrapBrepDomain(rustBrepSplitEdgeAt(shape, edge, t));
  if (!res.ok) return res;
  return ok({ shape: res.value.shape as Shape, vertex: res.value.vertex });
}
