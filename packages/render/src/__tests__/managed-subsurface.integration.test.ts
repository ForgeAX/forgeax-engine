// Restored from 9f09ae2490~1 & adapted to World + KernelRenderHost multi-camera & visibility SSS selection
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { Visibility, VisibilityStateValue } from '../components/visibility';
import { EcsSceneSource } from '../kernel/ecs-scene-source';
import { Materials } from '../materials';

describe('managed subsurface demand & visibility lifecycle (Wave E)', () => {
  it('excludes hidden entities from active subsurface profile demand and restores demand when unhidden', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const sss = assets
      .create(
        Materials.standard({
          baseColor: [1, 0.55, 0.4, 1],
          profileShapeMm: [8, 4, 2],
          scatterMask: 0.9,
        }),
      )
      .unwrap();
    const ent = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [sss] } },
        { component: Visibility, data: { state: VisibilityStateValue.hidden } },
      )
      .unwrap();

    const source = new EcsSceneSource();
    expect(source.extractSubsurfaceProfiles?.(world) ?? []).toHaveLength(0);
    world.set(ent, Visibility, { state: VisibilityStateValue.visible }).unwrap();
    expect((source.extractSubsurfaceProfiles?.(world) ?? []).length).toBe(1);
  });
});
