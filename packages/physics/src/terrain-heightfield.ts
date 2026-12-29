import { Disabled, type EntityHandle, type World } from '@forgeax/engine-ecs';
import { createStateProjection } from '@forgeax/engine-ecs/projection';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { Terrain, terrainTranslationValid } from '@forgeax/engine-terrain';
import type { TerrainAsset, TerrainError } from '@forgeax/engine-types';
import { RigidBody, RigidBodyTypeValue } from './components.js';

export interface TerrainColliderOwner {
  /** Actual entity admission/rebinding; the backend owns shared asset geometry. */
  replace(entity: EntityHandle, asset: number): void;
  remove(entity: EntityHandle): void;
}

/** Lifecycle/pose work is driven only by the existing ECS mutation projection. */
export function createTerrainHeightfieldSync(
  world: World,
  owner: TerrainColliderOwner,
): () => void {
  const projection = createStateProjection(
    world,
    [Terrain, RigidBody, Transform, GlobalTransform, Disabled],
    [Terrain],
  );
  const accepted = new Map<number, EntityHandle>();
  const createQuery = () =>
    world.query({ read: [Terrain, RigidBody, Transform, GlobalTransform] }).unwrap();
  let query: ReturnType<typeof createQuery> | undefined;
  return () => {
    const registered =
      world.components.resolve('Terrain') !== undefined &&
      world.components.resolve('Transform') !== undefined &&
      world.components.resolve('GlobalTransform') !== undefined;
    if (accepted.size === 0) {
      if (!registered) return;
      const reader = world[worldRead];
      if (reader !== undefined && reader.getComponentEpoch(Terrain) === 0) return;
    }
    if (registered && query === undefined) query = createQuery();
    const batch = projection.read();
    const indices = batch.indices;
    for (let i = 0; i < indices.length; i++) {
      const index = indices[i] as number;
      const entity = projection.entity(index);
      const previous = accepted.get(index);
      const row = entity === undefined || !registered ? undefined : query?.at(entity);
      if (previous !== undefined && (previous !== entity || row === undefined)) {
        owner.remove(previous);
        accepted.delete(index);
      }
      if (row === undefined) continue;
      const fail = (field: string, expected: string): never => {
        throw {
          code: 'terrain-pose-unsupported',
          expected,
          hint: 'use a fixed Terrain with a static RigidBody and supported pose',
          detail: { field },
        } satisfies TerrainError;
      };
      if (row.get(RigidBody).type !== RigidBodyTypeValue.static)
        fail('RigidBody', 'static terrain physics');
      const handle = row.get(Terrain).asset;
      const assets = world.assets ?? fail('asset', 'a loaded TerrainAsset');
      const asset = assets.read<'terrain', TerrainAsset>(handle).unwrap();
      if (asset.kind !== 'terrain') fail('asset', 'a loaded TerrainAsset');
      if (!terrainTranslationValid(asset, row.get(GlobalTransform).world))
        fail('Transform', 'finite world bounds, identity rotation and unit scale');
      owner.replace(row.entity, Number(handle));
      accepted.set(index, row.entity);
    }
    batch.accept();
  };
}
