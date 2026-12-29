import { cloudSyncPlugin } from '@forgeax/engine-render/cloud';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
// Cloud shadow in the air through the public Renderer: a physical sky under a cloud layer, seen
// along the horizon from below the cloud base, so the picture is sunlight scattered by the air
// under the layer. The Atmosphere and the layer are ordinary ECS components; nothing is wired by
// hand.

import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import {
  Atmosphere,
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  perspective,
  VolumetricCloudLayer,
  VolumetricCloudRendering,
} from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { constantVolume } from './helpers/volume-material';

const SIZE = 64;

async function scene() {
  const { assets, material: volume } = await constantVolume(0.001);
  const world = new World({ assets });
  const sun = world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [-0.3, -0.75, -0.5],
        color: [1, 1, 1],
        intensity: 2,
        castCloudShadows: true,
        cloudShadowExtentMeters: 40000,
        cloudShadowOnSurfaceStrength: 0,
      },
    })
    .unwrap();
  world.spawn({ component: Atmosphere, data: {} }).unwrap();
  const eye: [number, number, number] = [0, 100, 0];
  world
    .spawn(
      {
        component: Transform,
        data: { pos: eye, quat: quat.fromLookAt(quat.create(), eye, [0, 160, -4000], [0, 1, 0]) },
      },
      {
        component: Camera,
        data: perspective({ fov: Math.PI / 6, aspect: 1, near: 0.1, far: 30000 }),
      },
    )
    .unwrap();
  world
    .spawn(
      {
        // Isolate inscattering in air. Toggling the Beer map also changes the
        // self-shadow of visible cloud material, which the surface test covers separately.
        component: VolumetricCloudLayer,
        data: {
          material: volume,
          bottomMeters: 800,
          thicknessMeters: 2500,
          renderInMainPass: false,
        },
      },
      { component: VolumetricCloudRendering, data: { shadowSpatialFiltering: 2 } },
    )
    .unwrap();
  return { world, sun, assets };
}

it('dims the sky under a cloud layer by the atmosphere strength', {
  timeout: 180_000,
}, async () => {
  const target = offscreenCanvas(SIZE);
  const built = await createKernelCompatRenderer(target.canvas, {
    renderPlugins: [standard3dBrowserPlugin(), cloudSyncPlugin],
    standardProfile: { ...DEFAULT_STANDARD_PROFILE },
  });
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const renderer = built.value.renderer;
  const { world, sun, assets } = await scene();
  try {
    const lease = renderer.attach(world);
    if (!lease.ok) throw lease.error;
    /** Mean 8-bit brightness of the displayed sky once the layer's edit has settled. */
    const sky = async (atmosphereShadowStrength: number, castCloudShadows = true) => {
      world
        .set(sun, DirectionalLight, {
          castCloudShadows,
          cloudShadowOnAtmosphereStrength: atmosphereShadowStrength,
        })
        .unwrap();
      for (let index = 0; index < 6; index++) {
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        const last = index === 5;
        const frame = await drawReadyFrame(
          renderer,
          { source: lease.value },
          last ? ['final-display'] : undefined,
        );
        if (!last) continue;
        const observed = await renderer.observe(frame, { include: ['final-display'] });
        if (!observed.ok) throw observed.error;
        const image = observed.value.observations?.find((o) => o.domain === 'final-display');
        if (image === undefined) throw new Error('no final-display picture');
        let sum = 0;
        for (let y = 0; y < SIZE; y++)
          for (let x = 0; x < SIZE; x++) {
            const i = y * image.metadata.bytesPerRow + x * 4;
            sum +=
              ((image.bytes[i] ?? 0) + (image.bytes[i + 1] ?? 0) + (image.bytes[i + 2] ?? 0)) / 3;
          }
        return sum / (SIZE * SIZE);
      }
      throw new Error('unreachable');
    };
    const full = await sky(1);
    const half = await sky(0.5);
    const none = await sky(0);
    const uncast = await sky(1, false);
    const again = await sky(1);
    const values = JSON.stringify({ full, half, none, uncast, again });
    // The picture is lit sky, not black.
    expect(none, values).toBeGreaterThan(20);
    // Air under the layer scatters less sunlight toward the eye.
    expect(none - full, values).toBeGreaterThan(3);
    expect(half, values).toBeGreaterThan(full + 1);
    expect(half, values).toBeLessThan(none - 1);
    // A zero strength and a layer that does not cast leave the sky as it was.
    expect(Math.abs(none - uncast), values).toBeLessThan(0.5);
    // And the dimming returns with the strength.
    expect(Math.abs(again - full), values).toBeLessThan(0.5);
  } finally {
    renderer.dispose();
    assets.dispose();
    target.destroy();
  }
});
