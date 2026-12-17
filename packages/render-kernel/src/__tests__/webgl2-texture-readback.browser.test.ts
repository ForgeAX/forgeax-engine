import { ensureReady } from '@forgeax/engine-render-wasm';
import { expect, it } from 'vitest';
import { TEXTURE_FORMAT_RGBA8_UNORM } from '../dynamic-texture.js';
import { type WasmWgpuKernelModule, WasmWgpuRenderKernel } from '../wasm-wgpu-kernel.js';

const COPY_SRC = 0x01;
const COPY_DST = 0x02;
const TEXTURE_BINDING = 0x04;
const RENDER_ATTACHMENT = 0x10;

// Runs on every browser engine of the compatibility lanes, including WebKit, where WebGL2 is
// the only backend the kernel can use.
it('uploads texels and reads back a texture and a cleared target on a WebGL2 kernel', async () => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 4;
  document.body.append(canvas);
  const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  const kernel = await WasmWgpuRenderKernel.createForCanvas(module, canvas, 'webgl2');
  try {
    const texels = new Uint8Array([
      11, 22, 33, 255, 44, 55, 66, 255, 77, 88, 99, 255, 111, 122, 133, 255,
    ]);
    const texture = kernel.assets
      .createTexture(
        {
          width: 2,
          height: 2,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: COPY_SRC | COPY_DST | TEXTURE_BINDING,
        },
        texels,
      )
      .unwrap();
    const rec = kernel.beginFrame(1, 4, 4).unwrap();
    const target = rec.acquireTempTexture(
      TEXTURE_FORMAT_RGBA8_UNORM,
      4,
      4,
      1,
      1,
      1,
      RENDER_ATTACHMENT | COPY_SRC,
    );
    rec.beginRenderPass({
      labelId: 1,
      colorAttachments: [{ texture: target, clearColor: [0.2, 0.4, 0.6, 1] }],
    });
    rec.endRenderPass();
    rec.requestReadback(texture, 1);
    rec.requestReadback(target, 2);
    kernel.submitFrame(rec).unwrap();

    const uploaded = (await kernel.readbackTicket(1)).unwrap();
    expect([uploaded.width, uploaded.height]).toEqual([2, 2]);
    expect(Array.from(uploaded.pixels.slice(0, 16))).toEqual(Array.from(texels));
    const cleared = (await kernel.readbackTicket(2)).unwrap();
    expect(Array.from(cleared.pixels.slice(0, 4))).toEqual([51, 102, 153, 255]);
    kernel.assets.destroyTexture(texture).unwrap();
  } finally {
    kernel.dispose();
    canvas.remove();
  }
});
