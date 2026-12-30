import {
  type Component,
  type ComponentSchema,
  Disabled,
  type EntityHandle,
  type World,
} from '@forgeax/engine-ecs';
import { createStateProjection, type StateProjection } from '@forgeax/engine-ecs/projection';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { AssetHandle, TerrainAsset, TerrainError } from '@forgeax/engine-types';
import { terrainTranslationValid } from '@forgeax/engine-types/internal/terrain-bounds';
import { RigidBody, RigidBodyTypeValue } from './components.js';

export interface TerrainColliderOwner {
  /** Actual entity admission/rebinding; the backend owns shared asset geometry. */
  replace(entity: EntityHandle, asset: number): void;
  remove(entity: EntityHandle): void;
}

type TerrainComponentRef = Component<string, ComponentSchema>;

function failTerrainPose(field: string, expected: string): never {
  throw {
    code: 'terrain-pose-unsupported',
    expected,
    hint: 'use a fixed Terrain with a static RigidBody and supported pose',
    detail: { field },
  } satisfies TerrainError;
}

function validateTerrainAssetHandle(
  world: World,
  rigidBodyType: number,
  assetHandle: AssetHandle<'terrain', TerrainAsset>,
  worldMatrix: Float32Array,
): number {
  if (rigidBodyType !== RigidBodyTypeValue.static) {
    failTerrainPose('RigidBody', 'static terrain physics');
  }
  const assets = world.assets ?? failTerrainPose('asset', 'a loaded TerrainAsset');
  const asset = assets.read<'terrain', TerrainAsset>(assetHandle).unwrap();
  if (asset.kind !== 'terrain') failTerrainPose('asset', 'a loaded TerrainAsset');
  if (!terrainTranslationValid(asset, worldMatrix)) {
    failTerrainPose('Transform', 'finite world bounds, identity rotation and unit scale');
  }
  return Number(assetHandle);
}

function hasTerrainSyncPrerequisites(world: World): boolean {
  return (
    world.components.resolve('Transform') !== undefined &&
    world.components.resolve('GlobalTransform') !== undefined
  );
}

function hasNoTerrainWritesYet(world: World, terrainComponent: TerrainComponentRef): boolean {
  const reader = world[worldRead];
  return reader !== undefined && reader.getComponentEpoch(terrainComponent) === 0;
}

/** Lifecycle/pose work is driven only by the existing ECS mutation projection. */
export function createTerrainHeightfieldSync(
  world: World,
  owner: TerrainColliderOwner,
): () => void {
  const buildProjection = (terrain: TerrainComponentRef): StateProjection =>
    createStateProjection(
      world,
      [terrain, RigidBody, Transform, GlobalTransform, Disabled],
      [terrain],
    );
  const createQuery = (terrain: TerrainComponentRef) =>
    world.query({ read: [terrain, RigidBody, Transform, GlobalTransform] }).unwrap();

  let terrainComponent = world.components.resolve('Terrain') as TerrainComponentRef | undefined;
  let projection = terrainComponent === undefined ? undefined : buildProjection(terrainComponent);
  let query: ReturnType<typeof createQuery> | undefined;
  const accepted = new Map<number, EntityHandle>();

  return () => {
    const resolvedTerrain = world.components.resolve('Terrain') as TerrainComponentRef | undefined;
    if (resolvedTerrain !== undefined && terrainComponent === undefined) {
      terrainComponent = resolvedTerrain;
      projection = buildProjection(terrainComponent);
    }
    const registered = resolvedTerrain !== undefined && hasTerrainSyncPrerequisites(world);
    if (accepted.size === 0) {
      if (!registered || terrainComponent === undefined) return;
      if (hasNoTerrainWritesYet(world, terrainComponent)) return;
    }
    if (terrainComponent === undefined || projection === undefined) return;
    if (registered && query === undefined) query = createQuery(terrainComponent);
    const batch = projection.read();
    for (const index of batch.indices) {
      const entity = projection.entity(index);
      const previous = accepted.get(index);
      const row = entity === undefined || !registered ? undefined : query?.at(entity);
      if (previous !== undefined && (previous !== entity || row === undefined)) {
        owner.remove(previous);
        accepted.delete(index);
      }
      if (row === undefined) continue;
      const assetHandle = validateTerrainAssetHandle(
        world,
        row.get(RigidBody).type,
        row.get(terrainComponent).asset as AssetHandle<'terrain', TerrainAsset>,
        row.get(GlobalTransform).world,
      );
      owner.replace(row.entity, assetHandle);
      accepted.set(index, row.entity);
    }
    batch.accept();
  };
}
