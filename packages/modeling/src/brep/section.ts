import type { P2 } from './vec';

/**
 * One face of a blend seen in a 2D section plane: a straight `line` through `p` with unit outward
 * normal `n`, or an `arc` of circle `c`, `r` whose outward normal is `sign * (q - c) / r`.
 */
export type Element2 =
  | { readonly kind: 'line'; readonly p: P2; readonly n: P2 }
  | { readonly kind: 'arc'; readonly c: P2; readonly r: number; readonly sign: 1 | -1 };

/** The rolling-ball (fillet) or equal-setback (chamfer) solution at one corner of a section. */
export interface Corner2 {
  /** The material angle at the corner is below pi; a convex corner loses material, a concave one gains it. */
  readonly convex: boolean;
  /** Fillet: the ball center. Chamfer: the corner point itself. */
  readonly center: P2;
  readonly a: P2;
  readonly b: P2;
}
