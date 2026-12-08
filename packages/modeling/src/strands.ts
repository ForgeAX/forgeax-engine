import type { Tuple3 } from './geom';

export interface StrandsOptions {
  /** Number of strands (1 to 512). */
  readonly count: number;
  /**
   * Path of one strand in its root frame, from the root (first point near [0, 0, 0]):
   * x across, y along the root surface normal, z along `comb`.
   */
  readonly path: readonly Tuple3[];
  /** Direction the strands are combed toward (projected onto each root's tangent plane). */
  readonly comb: Tuple3;
  /**
   * How `comb` orients each strand: `'surface'` (default) projects it onto the root's
   * tangent plane; `'world'` keeps it as given, so the path lifts off the surface along y
   * and runs along the comb along z (long hair falls from upward-facing roots instead of
   * fanning out sideways).
   */
  readonly combFrame?: 'surface' | 'world';
  /** Faces per strand root, grown together (default 1). */
  readonly rootFaces?: number;
  /** Cross-section scale from root to tip, as for extrude along a path (default [1, 0.2]). */
  readonly scale?: number | readonly number[];
  /** Per-strand random variation: length factor range and comb turn in degrees (default none). */
  readonly vary?: { readonly length?: readonly [number, number]; readonly turn?: number };
  /** Variation seed (default 1). */
  readonly seed?: number;
}
