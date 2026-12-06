import { err, ok, type Result } from '@forgeax/engine-types';
import { rustNurbsOffsetSurface } from '@forgeax/modeling-kernel';
import { type ModelingError, modelingError } from './errors';
import { type NurbsSurface, unwrapNurbsResult } from './nurbs';

/** Approximation controls for a free-form surface offset. */
export interface OffsetSurfaceOptions {
  /** Largest independently measured offset error in meters (default 1e-5). */
  readonly tolerance?: number;
  /** Maximum fitted control points in u and v (default [32, 32]). */
  readonly maxNet?: readonly [number, number];
}

/** Fitted offset and independently measured geometric error. */
export interface OffsetSurfaceResult {
  /** The output knot domains map affinely to the input domains, preserving parameter correspondence. */
  readonly surface: NurbsSurface;
  /** Largest of the off-grid pointwise and true-distance errors, in meters. */
  readonly max: number;
  /** RMS of off-grid pointwise errors, including true-distance checks at the independent subset. */
  readonly rms: number;
  readonly net: readonly [number, number];
  /** True when the independent off-grid maximum is no greater than the requested tolerance. */
  readonly converged: boolean;
  /** Smallest sampled radius on the side toward which the offset moves; Infinity when none exists. */
  readonly minRadius: number;
}

/** Fit the exact normal offset of a NURBS patch, rejecting sampled focal-distance folds. */
export function offsetSurface(
  s: NurbsSurface,
  distance: number,
  options: OffsetSurfaceOptions = {},
): Result<OffsetSurfaceResult, ModelingError> {
  if (
    options.maxNet !== undefined &&
    (!Array.isArray(options.maxNet) || options.maxNet.length !== 2)
  ) {
    return err(
      modelingError(
        'model-invalid-argument',
        'maxNet holds two integers >= the surface degrees + 1',
        { maxNet: options.maxNet },
      ),
    );
  }
  const res = unwrapNurbsResult(rustNurbsOffsetSurface(s, distance, options)) as Result<
    OffsetSurfaceResult,
    ModelingError
  >;
  if (!res.ok || distance !== 0) return res;
  return ok({ ...res.value, surface: s });
}
