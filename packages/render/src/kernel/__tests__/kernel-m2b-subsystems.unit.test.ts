// Per-revision OIT and subsurface material tallying on EcsSceneBridge + createOitSubsurfaceFeatureSyncer:
// used materials are read once per asset revision across steady frames, re-read on revision change,
// and evicted when no frame uses them.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  type KernelSceneSource,
  type OitSubsurfaceSyncState,
  ok,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { createOitSubsurfaceFeatureSyncer } from '../../bridge/feature-syncers';
import { Camera, perspective } from '../../components/camera';
import { MeshFilter, MeshRenderer } from '../../components/index';
import { Materials } from '../../index';
import { EcsSceneSource } from '../index';

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

describe('OIT and subsurface material tally reads (#6106)', () => {
  it('reads a used material once per revision, not once per frame, and drops unused entries', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const mockSource = {
      namespace: 'oit-rev',
      ensureMesh: () => ok(1 as never),
      ensureMaterial: () => ok(1 as never),
      removeMaterial: () => {},
      syncIncremental: () => ok({ hasTransparent: true }),
      dispose: () => {},
    } as unknown as KernelSceneSource;

    const scene = new EcsSceneSource(mockSource);
    let lastState: OitSubsurfaceSyncState | undefined;
    scene.registerFeature(
      createOitSubsurfaceFeatureSyncer(
        scene,
        () => ({ r16floatRenderable: true }),
        (state) => {
          lastState = state;
        },
      ),
    );

    const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const translucent = assets
      .create(Materials.standard({ baseColor: [1, 0.2, 0.1, 0.5], alphaMode: 'preserve' }))
      .unwrap();

    world
      .spawn(
        { component: Transform, data: {} },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
        },
      )
      .unwrap();

    const user = world
      .spawn(
        { component: Transform, data: {} },
        { component: GlobalTransform, data: { world: new Float32Array(IDENTITY) } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [translucent] } },
      )
      .unwrap();

    let reads = 0;
    const snapshot = assets.snapshot.bind(assets);
    assets.snapshot = ((handle: Parameters<typeof assets.snapshot>[0]) => {
      if (Number(handle) === Number(translucent)) reads++;
      return snapshot(handle);
    }) as typeof assets.snapshot;

    const frame = () => {
      scene.sync(world).unwrap();
      return lastState?.oitSortedDrawCount ?? 0;
    };

    for (let i = 0; i < 3; i++) expect(frame()).toBe(1);
    expect(reads).toBe(1);

    // A new revision is read again, and its new opaque value classifies the draw.
    assets.replace(translucent, Materials.standard({ baseColor: [1, 0.2, 0.1, 1] })).unwrap();
    expect(frame()).toBe(0);
    expect(frame()).toBe(0);
    expect(reads).toBe(2);

    // A material no frame uses leaves the cache; using it again reads it again.
    world.set(user, MeshRenderer, { materials: [] }).unwrap();
    expect(frame()).toBe(0);
    world.set(user, MeshRenderer, { materials: [translucent] }).unwrap();
    expect(frame()).toBe(0);
    expect(reads).toBe(3);

    scene.dispose();
  });
});
