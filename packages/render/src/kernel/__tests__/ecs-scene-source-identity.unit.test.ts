// Kernel object identity under cumulative churn: a live object's id is never handed to another
// live object, and re-published ranges are reused instead of walking the id space.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import type {
  KernelSceneSource,
  KernelSceneSourceIncrementalInput,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Instances } from '../../components/instances';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Materials } from '../../materials';
import { EcsSceneSource } from '../ecs-scene-source';
import { KernelObjectIdRanges } from '../kernel-object-id-ranges';

/** Applies each delta the way the kernel scene store does: removals first, then upserts. */
function createLiveIdModel() {
  const live = new Set<number>();
  const state = { maxId: 0, lastUpserts: [] as number[] };
  const keys = new Set<string | number>();
  const source = {
    namespace: 'identity',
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
      for (const id of input.removedEntityIds ?? []) live.delete(id);
      state.lastUpserts = (input.upserts ?? []).map((object) => object.entityId);
      for (const id of state.lastUpserts) {
        live.add(id);
        if (id > state.maxId) state.maxId = id;
      }
      return ok({ hasTransparent: false });
    },
    dispose: () => {},
  } as unknown as KernelSceneSource;
  return { source, live, state };
}

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function createScene() {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
  const material = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
  const spawnMesh = (instances?: Float32Array): EntityHandle =>
    world
      .spawn(
        { component: Transform, data: {} },
        { component: GlobalTransform, data: { world: new Float32Array(IDENTITY) } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
        ...(instances === undefined
          ? []
          : [{ component: Instances, data: { transforms: instances } }]),
      )
      .unwrap() as EntityHandle;
  return { world, spawnMesh };
}

describe('EcsSceneSource kernel object identity', () => {
  it('keeps a long-lived object distinct through 70,000 cumulative spawns', {
    timeout: 20_000,
  }, () => {
    const { world, spawnMesh } = createScene();
    const { source, live, state } = createLiveIdModel();
    const scene = new EcsSceneSource(source);
    spawnMesh();
    scene.sync(world).unwrap();
    const survivorId = state.lastUpserts[0] as number;
    expect(live.size).toBe(1);

    let aliasedAt = -1;
    for (let cycle = 1; cycle <= 70_000; cycle++) {
      const transient = spawnMesh();
      scene.sync(world).unwrap();
      if (state.lastUpserts.includes(survivorId) || live.size !== 2) {
        aliasedAt = cycle;
        break;
      }
      world.despawn(transient);
      scene.sync(world).unwrap();
      if (!live.has(survivorId) || live.size !== 1) {
        aliasedAt = cycle;
        break;
      }
    }
    expect(aliasedAt).toBe(-1);
    scene.dispose();
  });

  it('reuses the id range of a re-published instanced entity', () => {
    const { world, spawnMesh } = createScene();
    const { source, live, state } = createLiveIdModel();
    const scene = new EcsSceneSource(source);
    const instanceCount = 64;
    const transforms = new Float32Array(instanceCount * 16);
    for (let i = 0; i < instanceCount; i++) transforms.set(IDENTITY, i * 16);
    const entity = spawnMesh(transforms);
    scene.sync(world).unwrap();
    expect(live.size).toBe(instanceCount);
    const firstMaxId = state.maxId;

    for (let frame = 1; frame <= 200; frame++) {
      const next = new Float32Array(transforms);
      next[12] = frame;
      world.set(entity, Instances, { transforms: next }).unwrap();
      scene.sync(world).unwrap();
      expect(live.size).toBe(instanceCount);
    }
    expect(state.maxId).toBe(firstMaxId);
    scene.dispose();
  });
});

describe('KernelObjectIdRanges', () => {
  it('reuses released ranges and reports exhaustion instead of wrapping', () => {
    const ids = new KernelObjectIdRanges(1, 9);
    const a = ids.allocate(4);
    const b = ids.allocate(3);
    expect(a).toBe(1);
    expect(b).toBe(5);
    expect(ids.allocate(1)).toBeUndefined();
    ids.release(a as number, 4);
    expect(ids.allocate(3)).toBe(1);
    expect(ids.allocate(4)).toBeUndefined();
  });
});
