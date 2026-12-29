// @forgeax/engine-rhi-debug/src/readback — shared GPU texture/buffer -> host readback utilities.

/// <reference types="@webgpu/types" />

import { ok, type Result } from '@forgeax/engine-types';
import { debugFailure, type RhiDebugErrorFor } from './errors';
import { textureReadbackLayout } from './internal/texture-copy-layout';
import { unwrapGpuBuffer, unwrapGpuDevice } from './internal/unwrap-gpu-handle';
import { type TextureLayout, textureBlockLayout } from './texel-layout';

// GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ = 8 | 1 = 9.
const COPY_DST_MAP_READ = 9;
const MAP_MODE_READ = 0x1;
const DEFAULT_MAX_BUFFER_SIZE = 256 * 1024 * 1024;

export async function readbackSingleTextureSlice(
  device: GPUDevice,
  handleId: string,
  texture: GPUTexture,
  width: number,
  height: number,
  opts: {
    readonly bytesPerBlock: number;
    readonly blockWidth?: number | undefined;
    readonly blockHeight?: number | undefined;
    readonly mipLevel?: number | undefined;
    readonly baseArrayLayer?: number | undefined;
    readonly aspect?: GPUTextureAspect | undefined;
    readonly isCancelled?: (() => boolean) | undefined;
  },
): Promise<Result<Uint8Array, RhiDebugErrorFor<'readback-failed'>>> {
  const blockWidth = opts.blockWidth ?? 1;
  const blockHeight = opts.blockHeight ?? 1;
  const totalBytes =
    Math.ceil(width / blockWidth) * Math.ceil(height / blockHeight) * opts.bytesPerBlock;
  const result = await readbackTexturePixelsBatch(
    device,
    [
      {
        handleId,
        texture,
        bytesPerBlock: opts.bytesPerBlock,
        blockWidth,
        blockHeight,
        totalBytes,
        ...(opts.aspect === undefined ? {} : { aspect: opts.aspect }),
        slices: [
          {
            layer: opts.baseArrayLayer ?? 0,
            mip: opts.mipLevel ?? 0,
            width,
            height,
            byteOffset: 0,
            byteLength: totalBytes,
          },
        ],
      },
    ],
    opts.isCancelled === undefined ? {} : { isCancelled: opts.isCancelled },
  );
  if (!result.ok) return result;
  const bytes = result.value.get(handleId);
  if (bytes === undefined) {
    return debugFailure('readback-failed', {
      stage: 'readback',
      cause: 'texture readback returned no bytes',
    });
  }
  return ok(new Uint8Array(bytes));
}

/** Read one tightly packed slice. Explicit copy layout fields override the format defaults. */
export async function readbackTexturePixels(
  device: GPUDevice,
  texture: GPUTexture,
  texWidth: number,
  texHeight: number,
  opts?: {
    bytesPerTexel?: number;
    bytesPerBlock?: number;
    blockWidth?: number;
    blockHeight?: number;
    mipLevel?: number;
    baseArrayLayer?: number;
    aspect?: GPUTextureAspect;
  },
): Promise<Uint8Array> {
  const block = textureBlockLayout(texture.format);
  const bytesPerBlock = opts?.bytesPerBlock ?? opts?.bytesPerTexel ?? block?.bytesPerBlock;
  if (bytesPerBlock === undefined) {
    throw new Error(`Texture readback requires an explicit layout for ${texture.format}`);
  }
  const result = await readbackSingleTextureSlice(device, 'texture', texture, texWidth, texHeight, {
    bytesPerBlock,
    blockWidth: opts?.blockWidth ?? block?.blockWidth,
    blockHeight: opts?.blockHeight ?? block?.blockHeight,
    mipLevel: opts?.mipLevel,
    baseArrayLayer: opts?.baseArrayLayer,
    aspect: opts?.aspect,
  });
  if (!result.ok) throw new Error(result.error.detail.cause);
  return result.value;
}

export async function readbackBufferBytes(
  device: GPUDevice,
  buffer: GPUBuffer,
  size: number,
): Promise<Result<ArrayBuffer, RhiDebugErrorFor<'readback-failed'>>> {
  const result = await readbackBufferBytesBatch(device, [{ handleId: 'buffer', buffer, size }]);
  if (!result.ok) return result;
  const bytes = result.value.get('buffer');
  if (bytes === undefined) {
    return debugFailure('readback-failed', {
      stage: 'readback',
      phase: 'map',
      cause: 'buffer readback returned no bytes',
    });
  }
  return ok(bytes);
}

export interface BufferReadbackBatchRequest {
  readonly handleId: string;
  readonly buffer: GPUBuffer;
  readonly size: number;
}

export interface ReadbackBatchCallbacks {
  readonly onResourceStart?: (handleId: string) => void;
  readonly onResourceComplete?: (handleId: string) => void;
  readonly isCancelled?: () => boolean;
}

export interface TextureReadbackBatchRequest
  extends Pick<
    TextureLayout,
    'bytesPerBlock' | 'blockWidth' | 'blockHeight' | 'totalBytes' | 'slices'
  > {
  readonly aspect?: GPUTextureAspect;
  readonly handleId: string;
  readonly texture: GPUTexture;
}

interface TextureSliceCopyPlan {
  readonly stagingOffset: number;
  readonly byteOffset: number;
  readonly rows: number;
  readonly rowBytes: number;
  readonly alignedRowBytes: number;
  readonly mip: number;
  readonly layer: number;
}

interface StagingItem {
  readonly handleId: string;
  readonly buffer: GPUBuffer;
  readonly textureSlices?: readonly TextureSliceCopyPlan[];
}

type BatchFailure = Result<never, RhiDebugErrorFor<'readback-failed'>>;

function batchFail(handleId: string, phase: 'copy' | 'map', cause: string): BatchFailure {
  return debugFailure('readback-failed', {
    stage: 'readback',
    phase,
    cause: `${handleId}: ${cause}`,
  });
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

async function raceCancellation<T>(
  work: Promise<T>,
  isCancelled: (() => boolean) | undefined,
): Promise<{ readonly cancelled: true } | { readonly cancelled: false; readonly value: T }> {
  if (isCancelled === undefined) return { cancelled: false, value: await work };
  if (isCancelled()) return { cancelled: true };

  let timer: ReturnType<typeof setInterval> | undefined;
  const cancelled = new Promise<{ readonly cancelled: true }>((resolve) => {
    timer = setInterval(() => {
      if (isCancelled()) resolve({ cancelled: true });
    }, 1);
  });
  try {
    return await Promise.race([
      work.then((value) => ({ cancelled: false as const, value })),
      cancelled,
    ]);
  } finally {
    if (timer !== undefined) clearInterval(timer);
  }
}

export async function readbackBufferBytesBatch(
  device: GPUDevice,
  requests: readonly BufferReadbackBatchRequest[],
  callbacks: ReadbackBatchCallbacks = {},
): Promise<Result<ReadonlyMap<string, ArrayBuffer>, RhiDebugErrorFor<'readback-failed'>>> {
  return readbackBatch(device, { kind: 'buffer', requests }, callbacks);
}

export async function readbackTexturePixelsBatch(
  device: GPUDevice,
  requests: readonly TextureReadbackBatchRequest[],
  callbacks: ReadbackBatchCallbacks = {},
): Promise<Result<ReadonlyMap<string, ArrayBuffer>, RhiDebugErrorFor<'readback-failed'>>> {
  return readbackBatch(device, { kind: 'texture', requests }, callbacks);
}

function textureStagingGroups(request: TextureReadbackBatchRequest, maxBufferSize: number) {
  const slices = request.slices.map((slice) => {
    const {
      rowBytes,
      rowsPerImage: rows,
      bytesPerRow: alignedRowBytes,
      byteLength,
    } = textureReadbackLayout(slice.width, slice.height, request);
    return {
      ...slice,
      stagingOffset: 0,
      rows,
      rowBytes,
      alignedRowBytes,
      allocationBytes: byteLength,
    };
  });
  const groups: Array<{ byteLength: number; slices: typeof slices }> = [];
  let group: (typeof groups)[number] = { byteLength: 0, slices: [] };
  for (const slice of slices) {
    if (group.slices.length > 0 && group.byteLength + slice.allocationBytes > maxBufferSize) {
      groups.push(group);
      group = { byteLength: 0, slices: [] };
    }
    slice.stagingOffset = group.byteLength;
    group.byteLength += slice.allocationBytes;
    group.slices.push(slice);
  }
  if (group.slices.length > 0) groups.push(group);
  return groups;
}

function encodeBufferBatchCopies(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  requests: readonly BufferReadbackBatchRequest[],
  staging: StagingItem[],
): BatchFailure | undefined {
  for (const request of requests) {
    let buffer: GPUBuffer;
    try {
      buffer = device.createBuffer({ size: request.size, usage: COPY_DST_MAP_READ });
    } catch (error) {
      return batchFail(
        request.handleId,
        'copy',
        `staging buffer creation failed: ${errorMessage(error)}`,
      );
    }
    staging.push({ handleId: request.handleId, buffer });
    try {
      encoder.copyBufferToBuffer(unwrapGpuBuffer(request.buffer), 0, buffer, 0, request.size);
    } catch (error) {
      return batchFail(
        request.handleId,
        'copy',
        `copyBufferToBuffer failed: ${errorMessage(error)}`,
      );
    }
  }
  return undefined;
}

function encodeTextureBatchCopies(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  requests: readonly TextureReadbackBatchRequest[],
  staging: StagingItem[],
): BatchFailure | undefined {
  const maxBufferSize = device.limits?.maxBufferSize ?? DEFAULT_MAX_BUFFER_SIZE;
  for (const request of requests) {
    for (const group of textureStagingGroups(request, maxBufferSize)) {
      let buffer: GPUBuffer;
      try {
        buffer = device.createBuffer({ size: group.byteLength, usage: COPY_DST_MAP_READ });
      } catch (error) {
        return batchFail(
          request.handleId,
          'copy',
          `staging buffer creation failed: ${errorMessage(error)}`,
        );
      }
      staging.push({ handleId: request.handleId, buffer, textureSlices: group.slices });
      for (const slice of group.slices) {
        try {
          encoder.copyTextureToBuffer(
            {
              texture: request.texture,
              ...(request.aspect === undefined ? {} : { aspect: request.aspect }),
              mipLevel: slice.mip,
              origin: { x: 0, y: 0, z: slice.layer },
            },
            {
              buffer,
              offset: slice.stagingOffset,
              bytesPerRow: slice.alignedRowBytes,
              rowsPerImage: slice.rows,
            },
            {
              width: (slice.rowBytes / request.bytesPerBlock) * request.blockWidth,
              height: slice.rows * request.blockHeight,
              depthOrArrayLayers: 1,
            },
          );
        } catch (error) {
          return batchFail(
            request.handleId,
            'copy',
            `copyTextureToBuffer failed: ${errorMessage(error)}`,
          );
        }
      }
    }
  }
  return undefined;
}

function submitBatchEncoder(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  handleId: string,
): BatchFailure | undefined {
  let commandBuffer: GPUCommandBuffer;
  try {
    commandBuffer = encoder.finish();
  } catch (error) {
    return batchFail(handleId, 'copy', `encoder.finish failed: ${errorMessage(error)}`);
  }
  try {
    device.queue.submit([commandBuffer]);
  } catch (error) {
    return batchFail(handleId, 'copy', `queue.submit failed: ${errorMessage(error)}`);
  }
  return undefined;
}

function copyTextureSlices(
  fullBytes: Uint8Array,
  output: Uint8Array,
  slices: readonly TextureSliceCopyPlan[],
): void {
  for (const { stagingOffset, byteOffset, rows, rowBytes, alignedRowBytes } of slices) {
    if (alignedRowBytes === rowBytes) {
      output.set(fullBytes.subarray(stagingOffset, stagingOffset + rows * rowBytes), byteOffset);
      continue;
    }
    for (let y = 0; y < rows; y++) {
      const srcOffset = stagingOffset + y * alignedRowBytes;
      output.set(fullBytes.subarray(srcOffset, srcOffset + rowBytes), byteOffset + y * rowBytes);
    }
  }
}

function unpackMappedItem(
  item: StagingItem,
  result: Map<string, ArrayBuffer>,
): BatchFailure | undefined {
  let range: ArrayBuffer;
  try {
    range = item.buffer.getMappedRange();
  } catch (error) {
    return batchFail(item.handleId, 'map', `getMappedRange failed: ${errorMessage(error)}`);
  }
  if (item.textureSlices === undefined) {
    result.set(item.handleId, new Uint8Array(range).slice().buffer as ArrayBuffer);
    return undefined;
  }
  const outputBuffer = result.get(item.handleId);
  if (outputBuffer === undefined) {
    return batchFail(item.handleId, 'map', 'texture batch returned an unknown handle');
  }
  copyTextureSlices(new Uint8Array(range), new Uint8Array(outputBuffer), item.textureSlices);
  return undefined;
}

async function readbackBatch(
  rawDevice: GPUDevice,
  source:
    | { readonly kind: 'buffer'; readonly requests: readonly BufferReadbackBatchRequest[] }
    | { readonly kind: 'texture'; readonly requests: readonly TextureReadbackBatchRequest[] },
  callbacks: ReadbackBatchCallbacks,
): Promise<Result<ReadonlyMap<string, ArrayBuffer>, RhiDebugErrorFor<'readback-failed'>>> {
  const device = unwrapGpuDevice(rawDevice);
  const firstRequest = source.requests[0];
  if (firstRequest === undefined) return ok(new Map());

  const staging: StagingItem[] = [];
  const mapped = new Set<GPUBuffer>();
  const cleaned = new Set<GPUBuffer>();
  let closed = false;
  const cleanup = () => {
    closed = true;
    for (const buffer of mapped) {
      try {
        buffer.unmap();
      } catch {
        // Ignore unmap errors on destroyed/lost buffers.
      }
    }
    mapped.clear();
    for (const item of staging) {
      if (!cleaned.has(item.buffer)) {
        item.buffer.destroy();
        cleaned.add(item.buffer);
      }
    }
  };

  try {
    let encoder: GPUCommandEncoder;
    try {
      encoder = device.createCommandEncoder({});
    } catch (error) {
      return batchFail(
        firstRequest.handleId,
        'copy',
        `command encoder creation failed: ${errorMessage(error)}`,
      );
    }
    const copyFailure =
      source.kind === 'buffer'
        ? encodeBufferBatchCopies(device, encoder, source.requests, staging)
        : encodeTextureBatchCopies(device, encoder, source.requests, staging);
    if (copyFailure !== undefined) return copyFailure;

    const submitFailure = submitBatchEncoder(device, encoder, firstRequest.handleId);
    if (submitFailure !== undefined) return submitFailure;

    const drain = await raceCancellation(device.queue.onSubmittedWorkDone(), callbacks.isCancelled);
    if (drain.cancelled) {
      return batchFail(
        firstRequest.handleId,
        'map',
        `${source.kind} batch readback cancelled after the snapshot generation was invalidated`,
      );
    }

    if (source.kind === 'texture') {
      for (const request of source.requests) callbacks.onResourceStart?.(request.handleId);
    }
    const mapResultsPromise = Promise.all(
      staging.map(async (item) => {
        if (source.kind === 'buffer') callbacks.onResourceStart?.(item.handleId);
        try {
          await item.buffer.mapAsync(MAP_MODE_READ);
          if (closed || callbacks.isCancelled?.()) item.buffer.unmap();
          else mapped.add(item.buffer);
          return { item };
        } catch (error) {
          return { item, error };
        }
      }),
    );
    const mapResults = await raceCancellation(mapResultsPromise, callbacks.isCancelled);
    if (mapResults.cancelled) {
      return batchFail(
        firstRequest.handleId,
        'map',
        `${source.kind} batch readback cancelled after the snapshot generation was invalidated`,
      );
    }

    const result = new Map<string, ArrayBuffer>();
    if (source.kind === 'texture') {
      for (const request of source.requests) {
        result.set(request.handleId, new ArrayBuffer(request.totalBytes));
      }
    }
    for (const mappedResult of mapResults.value) {
      if ('error' in mappedResult) {
        return batchFail(
          mappedResult.item.handleId,
          'map',
          `mapAsync(READ) failed: ${errorMessage(mappedResult.error)}`,
        );
      }
      const { item } = mappedResult;
      const unpackFailure = unpackMappedItem(item, result);
      if (unpackFailure !== undefined) return unpackFailure;
      item.buffer.unmap();
      mapped.delete(item.buffer);
      item.buffer.destroy();
      cleaned.add(item.buffer);
      if (source.kind === 'buffer') callbacks.onResourceComplete?.(item.handleId);
    }
    if (source.kind === 'texture') {
      for (const request of source.requests) callbacks.onResourceComplete?.(request.handleId);
    }
    return ok(result);
  } catch (error) {
    return batchFail(
      firstRequest.handleId,
      'map',
      `${source.kind} batch readback failed: ${errorMessage(error)}`,
    );
  } finally {
    cleanup();
  }
}
