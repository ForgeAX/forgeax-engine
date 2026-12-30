import { err, ok, type Result } from '@forgeax/engine-types';
import type { ComputePolicy, QuadricKind } from './compute/job';
import type { FlowGuide } from './compute/line-field';
import type { FrameMode, PathInput } from './curve';
import { type ModelingError, modelingError } from './errors';
import {
  type Axis,
  cross,
  dot,
  newell,
  type SignedAxis,
  sub,
  type Tuple3,
  triangulateLoop,
} from './geom';
import type { EditMesh } from './mesh';
import type { PatchSide } from './nurbs';
import { requireSegments } from './ops';
import type { Point2 } from './primitives';
import { type EdgeSelector, Selector } from './selectors';
import type { ThreadGeometry, ThreadSpec } from './threads';
import type { PerspectiveView } from './views';

// ---- cut.ts ----
// ---- loop cut --------------------------------------------------------------------

export interface LoopCutOptions {
  /** Number of parallel cuts (>= 1). */
  readonly cuts: number;
}

// ---- plane cuts --------------------------------------------------------------------

export interface CutPlane {
  readonly point: Tuple3;
  readonly normal: Tuple3;
}

export interface PlaneCutOptions extends CutPlane {
  /** Which side of the plane survives; `positive` is the side `normal` points to. */
  readonly keep: 'positive' | 'negative';
  /** Close each opening on the plane with an n-gon cap (role `cap`, sharp rim); default false. */
  readonly fillHoles?: boolean;
}

// ---- support loops -----------------------------------------------------------------

export interface SupportLoopOptions {
  /**
   * Distance of each loop from the selected edges, meters (one or two values, typically
   * 0.002 to 0.003; the second loop lies farther out).
   */
  readonly offset: number | readonly number[];
}

// ---- hole.ts ----
export type HoleKind = 'simple' | 'counterbore' | 'countersink' | 'tapped';

type HoleShape =
  | { readonly kind: 'simple'; readonly diameter: number }
  | {
      readonly kind: 'counterbore';
      readonly diameter: number;
      readonly counterbore: { readonly diameter: number; readonly depth: number };
    }
  | {
      readonly kind: 'countersink';
      readonly diameter: number;
      /** Rim diameter at the face and the included cone angle in degrees (default 90). */
      readonly countersink: { readonly diameter: number; readonly angle?: number };
    }
  | {
      readonly kind: 'tapped';
      readonly thread: ThreadSpec;
      /** 'modeled' sweeps the helical groove into the bore; 'cosmetic' (default) leaves it smooth. */
      readonly threadGeometry?: ThreadGeometry;
    };

export type HoleCutOptions = HoleShape & {
  /** Depth below the face, or `'through'` to cut the whole solid along the axis. */
  readonly depth: number | 'through';
  /** Hole axes in the planar face's frame; see `Model.hole`. */
  readonly centers: readonly Point2[];
  readonly label?: string;
  readonly tag?: string;
  readonly material?: string;
} & (
    | { readonly segments?: number; readonly tolerance?: never }
    | { readonly segments?: never; readonly tolerance: number }
  );

// ---- knife.ts ----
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

// ---- layer.ts ----
export interface LayerOptions {
  /** Signed gap between the source surface and the layer, along its normals (meters). */
  readonly offset: number;
  /** Wall thickness grown outward from the layer (default 0: a single sheet). */
  readonly thickness?: number;
  /** With a thickness: `closed` (default) joins both sheets with rim quads, `open` leaves them apart. */
  readonly rim?: 'closed' | 'open';
  /**
   * Wrap the offset sheet back to exactly `offset` from the source surface (nearest
   * point, interpolated normals) instead of the per-vertex normal solve, so curved
   * regions keep a constant gap.
   */
  readonly conform?: boolean;
  /** Pass-through of the shell's `clamp` for thicknesses beyond the local feature size. */
  readonly clamp?: boolean;
  /** Pass-through of the shell's `taper`: the wall thins to nothing at the layer's edges (no rim). */
  readonly taper?: number;
}

// ---- path-extrude.ts ----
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

// ---- pipe-bend.ts ----
/** Circular elbows at the degree-two nodes of a pipe network. */
export interface PipeBendOptions {
  /** Centreline bend radius (meters); at least 1.25 times the larger tube radius at the node. */
  readonly radius: number;
  /** Cage rows around one elbow (1 to 64); default one row per 15 degrees of turn (more when a chord sags over 3 % of the tube radius), at least two; fewer than one per 30 degrees is `bend-segments`. */
  readonly segments?: number;
  /** Degree-two nodes to bend; default every one that turns by more than 2 degrees. */
  readonly nodes?: readonly number[];
}

// ---- pipe-weld.ts ----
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

// ---- pipe-network.ts ----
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

// ---- remesh.ts ----
/** Closed reason explaining why simplify, remesh, or tiling did not meet its target. */
export type UnmetTargetReason =
  | 'none'
  | 'max-error'
  | 'feature-constraints'
  | 'clearance'
  | 'quality-guards'
  | 'no-collapsible-edges'
  | 'iteration-cap';

/** Breakdown of edges or collapses blocked during simplification. */
export interface BlockedCollapseBreakdown {
  readonly boundary: number;
  readonly sharp: number;
  readonly seam: number;
  readonly material: number;
  readonly label: number;
  readonly border: number;
  readonly linkCondition: number;
  readonly foldover: number;
  readonly maxAspect: number;
  readonly maxValence: number;
  readonly clearance: number;
}

/** Shared target-attainment and constraint diagnostics reported by simplify/remesh/tiling. */
export interface RemeshConstraintReport {
  readonly targetMet: boolean;
  readonly unmetReason: UnmetTargetReason;
  readonly blockedBreakdown?: BlockedCollapseBreakdown;
}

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

// ---- spherize.ts ----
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

// ---- strands.ts ----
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

// ---- surface-seams.ts ----
/** Two patch sides declared shared by a patch layout (by patch index in the surface call). */
export interface DeclaredSeam {
  readonly a: number;
  readonly sideA: PatchSide;
  readonly b: number;
  readonly sideB: PatchSide;
}

// ---- falloff.ts ----
/** Weight profile over the normalized distance `x = 1 - d / radius`. */
export type FalloffCurve = 'smooth' | 'linear' | 'sharp' | 'constant';

/** `euclidean`: straight-line distance; `connected`: shortest path along edges (surface-geodesic). */
export type FalloffDistance = 'euclidean' | 'connected';

/**
 * Soft selection: selected vertices have weight 1; other vertices closer than `radius`
 * to a selected vertex get `curve(1 - d / radius)`, all others 0.
 */
export interface Falloff {
  /** Influence radius in meters (> 0). */
  readonly radius: number;
  /** Default 'smooth' (3x^2 - 2x^3). */
  readonly curve?: FalloffCurve;
  /** Default 'euclidean'. */
  readonly distance?: FalloffDistance;
}

const VALID_CURVES: ReadonlySet<string> = new Set(['smooth', 'linear', 'sharp', 'constant']);

export function checkFalloff(falloff: Falloff): Result<Required<Falloff>, ModelingError> {
  const radius = falloff?.radius;
  if (typeof radius !== 'number' || !Number.isFinite(radius) || radius <= 0) {
    return err(
      modelingError('model-invalid-argument', 'falloff.radius is a finite length > 0', {
        radius,
      }),
    );
  }
  const curve = falloff.curve ?? 'smooth';
  if (!VALID_CURVES.has(curve)) {
    return err(
      modelingError(
        'model-invalid-argument',
        "falloff.curve is 'smooth', 'linear', 'sharp' or 'constant'",
        { curve },
      ),
    );
  }
  const distance = falloff.distance ?? 'euclidean';
  if (distance !== 'euclidean' && distance !== 'connected') {
    return err(
      modelingError('model-invalid-argument', "falloff.distance is 'euclidean' or 'connected'", {
        distance,
      }),
    );
  }
  return ok({ radius, curve, distance });
}

// ---- soft.ts ----
/** Options of `translate`, `rotate` and `scale` that turn them into soft (proportional) edits. */
export interface SoftOptions {
  /** Move nearby unselected vertices by their falloff weight (proportional editing). */
  readonly falloff?: Falloff;
  /** Mirror the selection and the transform across the plane x = 0. */
  readonly symmetry?: 'x';
}

/** A rigid edit whose amount scales with a vertex weight in [0, 1]. */
export type WeightedTransform =
  | { readonly kind: 'translate'; readonly offset: Tuple3 }
  | {
      readonly kind: 'rotate';
      readonly axis: Axis;
      readonly degrees: number;
      readonly pivot: Tuple3;
    }
  | { readonly kind: 'scale'; readonly factor: Tuple3; readonly pivot: Tuple3 }
  | { readonly kind: 'matrix'; readonly matrix: readonly number[]; readonly pivot?: Tuple3 };

export function checkTransform(t: WeightedTransform): Result<WeightedTransform, ModelingError> {
  const finite = (v: readonly number[]) =>
    Array.isArray(v) &&
    v.length === 3 &&
    v.every((c) => typeof c === 'number' && Number.isFinite(c));
  if (t.kind === 'translate' && !finite(t.offset)) {
    return err(
      modelingError('model-invalid-argument', 'offset is three finite numbers', {
        offset: t.offset,
      }),
    );
  }
  if ((t.kind === 'rotate' || t.kind === 'scale') && !finite(t.pivot)) {
    return err(
      modelingError('model-invalid-argument', 'pivot is three finite numbers', { pivot: t.pivot }),
    );
  }
  if (t.kind === 'rotate' && !Number.isFinite(t.degrees)) {
    return err(
      modelingError('model-invalid-argument', 'degrees is a finite angle', { degrees: t.degrees }),
    );
  }
  if (t.kind === 'matrix') {
    if (
      !Array.isArray(t.matrix) ||
      t.matrix.length !== 12 ||
      t.matrix.some((c) => !Number.isFinite(c))
    ) {
      return err(
        modelingError('model-invalid-argument', 'matrix is 12 finite numbers', {
          matrix: t.matrix,
        }),
      );
    }
    if (t.pivot !== undefined && !finite(t.pivot)) {
      return err(
        modelingError('model-invalid-argument', 'pivot is three finite numbers', {
          pivot: t.pivot,
        }),
      );
    }
  }
  return ok(t);
}

// ---- deform.ts ----
/** Axis-aligned box `{ min, max }` in meters. */
export interface DeformBounds {
  readonly min: Tuple3;
  readonly max: Tuple3;
}

export interface LatticeOptions {
  /** Control points per axis, each 2 to 16 (degree = points - 1). */
  readonly resolution: readonly [number, number, number];
  /**
   * Lattice box (default: bounds of the deformed vertices). Vertices outside move with
   * the nearest point of the box, so the deformation stays continuous.
   */
  readonly bounds?: DeformBounds;
  /** Moves of individual control points `[i, j, k]` (x, y, z order) in meters. */
  readonly offsets: readonly {
    readonly index: readonly [number, number, number];
    readonly offset: Tuple3;
  }[];
}

export interface CageOptions {
  /** Rest cage: a closed, outward-facing polygon mesh around the deformed vertices. */
  readonly cage: {
    readonly points: readonly Tuple3[];
    readonly faces: readonly (readonly number[])[];
  };
  /** Moved cage points, one per rest point. */
  readonly deformed: readonly Tuple3[];
}

/** Shared parameterization of bend, twist and taper. */
export interface AxisRange {
  /** The axis the deformation runs along. */
  readonly axis: Axis;
  /** `[start, end]` along `axis` in meters (default: the extent of the deformed vertices). */
  readonly range?: readonly [number, number];
  /** Center of the cross section (default: the center of the deformed vertices' bounds). */
  readonly origin?: Tuple3;
}

export interface BendOptions extends AxisRange {
  /** The perpendicular direction the bent end curls toward. */
  readonly toward: SignedAxis;
  /** Total bend over the range, degrees (non-zero, within [-360, 360]). */
  readonly angle: number;
}

export interface TwistOptions extends AxisRange {
  /** Rotation reached at the end of the range, degrees (non-zero; right-handed about axis). */
  readonly angle: number;
}

export interface TaperOptions extends AxisRange {
  /** Cross-section scale at the end of the range (> 0, not 1); 1 at the start. */
  readonly factor: number;
  /** Perpendicular axes that scale (default both). */
  readonly axes?: readonly Axis[];
}

export interface CurveDeformOptions {
  readonly path: PathInput;
  /** Mesh axis laid along the path; the other two follow the path frame (cyclic order). */
  readonly axis: Axis;
  /** Mesh point mapped to the path start (default: bounds minimum along axis, center across). */
  readonly origin?: Tuple3;
  /** Frames along the path (default 'rmf'). */
  readonly frame?: FrameMode;
  readonly up?: Tuple3;
  /** Scale the length so the deformed extent along `axis` spans the whole path. */
  readonly stretch?: boolean;
}

export interface SmoothOptions {
  readonly iterations: number;
  /** Shrink factor (default 0.5, within (0, 1]). */
  readonly lambda?: number;
  /** Inflate factor (default -0.53, below -lambda). */
  readonly mu?: number;
  /** Keep mesh-boundary and sharp-edge vertices in place (both default true). */
  readonly pin?: { readonly boundary?: boolean; readonly sharp?: boolean };
}

/**
 * A face whose canonical triangulation (the one export uses) fails or contains a
 * triangle turned against the face normal: export would reject it.
 */
export function faceFolded(mesh: EditMesh, f: number): boolean {
  const points = mesh.faceVertices(f).map((v) => mesh.position(v));
  const n = newell(points);
  const triangles = triangulateLoop(points);
  if (triangles === undefined) return true;
  for (let i = 0; i < triangles.length; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => points[triangles[i + k] as number] as Tuple3) as [
      Tuple3,
      Tuple3,
      Tuple3,
    ];
    if (dot(cross(sub(b, a), sub(c, a)), n) <= 0) return true;
  }
  return false;
}

// ---- deform-solve.ts ----
/**
 * Vertices a solve keeps in place: mesh-boundary vertices, vertices on sharp edges, or
 * the vertices of a face, edge or vertex selection.
 */
export type PinRule = 'boundary' | 'sharp' | Selector<'face' | 'edge' | 'vert'>;

/** The linear solves (solve.sparse jobs) of an assembled deformer. */
export interface DeformSolverOptions {
  /** Relative residual of each solve (default 1e-10). */
  readonly tolerance?: number;
  /** Conjugate-gradient iteration cap per solve (default max(100, 4 x unknowns)). */
  readonly maxIterations?: number;
  readonly compute?: ComputePolicy;
  /** Work units per solve job (default: the session budget). */
  readonly budget?: number;
}

export interface ImplicitSmoothOptions {
  /**
   * Diffusion time of each backward-Euler step, in units of the mean vertex area of the
   * smoothed region (so it does not depend on the model scale); 0.1 is a moderate step,
   * 1 a strong one that also flattens curved patches.
   */
  readonly lambda: number;
  /** Backward-Euler steps, each re-assembled on the current shape (default 1, at most 100). */
  readonly iterations?: number;
  /** Vertices that stay in place (default ['boundary', 'sharp']; [] pins nothing). */
  readonly pin?: PinRule | readonly PinRule[];
  /** Restore the enclosed volume after each step (closed meshes only). */
  readonly preserveVolume?: boolean;
  readonly solver?: DeformSolverOptions;
}

/** A rotation about `axis` through `origin` (default: the handle's centroid). */
export interface HandleRotation {
  readonly axis: Tuple3;
  /** Degrees, right-handed about axis. */
  readonly angle: number;
  readonly origin?: Tuple3;
}

/**
 * Vertices moved rigidly to a target: rotated about the rotation origin, then shifted
 * by `translate`, or so the centroid lands on `to`.
 */
export interface ArapHandle {
  readonly selector: Selector<'face' | 'edge' | 'vert'>;
  readonly translate?: Tuple3;
  readonly to?: Tuple3;
  readonly rotate?: HandleRotation;
}

export interface ArapOptions {
  readonly handles: readonly ArapHandle[];
  /** Local/global iterations (default 10, at most 200). */
  readonly iterations?: number;
  /** Vertices that stay in place besides the handles (default none). */
  readonly pin?: PinRule | readonly PinRule[];
  readonly solver?: DeformSolverOptions;
}

export function smoothSettings(options: SmoothOptions): Result<
  {
    readonly iterations: number;
    readonly lambda: number;
    readonly mu: number;
  },
  ModelingError
> {
  const iterations = requireSegments('iterations', options.iterations, 1);
  if (!iterations.ok) return iterations;
  if (options.iterations > 1000) {
    return err(
      modelingError('model-invalid-argument', 'iterations is at most 1000', {
        iterations: options.iterations,
      }),
    );
  }
  const lambda = options.lambda ?? 0.5;
  const mu = options.mu ?? -0.53;
  if (!(lambda > 0 && lambda <= 1)) {
    return err(modelingError('model-invalid-argument', 'lambda is within (0, 1]', { lambda }));
  }
  if (!(Number.isFinite(mu) && mu < -lambda)) {
    return err(modelingError('model-invalid-argument', 'mu is below -lambda', { lambda, mu }));
  }
  return ok({ iterations: iterations.value, lambda, mu });
}

export function describePins(pin: PinRule | readonly PinRule[] | undefined): unknown {
  if (pin === undefined) return undefined;
  const one = (rule: PinRule) => (rule instanceof Selector ? rule.description : rule);
  return Array.isArray(pin) ? pin.map(one) : one(pin as PinRule);
}

export function describeHandles(handles: readonly ArapHandle[] | undefined): unknown {
  if (!Array.isArray(handles)) return handles;
  return handles.map((h) => ({
    ...h,
    selector: h?.selector instanceof Selector ? h.selector.description : h?.selector,
  }));
}
