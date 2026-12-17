import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { vec3 } from '@forgeax/engine-math';
import { PhysicsWorldResource, type RaycastOptions } from '@forgeax/engine-physics';
import type { RigGroundQuery } from './rig-feet';

/**
 * A ground query over the World's 3D physics: one ray cast per placed foot through
 * `PhysicsWorld.raycast`. Exclude the character's own bodies. The physics backend
 * allocates its hit result; the rig stage itself allocates nothing.
 */
export function physicsGroundQuery(
  world: World,
  options: { readonly exclude?: readonly EntityHandle[]; readonly filterMask?: number } = {},
): RigGroundQuery {
  const origin = vec3.create();
  const direction = vec3.create();
  const raycastOptions: RaycastOptions | undefined =
    options.exclude === undefined
      ? undefined
      : { excludeEntities: options.exclude.map((entity) => entity as number) };
  return {
    cast(ray, hit) {
      if (!world.hasResource(PhysicsWorldResource)) return false;
      const physics = world.getResource(PhysicsWorldResource);
      for (let i = 0; i < 3; i++) {
        origin[i] = ray[i] as number;
        direction[i] = ray[3 + i] as number;
      }
      const result = physics.raycast(
        origin,
        direction,
        ray[6] as number,
        options.filterMask,
        raycastOptions,
      );
      if (result === undefined) return false;
      hit[0] = result.timeOfImpact;
      hit[1] = result.normal[0] as number;
      hit[2] = result.normal[1] as number;
      hit[3] = result.normal[2] as number;
      return true;
    },
  };
}
