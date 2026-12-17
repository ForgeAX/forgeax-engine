import {
  MAX_SHADOW_CAPSULES_PER_SKELETON,
  SHADOW_CAPSULE_STRIDE,
  type ShadowCapsuleSet,
} from '@forgeax/engine-types';

/** Already-admitted static author facts, owned by the ordinary Scene slot. */
export interface SkinBindingInput {
  readonly skeleton: number;
  readonly joints: readonly number[];
  readonly affinePoint?: boolean;
}

/** Static Skeleton admission facts; the GPU rows store representable f32 values. */
export function skeletonDefinitionValid(
  count: number,
  inverseBinds: Float32Array,
  capsules?: ShadowCapsuleSet,
): boolean {
  if (!Number.isSafeInteger(count) || count <= 0 || inverseBinds.length !== count * 16)
    return false;
  for (const value of inverseBinds)
    if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value))) return false;
  if (capsules === undefined) return true;
  const { joints, shapes } = capsules;
  if (
    !(joints instanceof Uint16Array) ||
    !(shapes instanceof Float32Array) ||
    joints.length > MAX_SHADOW_CAPSULES_PER_SKELETON ||
    shapes.length !== joints.length * SHADOW_CAPSULE_STRIDE
  )
    return false;
  for (const joint of joints) if (joint >= count) return false;
  for (let lane = 0; lane < shapes.length; lane++) {
    const value = Math.fround(shapes[lane] as number);
    if (!Number.isFinite(value) || (lane % SHADOW_CAPSULE_STRIDE === 6 && !(value > 0)))
      return false;
  }
  return true;
}
