import * as gpu from '@forgeax/engine-rhi-debug/webgpu-adapter';
import { numMipLevels } from '@forgeax/engine-types';
import { assert, expect, it } from 'vitest';
import { blitMipmapsSync, getOrCreateMipmapPipeline } from '../device/mipmap-generator';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';

it.each([
  { name: 'sRGB mid-gray', format: 'rgba8unorm-srgb', width: 2, values: [188], expected: 188 },
  { name: 'linear mid-gray', format: 'rgba8unorm', width: 2, values: [128], expected: 128 },
  { name: 'nine-level chain', format: 'rgba8unorm', width: 256, values: [128], expected: 128 },
  {
    name: 'sRGB black-white average',
    format: 'rgba8unorm-srgb',
    width: 2,
    values: [0, 255],
    expected: 188,
  },
  {
    name: 'linear black-white average',
    format: 'rgba8unorm',
    width: 2,
    values: [0, 255],
    expected: 128,
  },
] as const)('generates $name mipmaps in linear light and reads the real final mip', async ({
  format,
  width,
  values,
  expected,
}) => {
  const device = (await (await gpu.rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  const raw = gpu._internal_getRawDevice(device);
  assert(raw);
  raw.pushErrorScope('validation');
  const levels = numMipLevels({ width, height: width });
  const data = new Uint8Array(width * width * 4);
  for (let i = 0; i < width * width; i++) {
    const channel = values[i % values.length] ?? 0;
    data.set([channel, channel, channel, 255], i * 4);
  }
  const texture = device
    .createTexture({
      size: { width, height: width, depthOrArrayLayers: 1 },
      mipLevelCount: levels,
      format,
      usage:
        GPU_TEXTURE_USAGE_TEXTURE_BINDING |
        GPU_TEXTURE_USAGE_COPY_DST |
        GPU_TEXTURE_USAGE_COPY_SRC |
        GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
    })
    .unwrap();
  const readback = device.createBuffer({ size: 256, usage: 9 }).unwrap();
  try {
    device.queue
      .writeTexture(
        { texture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        data,
        { offset: 0, bytesPerRow: width * 4, rowsPerImage: width },
        { width, height: width, depthOrArrayLayers: 1 },
      )
      .unwrap();
    (
      await getOrCreateMipmapPipeline(device, format, (_device, descriptor) =>
        gpu.createShaderModule(device, descriptor),
      )
    ).unwrap();
    blitMipmapsSync(device, texture, { width, height: width, format, levels }).unwrap();
    expect(levels).toBe(width === 256 ? 9 : 2);
    const encoder = device.createCommandEncoder().unwrap();
    encoder.copyTextureToBuffer(
      { texture, mipLevel: levels - 1 },
      { buffer: readback, bytesPerRow: 256, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 },
    );
    device.queue.submit([encoder.finish().unwrap()]).unwrap();
    const mapped = (await readback.mapAsync(1)).unwrap();
    const pixel = Array.from(new Uint8Array(mapped.getMappedRange().unwrap()).subarray(0, 4));
    mapped.unmap();
    for (const channel of [0, 1, 2])
      expect(Math.abs((pixel[channel] ?? 0) - expected)).toBeLessThanOrEqual(1);
    expect(pixel[3]).toBe(255);
    expect(await raw.popErrorScope()).toBeNull();
  } finally {
    device.destroyTexture(texture).unwrap();
    device.destroyBuffer(readback).unwrap();
    raw.destroy();
  }
});
