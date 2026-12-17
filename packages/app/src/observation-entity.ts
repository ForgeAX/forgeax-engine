import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { ChildOf, Name } from '@forgeax/engine-scene';

export function observationEntityName(world: World, entity: EntityHandle): string | undefined {
  const name = world.get(entity, Name);
  return name.ok ? name.value.value : undefined;
}

export function observationEntityParent(
  world: World,
  entity: EntityHandle,
): EntityHandle | undefined {
  const parent = world.get(entity, ChildOf);
  return parent.ok ? ((parent.value.parent ?? undefined) as EntityHandle | undefined) : undefined;
}
