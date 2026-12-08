import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustFfDomainOutcome,
  type RustFfErrorPayload,
  rustFfBlendSurfaces,
  rustFfResolveBlends,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from './errors';
import { kernelErrorToModelingError } from './mesh-store-rust';
import type { NurbsSurface } from './nurbs';
import type { PatchSide } from './nurbs-surface';
import type { OpDiagnostic } from './ops';
import type { Point2 } from './primitives';
import type { SurfacePatch } from './surface';

/**
 * Surface fillet and blend: a rolling-ball blend between two
 * patches that meet at a crease along a shared side. The ball of the given radius
 * touches both patches in each station plane across the edge; the blend's sections
 * leave each patch tangent (G1, a cubic close to the circular arc) or also matching its
 * cross curvature (G2, a quintic). Both patches stay exactly as given: each gets a trim
 * region in its own domain up to its contact curve, and `m.surface` welds the blend's
 * contact sides to those trim edges.
 */
export interface BlendOptions {
  /**
   * Ball radius in meters: constant, or `[t, radius]` stations along the edge (t from 0
   * to 1 along `a`'s side, linear between them). Leading and trailing stations may be 0:
   * the blend then covers only the range between the last leading and the first trailing
   * zero, and runs out at a zero end (that segment eases with a C2 cubic step, so the contact
   * curves leave the crease with G2). A zero between positive stations is rejected.
   */
  readonly radius: number | readonly (readonly [number, number])[];
  /** G1 (default) or G2 at both contact curves. */
  readonly continuity?: 'G1' | 'G2';
  /** The shared sides; default found by matching side end and middle points. */
  readonly sides?: readonly [PatchSide, PatchSide];
  /** Stations across the blended range (default 17, 4 to 129); the rest of the side gets the same spacing. */
  readonly stations?: number;
  /**
   * Control points of the blend along the blended range; the rest of the side gets the same
   * density. Default adaptive: 8, 12, 16 ... (stations raised to 2 x controlPoints + 1, at most
   * 129) until `gap` is at most `tolerance / 2`.
   */
  readonly controlPoints?: number;
  /** Distance within which the two sides coincide (default 1e-5 m); half of it bounds the adaptive `gap`. */
  readonly tolerance?: number;
}

export interface BlendResult {
  /**
   * Region of `a` the blend replaces, in `a`'s normalized domain: the strip from its contact
   * curve to the shared side, closed 1e-3 outside the domain (a `{ uv }` trim outline,
   * counter-clockwise). A run-out end closes at the side in a cusp.
   */
  readonly trimA: readonly Point2[];
  readonly trimB: readonly Point2[];
  /**
   * u along the edge over the blended range (`[t0, t1]` of `a`'s side), v from the contact
   * curve on `a` (v = 0) to the one on `b`; a run-out end collapses to one point.
   */
  readonly blend: NurbsSurface;
  /** Distance of the contact curves from the edge (min, max over the stations; 0 with a run-out). */
  readonly setback: readonly [number, number];
  /** Largest distance of the blend's contact sides from the trim edges on `a` and `b` (257 samples each). */
  readonly gap: number;
  readonly sides: readonly [PatchSide, PatchSide];
}

/** A fillet between two named patches of one `m.surface` call. */
export interface SurfaceBlend extends BlendOptions {
  /** Patch names (`SurfacePatch.name`) of the two patches; each name unique in the call. */
  readonly between: readonly [string, string];
  /** Patch name of the blend (default `blend`). */
  readonly name?: string;
}

/**
 * A setback corner: the named blends (n >= 3) meet at one vertex. The strips
 * of each face up to the isoparms `setback` beyond the widest contact from the vertex are
 * blended as usual (exact pieces of the face); each face keeps its surface and trims the
 * strips' contact regions and its corner square, and the n-sided hole (face isoparm + blend
 * end section + face isoparm per side) is filled with n quads by `nurbs.surface.fillN`.
 */
export interface SurfaceCorner {
  /** Names (`SurfaceBlend.name`) of the blends meeting at the vertex; each has a constant radius. */
  readonly blends: readonly string[];
  /** Distance the blends stop short of where their contacts would cross, meters (> 0). */
  readonly setback: number;
  /** To the faces and blends (default 'G1'). */
  readonly continuity?: 'G1' | 'G2';
  /** Patch name prefix of the quads, named `${name}-${k}` (default 'corner'). */
  readonly name?: string;
}

function ffErrorToModelingError(error: RustFfErrorPayload): ModelingError {
  return modelingError(
    error.code as ModelingErrorCode,
    error.expected || error.message,
    error.detail,
    error.hint ?? undefined,
  );
}

function unwrapFf<T>(res: KernelResult<RustFfDomainOutcome<T>>): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(ffErrorToModelingError(res.value.error));
  return ok(res.value.value);
}

/** Fillet the crease where `a` and `b` share a side (see the module comment). */
export function blendSurfaces(
  a: NurbsSurface,
  b: NurbsSurface,
  options: BlendOptions,
): Result<BlendResult, ModelingError> {
  return unwrapFf(rustFfBlendSurfaces(a, b, options));
}

/**
 * Apply `corners`, then `blends` (except those the corners build) to a patch list in order:
 * each blend adds its trim region to its two patches, whose surfaces stay as given, and
 * appends the blend patch (with the first patch's `flip`). A blend whose adaptive fit stops
 * above `tolerance / 2` (64 control points, or a fairer fit kept) reports a `warn` in
 * `diagnostics`.
 */
export function resolveBlends(
  patches: readonly SurfacePatch[],
  blends: readonly SurfaceBlend[],
  corners: readonly SurfaceCorner[] = [],
  diagnostics: OpDiagnostic[] = [],
): Result<
  { readonly patches: SurfacePatch[]; readonly reports: readonly Record<string, unknown>[] },
  ModelingError
> {
  const res = unwrapFf(rustFfResolveBlends(patches, blends, corners));
  if (!res.ok) return res;
  for (const diag of res.value.diagnostics) diagnostics.push(diag);
  const outPatches: SurfacePatch[] = res.value.patches.map((p, k) =>
    k < patches.length ? { ...p, surface: (patches[k] as SurfacePatch).surface } : p,
  );
  return ok({
    patches: outPatches,
    reports: res.value.reports as unknown as readonly Record<string, unknown>[],
  });
}
