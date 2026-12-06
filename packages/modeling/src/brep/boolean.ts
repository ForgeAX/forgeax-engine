import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepBooleanSolids,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import { deepFreeze, type Shape } from './types';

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
