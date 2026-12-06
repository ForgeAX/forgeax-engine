import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepHousing,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import { deepFreeze, type Shape } from './types';

export interface HousingOptions {
  /** Base box size [x, y, z], centred on the origin. */
  readonly size: readonly [number, number, number];
  /** Boss on the top and bottom of the base at this x position, centred on y = 0. */
  readonly bossX: number;
  readonly bossRadius: number;
  /** Total boss height; the boss is raised to z = H/2 and must extend past both faces. */
  readonly bossHeight: number;
  /** Through-bore at the same x position as the boss. */
  readonly boreRadius: number;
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

/** A rectangular base with one cylindrical boss unioned on and one through-bore cut through it. */
export function housing(options: HousingOptions): Result<Shape, ModelingError> {
  return unwrapShape(rustBrepHousing(options));
}
