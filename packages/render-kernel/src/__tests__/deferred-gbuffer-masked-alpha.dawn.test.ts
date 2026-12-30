import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  type KernelStandardFrameInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
} from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

const QUAD_VERTS = packKernelMeshVertices(
  [-1.2, -1.2, 0, 1.2, -1.2, 0, 1.2, 1.2, 0, -1.2, 1.2, 0],
  [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  [0, 0, 1, 0, 1, 1, 0, 1],
);
const QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);
const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const SIZE = 32;

// 2x2 RGBA8 cutout texture:
// - left column (u < 0.5): alpha = 51/255 (~0.20, below cutoff 0.40 -> discarded)
// - right column (u > 0.5): green (40, 180, 45) with fractional alpha = 140/255 (~0.55, above cutoff)
const CUTOUT_TEX_RGBA = new Uint8Array([
  40, 180, 45, 51, 40, 180, 45, 140, 40, 180, 45, 51, 40, 180, 45, 140,
]);

function rgbaAt(
  pixels: Uint8Array,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const o = (y * SIZE + x) * 4;
  return [pixels[o] ?? 0, pixels[o + 1] ?? 0, pixels[o + 2] ?? 0, pixels[o + 3] ?? 0];
}

// Single-sampled deferred G-buffer passes must write opaque alpha (1.0) into sceneColor.a
// for masked/cutout fragments that survive alpha-test discard. Leaking the sampled fractional
// texture alpha (e.g. 0.42..0.85) through deferred lighting and post-processing into a
// premultiplied WebGPU swapchain causes bright white halos on cutout edges and full-canopy
// whitening on fine foliage strands.
describe('deferred G-buffer masked cutout output alpha', { timeout: 120_000 }, () => {
  for (const compactGbuffer of [false, true] as const) {
    for (const alphaToCoverage of [false, true] as const) {
      it(`writes opaque swapchain alpha=255 for surviving masked pixels (compact=${compactGbuffer}, a2c=${alphaToCoverage})`, async () => {
        const deviceErrors: string[] = [];
        const kernel = await createOwnedHeadlessKernel();
        const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
        const renderer = KernelStandardSceneRenderer.create(kernel, {
          headless: true,
          outputFormat: 'rgba8unorm',
        }).unwrap();
        mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
        try {
          const view = new Float32Array(16);
          const proj = new Float32Array(16);
          const viewProj = new Float32Array(16);
          kernelMat4LookAt([0, 0, 2.4], [0, 0, 0], [0, 1, 0], view);
          kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 20, proj);
          kernelMat4Multiply(proj, view, viewProj);

          renderer
            .ensureMesh({ key: 'quad', vertices: QUAD_VERTS, indices: QUAD_INDICES })
            .unwrap();
          renderer
            .ensureTexture({
              key: 'cutout-albedo',
              width: 2,
              height: 2,
              data: CUTOUT_TEX_RGBA,
              srgb: false,
              generateMips: false,
              minFilter: 'nearest',
              magFilter: 'nearest',
              addressModeU: 'clamp-to-edge',
              addressModeV: 'clamp-to-edge',
            })
            .unwrap();
          renderer
            .ensureMaterial({
              key: 'cutout-foliage',
              shadingModel: 'standard',
              baseColor: [1, 1, 1, 1],
              baseColorTextureKey: 'cutout-albedo',
              roughness: 0.75,
              metallic: 0.0,
              alphaMode: 'mask',
              alphaCutoff: 0.4,
              cullMode: 'none',
              ...(alphaToCoverage ? { alphaToCoverage: true } : {}),
            })
            .unwrap();

          const frame: KernelStandardFrameInput = {
            width: SIZE,
            height: SIZE,
            deferredPath: true,
            compactGbuffer,
            camera: {
              viewProj,
              position: [0, 0, 2.4],
              clearColor: [0, 0, 0, 0],
              tonemap: 'none',
              exposure: 1.0,
            },
            lights: [
              {
                kind: 'directional',
                direction: [0.1, -0.2, -0.97],
                color: [1, 1, 1],
                intensity: 3.0,
              },
            ],
            objects: [
              {
                entityId: 1,
                meshKey: 'quad',
                materialKey: 'cutout-foliage',
                worldMatrix: IDENTITY,
              },
            ],
            readbackTicketId: 1,
          };

          renderer.renderFrame(frame).unwrap();
          const pixels = (await renderer.readbackTicket(1)).unwrap().pixels;

          expect(deviceErrors).toEqual([]);

          const discarded = rgbaAt(pixels, 8, 16);
          expect(discarded[3], 'discarded pixel keeps clear alpha 0').toBe(0);

          const surviving = rgbaAt(pixels, 24, 16);
          expect(surviving[1], 'surviving pixel is lit green').toBeGreaterThan(40);
          expect(
            surviving[3],
            'surviving deferred masked pixel must output opaque alpha 255 (not leaked texture alpha 140)',
          ).toBe(255);
        } finally {
          unsub();
          renderer.dispose();
          kernel.dispose();
        }
      });
    }
  }
});
