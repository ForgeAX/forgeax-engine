import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { Camera, Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { extractWorldToKernelFrame } from '@forgeax/engine-render/kernel';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { testAssets } from './helpers/runtime-assets';

describe('ECS -> RenderKernel renderable slot pairing', () => {
  it('extracts deterministic object entries aligned with entity spawn order', () => {
    const world = new World();
    const assets = testAssets(world);
    const mesh = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const matA = assets.create(Materials.standard({ baseColor: [1, 0, 0, 1] })).unwrap();
    const matB = assets.create(Materials.unlit([0, 1, 0, 1])).unwrap();
    world
      .spawn({ component: Transform, data: { pos: [0, 0, 5] } }, { component: Camera, data: {} })
      .unwrap();
    const e1 = world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [matA] } },
      )
      .unwrap();
    const e2 = world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [matB] } },
      )
      .unwrap();
    propagateTransforms(world);
    const frame = extractWorldToKernelFrame(world, { width: 64, height: 64 });
    expect(frame.objects.map((o) => (o.entityId ?? 0) >>> 4)).toEqual([Number(e1), Number(e2)]);
  });
});
