import { expect, it, vi } from 'vitest';
import {
  readbackBufferBytes,
  readbackBufferBytesBatch,
  readbackTexturePixels,
  readbackTexturePixelsBatch,
} from '../readback';
import { createStubGpuDevice } from './helpers/stub-gpu-device';

function deviceWithRejectedDrain() {
  const device = createStubGpuDevice();
  const destroy = vi.fn();
  const origCreateBuffer = device.createBuffer.bind(device);
  const create = vi.spyOn(device, 'createBuffer').mockImplementation((desc) => {
    const buf = origCreateBuffer(desc);
    const origDestroy = buf.destroy.bind(buf);
    buf.destroy = () => {
      destroy(buf);
      origDestroy();
      return undefined;
    };
    return buf;
  });
  const drain = vi
    .spyOn(device.queue, 'onSubmittedWorkDone')
    .mockImplementation(() => Promise.reject(new Error('device lost while draining')));
  return { device, destroy, drain, create };
}

it.each([
  'single',
  'batch',
] as const)('%s buffer readback uses map-readable copy staging and retires it after a rejected drain', async (mode) => {
  const { device, destroy, create, drain } = deviceWithRejectedDrain();
  const source = device.createBuffer({ size: 8, usage: 4 });
  create.mockClear();
  const result =
    mode === 'single'
      ? await readbackBufferBytes(device, source, 4)
      : await readbackBufferBytesBatch(device, [
          { handleId: 'first', buffer: source, size: 4 },
          { handleId: 'second', buffer: source, size: 8 },
        ]);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error.code).toBe('readback-failed');
    expect(result.error.detail.cause).toContain('device lost while draining');
  }
  expect(drain).toHaveBeenCalledTimes(1);
  expect(create.mock.calls).toEqual(
    mode === 'single'
      ? [[{ size: 4, usage: 9 }]]
      : [[{ size: 4, usage: 9 }], [{ size: 8, usage: 9 }]],
  );
  expect(destroy).toHaveBeenCalledTimes(mode === 'single' ? 1 : 2);
  for (const staging of create.mock.results) expect(destroy).toHaveBeenCalledWith(staging.value);
  expect(destroy).not.toHaveBeenCalledWith(source);
});

it.each([
  'single',
  'batch',
] as const)('%s texture readback uses aligned map-readable copy staging and retires it after a rejected drain', async (mode) => {
  const { device, destroy, create, drain } = deviceWithRejectedDrain();
  const texture = device.createTexture({ size: [1, 1, 2], format: 'rgba8unorm', usage: 1 });
  if (mode === 'single') {
    await expect(readbackTexturePixels(device, texture, 1, 1)).rejects.toThrow(
      'device lost while draining',
    );
  } else {
    const result = await readbackTexturePixelsBatch(
      device,
      ['first', 'second'].map((handleId) => ({
        handleId,
        texture,
        bytesPerBlock: 4,
        blockWidth: 1,
        blockHeight: 1,
        totalBytes: 8,
        slices: [
          { layer: 0, mip: 0, width: 1, height: 1, byteOffset: 0, byteLength: 4 },
          { layer: 1, mip: 0, width: 1, height: 1, byteOffset: 4, byteLength: 4 },
        ],
      })),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('readback-failed');
      expect(result.error.detail.cause).toContain('device lost while draining');
    }
  }
  expect(drain).toHaveBeenCalledTimes(1);
  expect(create.mock.calls).toEqual(
    Array.from({ length: mode === 'single' ? 1 : 2 }, () => [
      { size: mode === 'single' ? 256 : 512, usage: 9 },
    ]),
  );
  expect(destroy).toHaveBeenCalledTimes(mode === 'single' ? 1 : 2);
  for (const staging of create.mock.results) expect(destroy).toHaveBeenCalledWith(staging.value);
});

it('retires buffer staging when a capture timeout cancels a pending queue drain', async () => {
  const device = createStubGpuDevice();
  const source = device.createBuffer({ size: 8, usage: 4 });
  const destroy = vi.fn();
  const origCreateBuffer = device.createBuffer.bind(device);
  vi.spyOn(device, 'createBuffer').mockImplementation((desc) => {
    const buf = origCreateBuffer(desc);
    const origDestroy = buf.destroy.bind(buf);
    buf.destroy = () => {
      destroy(buf);
      origDestroy();
      return undefined;
    };
    return buf;
  });
  vi.spyOn(device.queue, 'onSubmittedWorkDone').mockImplementation(
    () => new Promise<undefined>(() => {}),
  );
  let cancelled = false;
  const pending = readbackBufferBytesBatch(
    device,
    [{ handleId: 'source', buffer: source, size: 8 }],
    { isCancelled: () => cancelled },
  );
  cancelled = true;
  const result = await pending;
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error.detail.cause).toContain('cancelled');
  expect(destroy).toHaveBeenCalledTimes(1);
  expect(destroy).not.toHaveBeenCalledWith(source);
});

it('unmaps a late success after a later resource-start callback has failed', async () => {
  const device = createStubGpuDevice();
  const source = device.createBuffer({ size: 8, usage: 4 });
  const origCreateBuffer = device.createBuffer.bind(device);
  const destroy = vi.fn();
  let resolveMap!: () => void;
  const unmap = vi.fn();
  vi.spyOn(device, 'createBuffer').mockImplementation((descriptor) => {
    const buf = origCreateBuffer(descriptor);
    const origDestroy = buf.destroy.bind(buf);
    buf.destroy = () => {
      destroy(buf);
      origDestroy();
      return undefined;
    };
    buf.mapAsync = () =>
      new Promise<undefined>((resolve) => {
        resolveMap = () => resolve(undefined);
      });
    buf.unmap = () => {
      unmap();
      return undefined;
    };
    buf.getMappedRange = () => {
      throw new Error('retired mapping must not be read');
    };
    return buf;
  });
  const result = await readbackBufferBytesBatch(
    device,
    [
      { handleId: 'first', buffer: source, size: 8 },
      { handleId: 'second', buffer: source, size: 8 },
    ],
    {
      onResourceStart(handleId) {
        if (handleId === 'second') throw new Error('observer failed');
      },
    },
  );
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error.detail.cause).toContain('observer failed');
  expect(destroy).toHaveBeenCalledTimes(2);
  resolveMap();
  await Promise.resolve();
  await Promise.resolve();
  expect(unmap).toHaveBeenCalledTimes(1);
});

it.each([
  ['buffer', 'single'],
  ['buffer', 'batch'],
  ['texture', 'single'],
  ['texture', 'batch'],
] as const)('%s %s readback stops before draining a rejected submission and retires staging', async (kind, mode) => {
  const { device, destroy, create, drain } = deviceWithRejectedDrain();
  const source =
    kind === 'buffer'
      ? device.createBuffer({ size: 4, usage: 4 })
      : device.createTexture({ size: [1, 1, 1], format: 'rgba8unorm', usage: 1 });
  create.mockClear();
  vi.spyOn(device.queue, 'submit').mockImplementation(() => {
    throw new Error('queue-submit-failed: driver refused');
  });
  const start = vi.fn();
  if (kind === 'texture' && mode === 'single') {
    await expect(readbackTexturePixels(device, source as GPUTexture, 1, 1)).rejects.toThrow(
      'queue-submit-failed',
    );
  } else {
    const result =
      kind === 'buffer'
        ? mode === 'single'
          ? await readbackBufferBytes(device, source as GPUBuffer, 4)
          : await readbackBufferBytesBatch(
              device,
              [{ handleId: 'source', buffer: source as GPUBuffer, size: 4 }],
              { onResourceStart: start },
            )
        : await readbackTexturePixelsBatch(
            device,
            [
              {
                handleId: 'source',
                texture: source as GPUTexture,
                bytesPerBlock: 4,
                blockWidth: 1,
                blockHeight: 1,
                totalBytes: 4,
                slices: [{ layer: 0, mip: 0, width: 1, height: 1, byteOffset: 0, byteLength: 4 }],
              },
            ],
            { onResourceStart: start },
          );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.detail.phase).toBe('copy');
      expect(result.error.detail.cause).toContain('queue-submit-failed');
    }
  }
  expect(drain).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(destroy).toHaveBeenCalledTimes(1);
  expect(destroy).toHaveBeenCalledWith(create.mock.results[0]?.value);
  expect(destroy).not.toHaveBeenCalledWith(source);
});
