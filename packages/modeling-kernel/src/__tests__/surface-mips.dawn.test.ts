import { expect, it } from 'vitest';
import { WebGpuSurfaceAccelerator } from '../index';

it('retains all texels while reducing single-row and single-column mip chains', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn must supply a WebGPU adapter');
  const device = await adapter.requestDevice();
  try {
    const gpu = new WebGpuSurfaceAccelerator(device);
    for (const [width, height] of [
      [1, 8],
      [8, 1],
    ] as const) {
      const pixels = Uint8Array.from({ length: width * height * 4 }, (_, i) =>
        i % 4 === 3 ? 255 : (37 * i + 31) % 256,
      );
      const result = await gpu.generateMipChainRgba8(pixels, width, height, { layout: 'color' });
      expect(result.levels.map((level) => level.length)).toEqual([32, 16, 8, 4]);
      expect(result.levels[0]).toEqual(pixels);
      // Linear filtering of eight equally weighted input texels, rounded to RGBA8.
      expect(Array.from(result.levels[3] as Uint8Array)).toEqual([101, 106, 143, 255]);
    }
  } finally {
    device.destroy();
  }
});
