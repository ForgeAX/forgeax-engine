/** Hard joint: tubes unioned by exact boolean, rolling-ball fillet along each intersection curve. */
export interface PipeWeldOptions {
  /** Fillet radius (meters), at most the smallest tube radius at any node. */
  readonly radius: number;
  /** Quad rows across the fillet (1 to 16; default 4). */
  readonly segments?: number;
  /**
   * `miter` (default) joins two struts that meet at a node with equal radii by one mitered
   * tube; `cope` puts a hub ball on every node that is not a straight through pass.
   */
  readonly end?: 'miter' | 'cope';
}
