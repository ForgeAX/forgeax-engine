import type { SkinJointResolver } from '@forgeax/engine-assets-runtime';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  Skin,
  SkinAssetUnresolvedError,
  SkinJointPathUnresolvedError,
} from '@forgeax/engine-geometry/skinning';
import { collectSubtree, Name } from '@forgeax/engine-scene';
export function postSpawnResolveJoints(
  world: World,
  resolver: SkinJointResolver,
  spawnRoot: EntityHandle,
): { ok: true } | { ok: false; error: SkinJointPathUnresolvedError | SkinAssetUnresolvedError } {
  const subtree = collectSubtree(world, spawnRoot),
    nameIndex = new Map<string, number[]>();
  const nameQuery = world.query({ read: [Name] });
  if (nameQuery.ok) {
    for (const row of nameQuery.value) {
      if (!subtree.has(row.entity as number)) continue;
      const nameVal = world.get(row.entity, Name).unwrap().value;
      const list = nameIndex.get(nameVal) ?? [];
      list.push(row.entity);
      nameIndex.set(nameVal, list);
    }
  }
  const skinQuery = world.query({ read: [Skin] });
  if (!skinQuery.ok) return { ok: true };
  for (const queryRow of skinQuery.value) {
    const entity = queryRow.entity;
    if (!subtree.has(entity as number)) continue;
    const read = world[worldRead];
    if ((read.getArrayLength(entity, Skin, 'joints') as number) > 0) continue;
    const skeletonHandle = read.getFieldValue(entity, Skin, 'skeleton') as number;
    const skinAsset = resolver.resolveSkinAsset(skeletonHandle);
    if (skinAsset === undefined) {
      return {
        ok: false,
        error: new SkinAssetUnresolvedError(entity, skeletonHandle),
      };
    }
    const jointEntityList: number[] = [];
    for (const jointPath of skinAsset.jointPaths) {
      const pathSegments = jointPath.split('/').filter(Boolean);
      if (pathSegments.length === 0) continue;
      const leafName = pathSegments[pathSegments.length - 1];
      if (leafName === undefined) continue;
      const nameMatches = nameIndex.get(leafName);
      if (nameMatches === undefined || nameMatches.length === 0) {
        return {
          ok: false,
          error: new SkinJointPathUnresolvedError(entity, pathSegments, pathSegments.length - 1),
        };
      }
      if (nameMatches.length > 1) {
        console.warn(
          `[Skin] same-name sibling: "${leafName}" matches ${nameMatches.length} entities ` +
            `within spawn subtree of root ${spawnRoot}; using first-match (entity ${nameMatches[0]}) per D-6a`,
        );
      }
      jointEntityList.push(nameMatches[0] as number);
    }
    world.set(entity, Skin, {
      joints: new Uint32Array(jointEntityList),
    } as never);
  }
  return { ok: true };
}
