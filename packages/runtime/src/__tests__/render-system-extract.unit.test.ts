import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { Camera, Materials, MeshFilter, MeshRenderer, SpotLight } from '@forgeax/engine-render';
import { extractWorldToKernelFrame, extractWorldViewToKernel } from '@forgeax/engine-render/kernel';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { testAssets } from './helpers/runtime-assets';

describe('ECS -> RenderKernel view and object extraction', () => {
  it('extracts MeshFilter + MeshRenderer entities cleanly', () => {
    const world = new World();
    const assets = testAssets(world);
    const mesh = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
    const mat = assets.create(Materials.unlit([0.5, 0.25, 0.75, 1])).unwrap();
    world
      .spawn({ component: Transform, data: { pos: [0, 0, 5] } }, { component: Camera, data: {} })
      .unwrap();
    world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [mat] } },
      )
      .unwrap();
    propagateTransforms(world);
    const frame = extractWorldToKernelFrame(world, { width: 128, height: 128 });
    expect(frame.objects.length).toBe(1);
  });

  it('derives SpotLight direction from entity rotation (-Z forward)', () => {
    const world = new World();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 3, 0] } },
        { component: SpotLight, data: { intensity: 10, range: 20 } },
      )
      .unwrap();
    propagateTransforms(world);
    const view = extractWorldViewToKernel(world, { width: 64, height: 64 });
    const spot = view.lights.find((l) => l.kind === 'spot');
    expect(spot).toBeDefined();
    expect(spot?.direction?.[2]).toBeCloseTo(-1, 5);
  });
});
