import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { Camera, DirectionalLight, perspective, TONEMAP_ACES_FILMIC } from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

function makeMinimalWorld(): World {
  const world = new World();
  registerPropagateTransforms(world);
  world.spawn(
    { component: Transform, data: { pos: [0, 0, 5] } },
    {
      component: Camera,
      data: {
        ...perspective({ fov: Math.PI / 4, aspect: 1 }),
        tonemap: TONEMAP_ACES_FILMIC,
      },
    },
  );
  world.spawn({
    component: DirectionalLight,
    data: { direction: [-0.4, -0.7, -0.5], color: [1, 1, 1], intensity: 1 },
  });
  world.update(1 / 60);
  return world;
}

describe('kernel compat renderer: GPU pass timing availability and asset ownership', () => {
  it('returns structured unavailable GPU pass timing reasons when disabled or invalid, and timings when enabled', async () => {
    const world = makeMinimalWorld();

    // 1. Disabled (gpuPassTiming omitted)
    const disabledHost = (
      await createKernelCompatRenderer(null, {
        renderPlugins: [standard3dBrowserPlugin()],
        width: 32,
        height: 32,
      })
    ).unwrap();
    const disabledLease = disabledHost.renderer.attach(world).unwrap();
    const disabledReceipt = disabledHost.renderer
      .draw({ source: disabledLease, sampleTimeSeconds: 0.016 })
      .unwrap();
    const disabledObs = (
      await disabledHost.renderer.observe(disabledReceipt, { include: ['timings'] })
    ).unwrap();
    expect(disabledObs.timings?.status).toBe('unavailable');
    if (disabledObs.timings?.status === 'unavailable') {
      expect(disabledObs.timings.reason.code).toBe('gpu-timing-not-enabled');
    }
    await disabledHost.renderer.dispose();

    // 2. Invalid options (retentionFrames out of bounds)
    const invalidHost = (
      await createKernelCompatRenderer(null, {
        renderPlugins: [standard3dBrowserPlugin()],
        width: 32,
        height: 32,
        gpuPassTiming: { retentionFrames: 99 },
      })
    ).unwrap();
    const invalidLease = invalidHost.renderer.attach(world).unwrap();
    const invalidReceipt = invalidHost.renderer
      .draw({ source: invalidLease, sampleTimeSeconds: 0.016 })
      .unwrap();
    const invalidObs = (
      await invalidHost.renderer.observe(invalidReceipt, { include: ['timings'] })
    ).unwrap();
    expect(invalidObs.timings?.status).toBe('unavailable');
    if (invalidObs.timings?.status === 'unavailable') {
      expect(invalidObs.timings.reason.code).toBe('invalid-timing-options');
    }
    await invalidHost.renderer.dispose();

    // 3. Valid options on a device with timestamp queries
    const enabledHost = (
      await createKernelCompatRenderer(null, {
        renderPlugins: [standard3dBrowserPlugin()],
        width: 32,
        height: 32,
        gpuPassTiming: { maxPassesPerFrame: 32, retentionFrames: 4 },
      })
    ).unwrap();
    const enabledLease = enabledHost.renderer.attach(world).unwrap();
    const enabledReceipt = enabledHost.renderer
      .draw({ source: enabledLease, sampleTimeSeconds: 0.016 })
      .unwrap();
    const enabledObs = (
      await enabledHost.renderer.observe(enabledReceipt, { include: ['timings'] })
    ).unwrap();
    expect(enabledObs.timings?.status).not.toBe('unavailable');
    await enabledHost.renderer.dispose();
  });

  it('disposes owned AssetRegistry on renderer.dispose() while leaving injected options.assets intact', async () => {
    const ownedHost = (
      await createKernelCompatRenderer(null, {
        renderPlugins: [standard3dBrowserPlugin()],
        width: 32,
        height: 32,
      })
    ).unwrap();
    const ownedHandle = ownedHost.assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    expect(ownedHost.assets.read(ownedHandle).ok).toBe(true);
    await ownedHost.renderer.dispose();
    expect(ownedHost.assets.read(ownedHandle).ok).toBe(false);
    expect(ownedHost.assets.inspect().assets.length).toBe(0);

    const externalAssets = new AssetRegistry();
    const borrowedHost = (
      await createKernelCompatRenderer(null, {
        renderPlugins: [standard3dBrowserPlugin()],
        assets: externalAssets,
        width: 32,
        height: 32,
      })
    ).unwrap();
    expect(borrowedHost.assets).toBe(externalAssets);
    await borrowedHost.renderer.dispose();
    // External registry stays usable after renderer disposal.
    expect(() => externalAssets.inspect()).not.toThrow();
    externalAssets.dispose();
  });
});
