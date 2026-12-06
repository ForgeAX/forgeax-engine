import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepDraftedPrism,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { ToleranceOptions } from './tolerance';
import { brepFail, deepFreeze, type Shape } from './types';
import type { P2 } from './vec';

export interface DraftedPrismOptions extends ToleranceOptions {
  /** Convex outline in the world xy plane, either winding, without collinear vertices. */
  readonly profile: readonly P2[];
  /** Extent along +z from the bottom face at z = 0. */
  readonly height: number;
  /** Draft angle from the z axis in radians, 0 <= angle < pi/2. Sides lean inward as they rise. */
  readonly angle: number;
  readonly label?: string;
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
 * A convex prism whose side faces are tilted inward by a draft angle. The bottom face is the
 * profile at z = 0; the top face is the profile mitred inward by `height * tan(angle)`, so each
 * side is a plane through its bottom edge and its inward-shifted top edge.
 */
export function draftedPrism(options: DraftedPrismOptions): Result<Shape, ModelingError> {
  if (!Array.isArray(options.profile)) {
    return brepFail('brep-bad-argument', 'profile of at least 3 points');
  }
  return unwrapShape(rustBrepDraftedPrism(options));
}
