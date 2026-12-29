import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
// The renderer reports its cloud layer in `inspect().featureDiagnostics`: whether it renders, with
// which medium, and when it cannot, why.

import { World } from '@forgeax/engine-ecs';
import { Camera, VolumetricCloudLayer } from '@forgeax/engine-render';
import { cloudSyncPlugin } from '@forgeax/engine-render/cloud';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { constantVolume, materialGuid } from './helpers/volume-material';

const CLOUD = 'kernel.cloud-layer';

it('reports the cloud layer as disabled, active with its medium, and failed with its issue', {
  timeout: 180000,
}, async () => {
  const target = offscreenCanvas(64);
  const { assets, material } = await constantVolume(0.002);
  const host = await createKernelCompatRenderer(target.canvas, {
    assets,
    renderPlugins: [standard3dBrowserPlugin(), cloudSyncPlugin],
  });
  if (!host.ok) throw host.error;
  const { renderer } = host.value;
  try {
    const world = new World({ assets });
    world
      .spawn(
        { component: Transform, data: { pos: [0, 2, 0] } },
        { component: Camera, data: { fov: 1, aspect: 1, near: 0.1, far: 1000 } },
      )
      .unwrap();
    propagateTransforms(world).unwrap();
    const attached = renderer.attach(world);
    if (!attached.ok) throw attached.error;
    const lease = attached.value;
    const cloud = async () => {
      await drawReadyFrame(renderer, { source: lease });
      const entry = renderer.inspect().featureDiagnostics.find((row) => row.identity === CLOUD);
      if (entry === undefined) throw new Error('no cloud layer entry in featureDiagnostics');
      return entry as {
        status: string;
        inspection: {
          active: boolean;
          issue?: { kind: string };
          feature?: { owner?: number };
        };
      };
    };

    expect(await cloud()).toMatchObject({ status: 'disabled', inspection: { active: false } });

    const layer = { material, enabled: true, bottomMeters: 800, thicknessMeters: 2500 };
    const first = world.spawn({ component: VolumetricCloudLayer, data: layer }).unwrap();
    await cloud();
    const active = await cloud();
    expect(active.status).toBe('active');
    expect(active.inspection.issue).toBeUndefined();
    expect(active.inspection.feature?.owner).toBe(first);
    const submitted = () =>
      Object.values(renderer.inspect({ fields: ['cloudLayer'] }).cloudLayer ?? {})[0];
    expect(submitted()?.materialGuid).toBe(materialGuid);
    expect(submitted()?.frame).toBeGreaterThan(0);

    // UE keeps an active stack. Disabling the latest layer reactivates its predecessor.
    const next = world.spawn({ component: VolumetricCloudLayer, data: layer }).unwrap();
    expect((await cloud()).inspection.feature?.owner).toBe(next);
    world.set(next, VolumetricCloudLayer, { enabled: false }).unwrap();
    expect((await cloud()).inspection.feature?.owner).toBe(first);
    world.set(first, VolumetricCloudLayer, { thicknessMeters: -1 }).unwrap();
    const failed = await cloud();
    expect(failed.status).toBe('failed');
    expect(failed.inspection.issue?.kind).toBe('invalid-layer');
    world.set(first, VolumetricCloudLayer, { thicknessMeters: 2500 }).unwrap();
    expect((await cloud()).status).toBe('active');
  } finally {
    await renderer.dispose();
    assets.dispose();
    target.destroy();
  }
});
