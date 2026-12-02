import type { Tuple3 } from './geom';
import type { PipeBendOptions } from './pipe-bend';
import type { PipeWeldOptions } from './pipe-weld';

export interface PipeNetworkOptions {
  /** Skeleton node positions in meters. */
  readonly nodes: readonly Tuple3[];
  /** Struts as node index pairs; every node belongs to at least one. */
  readonly edges: readonly (readonly [number, number])[];
  /** Default tube radius of a strut end (meters), measured on the output mesh. */
  readonly radius: number;
  /**
   * Radius of the struts ending at each node; overrides `radius`. A strut between two nodes
   * of different radius tapers linearly between them.
   */
  readonly nodeRadius?: readonly number[];
  /**
   * Radius per edge, overriding `nodeRadius`: one number for the whole strut, or
   * `[at edges[e][0], at edges[e][1]]`.
   */
  readonly edgeRadius?: readonly (number | readonly [number, number])[];
  /** Quads around every strut cage ring (even, 4 to 64; default 8). */
  readonly ringSegments?: number;
  /** Cage quad rows along every strut (default 2). */
  readonly strutSegments?: number;
  /** Catmull-Clark levels applied to the cage (1 to 3; default 1). */
  readonly levels?: number;
  /**
   * Hard joint instead of the rounded soft joint: tubes of `ringSegments` sides (default 16)
   * unioned exactly, with a rolling-ball fillet of `weld.radius` along every intersection.
   * Excludes `levels`; faces carry `node:<i>`, `strut:<e>` and `weld:<owning joint>`.
   */
  readonly weld?: PipeWeldOptions;
  /**
   * Circular elbows at the degree-two nodes: the two struts stop `radius * tan(turn / 2)`
   * short of the node and a constant-section arc of centreline radius `bend.radius` joins them,
   * faces `node:<i>` with role `bend`. Soft joint only; `bend.radius` below 1.25 tube radii is
   * `model-precondition` (`bend-radius`); too few rows is `bend-segments`.
   */
  readonly bend?: PipeBendOptions;
}
