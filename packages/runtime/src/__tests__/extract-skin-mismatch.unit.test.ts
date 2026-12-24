import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import { Camera, Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { extractWorldToKernelFrame } from '@forgeax/engine-render/kernel';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { testAssets } from './helpers/runtime-assets';

describe('ECS Skin + MeshRenderer extraction contract', () => {
  it('extracts skinned and rigid entities without crashing on missing skeleton bind', () => {
    const world = new World();
    const assets = testAssets(world);
    const mesh = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const mat = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    world
      .spawn({ component: Transform, data: { pos: [0, 0, 5] } }, { component: Camera, data: {} })
      .unwrap();
    world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [mat] } },
        { component: Skin, data: { joints: [] } },
      )
      .unwrap();
    propagateTransforms(world);
    const frame = extractWorldToKernelFrame(world, { width: 64, height: 64 });
    expect(frame.objects.length).toBe(1);
  });
});
