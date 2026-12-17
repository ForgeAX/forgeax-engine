import { expect, it, vi } from 'vitest';
import { isDepth32FloatCopySource, readbackDepthTexture } from '../readback-depth';

it.each([
  { width: 3, copySource: true, direct: true },
  { width: 64, copySource: true, direct: true },
  { width: 3, copySource: false, direct: false },
])('routes depth readback copySource=$copySource width=$width', async ({
  width,
  copySource,
  direct,
}) => {
  const height = 2;
  const expected = new Uint8Array(
    new Float32Array(Array.from({ length: width * height }, (_, index) => index / (width * height)))
      .buffer,
  );
  const storage = new Map<unknown, Uint8Array>();
  const unmap = vi.fn();
  const destroyBuffer = vi.fn();
  const createBuffer = vi.fn(({ size }: { size: number }) => {
    const bytes = new Uint8Array(size);
    const buffer = {
      mapAsync: async () => undefined,
      getMappedRange: () => bytes.buffer,
      unmap,
      destroy: destroyBuffer,
    };
    storage.set(buffer, bytes);
    return buffer;
  });
  const copy = vi.fn(
    (
      source: { aspect: string; mipLevel: number; origin: { z: number } },
      destination: { buffer: unknown; offset: number; bytesPerRow: number },
    ) => {
      const bytes = storage.get(destination.buffer);
      if (bytes === undefined) throw new Error('unknown staging buffer');
      for (let row = 0; row < height; row++)
        bytes.set(
          expected.subarray(row * width * 4, (row + 1) * width * 4),
          destination.offset + row * destination.bytesPerRow,
        );
      expect(source).toMatchObject({ aspect: 'depth-only', mipLevel: 1, origin: { z: 2 } });
    },
  );
  const createTexture = vi.fn();
  const createPipeline = vi.fn();
  const createShaderModule = vi.fn(() => {
    throw new Error('native depth copy must not compile a raster shader');
  });
  const device = {
    limits: { maxBufferSize: 1024 * 1024 },
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createShaderModule,
    createTexture,
    createRenderPipeline: createPipeline,
    createBuffer,
    createCommandEncoder: () => ({ copyTextureToBuffer: copy, finish: () => ({}) }),
    queue: { submit: () => undefined, onSubmittedWorkDone: async () => undefined },
  } as unknown as GPUDevice;
  const sourceTexture = {
    createView: () => ({}),
  } as unknown as GPUTexture;
  const result = await readbackDepthTexture(
    device,
    sourceTexture,
    width,
    height,
    1,
    2,
    true,
    undefined,
    copySource,
  );
  if (!direct) {
    expect(result.ok).toBe(false);
    expect(createShaderModule).toHaveBeenCalledTimes(1);
    expect(copy).not.toHaveBeenCalled();
    expect(createBuffer).not.toHaveBeenCalled();
    return;
  }
  expect(result.ok, result.ok ? undefined : JSON.stringify(result.error)).toBe(true);
  if (result.ok) expect(result.value).toEqual(expected);
  expect(copy).toHaveBeenCalledTimes(1);
  expect(createBuffer).toHaveBeenCalledExactlyOnceWith({ size: 512, usage: 9 });
  expect(unmap).toHaveBeenCalledTimes(1);
  expect(destroyBuffer).toHaveBeenCalledTimes(1);
  expect(createShaderModule).not.toHaveBeenCalled();
  expect(createTexture).not.toHaveBeenCalled();
  expect(createPipeline).not.toHaveBeenCalled();
});

it('requires explicit depth32float and COPY_SRC metadata', () => {
  expect(isDepth32FloatCopySource('depth32float', 0x15)).toBe(true);
  expect(isDepth32FloatCopySource('depth32float', 0x14)).toBe(false);
  expect(isDepth32FloatCopySource('depth24plus', 0x15)).toBe(false);
  expect(isDepth32FloatCopySource('depth32float-stencil8', 0x15)).toBe(false);
  expect(isDepth32FloatCopySource(undefined, 0x15)).toBe(false);
  expect(isDepth32FloatCopySource('depth32float', undefined)).toBe(false);
});
