/** Circular elbows at the degree-two nodes of a pipe network. */
export interface PipeBendOptions {
  /** Centreline bend radius (meters); at least 1.25 times the larger tube radius at the node. */
  readonly radius: number;
  /** Cage rows around one elbow (1 to 64); default one row per 15 degrees of turn (more when a chord sags over 3 % of the tube radius), at least two; fewer than one per 30 degrees is `bend-segments`. */
  readonly segments?: number;
  /** Degree-two nodes to bend; default every one that turns by more than 2 degrees. */
  readonly nodes?: readonly number[];
}
