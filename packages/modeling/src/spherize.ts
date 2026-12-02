import type { Falloff } from './falloff';
import type { Tuple3 } from './geom';

export interface SpherizeOptions {
  /** Blend toward the sphere: 0 keeps the shape, 1 lands on it (may exceed [0, 1]). */
  readonly factor: number;
  /** Center (default: the bounds center of the selected vertices). */
  readonly center?: Tuple3;
  /**
   * Ellipsoid radii in meters (default: a sphere whose radius is the mean distance of the
   * selected vertices from the center, so the volume barely changes).
   */
  readonly radii?: Tuple3;
  /** Soft blend: unselected vertices within the radius move by their falloff weight. */
  readonly falloff?: Falloff;
}
