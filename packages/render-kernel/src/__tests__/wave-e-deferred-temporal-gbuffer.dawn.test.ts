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
import { createSubsurfaceScatterKernelFeature } from '../pipeline/features/subsurface-scatter-feature.js';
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
// Key of the first generated program's temporal variant, per G-buffer layout.
const TEMPORAL_VARIANT = {
  full: '__wave_e_gbuf_temporal_1',
  'full-subsurface': '__wave_e_gbuf_sss_temporal_1',
  compact: '__wave_e_cgbuf_temporal_1',
} as const;

function redAt(pixels: Uint8Array, x: number, y: number): number {
  return pixels[(y * SIZE + x) * 4] ?? 0;
}

// Deferred screen-space reflections add the scene-temporal target to the G-buffer pass. A
// material whose shader is generated per signature must then draw with a pipeline that has that
// target too; a missing variant is a GPU validation error that fails the whole frame.
describe('generated material shaders in a G-buffer pass with the scene-temporal target', {
  timeout: 120_000,
}, () => {
  for (const layout of ['full', 'full-subsurface', 'compact'] as const) {
    it(`draws a generated-shader material with deferred reflections on (${layout})`, async () => {
      const deviceErrors: string[] = [];
      const kernel = await createOwnedHeadlessKernel();
      const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
      const renderer = KernelStandardSceneRenderer.create(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
      const sss =
        layout === 'full-subsurface'
          ? createSubsurfaceScatterKernelFeature(kernel.assets).unwrap()
          : undefined;
      if (sss !== undefined) renderer.registerFeature(sss.feature);
      try {
        const view = new Float32Array(16);
        const proj = new Float32Array(16);
        const viewProj = new Float32Array(16);
        kernelMat4LookAt([0, 0, 2.4], [0, 0, 0], [0, 1, 0], view);
        kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 20, proj);
        kernelMat4Multiply(proj, view, viewProj);
        renderer.ensureMesh({ key: 'quad', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();
        // A local clipping plane selects a generated shader; x < 0 is discarded in object space.
        renderer
          .ensureMaterial({
            key: 'clipped',
            shadingModel: 'standard',
            baseColor: [0.9, 0.7, 0.2, 1],
            roughness: 0.4,
            clippingPlanes: [[1, 0, 0, 0]],
          })
          .unwrap();
        const frame = (ticket: number, reflections: boolean): KernelStandardFrameInput => ({
          width: SIZE,
          height: SIZE,
          deferredPath: true,
          compactGbuffer: layout === 'compact',
          ...(reflections ? { deferredSsr: { enabled: true } } : {}),
          camera: {
            viewProj,
            position: [0, 0, 2.4],
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: [
            {
              kind: 'directional',
              direction: [0.2, -0.3, -0.93],
              color: [1, 0.95, 0.9],
              intensity: 2.5,
            },
          ],
          objects: [
            { entityId: 1, meshKey: 'quad', materialKey: 'clipped', worldMatrix: IDENTITY },
          ],
          readbackTicketId: ticket,
        });

        renderer.renderFrame(frame(1, false)).unwrap();
        const plain = (await renderer.readbackTicket(1)).unwrap().pixels;
        expect(redAt(plain, 24, 16), 'lit without reflections').toBeGreaterThan(100);
        // A scene without the temporal target does not build the variant.
        expect(renderer.getCustomShaderCode(TEMPORAL_VARIANT[layout])).toBeUndefined();

        // Two frames: the second one runs with the pipelines and history the first one created.
        renderer.renderFrame(frame(2, true)).unwrap();
        await renderer.readbackTicket(2);
        renderer.renderFrame(frame(3, true)).unwrap();
        const reflected = (await renderer.readbackTicket(3)).unwrap().pixels;

        expect(deviceErrors).toEqual([]);
        expect(renderer.getCustomShaderCode(TEMPORAL_VARIANT[layout])).toContain(
          'temporal: vec4<f32>',
        );
        expect(redAt(reflected, 8, 16), 'clipped half stays empty').toBe(0);
        // One front-facing quad has nothing to reflect, so its lit colour must not change.
        expect(Math.abs(redAt(reflected, 24, 16) - redAt(plain, 24, 16))).toBeLessThanOrEqual(4);
      } finally {
        unsub();
        sss?.dispose();
        renderer.dispose();
        kernel.dispose();
      }
    });
  }
});
