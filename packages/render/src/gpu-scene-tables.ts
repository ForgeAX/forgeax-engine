import type { Buffer, Result, RhiDevice, Texture, TextureView } from '@forgeax/engine-rhi';
import { err, ok, RhiError } from '@forgeax/engine-rhi';
import { MATERIAL_SCENE_ADDRESS_UNIT_BYTES } from '@forgeax/engine-types';
import { writeUintTableRange } from './device/uint-table';
import { GPU_SCENE_LAYOUTS, type GpuSceneTableLayout } from './gpu-scene-schema';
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

export function internalSceneRhiError(expected: string, hint: string, cause?: unknown): RhiError {
  const error = new RhiError({ code: 'internal-error', expected, hint });
  return cause === undefined ? error : Object.assign(error, { cause });
}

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
    internalSceneRhiError(
      'a complete table view or confirmed native cleanup',
      'retain the original failure and retire this GPU owner',
      failure,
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
        internalSceneRhiError(
          'confirmed cleanup for every private GPU table',
          'retain the failed allocations and retire this GPU owner',
          new AggregateError(failures, 'GPU table cleanup remains unconfirmed'),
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

export const MATERIAL = {
  name: 'GpuSceneMaterialAddress',
  stride: MATERIAL_SCENE_ADDRESS_UNIT_BYTES,
  fields: [],
} as const;

export type GpuSceneTables = Readonly<Record<GpuSceneTableName, GpuSceneTableResource>>;

/** Cull and depth consume these three native columns independently of material storage. */
export interface GpuSceneGeometryBindings {
  readonly primitiveBuffer: Buffer;
  readonly instanceBuffer: Buffer;
  readonly transformBuffer: Buffer;
  readonly rowCapacity: number;
  readonly transformBytes: number;
}

export interface GpuSceneTableBindings {
  readonly identity: object;
  readonly geometry: GpuSceneGeometryBindings;
  readonly materialBuffer: Buffer;
  readonly materialBytes: number;
}

export function sceneTableBindings(
  tables: GpuSceneTables,
  rowCapacity: number,
  transformBytes: number,
  materialBytes: number,
): GpuSceneTableBindings {
  return {
    identity: tables,
    geometry: Object.freeze({
      primitiveBuffer: tableBuffer(tables.primitive),
      instanceBuffer: tableBuffer(tables.instance),
      transformBuffer: tableBuffer(tables.transform),
      rowCapacity,
      transformBytes,
    }),
    materialBuffer: tableBuffer(tables.material),
    materialBytes,
  };
}

export function sameSceneGeometry(
  a: GpuSceneGeometryBindings | undefined,
  b: GpuSceneGeometryBindings,
): boolean {
  return (
    a === b ||
    (a?.primitiveBuffer === b.primitiveBuffer &&
      a.instanceBuffer === b.instanceBuffer &&
      a.transformBuffer === b.transformBuffer)
  );
}

/** The row tables a texture-backed scene binds to `textureLoad` reads. */
export interface GpuSceneTableTextures {
  readonly primitive: TextureView;
  readonly instance: TextureView;
  readonly transform: TextureView;
}

export type GpuSceneTableName = keyof typeof TABLE_LAYOUTS;

export const TABLE_LAYOUTS = {
  primitive: GPU_SCENE_LAYOUTS.primitive,
  instance: GPU_SCENE_LAYOUTS.instance,
  transform: GPU_SCENE_LAYOUTS.transform,
  material: MATERIAL,
} as const satisfies Readonly<Record<string, GpuSceneTableLayout>>;

export const TABLE_NAMES = Object.freeze(Object.keys(TABLE_LAYOUTS) as GpuSceneTableName[]);

/**
 * Doubling growth keeps reallocation amortized O(1) per row; slack is clamped
 * to the rows the device can bind, and only a requirement beyond that fails.
 */
export function growGpuSceneTableCapacity(
  current: number,
  required: number,
  stride: number,
  limitBytes: number,
): Result<number, RhiError> {
  if (required <= current) return ok(current);
  const maxRows = Math.floor(limitBytes / stride);
  if (required > maxRows)
    return err(
      new RhiError({
        code: 'limit-exceeded',
        expected: `GPU Scene table (${required} rows x ${stride} B) fits the device table binding limit (${limitBytes} B)`,
        hint: 'reduce resident GPU-driven rows or request a device with larger storage binding limits',
        detail: { maxStorageBufferBindingSize: limitBytes, requestedBytes: required * stride },
      }),
    );
  let next = Math.max(1, current);
  while (next < required) next *= 2;
  return ok(Math.min(next, maxRows));
}

export function createTables(
  device: RhiDevice,
  backend: GpuSceneTableBackend,
  capacity: number,
  materialCapacity: number,
): Result<GpuSceneTables, RhiError> {
  const created = {} as Record<GpuSceneTableName, GpuSceneTableResource>;
  const captured: GpuSceneTableStorage[] = [];
  const capture = (table: GpuSceneTableStorage) => captured.push(table);
  try {
    for (const name of TABLE_NAMES)
      created[name] = createGpuSceneTable(
        device,
        backend,
        `gpu-scene-${name}-table`,
        (name === 'material' ? materialCapacity : capacity) * TABLE_LAYOUTS[name].stride,
        capture,
      ).unwrap();
    return ok(created);
  } catch (cause) {
    const cleanup = destroyGpuSceneTables(device, captured);
    const failure =
      cause instanceof RhiError
        ? cause
        : internalSceneRhiError(
            'complete initial GPU Scene table construction',
            'retain construction and cleanup failures and rebuild the GPU owner',
            cause,
          );
    return cleanup.ok
      ? err(failure)
      : err(
          Object.assign(cleanup.error, {
            cause: new AggregateError(
              [failure, cleanup.error.cause],
              'GPU table creation and cleanup failed',
            ),
          }),
        );
  }
}

export function tableBuffer(table: GpuSceneTableResource): Buffer {
  if (table.kind === 'buffer') return table.buffer;
  throw internalSceneRhiError(
    'storage-buffer GPU Scene tables for a storage-bound consumer',
    'read texture-backed GPU Scene tables through tableTextures',
  );
}

/** Publish the actual texture bindings when the scene installs new physical tables. */
export function textureTableViews(tables: GpuSceneTables): GpuSceneTableTextures | undefined {
  const { primitive, instance, transform } = tables;
  if (primitive.kind !== 'texture' || instance.kind !== 'texture' || transform.kind !== 'texture')
    return undefined;
  return Object.freeze({
    primitive: primitive.view,
    instance: instance.view,
    transform: transform.view,
  });
}
