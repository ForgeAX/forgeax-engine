import type { Buffer, RhiDevice, RhiError } from '@forgeax/engine-rhi';
import { ok, type Result } from '@forgeax/engine-types';

export function rayBufferSize(data: ArrayBufferView | number): number {
  return typeof data === 'number' ? data : data.byteLength;
}

/** All native bytes start at zero. Only a published prefix needs a queue write. */
export function createRayBuffer(
  device: RhiDevice,
  label: string,
  data: ArrayBufferView | number,
  usage: number,
  size = rayBufferSize(data),
): Result<Buffer, RhiError> {
  const buffer = device.createBuffer({ label, size, usage });
  if (!buffer.ok || typeof data === 'number') return buffer;
  let written: Result<void, RhiError>;
  try {
    written = device.queue.writeBuffer(buffer.value, 0, data);
  } catch (cause) {
    device.destroyBuffer(buffer.value);
    throw cause;
  }
  if (written.ok) return buffer;
  device.destroyBuffer(buffer.value);
  return written;
}

/** The published buffer map is also the complete retirement set for this allocation. */
export function createRayBuffers<Key extends string>(
  device: RhiDevice,
  label: string,
  data: Record<Key, Uint8Array | number>,
  uniform = 'settings',
  keys: readonly Key[] = Object.keys(data) as Key[],
): Result<
  {
    readonly buffers: Readonly<Record<Key, Buffer>>;
    readonly byteLength: number;
    readonly disposed: boolean;
    dispose(): void;
    fail<E>(failure: Result<never, E>): Result<never, E>;
  },
  RhiError
> {
  const buffers = {} as Record<Key, Buffer>;
  let disposed = false;
  let byteLength = 0;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const key in buffers) device.destroyBuffer(buffers[key]);
  };
  const fail = <E>(failure: Result<never, E>) => {
    dispose();
    return failure;
  };
  try {
    for (const key of keys) {
      const payload = data[key];
      const size = rayBufferSize(payload);
      const buffer = createRayBuffer(
        device,
        `${label}.${key}`,
        payload,
        (key === uniform ? 64 : 128) | 12,
        size,
      );
      if (!buffer.ok) return fail(buffer);
      buffers[key] = buffer.value;
      byteLength += size;
    }
  } catch (error) {
    dispose();
    throw error;
  }
  return ok({
    buffers: Object.freeze(buffers),
    byteLength,
    get disposed() {
      return disposed;
    },
    dispose,
    fail,
  });
}
