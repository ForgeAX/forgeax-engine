import type { World } from '@forgeax/engine-ecs';
import type { DynamicGeometryCandidate } from '@forgeax/engine-render';
import { getPhysicsDomainHooks } from '@forgeax/engine-types/internal/domain-hooks';

/**
 * Validate physics-coupled derived geometry admission before drawing a World.
 * Delegates through the inverted physics domain hook so runtime has zero
 * static dependency on `@forgeax/engine-physics`.
 */
export function validateWorldPhysicsForDraw(
  world: World,
  pending: readonly DynamicGeometryCandidate[] | undefined,
): boolean {
  const hooks = getPhysicsDomainHooks();
  return hooks === undefined ? true : hooks.validateWorldPhysicsForDraw(world, pending);
}
