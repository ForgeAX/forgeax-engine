import {
  ensureKernelModuleReady,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';
import { expect, it } from 'vitest';

const SIZE = 8;
const LAYERS = 4;
const colors = [
  [255, 0, 0],
  [0, 255, 0],
  [0, 0, 255],
  [255, 255, 0],
] as const;

/**
 * Clears each slice of a 3D texture and each layer of an array texture in its own pass, then
 * reads every one back. A backend that ignored the slice of a 3D attachment would leave
 * slices 0-2 holding the last clear (or zero) instead of their own colour.
 */
async function probe(kernel: WasmWgpuRenderKernel, shape: '3d' | '2d-array'): Promise<number[][]> {
  const rec = kernel.beginFrame(1, SIZE, SIZE).unwrap();
  const texture = rec.acquireTempTexture(
    TEXTURE_FORMAT_RGBA8_UNORM,
    SIZE,
    SIZE,
    1,
    LAYERS,
    1,
    0x10 | 0x01,
    undefined,
    shape === '3d',
  );
  colors.forEach(([r, g, b], layer) => {
    rec.beginRenderPass({
      labelId: layer + 1,
      colorAttachments: [
        { texture, arrayLayer: layer, clearColor: [r / 255, g / 255, b / 255, 1] },
      ],
    });
    rec.endRenderPass();
  });
  const firstTicket = shape === '3d' ? 100 : 200;
  for (let layer = 0; layer < LAYERS; layer++)
    rec.requestReadback(texture, firstTicket + layer, 0, layer);
  kernel.submitFrame(rec).unwrap();
  const layers: number[][] = [];
  for (let layer = 0; layer < LAYERS; layer++) {
    const read = (await kernel.readbackTicket(firstTicket + layer)).unwrap();
    layers.push(Array.from(read.pixels.slice(0, 4)));
  }
  return layers;
}

it.each([
  'webgpu',
  'webgl2',
] as const)('writes 3D depth slices and array layers on a %s kernel', async (backend) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  document.body.append(canvas);
  const module = (await ensureKernelModuleReady({ backend })) as WasmWgpuKernelModule;
  const kernel = await WasmWgpuRenderKernel.createForCanvas(module, canvas, backend);
  try {
    for (const shape of ['3d', '2d-array'] as const) {
      expect(await probe(kernel, shape), `${backend} ${shape}`).toEqual(
        colors.map(([r, g, b]) => [r, g, b, 255]),
      );
    }
  } finally {
    kernel.dispose();
    canvas.remove();
  }
}, 60_000);
