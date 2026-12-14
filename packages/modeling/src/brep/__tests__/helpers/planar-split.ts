import type { Result } from '@forgeax/engine-types';
import { rustBrepSplitPlanarPolygon } from '@forgeax/modeling-kernel';
import type { ModelingError } from '../../../errors';
import { unwrapBrepDomain } from '../../ops';
import { brepFail } from '../../types';
import type { P3 } from '../../vec';

/**
 * E1d slice A: split a planar polygon along a straight section between two of its boundary points.
 */
export interface PlanarSplit {
  /** Sub-polygon on the `i -> j` side: the boundary from i to j, then the chord back to i. */
  readonly first: readonly P3[];
  /** Sub-polygon on the `j -> i` side: the boundary from j to i, then the chord back to j. */
  readonly second: readonly P3[];
}

/**
 * Split `poly` along the chord `i -> j`. Returns the two sub-polygons, or a structured failure when
 * the chord is not a valid section: indices out of range, adjacent or equal vertices, the chord
 * leaving the polygon, or a degenerate (zero-area) side. A failure is never a partial split.
 */
export function splitPlanarPolygon(
  poly: readonly P3[],
  i: number,
  j: number,
  tol: number,
): Result<PlanarSplit, ModelingError> {
  const n = poly.length;
  if (n < 3) return brepFail('brep-bad-argument', 'a polygon with at least three vertices', {});
  if (!Number.isInteger(i) || !Number.isInteger(j) || i < 0 || j < 0 || i >= n || j >= n) {
    return brepFail('brep-bad-argument', 'chord vertices inside the polygon', { i, j, n });
  }
  return unwrapBrepDomain(rustBrepSplitPlanarPolygon(poly, i, j, tol));
}
