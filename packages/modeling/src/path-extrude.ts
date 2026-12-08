import type { FrameMode, PathInput } from './curve';
import type { Tuple3 } from './geom';

export interface PathExtrudeOptions {
  /**
   * Path in world meters; it is moved so its first point sits at the region's
   * area-weighted centroid. Polyline points or a `path.*` spec, as for sweep.
   */
  readonly path: PathInput;
  /** 'rmf' (default) rotation-minimizing frames; 'up' keeps the frame's y toward `up`. */
  readonly frame?: FrameMode;
  readonly up?: Tuple3;
  /**
   * Cross-section scale: the end value from 1, `[start, end]` linear in arc length, or one
   * value per sampled station (three or more values; station count = path points).
   */
  readonly scale?: number | readonly number[];
  /** Section rotation about the path in degrees, ramped like `scale` (from 0). */
  readonly twist?: number | readonly number[];
}
