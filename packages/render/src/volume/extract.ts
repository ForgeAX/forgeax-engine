import { ok, type Result } from '@forgeax/engine-types';
import { type VolumeError, VolumeOwnerBudgetExceededError } from '../errors/render';
import {
  MAX_VOLUMETRIC_FOG_OWNERS,
  type ValidatedVolumetricFog,
  type VolumetricFogAuthoring,
  validateVolumetricFog,
} from './component';

export type VolumetricFogExtract =
  | { readonly status: 'off' }
  | {
      readonly status: 'available';
      /** Integrated owners in input order, at most `MAX_VOLUMETRIC_FOG_OWNERS`. */
      readonly fogs: readonly ValidatedVolumetricFog[];
      /** Input position of each integrated owner. */
      readonly kept: readonly number[];
      /** Present only when the input exceeded the budget. */
      readonly budget?: VolumeOwnerBudgetExceededError;
    };

/**
 * Screen contribution of a box seen from `eye`: its bounding radius squared
 * over the squared distance to the box plus that radius, in (0, 1]. A camera
 * inside the box scores 1. Like Unreal's screen size, it ranks a large near
 * medium above a small far one without a per-view projection.
 */
export function volumetricFogImportance(
  bounds: VolumetricFogAuthoring['bounds'],
  eye: ArrayLike<number>,
): number {
  let radiusSquared = 0;
  let distanceSquared = 0;
  for (let axis = 0; axis < 3; axis++) {
    const min = bounds.min[axis] as number;
    const max = bounds.max[axis] as number;
    const half = (max - min) / 2;
    radiusSquared += half * half;
    const position = eye[axis] as number;
    const outside = position < min ? min - position : position > max ? position - max : 0;
    distanceSquared += outside * outside;
  }
  return radiusSquared / (distanceSquared + radiusSquared || 1);
}

/** Input positions of the `budget` most important owners, in input order. */
function rankedOwners(
  inputs: readonly VolumetricFogAuthoring[],
  eye: ArrayLike<number> | undefined,
  budget: number,
): number[] {
  const order = inputs.map((_, index) => index);
  if (eye !== undefined) {
    const score = inputs.map((input) => volumetricFogImportance(input.bounds, eye));
    // Stable: equal scores keep input order, so an unchanged scene keeps its set.
    order.sort((a, b) => (score[b] as number) - (score[a] as number) || a - b);
  }
  return order.slice(0, budget).sort((a, b) => a - b);
}

/**
 * Validate every owner (atomically, as before) and select the integrated set.
 * Over budget, the `MAX_VOLUMETRIC_FOG_OWNERS` most important owners seen from
 * `eye` render and `budget` carries the warning; without an eye the first owners
 * in input order render.
 */
export function extractVolumetricFog(
  inputs: readonly VolumetricFogAuthoring[],
  eye?: ArrayLike<number>,
): Result<VolumetricFogExtract, VolumeError> {
  if (inputs.length === 0) return ok({ status: 'off' });
  const validated: ValidatedVolumetricFog[] = [];
  for (const input of inputs) {
    const checked = validateVolumetricFog(input);
    if (!checked.ok) return checked;
    validated.push(checked.value);
  }
  if (inputs.length <= MAX_VOLUMETRIC_FOG_OWNERS)
    return ok({ status: 'available', fogs: validated, kept: validated.map((_, index) => index) });
  const kept = rankedOwners(inputs, eye, MAX_VOLUMETRIC_FOG_OWNERS);
  const keptSet = new Set(kept);
  const dropped = inputs.map((_, index) => index).filter((index) => !keptSet.has(index));
  return ok({
    status: 'available',
    fogs: kept.map((index) => validated[index] as ValidatedVolumetricFog),
    kept,
    budget: new VolumeOwnerBudgetExceededError(inputs.length, MAX_VOLUMETRIC_FOG_OWNERS, dropped),
  });
}
