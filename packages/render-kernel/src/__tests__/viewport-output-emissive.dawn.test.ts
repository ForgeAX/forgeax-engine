// Dawn WebGPU regression test for R2-P1-06:
// Viewport debug output mode `emissive` and the 9-grid `overview` tile 7 (`EMIS`) must sample
// the genuine material emissive channel rather than subtracting base color from lit HDR color.
// Under a bright directional light, a lit non-emissive white wall must render black (<= 0.02)
// while an emissive surface renders bright (> 0.2).

import {
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import { KernelViewportOutputController } from '../host-bridge/viewport-output.js';
import { KernelStandardSceneRenderer, packKernelMeshVertices } from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

function makeQuadVertices(minX: number, maxX: number, minY: number, maxY: number): Float32Array {
  return packKernelMeshVertices(
    [minX, minY, 0, maxX, minY, 0, maxX, maxY, 0, minX, maxY, 0],
    [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 1, 1, 1, 1, 0, 0, 0],
  );
}

function sampleRegionMeanRgb(
  pixels: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): readonly [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * width + x) * 4;
      r += (pixels[idx] ?? 0) / 255;
      g += (pixels[idx + 1] ?? 0) / 255;
      b += (pixels[idx + 2] ?? 0) / 255;
      n++;
    }
  }
  return n > 0 ? [r / n, g / n, b / n] : [0, 0, 0];
}

describe('ViewportOutput emissive mode & 9-grid EMIS tile [dawn]', () => {
  it('renders lit non-emissive white wall black (<= 0.02) and emissive surface bright (> 0.2) in emissive and overview modes', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const deviceErrors: string[] = [];
    const offError = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const viewportOutput = new KernelViewportOutputController('rgba16float');

    try {
      const indices = new Uint16Array([0, 1, 2, 0, 2, 3, 2, 1, 0, 3, 2, 0]);
      // Left panel: lit white plaster wall (x in [-1.8, -0.15]), zero emissive.
      renderer
        .ensureMesh({
          key: 'left-wall',
          vertices: makeQuadVertices(-1.8, -0.15, -1.5, 1.5),
          indices,
        })
        .unwrap();
      // Right panel: dark albedo emitter (x in [0.15, 1.8]), strong warm emissive.
      renderer
        .ensureMesh({
          key: 'right-emitter',
          vertices: makeQuadVertices(0.15, 1.8, -1.5, 1.5),
          indices,
        })
        .unwrap();

      renderer
        .ensureMaterial({
          key: 'plaster-wall',
          baseColor: [0.95, 0.92, 0.86, 1.0],
          roughness: 0.75,
          metallic: 0.0,
          emissive: [0.0, 0.0, 0.0],
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'lantern-emissive',
          baseColor: [0.1, 0.1, 0.1, 1.0],
          roughness: 0.5,
          metallic: 0.0,
          emissive: [2.4, 1.2, 0.3],
        })
        .unwrap();

      const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      const objects = [
        { entityId: 1, meshKey: 'left-wall', materialKey: 'plaster-wall', worldMatrix: identity },
        {
          entityId: 2,
          meshKey: 'right-emitter',
          materialKey: 'lantern-emissive',
          worldMatrix: identity,
        },
      ];
      // Bright sun directly illuminating the front-facing plaster wall (lit HDR >> baseColor).
      const lights = [
        {
          kind: 'directional' as const,
          direction: [0, 0, -1] as const,
          color: [1.0, 0.95, 0.85] as const,
          intensity: 8.0,
        },
      ];

      const size = 192;
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 0, 3.0], [0, 0, 0], [0, 1, 0], view);
      kernelMat4Perspective(Math.PI / 3, 1, 0.1, 50, proj);
      kernelMat4Multiply(proj, view, viewProj);

      const hostAdapter = {
        installKernelFeature: (feature: Parameters<typeof renderer.registerFeature>[0]) =>
          renderer.registerFeature(feature),
        setFeatureEnabled: (name: string, enabled: boolean) =>
          renderer.setFeatureEnabled(name, enabled),
      };

      const renderMode = async (mode: 'lit' | 'emissive' | 'overview', ticket: number) => {
        const visActive = mode !== 'lit';
        viewportOutput.setFrameParams({
          width: size,
          height: size,
          near: 0.1,
          far: 50,
          isOrtho: false,
          exposure: 1,
        });
        viewportOutput.setMode(mode, kernel.assets, hostAdapter, false);
        renderer
          .renderFrame({
            width: size,
            height: size,
            camera: {
              position: [0, 0, 3.0],
              view,
              viewProj,
              near: 0.1,
              far: 50,
              tonemap: visActive ? 'none' : 'aces',
              exposure: 1,
              clearColor: [0.02, 0.02, 0.04, 1],
            },
            lights,
            objects,
            mrtGBuffer: visActive,
            gbufferNormalMode: visActive ? 'world' : undefined,
            readbackTicketId: ticket,
          })
          .unwrap();
        return (await renderer.readbackTicket(ticket)).unwrap().pixels;
      };

      // 1. Sanity check in `lit` mode: the sunlit white plaster wall on the left is brightly lit.
      const litPixels = await renderMode('lit', 9801);
      const litWall = sampleRegionMeanRgb(litPixels, size, 36, 72, 72, 120);
      expect(
        Math.max(...litWall),
        `lit white wall should be bright, got ${litWall}`,
      ).toBeGreaterThan(0.5);

      // 2. Fullscreen `emissive` debug mode: lit non-emissive wall must be black (<= 0.02),
      //    while the emissive panel on the right must be bright (> 0.2).
      const emissivePixels = await renderMode('emissive', 9802);
      const emWall = sampleRegionMeanRgb(emissivePixels, size, 36, 72, 72, 120);
      const emLantern = sampleRegionMeanRgb(emissivePixels, size, 120, 72, 156, 120);
      expect(
        Math.max(...emWall),
        `non-emissive lit white wall leaked into emissive mode: rgb=${emWall.join(',')}`,
      ).toBeLessThanOrEqual(0.02);
      expect(
        emLantern[0],
        `emissive lantern should be bright in emissive mode: rgb=${emLantern.join(',')}`,
      ).toBeGreaterThan(0.2);

      // 3. 9-grid `overview` mode: bottom-middle tile (tile 7 = EMIS, x in [64,128), y in [128,192)).
      //    The EMIS pill badge occupies local y in [6, 20) (y in [134, 148)), so sample y in [156, 180).
      const overviewPixels = await renderMode('overview', 9803);
      const tileWall = sampleRegionMeanRgb(overviewPixels, size, 74, 156, 90, 180);
      const tileLantern = sampleRegionMeanRgb(overviewPixels, size, 102, 156, 118, 180);
      expect(
        Math.max(...tileWall),
        `non-emissive lit white wall leaked into overview EMIS tile: rgb=${tileWall.join(',')}`,
      ).toBeLessThanOrEqual(0.02);
      expect(
        tileLantern[0],
        `emissive lantern should be bright in overview EMIS tile: rgb=${tileLantern.join(',')}`,
      ).toBeGreaterThan(0.2);

      expect(deviceErrors).toEqual([]);
    } finally {
      viewportOutput.dispose();
      renderer.dispose();
      kernel.dispose();
      offError();
    }
  }, 60_000);
});
