// Dawn WebGPU regression test for equirectangular skybox background banding:
// 1. Canonical studio sky.hdr decodes cleanly at high latitude density (>= 128 rows)
//    without coarse nearest-neighbor latitude quantization.
// 2. KernelEnvSync projects equirectangular HDRIs to cubemaps with bilinear filtering
//    (eliminating curved gnomonic staircase ribbons).
// 3. Direct-output background cubemap rendering honors outputDither flags, producing
//    a smooth vertical gradient with no large staircase jumps across the viewport.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decodeHdr } from '@forgeax/engine-image';
import {
  BACKGROUND_CUBE_UBO_FLOATS,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packBackgroundCubeUniform,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import { KernelEnvSync, KernelStandardSceneRenderer } from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

function readCanonicalSkyHdrBytes(): Uint8Array {
  const hdrPath = resolve(import.meta.dirname, '../../../devkit/assets/canonical-kit/sky.hdr');
  if (existsSync(hdrPath)) {
    return new Uint8Array(readFileSync(hdrPath));
  }
  const tempKit = mkdtempSync(join(tmpdir(), 'forgeax-canonical-sky-'));
  try {
    const scriptPath = resolve(
      import.meta.dirname,
      '../../../devkit/scripts/build-canonical-kit.mjs',
    );
    execFileSync(process.execPath, [scriptPath], {
      env: { ...process.env, FORGEAX_CANONICAL_KIT_OUTPUT: tempKit, FORGEAX_SDK_BUILD: '1' },
      stdio: 'pipe',
    });
    return new Uint8Array(readFileSync(join(tempKit, 'sky.hdr')));
  } finally {
    rmSync(tempKit, { recursive: true, force: true });
  }
}

describe('Canonical equirectangular skybox smoothness & direct-output dithering [dawn]', () => {
  it('renders canonical-kit/sky.hdr through KernelEnvSync without curved staircase banding', async () => {
    const decoded = decodeHdr(readCanonicalSkyHdrBytes()).unwrap();
    expect(decoded.width).toBeGreaterThanOrEqual(256);
    expect(decoded.height).toBeGreaterThanOrEqual(128);

    const kernel = await createOwnedHeadlessKernel();
    const deviceErrors: string[] = [];
    const offError = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    const Skylight = { name: 'Skylight' };
    const SkyboxBackground = { name: 'SkyboxBackground' };
    const Atmosphere = { name: 'Atmosphere' };
    const envSync = new KernelEnvSync({ Skylight, SkyboxBackground, Atmosphere });

    const eqAsset = {
      kind: 'equirect',
      width: decoded.width,
      height: decoded.height,
      format: 'rgba32float',
      data: new Uint8Array(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength),
    };
    const registry = {
      revision: () => ({ ok: true as const, value: 1 }),
      snapshot: () => ({
        ok: true as const,
        value: {
          read: () => ({ ok: true as const, value: eqAsset }),
          dispose: () => {},
        },
      }),
    };
    const world = {
      assets: registry,
      query: (spec: { readonly read?: readonly unknown[] }) => ({
        ok: true as const,
        value: {
          forEach: (
            fn: (row: {
              readonly entity: number;
              get(c: unknown): Record<string, unknown>;
            }) => void,
          ) => {
            if (spec.read?.includes(SkyboxBackground)) {
              fn({ entity: 1, get: () => ({ equirect: 1 }) });
            } else if (spec.read?.includes(Skylight)) {
              fn({ entity: 2, get: () => ({ equirect: 1, intensity: 1 }) });
            }
          },
        },
      }),
    };

    try {
      const envBinding = envSync.sync(world, kernel.assets, {
        kernel,
        rgba16floatRenderable: true,
        getIblPmrem: () => renderer.slots.get('ibl-pmrem'),
        installKernelFeature: (f) => renderer.registerFeature(f),
        setFeatureEnabled: (n, e) => renderer.setFeatureEnabled(n, e),
      });
      expect(envBinding.backgroundCubeTextureId).toBeDefined();

      // Verify direct-output dither flag propagates into packBackgroundCubeUniform (slot 35).
      const ubo = new Float32Array(BACKGROUND_CUBE_UBO_FLOATS);
      packBackgroundCubeUniform(ubo, new Float32Array(16), {}, 2, true, 1.0, 2);
      expect(ubo[35]).toBe(2);

      // Render a 256x256 preview-like frame pitched down 22.5 deg (matching mesh preview camera).
      const width = 256;
      const height = 256;
      const proj = new Float32Array(16);
      const view = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4Perspective(Math.PI / 4, 1, 0.1, 100, proj);
      kernelMat4LookAt([0, 3.8, 9.2], [0, 0, 0], [0, 1, 0], view);
      kernelMat4Multiply(proj, view, viewProj);

      const ticket = 9901;
      renderer
        .renderFrame({
          width,
          height,
          camera: {
            position: [0, 3.8, 9.2],
            view,
            viewProj,
            near: 0.1,
            far: 100,
            tonemap: 'reinhard',
            exposure: 1,
            outputDither: true,
          },
          lights: [],
          objects: [],
          readbackTicketId: ticket,
          ...envBinding,
        })
        .unwrap();

      const pixels = (await renderer.readbackTicket(ticket)).unwrap().pixels;
      expect(pixels.length).toBe(width * height * 4);

      // Inspect the central vertical column: adjacent rows must transition smoothly without hard
      // staircase jumps (> 2/255 per channel) or wide flat plateaus caused by nearest-neighbor
      // projection of a coarse equirectangular sky.
      const x = width >> 1;
      let maxAdjDelta = 0;
      let transitions = 0;
      let maxFlatRun = 0;
      let curFlatRun = 0;
      let prevR = pixels[x * 4] ?? 0;
      let prevG = pixels[x * 4 + 1] ?? 0;
      let prevB = pixels[x * 4 + 2] ?? 0;
      for (let y = 1; y < height; y++) {
        const idx = (y * width + x) * 4;
        const r = pixels[idx] ?? 0;
        const g = pixels[idx + 1] ?? 0;
        const b = pixels[idx + 2] ?? 0;
        const d = Math.max(Math.abs(r - prevR), Math.abs(g - prevG), Math.abs(b - prevB));
        if (d > maxAdjDelta) maxAdjDelta = d;
        if (d > 0) {
          transitions++;
          if (curFlatRun > maxFlatRun) maxFlatRun = curFlatRun;
          curFlatRun = 0;
        } else {
          curFlatRun++;
        }
        prevR = r;
        prevG = g;
        prevB = b;
      }
      expect(deviceErrors).toEqual([]);
      expect(maxAdjDelta).toBeLessThanOrEqual(2);
      expect(transitions).toBeGreaterThanOrEqual(40);
      expect(maxFlatRun).toBeLessThanOrEqual(24);
    } finally {
      envSync.dispose(kernel.assets);
      renderer.dispose();
      offError();
      kernel.dispose();
    }
  });
});
