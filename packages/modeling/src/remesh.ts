import type { ComputePolicy, QuadricKind } from './compute/job';
import type { FlowGuide } from './compute/line-field';
import type { EdgeSelector } from './selectors';
import type { PerspectiveView } from './views';

/**
 * How a feature class constrains simplify and remesh (design 5.6): `true` keeps its
 * curves (vertices slide along them, curve ends stay), `'pin'` also freezes every
 * vertex and edge on them, `false` lets the operation change them freely.
 */
export type PreserveLevel = boolean | 'pin';

export interface PreserveOptions {
  /** Open mesh boundaries (default true). */
  readonly boundaries?: PreserveLevel;
  /** Edges marked sharp (default true). */
  readonly sharp?: PreserveLevel;
  /** Borders between faces of different label, role or tags (default true). */
  readonly labels?: PreserveLevel;
  /** Marked seams and edges where corner values (UVs, colors) are discontinuous (default true). */
  readonly uvSeams?: PreserveLevel;
  /** Borders between material slots (default true). */
  readonly materials?: PreserveLevel;
}

export interface SimplifyOptions {
  /**
   * Stop once the processed faces are at most this many triangles: export triangles, so a
   * quad counts 2 (`lowpoly` targetFaces means the same).
   */
  readonly targetFaces?: number;
  /** Stop before a collapse whose RMS distance to the merged planes exceeds this (meters). */
  readonly maxError?: number;
  /** Error terms (default 'volume': plane quadrics with a volume-preserving collapse position). */
  readonly quadric?: QuadricKind;
  /**
   * Refuse any collapse that brings a triangle closer than this (meters) to one it shares no
   * vertex with, among the processed faces and every face around them, unless the pair was
   * already that close: layered parts and thin shells never touch or cross.
   */
  readonly clearance?: number;
  /** Refuse collapses that leave a triangle above this aspect (unless its star was already worse). */
  readonly maxAspect?: number;
  /** Refuse collapses that give a vertex more neighbours than this (fans). */
  readonly maxValence?: number;
  /**
   * Keep the outline seen from these views (image-driven simplification): the quadric of every vertex on a contour generator (front- and
   * back-facing triangles around it, seen from a view's eye) weighs 1 + `weight` (> 0), so
   * collapses move it last. `maxError` and the report's collapse error are weighted too.
   */
  readonly silhouette?: { readonly views: readonly PerspectiveView[]; readonly weight: number };
  readonly preserve?: PreserveOptions;
  readonly compute?: ComputePolicy;
  readonly budget?: number;
}

/** `cleanup.tiling`: flips toward Delaunay and needle collapses on a triangulated surface. */
export interface TilingOptions {
  /** Collapse the shortest edge of triangles above this aspect (default 5). */
  readonly maxAspect?: number;
  /** No move takes the surface farther than this from its input (meters). */
  readonly maxError: number;
  /** Flip and collapse passes (1 to 100, default 10); stops early once nothing changes. */
  readonly iterations?: number;
  /** As simplify's: no move brings two surfaces closer than this. */
  readonly clearance?: number;
  /**
   * The remesh's direction (same option, same metric): flips take the diagonal that is
   * shorter in the field's metric, so the cleanup keeps a directed remesh's alignment; caps
   * still flip toward Delaunay. Without it, Delaunay flips.
   */
  readonly direction?: RemeshOptions['direction'];
  readonly preserve?: PreserveOptions;
  readonly compute?: ComputePolicy;
  readonly budget?: number;
}

export interface RemeshOptions {
  /** Target edge length in meters: edges split above 4/3 and collapse below 4/5 of it. */
  readonly targetEdgeLength: number;
  /** Split / collapse / flip / smooth passes (1 to 100); stops early once nothing changes. */
  readonly iterations: number;
  /** Tangential smoothing speed in [0, 1] (default 0.1). */
  readonly smoothing?: number;
  /** As simplify's: no split, collapse, flip or smoothing move brings two surfaces closer than this. */
  readonly clearance?: number;
  /**
   * Curvature-adaptive lengths: each vertex's length is the chord whose
   * deviation from its bend is `error` meters, between `minEdge` and `targetEdgeLength`;
   * an edge takes the smaller of its ends. Thin rims and tips get short edges.
   */
  readonly adaptive?: { readonly error: number; readonly minEdge: number };
  /**
   * Long edges follow a line field: each guide's `flow` over its faces, or the
   * minimum principal curvature directions. Preserved feature curves (and `constrain` edges)
   * are hard constraints. `anisotropy` is the long over short edge length (at most 6; 1 is
   * the isotropic remesh). Default 1.5, from a window: raising it lowers the long edges'
   * flow angle and raises the aspect median. A perfectly aligned tiling has aspect 1.155 a,
   * so R5's aspect p50 <= 2 caps a near 1.7 (measured 2.06 at 1.6 on a fine tube), and the
   * flow measure skips aspect < 1.5, so below about 1.3 little is measured. A guide may set
   * its own. Where flow lines converge (a radial flow near its point) alignment degrades:
   * the shrinking spacing needs irregular vertices. Give clearance-locked layers the same
   * analytic guide so their fields agree; 'principal' differs between layers.
   */
  readonly direction?: {
    readonly guides: readonly FlowGuide[] | 'principal';
    readonly anisotropy?: number;
    readonly constrain?: EdgeSelector;
  };
  readonly preserve?: PreserveOptions;
  readonly compute?: ComputePolicy;
  readonly budget?: number;
}
