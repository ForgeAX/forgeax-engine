import { describe, expect, it } from 'vitest';
import { KernelStandardSceneRenderer, TEXTURE_FORMAT_BC7_RGBA_UNORM_SRGB } from '../index.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

describe('compressed texture upload through the standard renderer', () => {
  it('uploads block-compressed mip chains through ensureTexture without setting RENDER_ATTACHMENT usage', async () => {
    let device: GPUDevice | undefined;
    const writes: Array<{
      mipLevel: number;
      byteLength: number;
      bytesPerRow: number | undefined;
      rowsPerImage: number | undefined;
      width: number;
      height: number;
    }> = [];
    const kernel = await createOwnedHeadlessKernel({
      deviceCreated(created) {
        device = created;
        const writeTexture = created.queue.writeTexture.bind(created.queue);
        created.queue.writeTexture = (dest, data, layout, size) => {
          const extent = size as GPUExtent3DDict;
          writes.push({
            mipLevel: dest.mipLevel ?? 0,
            byteLength: (data as ArrayBufferView).byteLength,
            bytesPerRow: layout.bytesPerRow,
            rowsPerImage: layout.rowsPerImage,
            width: extent.width,
            height: extent.height ?? 1,
          });
          writeTexture(dest, data, layout, size);
        };
      },
    });
    expect(device?.features.has('texture-compression-bc')).toBe(true);
    const createdDescs: Array<{ format?: number; mipLevelCount?: number; usage?: number }> = [];
    const origCreate = kernel.assets.createTexture.bind(kernel.assets);
    kernel.assets.createTexture = (desc, data) => {
      createdDescs.push({
        format: desc.format,
        mipLevelCount: desc.mipLevelCount,
        usage: desc.usage,
      });
      return origCreate(desc, data);
    };
    const rendererRes = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    });
    expect(rendererRes.ok).toBe(true);
    if (!rendererRes.ok) return;
    const renderer = rendererRes.value;
    try {
      writes.length = 0;
      // 8x8 BC7: mip0 = 2x2 blocks * 16B = 64B, mip1 (4x4) = 1x1 * 16B = 16B, mip2 (2x2) = 1x1 * 16B = 16B
      const payload = new Uint8Array(64 + 16 + 16);
      const texRes = renderer.ensureTexture({
        key: 'compressed-bc7-mip',
        width: 8,
        height: 8,
        data: payload,
        format: 'bc7-rgba-unorm-srgb',
        mipLevelCount: 3,
        generateMips: true,
        label: 'test.bc7',
      });
      expect(texRes.ok).toBe(true);
      const last = createdDescs.at(-1);
      expect(last?.format).toBe(TEXTURE_FORMAT_BC7_RGBA_UNORM_SRGB);
      expect(last?.mipLevelCount).toBe(3);
      // RENDER_ATTACHMENT (0x10) must never be set on compressed formats.
      expect((last?.usage ?? 0) & 0x10).toBe(0);
      expect(writes).toEqual([
        { mipLevel: 0, byteLength: 64, bytesPerRow: 32, rowsPerImage: 2, width: 8, height: 8 },
        { mipLevel: 1, byteLength: 16, bytesPerRow: 16, rowsPerImage: 1, width: 4, height: 4 },
        { mipLevel: 2, byteLength: 16, bytesPerRow: 16, rowsPerImage: 1, width: 4, height: 4 },
      ]);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });
});
