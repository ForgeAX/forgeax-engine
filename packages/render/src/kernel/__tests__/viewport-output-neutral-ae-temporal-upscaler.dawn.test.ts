// Dawn WebGPU regression test for R2-01:
// Switching viewport output to non-'lit' debug modes (`lighting-only`, `overview`, `base-color`,
// `world-normal`) through KernelRenderHost while TemporalUpscaler + AutoExposure are active publishes
// `kernel.viewport-output.neutral-ae` into `auto-exposure-candidate`. TemporalUpscaler's `CopyBufferToBuffer`
// exposure sync requires `BufferUsage::CopySrc` on that buffer; without it, every frame emits
// WebGPU validation errors, invalidates the command encoder, and renders an all-white viewport.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import type { ViewportOutputMode } from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import {
  ANTIALIAS_TEMPORAL_UPSCALER,
  CAMERA_EXPOSURE_MODE_AUTO,
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
} from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

function summarizeRgba(pixels: Uint8Array) {
  let nonWhiteCount = 0;
  let nonBlackCount = 0;
  const count = pixels.length >>> 2;
  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i] ?? 0;
    const g = pixels[i + 1] ?? 0;
    const b = pixels[i + 2] ?? 0;
    if (r < 250 || g < 250 || b < 250) nonWhiteCount++;
    if (r > 4 || g > 4 || b > 4) nonBlackCount++;
  }
  return {
    count,
    nonWhiteRatio: count > 0 ? nonWhiteCount / count : 0,
    nonBlackRatio: count > 0 ? nonBlackCount / count : 0,
  };
}

describe('ViewportOutput neutral-ae CopySrc with TemporalUpscaler + AutoExposure [dawn]', () => {
  it('switches to non-lit debug modes with zero GPU validation errors and valid non-white pixels', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const deviceErrors: string[] = [];
    const offError = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
      autoSyncAssets: true,
      autoSyncEcsFeatures: true,
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const size = 64;

    try {
      const box = assets.create(createBoxGeometry(1.4, 1.4, 1.4).unwrap()).unwrap();
      const mat = assets
        .create(
          Materials.standard({
            baseColor: [0.75, 0.28, 0.16, 1],
            roughness: 0.45,
            metallic: 0.0,
          }),
        )
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: { direction: [-0.4, -0.5, -0.75], color: [1, 0.96, 0.9], intensity: 3.0 },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 3.0] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
              clearColor: new Float32Array([0.04, 0.05, 0.08, 1]),
              antialias: ANTIALIAS_TEMPORAL_UPSCALER,
              exposureMode: CAMERA_EXPOSURE_MODE_AUTO,
            },
          },
        )
        .unwrap();

      let ticket = 9200;
      const renderMode = async (mode: ViewportOutputMode) => {
        const insp = host.setViewportOutputMode(mode);
        expect(insp.effectiveMode).toBe(mode);
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        const id = ticket++;
        const res = host.renderWorld(world, {
          width: size,
          height: size,
          deltaSeconds: 1 / 60,
          elapsedSeconds: (id - 9199) / 60,
          renderPath: 'deferred',
          readbackTicketId: id,
        });
        expect(res.ok, `renderWorld(${mode}) failed`).toBe(true);
        const rb = (await host.readbackTicket(id)).unwrap();
        return summarizeRgba(rb.pixels);
      };

      // Warm up final-lit mode with TemporalUpscaler + AutoExposure autowired.
      const litStats = await renderMode('lit');
      expect(litStats.nonWhiteRatio).toBeGreaterThan(0.5);
      expect(litStats.nonBlackRatio).toBeGreaterThan(0.1);

      const debugModes: readonly ViewportOutputMode[] = [
        'lighting-only',
        'overview',
        'base-color',
        'world-normal',
      ];
      for (const mode of debugModes) {
        native.pushErrorScope('validation');
        const stats = await renderMode(mode);
        const modeValidationError = await native.popErrorScope();
        expect(
          modeValidationError?.message ?? null,
          `WebGPU validation error in viewport mode '${mode}'`,
        ).toBeNull();
        expect(deviceErrors, `GPU device error in viewport mode '${mode}'`).toEqual([]);
        expect(stats.nonWhiteRatio, `viewport mode '${mode}' rendered all-white`).toBeGreaterThan(
          0.5,
        );
        expect(stats.nonBlackRatio, `viewport mode '${mode}' rendered all-black`).toBeGreaterThan(
          0.05,
        );
      }

      const recovered = await renderMode('lit');
      const validationError = await native.popErrorScope();
      expect(validationError).toBeNull();
      expect(deviceErrors).toEqual([]);
      expect(recovered.nonWhiteRatio).toBeGreaterThan(0.5);
      expect(recovered.nonBlackRatio).toBeGreaterThan(0.1);
    } finally {
      offError();
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);
});
