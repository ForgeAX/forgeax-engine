import type {
  Buffer,
  Result,
  RhiDevice,
  RhiError,
  Texture,
  TextureView,
} from '@forgeax/engine-rhi';
import { err, ok, RhiError as TableError } from '@forgeax/engine-rhi';
import { writeUintTableRange } from './device/uint-table';
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_COPY_SRC,
  GPU_BUFFER_USAGE_STORAGE,
} from './gpu-usage';

/**
 * Where GPU Scene table rows live: storage buffers, or `rgba32uint` textures
 * read by `textureLoad` on devices without vertex-visible storage buffers.
 */
export type GpuSceneTableBackend = 'buffer' | 'texture';

/** One table texture; row bytes run linearly through texels, `width` texels per line. */
export interface GpuSceneTableTexture {
  readonly texture: Texture;
  readonly view: TextureView;
  readonly width: number;
}

export type GpuSceneTableStorage =
  | { readonly kind: 'buffer'; readonly buffer: Buffer }
  | { readonly kind: 'texture'; readonly texture: Texture; readonly width: number };

export type GpuSceneTableResource =
  | { readonly kind: 'buffer'; readonly buffer: Buffer }
  | ({ readonly kind: 'texture' } & GpuSceneTableTexture);

const TEXEL_BYTES = 16;
const TEXTURE_WIDTH = 1024;
const TEXTURE_USAGE_COPY_DST = 0x02;
const TEXTURE_USAGE_TEXTURE_BINDING = 0x04;

function positiveLimit(value: unknown): number {
  const limit = Number(value);
  return Number.isFinite(limit) && limit > 0 ? limit : Number.MAX_SAFE_INTEGER;
}

function textureWidth(device: RhiDevice): number {
  return Math.min(TEXTURE_WIDTH, positiveLimit(device.limits.maxTextureDimension2D));
}

/** Every table is bound whole: one storage binding, or one 2D texture. */
export function gpuSceneTableByteLimit(device: RhiDevice, backend: GpuSceneTableBackend): number {
  if (backend === 'texture') {
    const dimension = positiveLimit(device.limits.maxTextureDimension2D);
    return Math.min(Number.MAX_SAFE_INTEGER, textureWidth(device) * dimension * TEXEL_BYTES);
  }
  return Math.min(
    positiveLimit(device.limits.maxStorageBufferBindingSize),
    positiveLimit(device.limits.maxBufferSize),
  );
}

export function createGpuSceneTable(
  device: RhiDevice,
  backend: GpuSceneTableBackend,
  label: string,
  size: number,
  capture?: (storage: GpuSceneTableStorage) => void,
): Result<GpuSceneTableResource, RhiError> {
  if (backend === 'buffer') {
    const buffer = device.createBuffer({
      label,
      size,
      usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_COPY_SRC,
      mappedAtCreation: false,
    });
    if (!buffer.ok) return buffer;
    const storage = { kind: 'buffer', buffer: buffer.value } as const;
    capture?.(storage);
    return ok(storage);
  }
  const width = textureWidth(device);
  const height = Math.max(1, Math.ceil(size / (width * TEXEL_BYTES)));
  const texture = device.createTexture({
    label,
    size: { width, height, depthOrArrayLayers: 1 },
    format: 'rgba32uint',
    textureBindingViewDimension: '2d',
    usage: TEXTURE_USAGE_COPY_DST | TEXTURE_USAGE_TEXTURE_BINDING,
  });
  if (!texture.ok) return texture;
  const storage = { kind: 'texture', texture: texture.value, width } as const;
  // A caller taking custody owns cleanup even if native view construction fails or throws.
  capture?.(storage);
  let failure: unknown;
  try {
    const view = device.createTextureView(texture.value, { dimension: '2d' });
    if (view.ok) return ok({ ...storage, view: view.value });
    if (capture !== undefined) return view;
    failure = view.error;
  } catch (cause) {
    if (capture !== undefined) throw cause;
    failure = cause;
  }
  try {
    destroyGpuSceneTable(device, storage);
  } catch (cleanup) {
    failure = new AggregateError([failure, cleanup], 'GPU table view and cleanup failed');
  }
  return err(
    Object.assign(
      new TableError({
        code: 'internal-error',
        expected: 'a complete table view or confirmed native cleanup',
        hint: 'retain the original failure and retire this GPU owner',
      }),
      { cause: failure },
    ),
  );
}

export function destroyGpuSceneTable(device: RhiDevice, table: GpuSceneTableStorage): void {
  if (table.kind === 'buffer') device.destroyBuffer(table.buffer).unwrap();
  else device.destroyTexture(table.texture).unwrap();
}

/** Attempt every owned allocation; a failed result retains exact unknown-effect receipts. */
export function destroyGpuSceneTables(
  device: RhiDevice,
  tables: Iterable<GpuSceneTableStorage>,
): Result<void, RhiError> {
  const failures: { readonly table: GpuSceneTableStorage; readonly cause: unknown }[] = [];
  for (const table of tables) {
    try {
      destroyGpuSceneTable(device, table);
    } catch (cause) {
      failures.push({ table, cause });
    }
  }
  return failures.length === 0
    ? ok(undefined)
    : err(
        Object.assign(
          new TableError({
            code: 'internal-error',
            expected: 'confirmed cleanup for every private GPU table',
            hint: 'retain the failed allocations and retire this GPU owner',
          }),
          { cause: new AggregateError(failures, 'GPU table cleanup remains unconfirmed') },
        ),
      );
}

/**
 * Upload `size` bytes at `offset` of the CPU table image. Texture tables
 * widen the range to whole texels and write at most a partial first line,
 * the full lines, and a partial last line.
 */
export function writeGpuSceneTable(
  device: RhiDevice,
  table: GpuSceneTableStorage,
  source: ArrayBuffer,
  offset: number,
  size: number,
): Result<number, RhiError> {
  if (table.kind === 'buffer') {
    const written = device.queue.writeBuffer(table.buffer, offset, source, offset, size);
    return written.ok ? ok(size) : written;
  }
  return writeUintTableRange(device, table.texture, table.width, source, offset, size);
}
