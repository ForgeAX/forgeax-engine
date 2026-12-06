import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepTub,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { ToleranceOptions } from './tolerance';
import { deepFreeze, type Shape } from './types';

export interface TubOptions extends ToleranceOptions {
  /** Outer rectangle as [xmin, ymin, xmax, ymax] in the world xy plane. */
  readonly outer: readonly [number, number, number, number];
  /** Outer height from z = 0 to z = height; the top is open. */
  readonly height: number;
  /** Wall thickness per side: [xmin, ymin, xmax, ymax] inward offsets. A zero side is not allowed. */
  readonly walls: readonly [number, number, number, number];
  /** Floor thickness measured up from z = 0. */
  readonly floor: number;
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

/** A rectangular open-top tub with an independent thickness on each of its four walls. */
export function tub(options: TubOptions): Result<Shape, ModelingError> {
  return unwrapShape(rustBrepTub(options));
}
