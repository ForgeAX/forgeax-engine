import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepFilletBetween,
  rustBrepFilletBox,
  rustBrepFilletCylinder,
  rustBrepFilletEdgeGeometry,
  rustBrepFilletPrism,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { BlendSide, Section } from './blend';
import type { ToleranceOptions } from './tolerance';
import { brepFail, type Curve, deepFreeze, type Shape, type Surface } from './types';
import type { P2, P3 } from './vec';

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

function unwrapShape(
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
  return unwrapShape(rustBrepFilletBox(options));
}

/** A cylinder whose top and bottom circular rims are rounded by `fillet`. */
export function filletCylinder(options: FilletCylinderOptions): Result<Shape, ModelingError> {
  return unwrapShape(rustBrepFilletCylinder(options));
}

/** A prism whose selected vertical edges are rounded by per-vertex radii. */
export function filletPrism(options: FilletPrismOptions): Result<Shape, ModelingError> {
  if (!Array.isArray(options.profile)) {
    return brepFail('brep-bad-argument', 'a profile of at least 3 finite points');
  }
  if (!Array.isArray(options.radii)) {
    return brepFail('brep-bad-argument', 'one radius per profile vertex');
  }
  return unwrapShape(rustBrepFilletPrism(options));
}
