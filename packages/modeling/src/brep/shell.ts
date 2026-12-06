import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepRevolveShell,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { RevolveOptions } from './build';
import { brepFail, deepFreeze, type Shape } from './types';
import type { P2 } from './vec';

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

/**
 * Hollow solid of revolution: the outer meridian minus its mitred inward offset, closed by the rim
 * face.
 */
export function revolveShell(options: RevolveShellOptions): Result<Shape, ModelingError> {
  if (!Array.isArray(options.profile)) {
    return brepFail('brep-bad-argument', 'a meridian of at least 3 finite points');
  }
  return unwrapShape(rustBrepRevolveShell(options));
}
