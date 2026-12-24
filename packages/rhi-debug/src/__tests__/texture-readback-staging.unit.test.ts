import { expect, it, vi } from 'vitest';
import { readbackTexturePixels, readbackTexturePixelsBatch } from '../readback';
import { computeTextureLayout } from '../texel-layout';
import { createStubGpuDevice, type StubGpuBuffer } from './helpers/stub-gpu-device';

it.each([
  ['r8uint', 33, 3, 33, 3, 256],
  ['r32uint', 33, 3, 132, 3, 256],
  ['rg32uint', 31, 3, 248, 3, 256],
  ['rg32uint', 32, 3, 256, 3, 256],
  ['rg32uint', 33, 3, 264, 3, 512],
  ['rgba16float', 33, 3, 264, 3, 512],
  ['rgba32uint', 33, 3, 528, 3, 768],
  ['bc3-rgba-unorm', 68, 12, 272, 3, 512],
] as const)('reads %s at %i x %i without a caller-supplied stride', async (format, width, height, rowBytes, rows, pitch) => {
  const device = createStubGpuDevice();
  const texture = device.createTexture({ size: [width, height], format, usage: 1 });
  const expected = Uint8Array.from(
    { length: rowBytes * rows },
    (_, i) => (i * 13 + (i >> 8)) & 255,
  );
  const encoder = device.createCommandEncoder();
  vi.spyOn(device, 'createCommandEncoder').mockReturnValue(encoder);
  const copy = vi.spyOn(encoder, 'copyTextureToBuffer').mockImplementation((_, dst) => {
    const staging = new Uint8Array((dst.buffer as StubGpuBuffer)._backing).fill(0xcd);
    if (!dst.bytesPerRow || dst.bytesPerRow < rowBytes) throw new Error('short texture row');
    for (let y = 0; y < rows; y++) {
      staging.set(expected.subarray(y * rowBytes, (y + 1) * rowBytes), y * dst.bytesPerRow);
    }
  });
  const bytes = await readbackTexturePixels(device, texture, width, height);
  expect(copy).toHaveBeenCalledWith(
    expect.objectContaining({ texture }),
    expect.objectContaining({ bytesPerRow: pitch, rowsPerImage: rows, offset: 0 }),
    { width, height, depthOrArrayLayers: 1 },
  );
  expect(bytes.byteLength).toBe(expected.byteLength);
  expect(bytes).toEqual(expected);
});

it('does not estimate a four-byte stride for an unrecognized texture', async () => {
  const device = createStubGpuDevice();
  const texture = { format: 'unknown' } as unknown as GPUTexture;
  const create = vi.spyOn(device, 'createBuffer');
  await expect(readbackTexturePixels(device, texture, 33, 2)).rejects.toThrow('unknown');
  expect(create).not.toHaveBeenCalled();
});

it('preserves the explicit texel size for a single stencil plane', async () => {
  const device = createStubGpuDevice();
  const texture = device.createTexture({
    size: [33, 2],
    format: 'depth32float-stencil8',
    usage: 1,
  });
  const bytes = await readbackTexturePixels(device, texture, 33, 2, {
    aspect: 'stencil-only',
    bytesPerTexel: 1,
  });
  expect(bytes.byteLength).toBe(66);
});

it.each([
  { format: 'rgba16float', maxBufferSize: 256 * 1024 * 1024, allocations: 1 },
  { format: 'bc3-rgba-unorm', maxBufferSize: 256 * 1024 * 1024, allocations: 1 },
  { format: 'rgba16float', maxBufferSize: 2048, allocations: 4 },
  { format: 'bc3-rgba-unorm', maxBufferSize: 2048, allocations: 2 },
] as const)('preserves every layer/mip of $format in $allocations staging allocations under maxBufferSize=$maxBufferSize', async ({
  format,
  maxBufferSize,
  allocations,
}) => {
  const layout = computeTextureLayout(
    format,
    format === 'bc3-rgba-unorm' ? 12 : 9,
    format === 'bc3-rgba-unorm' ? 8 : 5,
    3,
    4,
  );
  if (layout === undefined) throw new Error('missing test texture layout');
  const storage = new Map<GPUBuffer, Uint8Array>();
  const maps = vi.fn();
  const unmap = vi.fn();
  const destroy = vi.fn();
  const create = vi.fn(({ size }: { size: number }) => {
    if (size > maxBufferSize) throw new Error('staging allocation exceeds device limit');
    const bytes = new Uint8Array(size).fill(0xcd);
    const buffer = {
      mapAsync: async () => {
        maps();
        return undefined;
      },
      getMappedRange: () => bytes.buffer,
      unmap,
      destroy: () => {
        destroy(buffer);
        return undefined;
      },
    } as unknown as GPUBuffer;
    storage.set(buffer, bytes);
    return buffer;
  });
  const pattern = (layer: number, mip: number, row: number, byte: number) =>
    (layer * 67 + mip * 29 + row * 13 + byte * 3) & 255;
  const copy = vi.fn(
    (
      source: { mipLevel: number; origin: { z: number } },
      destination: { buffer: GPUBuffer; offset: number; bytesPerRow: number },
      extent: { width: number; height: number },
    ) => {
      const bytes = storage.get(destination.buffer);
      if (bytes === undefined) throw new Error('copy targets unknown staging');
      const rowBytes = (extent.width / layout.blockWidth) * layout.bytesPerBlock;
      const rows = extent.height / layout.blockHeight;
      for (let row = 0; row < rows; row++)
        for (let byte = 0; byte < rowBytes; byte++)
          bytes[destination.offset + row * destination.bytesPerRow + byte] = pattern(
            source.origin.z,
            source.mipLevel,
            row,
            byte,
          );
    },
  );
  const submit = vi.fn(() => undefined);
  const starts = vi.fn();
  const completes = vi.fn();
  const device = {
    limits: { maxBufferSize },
    createBuffer: create,
    createCommandEncoder: () => ({ copyTextureToBuffer: copy, finish: () => ({}) }),
    queue: { submit, onSubmittedWorkDone: async () => undefined },
  } as unknown as GPUDevice;
  const result = (
    await readbackTexturePixelsBatch(
      device,
      [{ handleId: 'texture', texture: {} as GPUTexture, ...layout }],
      {
        onResourceStart: starts,
        onResourceComplete: completes,
      },
    )
  ).unwrap();
  const expected = new Uint8Array(layout.totalBytes);
  for (const slice of layout.slices) {
    const rowBytes = Math.ceil(slice.width / layout.blockWidth) * layout.bytesPerBlock;
    const rows = Math.ceil(slice.height / layout.blockHeight);
    for (let row = 0; row < rows; row++)
      for (let byte = 0; byte < rowBytes; byte++)
        expected[slice.byteOffset + row * rowBytes + byte] = pattern(
          slice.layer,
          slice.mip,
          row,
          byte,
        );
  }
  expect(new Uint8Array(result.get('texture') as ArrayBuffer)).toEqual(expected);
  expect(copy).toHaveBeenCalledTimes(layout.slices.length);
  expect(create).toHaveBeenCalledTimes(allocations);
  expect(maps).toHaveBeenCalledTimes(allocations);
  expect(unmap).toHaveBeenCalledTimes(allocations);
  expect(destroy).toHaveBeenCalledTimes(allocations);
  for (const res of create.mock.results) expect(destroy).toHaveBeenCalledWith(res.value);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(starts).toHaveBeenCalledExactlyOnceWith('texture');
  expect(completes).toHaveBeenCalledExactlyOnceWith('texture');
});
