import type { Tuple3 } from './geom';

export interface KnifeOptions {
  /** Path points (meters): on the surface, or anywhere along the view when `direction` is set. */
  readonly points: readonly Tuple3[];
  /**
   * Knife project: cut where the path, swept along this view direction, meets the
   * faces. Absent: a surface path, each point snapped to its nearest surface point
   * and each segment swept along the surface normal.
   */
  readonly direction?: Tuple3;
  /** The last point joins the first; enclosed faces get role `inside` (default false). */
  readonly closed?: boolean;
  /** With `direction`: cut every layer the sweep meets, not only the visible one (default false). */
  readonly through?: boolean;
  /**
   * Crossings closer than this to a vertex go through the vertex (meters; default 1% of
   * the crossed edge, at least the model tolerance), so no sliver faces appear.
   */
  readonly snap?: number;
  /** Mark the cut edges sharp / as UV seams (default false). */
  readonly sharp?: boolean;
  readonly seam?: boolean;
}
