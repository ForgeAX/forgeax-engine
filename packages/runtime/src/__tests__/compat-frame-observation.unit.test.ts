import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { Camera, CameraView, DirectionalLight } from '@forgeax/engine-render';
import { expect, it } from 'vitest';
import { createKernelFrameRetentionTracker } from '../kernel-compat-surface-helpers';
import { inspectWorldCameraViews, KernelCompatTargetRegistry } from '../kernel-compat-targets';

it('routes only enabled display views and observes target changes on the next frame', () => {
  const registry = new KernelCompatTargetRegistry(
    {} as never,
    { setRenderTargetTextureResolver() {} } as never,
  );
  const world = new World();
  const camera = world
    .spawn({ component: Camera, data: {} }, { component: CameraView, data: {} })
    .unwrap();
  const frame = (id: number) =>
    registry.prepareDisplayViews(world, 1280, 720, 'rgba8unorm', id).unwrap();
  expect(frame(1)).toEqual({ directCamera: camera, views: [] });
  world.set(camera, CameraView, { enabled: false }).unwrap();
  expect(frame(2)).toEqual({ views: [] });
  world.set(camera, CameraView, { enabled: true, resolutionScale: 0.5 }).unwrap();
  expect(inspectWorldCameraViews(world, 1280, 720)).toMatchObject([{ width: 640, height: 360 }]);
  const target = world.allocSharedRef('RenderTarget', {});
  world.set(camera, Camera, { target }).unwrap();
  expect(frame(3)).toEqual({ views: [] });
});

it('reports all casting lights after edits and removal without altering previous snapshots', () => {
  const world = new World();
  const assets = new AssetRegistry();
  const tracker = createKernelFrameRetentionTracker();
  const host = {
    stats: () => ({ graphCompilations: 0, shadowCacheHits: 0 }),
    ecsSource: { materialUse: { materialCount: 0, materials: () => [] } },
  };
  const read = () => {
    tracker.afterDraw(host as never, world, assets);
    return tracker.snapshot();
  };
  expect(read().shadowCascadeCount).toBe(0);
  const sun = world
    .spawn({ component: DirectionalLight, data: { castShadow: true, cascadeCount: 2 } })
    .unwrap();
  const fill = world
    .spawn({ component: DirectionalLight, data: { castShadow: false, cascadeCount: 4 } })
    .unwrap();
  const first = read();
  expect(first.shadowCascadeCount).toBe(2);
  world.set(fill, DirectionalLight, { castShadow: true }).unwrap();
  expect(read().shadowCascadeCount).toBe(6);
  world.despawn(sun).unwrap();
  world.set(fill, DirectionalLight, { cascadeCount: 1 }).unwrap();
  expect(read().shadowCascadeCount).toBe(1);
  expect(first.shadowCascadeCount).toBe(2);
});
