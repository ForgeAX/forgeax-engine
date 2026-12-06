import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepOffsetSurface,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { Surface } from './types';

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
  return unwrapBrep(rustBrepOffsetSurface(s, d, reversed));
}
