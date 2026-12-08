import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepPipeElbow,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { ToleranceOptions } from './tolerance';
import { deepFreeze, type Shape } from './types';

export interface PipeElbowOptions extends ToleranceOptions {
  /** Centreline bend radius about the z axis; must exceed `outer`. */
  readonly bend: number;
  /** Outer tube radius. */
  readonly outer: number;
  /** Bore radius, 0 < inner < outer. */
  readonly inner: number;
  /** Length of each straight leg measured from the bend tangent point. */
  readonly leg: number;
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

/** A hollow 90 degree pipe elbow in the xy plane. */
export function pipeElbow(options: PipeElbowOptions): Result<Shape, ModelingError> {
  return unwrapShape(rustBrepPipeElbow(options));
}
