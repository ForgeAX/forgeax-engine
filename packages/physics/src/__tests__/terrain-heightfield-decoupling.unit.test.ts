import { defineComponent, World } from '@forgeax/engine-ecs';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { type AssetHandle, ok, type TerrainAsset } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { RigidBody, RigidBodyTypeValue } from '../components.js';
import { createTerrainHeightfieldSync } from '../terrain-heightfield.js';

const MockTerrain = defineComponent('Terrain', {
  asset: { type: 'asset<terrain>' },
});

function createMockTerrainAsset(): TerrainAsset {
  return {
    kind: 'terrain',
    columns: 2,
    rows: 2,
    subsectionVertices: 2,
    spacing: 1,
    heightRange: [0, 5],
  } as unknown as TerrainAsset;
}

function identityMat4(): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

function attachMockTerrainAsset(world: World, handle: number, asset: TerrainAsset): void {
  Object.defineProperty(world, 'assets', {
    configurable: true,
    value: {
      validate: () => ok(undefined),
      retain: () => ok(undefined),
      release: () => ok(undefined),
      read: (id: number) => {
        if (id !== handle) throw new Error(`unexpected handle ${id}`);
        return ok(asset);
      },
    },
  });
}

describe('createTerrainHeightfieldSync decoupled Terrain discovery', () => {
  it('binds entities spawned after lazy Terrain registration without importing @forgeax/engine-terrain', () => {
    const world = new World({});
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    world.components.register(RigidBody).unwrap();
    attachMockTerrainAsset(world, 7, createMockTerrainAsset());

    const owner = { replace: vi.fn(), remove: vi.fn() };
    const sync = createTerrainHeightfieldSync(world, owner);

    // Before Terrain is registered: no-op.
    sync();
    expect(owner.replace).toHaveBeenCalledTimes(0);

    // Register Terrain lazily and spawn a valid static terrain entity before syncing.
    world.components.register(MockTerrain).unwrap();
    const entity = world
      .spawn(
        { component: MockTerrain, data: { asset: 7 as AssetHandle<'terrain', TerrainAsset> } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
        { component: Transform, data: {} },
        { component: GlobalTransform, data: { world: identityMat4() } },
      )
      .unwrap();

    sync();
    expect(owner.replace).toHaveBeenCalledTimes(1);
    expect(owner.replace).toHaveBeenCalledWith(entity, 7);

    // Despawning removes the terrain collider cleanly.
    world.despawn(entity).unwrap();
    sync();
    expect(owner.remove).toHaveBeenCalledTimes(1);
    expect(owner.remove).toHaveBeenCalledWith(entity);
  });

  it('rejects non-static rigid bodies and rotated transforms with terrain-pose-unsupported', () => {
    const world = new World({});
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    world.components.register(RigidBody).unwrap();
    world.components.register(MockTerrain).unwrap();
    attachMockTerrainAsset(world, 9, createMockTerrainAsset());

    const owner = { replace: vi.fn(), remove: vi.fn() };
    const sync = createTerrainHeightfieldSync(world, owner);

    const rotated = identityMat4();
    rotated[0] = 0;
    rotated[1] = 1;
    rotated[4] = -1;
    rotated[5] = 0;
    world
      .spawn(
        { component: MockTerrain, data: { asset: 9 as AssetHandle<'terrain', TerrainAsset> } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
        { component: Transform, data: {} },
        { component: GlobalTransform, data: { world: rotated } },
      )
      .unwrap();

    expect(() => sync()).toThrowError(
      expect.objectContaining({ code: 'terrain-pose-unsupported', detail: { field: 'Transform' } }),
    );
  });
});
