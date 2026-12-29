// Cloud shadow in the air: a physical sky under a cloud layer, rendered by
// `KernelRenderHost.renderWorld` on a real device. The view looks along the horizon from below
// the cloud base, so the picture is sunlight scattered by the air under the layer.

import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { constantVolume } from '../../../../runtime/src/__tests__/helpers/volume-material';
import { KernelRenderHost } from '../../bridge/kernel-render-host';
import { Camera, perspective } from '../../components/camera';
import { Atmosphere, DirectionalLight } from '../../components/index';
import {
  VolumetricCloudLayer,
  VolumetricCloudRendering,
} from '../../components/volumetric-cloud-layer';
import { lightingKernel } from '../lighting/__tests__/lighting-rhi.fixture';
import { cloudSyncPlugin } from '../plugin';

const SIZE = 64;

async function createScene() {
  const { kernel, capture, dispose } = await lightingKernel();
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin(), cloudSyncPlugin],
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const { assets, material: volume } = await constantVolume(0.001);
  const world = new World({ assets });
  const sun = world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: new Float32Array([-0.3, -0.75, -0.5]),
        color: new Float32Array([1, 1, 1]),
        intensity: 2,
        cloudShadowMapResolutionScale: 0.25,
        cloudShadowExtentMeters: 40000,
        castCloudShadows: true,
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
        data: {
          pos: new Float32Array(eye),
          quat: quat.fromLookAt(quat.create(), eye, [0, 160, -4000], [0, 1, 0]),
        },
      },
      {
        component: Camera,
        data: {
          ...perspective({ fov: Math.PI / 6, aspect: 1, near: 0.1, far: 30000 }),
          clearColor: new Float32Array([0, 0, 0, 1]),
        },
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
      { component: VolumetricCloudRendering, data: { shadowSpatialFiltering: 2, timeSeconds: 0 } },
    )
    .unwrap();
  let ticket = 9600;
  const frame = async (): Promise<Uint8Array> => {
    ticket++;
    host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: ticket }).unwrap();
    return (await host.readbackTicket(ticket)).unwrap().pixels;
  };
  return {
    /** Mean 8-bit brightness of the sky once the layer's edit has settled. */
    sky: async (data: {
      castCloudShadows: boolean;
      cloudShadowOnAtmosphereStrength: number;
    }): Promise<number> => {
      world.set(sun, DirectionalLight, data).unwrap();
      let pixels = await frame();
      for (let index = 0; index < 3; index++) pixels = await frame();
      pixels = await capture(
        `air-${ticket}-${+data.castCloudShadows}-${data.cloudShadowOnAtmosphereStrength}`,
        frame,
      );
      let sum = 0;
      for (let i = 0; i < pixels.length; i += 4)
        sum += ((pixels[i] ?? 0) + (pixels[i + 1] ?? 0) + (pixels[i + 2] ?? 0)) / 3;
      return sum / (pixels.length / 4);
    },
    async dispose() {
      host.dispose();
      await dispose();
    },
  };
}

describe('cloud shadow in the air [dawn]', () => {
  it('dims the sky under the layer by the atmosphere strength and leaves it alone when not cast', async () => {
    const scene = await createScene();
    try {
      // Surfaces are kept out of it: only the air's share of the Beer factor changes.
      const at = (atmosphereShadowStrength: number, castCloudShadows = true) =>
        scene.sky({ cloudShadowOnAtmosphereStrength: atmosphereShadowStrength, castCloudShadows });
      const full = await at(1);
      const half = await at(0.5);
      const none = await at(0);
      const uncast = await at(1, false);
      const again = await at(1);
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
      await scene.dispose();
    }
  });
});
