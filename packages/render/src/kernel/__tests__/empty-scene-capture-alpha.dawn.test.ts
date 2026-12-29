// Dawn WebGPU regression test for R4-04:
// Empty Scene preview capture must produce an opaque, noise-free clear frame (`alpha=255`),
// and zero-alpha inputs through Filmic output dithering must never emit nonzero RGB noise
// (which premultiplied WebGPU canvas readback unpremultiplies into (255,255,255,0) speckles).

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

describe('Empty Scene preview capture alpha & zero-noise contract [dawn]', () => {
  it('renders opaque alpha=255 with zero transparent white-noise pixels for an empty scene fallback camera', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const size = 64;

    try {
      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(0, 0.6, 5) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, far: 1000 }),
              clearColor: new Float32Array([0, 0, 0, 1]),
            },
          },
        )
        .unwrap();

      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      host
        .renderWorld(world, {
          width: size,
          height: size,
          deltaSeconds: 1 / 60,
          elapsedSeconds: 1 / 60,
          readbackTicketId: 8501,
        })
        .unwrap();

      const pixels = (await host.readbackTicket(8501)).unwrap().pixels;
      expect(await native.popErrorScope()).toBeNull();

      let alphaZeroCount = 0;
      let brightCount = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i] ?? 0;
        const g = pixels[i + 1] ?? 0;
        const b = pixels[i + 2] ?? 0;
        const a = pixels[i + 3] ?? 0;
        if (a !== 255) alphaZeroCount++;
        if (r > 2 || g > 2 || b > 2) brightCount++;
      }
      expect(alphaZeroCount).toBe(0);
      expect(brightCount, `sample px0=[${pixels[0]},${pixels[1]},${pixels[2]},${pixels[3]}]`).toBe(
        0,
      );
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('never injects nonzero dither RGB into alpha=0 pixels on transparent clearColor (prevents premultiplied (255,255,255,0) white noise)', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const size = 64;

    try {
      // Default Camera.clearColor is [0, 0, 0, 0] with default Filmic tonemap — the exact
      // configuration that previously emitted ~12.5% (1,1,1,0) pixels which Chrome's
      // premultiplied canvas readback unpremultiplied into (255,255,255,0) white speckles.
      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(0, 0.6, 5) } },
          {
            component: Camera,
            data: perspective({ fov: Math.PI / 3, aspect: 1, far: 1000 }),
          },
        )
        .unwrap();

      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      host
        .renderWorld(world, {
          width: size,
          height: size,
          deltaSeconds: 1 / 60,
          elapsedSeconds: 1 / 60,
          readbackTicketId: 8502,
        })
        .unwrap();

      const pixels = (await host.readbackTicket(8502)).unwrap().pixels;
      expect(await native.popErrorScope()).toBeNull();

      let nonzeroRgbWithZeroAlpha = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i] ?? 0;
        const g = pixels[i + 1] ?? 0;
        const b = pixels[i + 2] ?? 0;
        const a = pixels[i + 3] ?? 0;
        if (a === 0 && (r !== 0 || g !== 0 || b !== 0)) {
          nonzeroRgbWithZeroAlpha++;
        }
      }
      expect(nonzeroRgbWithZeroAlpha).toBe(0);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);
});
