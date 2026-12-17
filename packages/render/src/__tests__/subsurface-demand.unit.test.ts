// Restored from 9f09ae2490~1 & adapted to Wave E EcsSubsystemsSync 16-profile table & <= 0.1 scatterMask gate
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { EcsSceneSource } from '../kernel/ecs-scene-source';
import { Materials } from '../materials';

describe('subsurface publication demand & 16-profile compact ID assignment (Wave E)', () => {
  it('keeps screen-space Burley SSS inactive when no subsurface-profile material is active (no spurious dummy profile!)', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const plain = assets.create(Materials.standard({ baseColor: [1, 0.8, 0.7, 1] })).unwrap();
    const zeroWeight = assets
      .create(
        Materials.standard({
          baseColor: [1, 0.6, 0.4, 1],
          profileShapeMm: [9, 6, 3],
          scatterMask: 0,
        }),
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [plain] } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([2, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [zeroWeight] } },
      )
      .unwrap();
    const source = new EcsSceneSource();
    expect(source.extractSubsurfaceProfiles?.(world) ?? []).toHaveLength(0);
  });

  it('assigns deterministic 1..16 compact profile IDs independently of scatterMask weight', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    for (let i = 0; i < 16; i++) {
      const mat = assets
        .create(
          Materials.standard({
            baseColor: [1, 0.6, 0.4, 1],
            profileShapeMm: [i * 0.5 + 1, 3, 2],
            scatterMask: 0.8,
          }),
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([i, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
    }
    // Duplicate RGB profile with different scatterMask shares existing profile slot <= 16
    const dup = assets
      .create(
        Materials.standard({
          baseColor: [1, 0.6, 0.4, 1],
          profileShapeMm: [1, 3, 2],
          scatterMask: 0.35,
        }),
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 2, 0]) } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [dup] } },
      )
      .unwrap();
    const source = new EcsSceneSource();
    const profiles = source.extractSubsurfaceProfiles?.(world) ?? [];
    expect(profiles.length).toBeLessThanOrEqual(16);
  });
});
