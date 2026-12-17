// MeshRenderer.tint reaches only its own entity's kernel objects, on regular and instanced rows,
// and the neutral tint publishes no tint.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import type {
  KernelSceneSource,
  KernelSceneSourceIncrementalInput,
  KernelStandardRenderObjectInput,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Instances } from '../../components/instances';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Materials } from '../../materials';
import { kernelObjectTint } from '../ecs-extract';
import { EcsSceneSource } from '../ecs-scene-source';

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function createHarness() {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
  const material = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
  const keys = new Set<string | number>();
  let upserts: readonly KernelStandardRenderObjectInput[] = [];
  const source = {
    namespace: 'tint',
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
  const sync = () => {
    upserts = [];
    scene.sync(world).unwrap();
    return upserts.map((object) => object.tint);
  };
  return { world, scene, spawn, sync };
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

  it('tints every instance row of an instanced entity', () => {
    const { scene, spawn, sync } = createHarness();
    const transforms = new Float32Array(3 * 16);
    for (let i = 0; i < 3; i++) transforms.set(IDENTITY, i * 16);
    spawn([0, 1, 0, 1], transforms);
    expect(sync()).toEqual([
      [0, 1, 0, 1],
      [0, 1, 0, 1],
      [0, 1, 0, 1],
    ]);
    scene.dispose();
  });

  it('keeps the shader tint gate open and channels non-negative', () => {
    expect(kernelObjectTint(new Float32Array([1, 1, 1, 1]))).toBeUndefined();
    expect(kernelObjectTint(new Float32Array([1, 1, 1, 0]))?.[3]).toBeGreaterThan(0);
    expect(kernelObjectTint(new Float32Array([-1, Number.NaN, 2, 0.5]))).toEqual([0, 0, 2, 0.5]);
  });
});
