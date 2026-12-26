// MeshRenderer.tint reaches only its own entity's kernel objects, on regular and instanced rows,
// and the neutral tint publishes no tint.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  type KernelSceneSource,
  type KernelSceneSourceIncrementalInput,
  type KernelStandardRenderObjectInput,
  SpatialInstancePartitioner,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { Instances, MeshFilter, MeshRenderer } from '../../components/index';
import { Materials } from '../../index';
import { EcsSceneSource, kernelObjectTint } from '../index';

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function instanceTransforms(count: number, offset = 0) {
  const transforms = new Float32Array(count * 16);
  for (let i = 0; i < count; i++) {
    transforms.set(IDENTITY, i * 16);
    transforms[i * 16 + 12] = offset + i;
  }
  return transforms;
}

function createHarness(supportsScene4Bgl = false) {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
  const material = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
  const keys = new Set<string | number>();
  let upserts: readonly KernelStandardRenderObjectInput[] = [];
  const source = {
    namespace: 'tint',
    supportsScene4Bgl,
    hasMesh: (key: string | number) => keys.has(key),
    ensureMesh: (input: { key: string | number }) => {
      keys.add(input.key);
      return ok(1 as never);
    },
    hasMaterial: (key: string | number) => keys.has(key),
    ensureMaterial: (input: { key: string | number }) => {
      keys.add(input.key);
      return ok(1 as never);
    },
    syncIncremental: (input: KernelSceneSourceIncrementalInput) => {
      upserts = [...(input.upserts ?? [])];
      return ok({ hasTransparent: false });
    },
    dispose: () => {},
  } as unknown as KernelSceneSource;
  const scene = new EcsSceneSource(source);
  const spawn = (tint?: number[], instances?: Float32Array): EntityHandle =>
    world
      .spawn(
        { component: Transform, data: {} },
        { component: GlobalTransform, data: { world: new Float32Array(IDENTITY) } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        {
          component: MeshRenderer,
          data: tint === undefined ? { materials: [material] } : { materials: [material], tint },
        },
        ...(instances === undefined
          ? []
          : [{ component: Instances, data: { transforms: instances } }]),
      )
      .unwrap() as EntityHandle;
  const syncRows = (origin = 0) => {
    upserts = [];
    scene.sync(world, { preViewTranslation: [origin, 0, 0] }).unwrap();
    return upserts;
  };
  const sync = () => syncRows().map((object) => object.tint);
  return { world, scene, spawn, sync, syncRows };
}

describe('MeshRenderer.tint on the kernel scene source', () => {
  it('publishes the tint of the edited entity only and clears it with ones', () => {
    const { world, scene, spawn, sync } = createHarness();
    spawn();
    const tinted = spawn([1, 0.25, 0.25, 1]);
    const initial = sync();
    expect(initial).toHaveLength(2);
    expect(initial).toContainEqual([1, 0.25, 0.25, 1]);
    expect(initial).toContain(undefined);

    world.set(tinted, MeshRenderer, { tint: [4, 4, 4, 1] }).unwrap();
    expect(sync()).toEqual([[4, 4, 4, 1]]);

    world.set(tinted, MeshRenderer, { tint: [1, 1, 1, 1] }).unwrap();
    expect(sync()).toEqual([undefined]);

    expect(sync()).toEqual([]);
    scene.dispose();
  });

  it.each([false, true])('tints each instance row once with supportsScene4Bgl=%s', (enabled) => {
    const { world, scene, spawn, sync } = createHarness(enabled);
    const tint = [0, 1, 0, 1];
    const entity = spawn(tint, instanceTransforms(3));
    expect(sync()).toEqual([tint, tint, tint]);
    world.set(entity, Instances, { transforms: instanceTransforms(2) }).unwrap();
    expect(sync()).toEqual([tint, tint]);
    scene.dispose();
  });

  it('keeps the shader tint gate open and channels non-negative', () => {
    expect(kernelObjectTint(new Float32Array([1, 1, 1, 1]))).toBeUndefined();
    expect(kernelObjectTint(new Float32Array([1, 1, 1, 0]))?.[3]).toBeGreaterThan(0);
    expect(kernelObjectTint(new Float32Array([-1, Number.NaN, 2, 0.5]))).toEqual([0, 0, 2, 0.5]);
  });
});

describe('Instance changes during kernel scene sync', () => {
  it('keeps data-only edits beside new and re-emitted entities and drains the change query', () => {
    const { world, scene, spawn, syncRows } = createHarness(true);
    const positions = () =>
      syncRows()
        .map((row) => Number(row.worldMatrix[12]))
        .sort((a, b) => a - b);
    const first = spawn(undefined, instanceTransforms(2));
    syncRows();
    const second = spawn(undefined, instanceTransforms(1));
    world.set(first, Instances, { transforms: instanceTransforms(2, 10) }).unwrap();
    world.set(second, Instances, { transforms: instanceTransforms(3, 20) }).unwrap();
    expect(positions()).toEqual([10, 11, 20, 21, 22]);
    world.set(first, MeshRenderer, { tint: [1, 0, 0, 1] }).unwrap();
    world.set(first, Instances, { transforms: instanceTransforms(1, 30) }).unwrap();
    world.set(second, Instances, { transforms: instanceTransforms(2, 40) }).unwrap();
    expect(positions()).toEqual([30, 40, 41]);
    expect(positions()).toEqual([]);
    world.despawn(first).unwrap();
    syncRows();
    spawn(undefined, instanceTransforms(2, 50));
    expect(positions()).toEqual([50, 51]);
    scene.dispose();
  });

  it('partitions a new batch once and still updates its existing partitions', () => {
    const { world, scene, spawn, sync } = createHarness(true);
    const update = vi.spyOn(SpatialInstancePartitioner.prototype, 'update');
    try {
      const entity = spawn(undefined, instanceTransforms(40));
      sync();
      expect(update).toHaveBeenCalledTimes(1);
      const transforms = instanceTransforms(40, 5);
      world.set(entity, Instances, { transforms }).unwrap();
      sync();
      expect(update).toHaveBeenCalledTimes(2);
      expect(update.mock.calls[1]?.[1]).toEqual(transforms);
    } finally {
      update.mockRestore();
      scene.dispose();
    }
  });

  it.each([
    0, -18048,
  ])('observes a later write between emission and instance change consumption at origin %i', (origin) => {
    const { world, scene, spawn, syncRows } = createHarness(true);
    // Hold the same origin for a second frame. Only the new entity needs structural publication.
    syncRows(origin);
    const entity = spawn(undefined, instanceTransforms(2));
    const assets = scene.assets;
    if (!assets) throw new Error('Missing asset bridge');
    const syncAssets = assets.syncTrackedRevisions.bind(assets);
    const spy = vi.spyOn(assets, 'syncTrackedRevisions').mockImplementationOnce((...args) => {
      const changes = syncAssets(...args);
      world.set(entity, Instances, { transforms: instanceTransforms(5, 10) }).unwrap();
      return changes;
    });
    try {
      expect(
        syncRows(origin)
          .slice(-5)
          .map((row) => Number(row.worldMatrix[12]) - origin),
      ).toEqual([10, 11, 12, 13, 14]);
      expect(syncRows(origin)).toHaveLength(0);
    } finally {
      spy.mockRestore();
      scene.dispose();
    }
  });
});
