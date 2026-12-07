import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import type { KernelSceneSource } from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import { Materials } from '../../materials';
import { EcsSceneSource } from '../ecs-scene-source';
import { MaterialUseIndex } from '../material-use-index';

const entity = (id: number) => id as unknown as EntityHandle;

describe('MaterialUseIndex', () => {
  it('counts distinct materials and tracks first-slot users', () => {
    const index = new MaterialUseIndex();
    index.set(entity(1), [10, 20]);
    index.set(entity(2), [10]);
    index.set(entity(3), [0, 20]);
    expect([...index.materials()]).toEqual([10, 20]);
    expect([...index.usersOfFirstSlot(10)]).toEqual([entity(1), entity(2)]);
    expect(index.usersOfFirstSlot(20).size).toBe(0);

    // Changing slots moves the entity between materials.
    index.set(entity(2), [30]);
    expect([...index.materials()]).toEqual([10, 20, 30]);
    expect([...index.usersOfFirstSlot(10)]).toEqual([entity(1)]);
    expect([...index.usersOfFirstSlot(30)]).toEqual([entity(2)]);

    // A material leaves with its last user.
    index.remove(entity(1));
    index.remove(entity(3));
    expect([...index.materials()]).toEqual([30]);
    expect(index.materialCount).toBe(1);
    index.remove(entity(2));
    index.remove(entity(2));
    expect(index.materialCount).toBe(0);
    expect([...index.entities()]).toEqual([]);
  });

  it('counts a material once per slot that names it', () => {
    const index = new MaterialUseIndex();
    index.set(entity(1), [10, 10]);
    index.set(entity(1), [10]);
    expect(index.materialCount).toBe(1);
    index.set(entity(1), []);
    expect(index.materialCount).toBe(0);
  });
});

function stubSceneSource(): KernelSceneSource {
  return {
    namespace: 'material-use',
    hasMesh: () => true,
    ensureMesh: () => ok(1 as never),
    hasMaterial: () => true,
    ensureMaterial: () => ok(1 as never),
    syncIncremental: () => ok({ upserted: 0, removed: 0, dirtyTransforms: 0, skipped: false }),
    dispose: () => {},
  } as unknown as KernelSceneSource;
}

describe('EcsSceneSource material use tracking', () => {
  it('follows material edits, visibility and despawn without rescanning the world', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const grey = assets.create(Materials.standard({ baseColor: [0.5, 0.5, 0.5, 1] })).unwrap();
    const red = assets.create(Materials.standard({ baseColor: [1, 0, 0, 1] })).unwrap();
    const spawn = (material: typeof grey) =>
      world
        .spawn(
          { component: Transform, data: {} },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [material] } },
        )
        .unwrap();
    const crowd = Array.from({ length: 64 }, () => spawn(grey));
    const single = spawn(red);

    const source = new EcsSceneSource(stubSceneSource());
    const use = source.materialUse;
    source.sync(world).unwrap();
    expect([...use.materials()]).toEqual([Number(grey), Number(red)]);
    expect(use.usersOfFirstSlot(Number(grey)).size).toBe(64);
    expect([...use.usersOfFirstSlot(Number(red))]).toEqual([single]);

    // An in-place material edit moves one entity.
    world.set(crowd[0] as EntityHandle, MeshRenderer, { materials: [red] }).unwrap();
    source.sync(world).unwrap();
    expect(source.lastSyncStats.fullScan).toBe(false);
    expect(use.usersOfFirstSlot(Number(grey)).size).toBe(63);
    expect(use.usersOfFirstSlot(Number(red)).size).toBe(2);

    // A hidden entity is not rendered, so it stops counting; showing it restores it.
    world
      .addComponent(single, {
        component: Visibility,
        data: { state: VisibilityStateValue.hidden },
      })
      .unwrap();
    source.sync(world).unwrap();
    expect([...use.usersOfFirstSlot(Number(red))]).toEqual([crowd[0]]);
    world.set(single, Visibility, { state: VisibilityStateValue.inherited }).unwrap();
    source.sync(world).unwrap();
    expect(use.usersOfFirstSlot(Number(red)).size).toBe(2);

    // Despawning the last users retires the material.
    world.despawn(single).unwrap();
    world.despawn(crowd[0] as EntityHandle).unwrap();
    source.sync(world).unwrap();
    expect([...use.materials()]).toEqual([Number(grey)]);
    expect(use.usersOfFirstSlot(Number(grey)).size).toBe(63);

    source.dispose();
    expect(use.materialCount).toBe(0);
  });
});
