import type { World } from '@forgeax/engine-ecs';
import { PhysicsWorldResource } from '@forgeax/engine-physics';
import type { DynamicGeometryCandidate } from '@forgeax/engine-render';

/**
 * Validate physics-coupled derived geometry admission before drawing a World.
 * Kept isolated from `kernel-compat-surface-helpers.ts` so non-physics callers do
 * not statically import `@forgeax/engine-physics`.
 */
export function validateWorldPhysicsForDraw(
  world: World,
  pending: readonly DynamicGeometryCandidate[] | undefined,
): boolean {
  if (!world.hasResource(PhysicsWorldResource)) return true;
  const physics = world.getResource(PhysicsWorldResource);
  if (physics.getDerivedRecoveryState?.() === 'rebuild-required') return false;
  if (pending !== undefined) {
    for (const candidate of pending) {
      const pe = candidate.physicsEntity;
      if (pe !== undefined && physics.getDerivedAdmission?.(pe) !== undefined) {
        return false;
      }
    }
  }
  return true;
}
