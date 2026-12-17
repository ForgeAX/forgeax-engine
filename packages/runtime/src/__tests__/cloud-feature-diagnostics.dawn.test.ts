// The renderer reports its cloud layer in `inspect().featureDiagnostics`: whether it renders, with
// which medium, and when it cannot, why.

import { World } from '@forgeax/engine-ecs';
import { Camera, VolumetricCloudLayer } from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { offscreenCanvas } from './hdr-evidence.fixture';

const CLOUD = 'kernel.cloud-layer';

it('reports the cloud layer as disabled, active with its medium, and failed with its issue', {
  timeout: 180000,
}, async () => {
  const target = offscreenCanvas(64);
  const host = await createKernelCompatRenderer(target.canvas);
  if (!host.ok) throw host.error;
  const { assets, renderer } = host.value;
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
          feature?: { medium?: string; frames: number };
        };
      };
    };

    expect(await cloud()).toMatchObject({ status: 'disabled', inspection: { active: false } });

    const layer = { enabled: true, bottomMeters: 800, thicknessMeters: 2500 };
    world.spawn({ component: VolumetricCloudLayer, data: layer }).unwrap();
    await cloud();
    const active = await cloud();
    expect(active.status).toBe('active');
    expect(active.inspection.issue).toBeUndefined();
    expect(active.inspection.feature?.medium).toBe('procedural');
    expect(active.inspection.feature?.frames).toBeGreaterThan(0);

    // A second layer is refused, and the entry says so.
    world.spawn({ component: VolumetricCloudLayer, data: layer }).unwrap();
    const failed = await cloud();
    expect(failed.status).toBe('failed');
    expect(failed.inspection.issue?.kind).toBeDefined();
  } finally {
    await renderer.dispose();
    target.destroy();
  }
});
