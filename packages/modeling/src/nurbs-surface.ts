import { err, type Result } from '@forgeax/engine-types';
import {
  rustNurbsSurfaceCompatible,
  rustNurbsSurfaceElevate,
  rustNurbsSurfaceExtend,
  rustNurbsSurfaceFrame,
  rustNurbsSurfaceInsertKnot,
  rustNurbsSurfaceNormalize,
  rustNurbsSurfaceRefine,
  rustNurbsSurfaceReverse,
  rustNurbsSurfaceSplit,
} from '@forgeax/modeling-kernel';
import { type ModelingError, modelingError } from './errors';
import type { Tuple3 } from './geom';
import {
  type NurbsSurface,
  surfaceDomain,
  surfacePoint,
  unwrapNurbsOrThrow,
  unwrapNurbsResult,
} from './nurbs';

/**
 * Surface algebra (The NURBS Book chapter 5 applied per direction): knot insertion,
 * refinement, degree elevation, isoparametric split, extension and compatibility. Every
 * operation except `extend` keeps the shape exactly; each acts on the control lines
 * running along one parameter direction and leaves the other direction untouched.
 */
export type SurfaceDirection = 'u' | 'v';

/** A boundary of a patch: `u0` is the isoparm u = u-min (it runs along v). */
export const PATCH_SIDES = ['u0', 'u1', 'v0', 'v1'] as const;
export type PatchSide = (typeof PATCH_SIDES)[number];
export const OPPOSITE_SIDE: Readonly<Record<PatchSide, PatchSide>> = {
  u0: 'u1',
  u1: 'u0',
  v0: 'v1',
  v1: 'v0',
};

/** Cross-edge derivative order for each supported geometric continuity grade. */
export const CONTINUITY_ORDER = { G0: 0, G1: 1, G2: 2, G3: 3 } as const;
export type Continuity = keyof typeof CONTINUITY_ORDER;

/** Bring a side to the start of `axis`, or undo that frame when returning an edited control net. */
export function frameSurface(
  s: NurbsSurface,
  side: PatchSide,
  axis: SurfaceDirection,
  inverse = false,
): NurbsSurface {
  return unwrapNurbsOrThrow(rustNurbsSurfaceFrame(s, side, axis, inverse)) as NurbsSurface;
}

/** Parameters (u, v) of normalized position `f` along a side. */
export function sideParameters(s: NurbsSurface, side: PatchSide, f: number): [number, number] {
  const [[u0, u1], [v0, v1]] = surfaceDomain(s);
  const u = u0 + (u1 - u0) * f;
  const v = v0 + (v1 - v0) * f;
  switch (side) {
    case 'u0':
      return [u0, v];
    case 'u1':
      return [u1, v];
    case 'v0':
      return [u, v0];
    case 'v1':
      return [u, v1];
  }
}

export function sidePoint(s: NurbsSurface, side: PatchSide, f: number): Tuple3 {
  const [u, v] = sideParameters(s, side, f);
  return surfacePoint(s, u, v);
}

export interface ExtendOptions {
  /**
   * 'G2' (default) continues the boundary span's own polynomial, so the extension is as
   * smooth as the patch; 'G1' continues along the cross-boundary tangent (ruled).
   */
  readonly continuity?: 'G1' | 'G2';
}

function invalid(expected: string, detail: Record<string, unknown> = {}): ModelingError {
  return modelingError('model-invalid-argument', expected, detail);
}

/** Insert knot `t` along `dir` up to `times` times (multiplicity stops at the degree). */
export function surfaceInsertKnot(
  s: NurbsSurface,
  dir: SurfaceDirection,
  t: number,
  times = 1,
): Result<NurbsSurface, ModelingError> {
  return unwrapNurbsResult(rustNurbsSurfaceInsertKnot(s, dir, t, times)) as Result<
    NurbsSurface,
    ModelingError
  >;
}

/** Insert every knot of the non-decreasing list `knots` along `dir` that is missing. */
export function surfaceRefine(
  s: NurbsSurface,
  dir: SurfaceDirection,
  knots: readonly number[],
): Result<NurbsSurface, ModelingError> {
  if (!Array.isArray(knots)) {
    return err(invalid('knots is a non-decreasing list inside the domain', { dir }));
  }
  return unwrapNurbsResult(rustNurbsSurfaceRefine(s, dir, knots)) as Result<
    NurbsSurface,
    ModelingError
  >;
}

/**
 * Raise the degree along `dir` by `by` exactly (A5.9 on each line; end knots are
 * clamped first). Interior knots keep their multiplicity plus `by`.
 */
export function surfaceElevate(
  s: NurbsSurface,
  dir: SurfaceDirection,
  by = 1,
): Result<NurbsSurface, ModelingError> {
  return unwrapNurbsResult(rustNurbsSurfaceElevate(s, dir, by)) as Result<
    NurbsSurface,
    ModelingError
  >;
}

/**
 * Split at the isoparm `dir` = `t` (strictly inside the domain) into the part before and
 * the part after. Both keep the original parametrization; they are one polynomial, so
 * the seam is exactly as smooth as the patch there.
 */
export function surfaceSplit(
  s: NurbsSurface,
  dir: SurfaceDirection,
  t: number,
): Result<readonly [NurbsSurface, NurbsSurface], ModelingError> {
  return unwrapNurbsResult(rustNurbsSurfaceSplit(s, dir, t)) as Result<
    readonly [NurbsSurface, NurbsSurface],
    ModelingError
  >;
}

/** The same surface with `dir` reversed (its normal flips); the domain stays the same interval. */
export function surfaceReverse(s: NurbsSurface, dir: SurfaceDirection): NurbsSurface {
  return unwrapNurbsOrThrow(rustNurbsSurfaceReverse(s, dir)) as NurbsSurface;
}

/** The same surface with clamped knots and domain [0, 1] along `dir`. */
export function surfaceNormalize(s: NurbsSurface, dir: SurfaceDirection): NurbsSurface {
  return unwrapNurbsOrThrow(rustNurbsSurfaceNormalize(s, dir)) as NurbsSurface;
}

/**
 * Make surfaces compatible along `dir`: domain [0, 1], one degree (the highest) and one
 * knot vector (the union), each exactly the same shape as before.
 */
export function surfaceCompatible(
  surfaces: readonly NurbsSurface[],
  dir: SurfaceDirection,
): Result<NurbsSurface[], ModelingError> {
  if (!Array.isArray(surfaces)) {
    return err(invalid('compatible takes at least one surface', {}));
  }
  return unwrapNurbsResult(rustNurbsSurfaceCompatible(surfaces, dir)) as Result<
    NurbsSurface[],
    ModelingError
  >;
}

/**
 * Extend the patch past `side` by about `length` meters (the mean distance between the
 * old and the new side). The original domain keeps its shape; the new domain grows by
 * the extension's parameter length.
 */
export function surfaceExtend(
  s: NurbsSurface,
  side: PatchSide,
  length: number,
  options: ExtendOptions = {},
): Result<NurbsSurface, ModelingError> {
  return unwrapNurbsResult(rustNurbsSurfaceExtend(s, side, length, options)) as Result<
    NurbsSurface,
    ModelingError
  >;
}
