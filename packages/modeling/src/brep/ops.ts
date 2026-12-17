import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  type RustBrepErrorPayload,
  type RustBrepShape,
  rustBrepBooleanSolids,
  rustBrepChamferBetween,
  rustBrepChamferEdgeGeometry,
  rustBrepFilletBetween,
  rustBrepFilletBox,
  rustBrepFilletCylinder,
  rustBrepFilletEdgeGeometry,
  rustBrepFilletPrism,
  rustBrepOffsetSurface,
  rustBrepRevolveShell,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { RevolveOptions } from './build';
import { brepFail, type Curve, deepFreeze, type Shape, type Surface } from './types';
import type { ToleranceOptions } from './validate';
import type { P2, P3 } from './vec';

/**
 * Operation counters for the exact stage: how many times each costly primitive ran, independent of
 * the host clock and heap. A count is a pure function of the inputs, so a regression bound on it is
 * stable on a loaded machine. Nothing is counted outside `countOps`.
 */
export interface OpCounts {
  /** Segment pairs of a planar region the ring precondition examined (one per inner iteration, so an early exit counts only what ran). */
  segmentPairs: number;
  /** Segment-segment gap computations (the intersection call) that survived the box test. */
  segmentGaps: number;
  surfaceEvals: number;
  curveEvals: number;
  /** Integrand evaluations of the composite Gauss-Legendre rule. */
  quadratureEvals: number;
  /** Planar faces that need the general triangulator (a convex outline without holes takes a fan). */
  triangulations: number;
  /** Outline and hole points handed to those triangulations. */
  triangulationPoints: number;
  /** `ShapeAssembler.vertex` calls. */
  vertexCalls: number;
  /** Welded-vertex candidates a vertex call compared (the spatial-hash bucket entries it visited). */
  vertexProbes: number;
  /** Numbers visited by the finite-value scan of structural validation. */
  finiteChecks: number;
}

export type OpKind = keyof OpCounts;

export const OP_KINDS: readonly OpKind[] = [
  'segmentPairs',
  'segmentGaps',
  'surfaceEvals',
  'curveEvals',
  'quadratureEvals',
  'triangulations',
  'triangulationPoints',
  'vertexCalls',
  'vertexProbes',
  'finiteChecks',
];

let active: OpCounts | undefined;

export function tally(kind: OpKind, n = 1): void {
  if (active !== undefined) active[kind] += n;
}

export function getActiveOpCounts(): OpCounts | undefined {
  return active;
}

export function setActiveOpCounts(next: OpCounts | undefined): void {
  active = next;
}

/** Convert a structured Rust B-Rep error payload into an exact `ModelingError`. */
export function brepKernelError(payload: RustBrepErrorPayload): ModelingError {
  const detail =
    payload.detail !== null &&
    typeof payload.detail === 'object' &&
    Object.keys(payload.detail).length > 0
      ? payload.detail
      : undefined;
  return modelingError(
    payload.code as ModelingErrorCode,
    payload.expected,
    detail,
    payload.hint ?? undefined,
  );
}

/** Unwrap a Rust B-Rep domain outcome into `@forgeax/engine-modeling`'s `Result<T, ModelingError>`. */
export function unwrapBrepDomain<T>(
  res: KernelResult<RustBrepDomainOutcome<T>>,
): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(brepKernelError(res.value.error));
  return ok(res.value.value);
}

/** Unwrap a Rust B-Rep shape outcome and deep-freeze it (preserving WeakMap handle identity). */
export function unwrapBrepShape(
  res: KernelResult<RustBrepDomainOutcome<RustBrepShape>>,
): Result<Shape, ModelingError> {
  const unwrapped = unwrapBrepDomain(res);
  return unwrapped.ok ? ok(deepFreeze(unwrapped.value as Shape)) : unwrapped;
}

/** Solid boolean operation between two exact B-rep shapes. */
export type BooleanOp = 'union' | 'difference' | 'intersect';

function unwrapShape(
  res: KernelResult<RustBrepDomainOutcome<Shape>>,
): Result<Shape, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(deepFreeze(res.value.value));
}

/** Exact solid boolean (`union`, `difference`, `intersect`) delegated to the Rust/WASM kernel. */
export function booleanSolids(a: Shape, b: Shape, op: BooleanOp): Result<Shape, ModelingError> {
  return unwrapShape(rustBrepBooleanSolids(a, b, op));
}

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

/** One side of an edge: the face's surface, its orientation, and the unit direction into the face across the edge. */
export interface BlendSide {
  readonly surface: Surface;
  readonly reversed: boolean;
  readonly inward: P3;
}

/**
 * The 2D section in which a blend between two analytic faces is solved in closed form.
 * `extrusion`: both faces are invariant along the line edge (planes containing it, cylinders parallel
 * to it); the section is the plane through `origin` normal to `axis`, with basis `x`, `y`.
 * `revolution`: both faces are invariant about the circle edge's axis; section coordinates are
 * (radius, height) in the half plane through `x`, measured from the circle center `origin` along `axis`.
 */
export interface Section {
  readonly family: 'extrusion' | 'revolution';
  readonly origin: P3;
  readonly axis: P3;
  readonly x: P3;
  readonly y: P3;
  /** The edge curve; every blend curve keeps its parameter. */
  readonly edge: Curve;
  readonly a: Element2;
  readonly b: Element2;
  readonly ta: P2;
  readonly tb: P2;
  /** The edge point in section coordinates. */
  readonly at: P2;
}

/**
 * Closed-form blend geometry of one edge: the blend surface with its orientation, the spine (the
 * ball-center path, or the corner for a chamfer) and the two contact curves, all parameterized by the
 * edge parameter. `section` keeps the 2D solution for topology rebuilds.
 */
export interface EdgeBlend {
  readonly family: Section['family'];
  readonly convex: boolean;
  readonly surface: Surface;
  /** The blend face's outward normal is the surface normal flipped. */
  readonly reversed: boolean;
  /** Fillet: ball-center curve, absent when it collapses onto the axis (a sphere cap). Chamfer: the original edge. */
  readonly spine?: Curve;
  readonly contactA: Curve;
  readonly contactB: Curve;
  readonly section: Section;
  /** Section coordinates of the spine (center) and the two contacts. */
  readonly center: P2;
  readonly a: P2;
  readonly b: P2;
}

export interface FilletBoxOptions extends ToleranceOptions {
  /** Box extents [dx, dy, dz], centred on the origin. */
  readonly size: P3;
  /** Constant radius on all 12 edges; must satisfy 0 < 2 r < min(dx, dy, dz). */
  readonly radius: number;
  readonly label?: string;
}

export interface FilletCylinderOptions extends ToleranceOptions {
  readonly radius: number;
  readonly height: number;
  /** Radius of the top and bottom rim fillets; must satisfy 0 < fillet < radius and 2 * fillet < height. */
  readonly fillet: number;
  readonly label?: string;
}

export interface FilletPrismOptions extends ToleranceOptions {
  /** Simple planar polygon in world xy (either winding, >= 3 vertices, no collinear vertices). */
  readonly profile: readonly P2[];
  /** Extrusion height along +z from z = 0. */
  readonly height: number;
  /** Fillet radius per vertex of `profile`; 0 leaves the vertical edge sharp. */
  readonly radii: readonly number[];
  readonly label?: string;
}

function unwrapBrep<T>(res: KernelResult<RustBrepDomainOutcome<T>>): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(res.value.value);
}

function __fillet_unwrapShape(
  res: KernelResult<RustBrepDomainOutcome<Shape>>,
): Result<Shape, ModelingError> {
  const out = unwrapBrep(res);
  return out.ok ? ok(deepFreeze(out.value)) : out;
}

/**
 * The constant-radius rolling-ball fillet of an edge between faces `a` and `b` (sides as seen at edge
 * parameter `t`).
 */
export function filletBetween(
  edge: Curve,
  t: number,
  a: BlendSide,
  b: BlendSide,
  radius: number,
  tol: number,
): Result<EdgeBlend, ModelingError> {
  return unwrapBrep(rustBrepFilletBetween(edge, t, a, b, radius, tol));
}

/** `filletBetween` for edge `e` of a shape. */
export function filletEdgeGeometry(
  shape: Shape,
  e: number,
  radius: number,
): Result<EdgeBlend, ModelingError> {
  if (!Number.isInteger(e) || e < 0) {
    return brepFail('brep-bad-argument', 'a regular edge index', { edge: e });
  }
  return unwrapBrep(rustBrepFilletEdgeGeometry(shape, e, radius));
}

/** A box whose 12 edges are filleted with one constant radius. */
export function filletBox(options: FilletBoxOptions): Result<Shape, ModelingError> {
  return __fillet_unwrapShape(rustBrepFilletBox(options));
}

/** A cylinder whose top and bottom circular rims are rounded by `fillet`. */
export function filletCylinder(options: FilletCylinderOptions): Result<Shape, ModelingError> {
  return __fillet_unwrapShape(rustBrepFilletCylinder(options));
}

/** A prism whose selected vertical edges are rounded by per-vertex radii. */
export function filletPrism(options: FilletPrismOptions): Result<Shape, ModelingError> {
  if (!Array.isArray(options.profile)) {
    return brepFail('brep-bad-argument', 'a profile of at least 3 finite points');
  }
  if (!Array.isArray(options.radii)) {
    return brepFail('brep-bad-argument', 'one radius per profile vertex');
  }
  return __fillet_unwrapShape(rustBrepFilletPrism(options));
}

function __chamfer_unwrapBrep<T>(
  res: KernelResult<RustBrepDomainOutcome<T>>,
): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(res.value.value);
}

/**
 * The equal-distance chamfer of an edge between faces `a` and `b`: the ruled face through the two
 * setback curves at distance `d` from the edge (chord distance on a curved section). Extrusion pairs
 * give a plane; revolution pairs give a plane, cylinder or cone. `center` is the edge point and the
 * spine is the edge itself.
 */
export function chamferBetween(
  edge: Curve,
  t: number,
  a: BlendSide,
  b: BlendSide,
  d: number,
  tol: number,
): Result<EdgeBlend, ModelingError> {
  return __chamfer_unwrapBrep(rustBrepChamferBetween(edge, t, a, b, d, tol));
}

/** `chamferBetween` for edge `e` of a shape. */
export function chamferEdgeGeometry(
  shape: Shape,
  e: number,
  d: number,
): Result<EdgeBlend, ModelingError> {
  if (!Number.isInteger(e) || e < 0) {
    return brepFail('brep-bad-argument', 'a regular edge index', { edge: e });
  }
  return __chamfer_unwrapBrep(rustBrepChamferEdgeGeometry(shape, e, d));
}

function __offset_unwrapBrep<T>(
  res: KernelResult<RustBrepDomainOutcome<T>>,
): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(res.value.value);
}

/**
 * The surface every point of `s` reaches when moved `d` along the oriented outward normal
 * (`reversed` faces flip it). The (u, v) parameterization is kept: point `(u, v)` of the result is
 * the offset of point `(u, v)` of the input, so trims transfer unchanged. A radius that shrinks to
 * zero or below, a torus whose tube reaches its axis, and NURBS (E3) are `model-partial`.
 */
export function offsetSurface(
  s: Surface,
  d: number,
  reversed = false,
): Result<Surface, ModelingError> {
  return __offset_unwrapBrep(rustBrepOffsetSurface(s, d, reversed));
}

export interface RevolveShellOptions extends Omit<RevolveOptions, 'profile'> {
  /**
   * Outer meridian `[radius, z]`: starts on the axis (radius 0), every interior point has radius
   * > 0, and it ends on an open rim (radius > 0). Counter-clockwise in (radius, z) when closed by
   * the axis, so the solid lies on the left of each segment.
   */
  readonly profile: readonly P2[];
  /** Wall thickness, measured inward along the normal of every meridian segment. */
  readonly thickness: number;
}

function __shell_unwrapShape(
  res: KernelResult<RustBrepDomainOutcome<Shape>>,
): Result<Shape, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(deepFreeze(res.value.value));
}

/**
 * Hollow solid of revolution: the outer meridian minus its mitred inward offset, closed by the rim
 * face.
 */
export function revolveShell(options: RevolveShellOptions): Result<Shape, ModelingError> {
  if (!Array.isArray(options.profile)) {
    return brepFail('brep-bad-argument', 'a meridian of at least 3 finite points');
  }
  return __shell_unwrapShape(rustBrepRevolveShell(options));
}
