// Preserved D38 real-device texture & depth readback invariants
// (migrated from retired apps/dual-impl-spike/scripts/texture-4x4.mjs and
// scripts/spikes/shadow-depth-readback.mjs).

import { describe, expect, it } from 'vitest';
import { requestRealGpuDevice } from './helpers/real-gpu-device';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';

const BYTES_PER_ROW_ALIGN = 256;
const SOURCE_4X4_RGBA8 = new Uint8Array([
  0x00, 0x00, 0x00, 0xff, 0x10, 0x20, 0x30, 0xff, 0x40, 0x50, 0x60, 0xff, 0x70, 0x80, 0x90, 0xff,
  0xa0, 0xb0, 0xc0, 0xff, 0xd0, 0xe0, 0xf0, 0xff, 0x0a, 0x1b, 0x2c, 0xff, 0x3d, 0x4e, 0x5f, 0xff,
  0x11, 0x22, 0x33, 0xff, 0x44, 0x55, 0x66, 0xff, 0x77, 0x88, 0x99, 0xff, 0xaa, 0xbb, 0xcc, 0xff,
  0xdd, 0xee, 0xff, 0xff, 0x01, 0x03, 0x05, 0xff, 0x07, 0x09, 0x0b, 0xff, 0x0d, 0x0f, 0x11, 0xff,
]);

describe.skipIf(SKIP_DAWN)('real-device texture and depth readback invariants (D38)', () => {
  it('round-trips a 4x4 rgba8unorm texture across 256-byte row-stride boundaries with zero tolerance (epsilon=0)', async () => {
    const device = await requestRealGpuDevice();
    const width = 4;
    const height = 4;
    const bpp = 4;
    const tightRow = width * bpp;
    const padded = new Uint8Array(BYTES_PER_ROW_ALIGN * height);
    for (let r = 0; r < height; r++) {
      padded.set(
        SOURCE_4X4_RGBA8.subarray(r * tightRow, (r + 1) * tightRow),
        r * BYTES_PER_ROW_ALIGN,
      );
    }

    const texture = device.createTexture({
      label: 'd38-4x4-rgba8',
      size: { width, height, depthOrArrayLayers: 1 },
      format: 'rgba8unorm',
      usage: 0x01 | 0x02, // COPY_SRC | COPY_DST
    });
    const readback = device.createBuffer({
      label: 'd38-4x4-readback',
      size: BYTES_PER_ROW_ALIGN * height,
      usage: 0x01 | 0x08, // MAP_READ | COPY_DST
    });

    try {
      device.queue.writeTexture(
        { texture, mipLevel: 0, origin: [0, 0, 0] },
        padded,
        { offset: 0, bytesPerRow: BYTES_PER_ROW_ALIGN, rowsPerImage: height },
        { width, height, depthOrArrayLayers: 1 },
      );

      const encoder = device.createCommandEncoder({ label: 'd38-4x4-copy' });
      encoder.copyTextureToBuffer(
        { texture, mipLevel: 0, origin: [0, 0, 0] },
        { buffer: readback, offset: 0, bytesPerRow: BYTES_PER_ROW_ALIGN, rowsPerImage: height },
        { width, height, depthOrArrayLayers: 1 },
      );
      device.queue.submit([encoder.finish()]);
      await device.queue.onSubmittedWorkDone();

      await readback.mapAsync(0x01); // GPUMapMode.READ
      const mapped = new Uint8Array(readback.getMappedRange().slice(0));
      readback.unmap();

      const actual = new Uint8Array(tightRow * height);
      for (let r = 0; r < height; r++) {
        actual.set(
          mapped.subarray(r * BYTES_PER_ROW_ALIGN, r * BYTES_PER_ROW_ALIGN + tightRow),
          r * tightRow,
        );
      }

      // Zero-tolerance byte-exact equality (epsilon = 0) with structured first-diff diagnostic.
      let firstDiffIndex = -1;
      for (let i = 0; i < SOURCE_4X4_RGBA8.byteLength; i++) {
        if (actual[i] !== SOURCE_4X4_RGBA8[i]) {
          firstDiffIndex = i;
          break;
        }
      }
      expect(
        firstDiffIndex,
        firstDiffIndex >= 0
          ? `byte mismatch at index ${firstDiffIndex}: expected=${SOURCE_4X4_RGBA8[firstDiffIndex]} actual=${actual[firstDiffIndex]}`
          : undefined,
      ).toBe(-1);
    } finally {
      readback.destroy();
      texture.destroy();
      device.destroy();
    }
  });

  it('reads back a cleared depth32float shadow RT within 1e-6 and surfaces validation failure on depth24plus copyTextureToBuffer', async () => {
    const device = await requestRealGpuDevice();
    const depth32 = device.createTexture({
      label: 'd38-depth32float',
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      format: 'depth32float',
      usage: 0x10 | 0x01, // RENDER_ATTACHMENT | COPY_SRC
    });
    const depth24 = device.createTexture({
      label: 'd38-depth24plus',
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      format: 'depth24plus',
      usage: 0x10 | 0x01, // RENDER_ATTACHMENT | COPY_SRC
    });
    const readback = device.createBuffer({
      label: 'd38-depth-readback',
      size: BYTES_PER_ROW_ALIGN,
      usage: 0x01 | 0x08, // MAP_READ | COPY_DST
    });

    try {
      const enc = device.createCommandEncoder({ label: 'd38-depth32-clear' });
      enc
        .beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: depth32.createView(),
            depthClearValue: 0.5,
            depthLoadOp: 'clear',
            depthStoreOp: 'store',
          },
        })
        .end();
      enc.copyTextureToBuffer(
        { texture: depth32 },
        { buffer: readback, bytesPerRow: BYTES_PER_ROW_ALIGN, rowsPerImage: 1 },
        { width: 1, height: 1, depthOrArrayLayers: 1 },
      );
      device.queue.submit([enc.finish()]);
      await device.queue.onSubmittedWorkDone();

      await readback.mapAsync(0x01);
      const decoded = new Float32Array(readback.getMappedRange().slice(0, 4))[0] ?? Number.NaN;
      readback.unmap();
      expect(Math.abs(decoded - 0.5)).toBeLessThanOrEqual(1e-6);

      // WebGPU forbids copyTextureToBuffer on depth24plus; verify explicit validation error.
      device.pushErrorScope('validation');
      const badEnc = device.createCommandEncoder({ label: 'd38-depth24-copy' });
      badEnc.copyTextureToBuffer(
        { texture: depth24 },
        { buffer: readback, bytesPerRow: BYTES_PER_ROW_ALIGN, rowsPerImage: 1 },
        { width: 1, height: 1, depthOrArrayLayers: 1 },
      );
      device.queue.submit([badEnc.finish()]);
      const validationErr = await device.popErrorScope();
      expect(validationErr).not.toBeNull();
    } finally {
      readback.destroy();
      depth32.destroy();
      depth24.destroy();
      device.destroy();
    }
  });
});
