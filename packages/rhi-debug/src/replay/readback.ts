/// <reference types="@webgpu/types" />

import { isCompressedFormat, mipDimension, ok, type Result } from '@forgeax/engine-types';
import { debugFailure, type RhiDebugError, type RhiDebugErrorFor } from '../errors';
import { textureReadbackLayout } from '../internal/texture-copy-layout';
import {
  readbackSingleTextureSlice,
  readbackTexturePixelsBatch,
  type TextureReadbackBatchRequest,
} from '../readback';
import { isDepth32FloatCopySource, readbackDepthTexture } from '../readback-depth';
import { projectTextureExtent } from '../texel-layout';
import type { ResourceTable, ResourceTableEntry } from './resources';
import {
  isDepthStencilTextureFormat,
  isDepthTextureFormat,
  textureBytesPerTexel,
} from './texture-format';

const COPY_DST_MAP_READ = 0x9;
const GPU_MAP_MODE_READ = 0x1;

export interface BufferReadbackRange {
  readonly offset: number;
  readonly size?: number;
}

export interface TextureReadbackSubresource {
  readonly mipLevel?: number;
  readonly arrayLayer?: number;
  readonly aspect?: GPUTextureAspect;
}

export type ReplayReadbackRequest = BufferReadbackRange | TextureReadbackSubresource;

export interface TextureSubresource {
  readonly mipLevel: number;
  readonly arrayLayer: number;
  readonly aspect?: GPUTextureAspect;
}

export type ReadbackSubresource = TextureSubresource | BufferReadbackRange;

export interface ReplayReadbackProvenance {
  readonly generation: number;
  readonly resourceId: string;
  readonly subresource: ReplayReadbackRequest | null;
  readonly selectedWorkIndex?: number;
}

export interface ReplayReadbackResult {
  readonly resourceId: string;
  readonly kind: 'buffer' | 'texture';
  readonly format?: string;
  readonly width?: number;
  readonly height?: number;
  readonly bytes: Uint8Array;
  readonly provenance: ReplayReadbackProvenance;
}

type ReplayReadbackPayload = Omit<ReplayReadbackResult, 'provenance'>;

type TextureCopyReader = (
  source: GPUTexture,
  copy: Parameters<typeof copyTextureBytes>[3],
) => Promise<Result<Uint8Array, RhiDebugError>>;

export async function readReplayResources(
  device: GPUDevice,
  table: ResourceTable,
  requests: readonly {
    readonly resourceId: string;
    readonly subresource?: ReadbackSubresource | undefined;
  }[],
): Promise<readonly Result<ReplayReadbackResult, RhiDebugError>[]> {
  const copies: TextureReadbackBatchRequest[] = [];
  const completions: ((result: Result<Uint8Array, RhiDebugError>) => void)[] = [];
  const copy: TextureCopyReader = (texture, slice) =>
    new Promise((resolve) => {
      copies.push({
        handleId: String(copies.length),
        texture,
        aspect: slice.aspect,
        bytesPerBlock: slice.rowBytes / slice.width,
        blockWidth: 1,
        blockHeight: 1,
        totalBytes: slice.rowBytes * slice.height,
        slices: [
          {
            layer: slice.arrayLayer,
            mip: slice.mipLevel,
            width: slice.width,
            height: slice.height,
            byteOffset: 0,
            byteLength: slice.rowBytes * slice.height,
          },
        ],
      });
      completions.push(resolve);
    });
  const pending = Promise.all(
    requests.map(async (request) => {
      try {
        return await readReplayResource(
          device,
          table,
          request.resourceId,
          request.subresource,
          copy,
        );
      } catch (cause) {
        return readbackFailure(
          `resource ${request.resourceId} readback failed: ${messageOf(cause)}`,
        );
      }
    }),
  );
  if (copies.length > 0) {
    let batch: Awaited<ReturnType<typeof readbackTexturePixelsBatch>>;
    try {
      batch = await readbackTexturePixelsBatch(device, copies);
    } catch (cause) {
      batch = readbackFailure(`texture batch failed: ${messageOf(cause)}`);
    }
    completions.forEach((complete, index) => {
      const bytes = batch.ok ? batch.value.get(String(index)) : undefined;
      complete(
        !batch.ok
          ? batch
          : bytes === undefined
            ? readbackFailure(`texture batch omitted slot ${index}`)
            : ok(new Uint8Array(bytes)),
      );
    });
  }
  return pending;
}

export async function readReplayResource(
  device: GPUDevice,
  table: ResourceTable,
  resourceId: string,
  subresource: ReplayReadbackRequest | undefined,
  copyReader?: TextureCopyReader,
): Promise<Result<ReplayReadbackResult, RhiDebugError>> {
  const entry = table.get(resourceId);
  if (entry === undefined) {
    return readbackFailure(`resource ${resourceId} is not present in the current generation`);
  }
  let result: Result<ReplayReadbackPayload, RhiDebugError>;
  if (entry.resource.kind === 'texture-view') {
    const sourceId = stringField(entry.descriptor, 'sourceHandleId');
    const source = sourceId === undefined ? undefined : table.get(sourceId);
    if (source === undefined || source.resource.kind !== 'texture') {
      return readbackFailure(`texture view ${resourceId} has no readable source texture`);
    }
    const sourceSubresource = resolveTextureViewSubresource(entry, source, subresource);
    if (!sourceSubresource.ok) return sourceSubresource;
    result = await readTexture(device, source, resourceId, sourceSubresource.value, copyReader);
  } else if (entry.resource.kind === 'texture') {
    result = await readTexture(device, entry, resourceId, subresource, copyReader);
  } else if (entry.resource.kind === 'buffer') {
    result = await readBuffer(device, entry, resourceId, subresource);
  } else {
    return readbackFailure(`resource ${resourceId} is not readable by the v7 core matrix`);
  }
  if (!result.ok) return result;
  return ok({
    ...result.value,
    provenance: {
      generation: table.generation,
      resourceId,
      subresource: subresource ?? null,
    },
  });
}

function textureLayerExtent(depthOrArrayLayers: number, dimension: string, mip: number): number {
  return dimension === '3d' ? mipDimension(depthOrArrayLayers, mip) : depthOrArrayLayers;
}

function resolveTextureViewSubresource(
  view: ResourceTableEntry,
  source: ResourceTableEntry,
  requested: ReplayReadbackRequest | undefined,
): Result<ReplayReadbackRequest | undefined, RhiDebugError> {
  if (isBufferRange(requested)) return ok(requested);
  const sourceDescriptor = recordField(source.descriptor, 'desc');
  const sourceSize = projectTextureExtent(sourceDescriptor?.size);
  if (sourceSize === undefined) {
    return readbackFailure('the source texture descriptor has invalid dimensions');
  }
  const sourceMipCount = numberField(sourceDescriptor, 'mipLevelCount') ?? 1;
  const viewDescriptor = recordField(view.descriptor, 'desc');
  const baseMipLevel = numberField(viewDescriptor, 'baseMipLevel') ?? 0;
  const baseArrayLayer = numberField(viewDescriptor, 'baseArrayLayer') ?? 0;
  const mipLevelCount =
    numberField(viewDescriptor, 'mipLevelCount') ?? sourceMipCount - baseMipLevel;
  const arrayLayerCount =
    numberField(viewDescriptor, 'arrayLayerCount') ?? sourceSize.layerCount - baseArrayLayer;
  const localMipLevel = requested?.mipLevel ?? 0;
  const localArrayLayer = requested?.arrayLayer ?? 0;
  if ((stringField(sourceDescriptor, 'dimension') ?? '2d') === '3d') {
    const mipLevel = baseMipLevel + localMipLevel;
    if (
      !validIndex(localMipLevel, mipLevelCount) ||
      baseMipLevel + mipLevelCount > sourceMipCount ||
      !validIndex(localArrayLayer, textureLayerExtent(sourceSize.layerCount, '3d', mipLevel))
    ) {
      return readbackFailure('texture view subresource is outside the recorded view extent');
    }
    return ok({
      ...requested,
      mipLevel,
      arrayLayer: localArrayLayer,
      aspect: requested?.aspect ?? 'all',
    });
  }
  if (
    !validIndex(baseMipLevel, sourceMipCount + 1) ||
    !validIndex(baseArrayLayer, sourceSize.layerCount + 1) ||
    !validIndex(localMipLevel, mipLevelCount) ||
    !validIndex(localArrayLayer, arrayLayerCount) ||
    baseMipLevel + mipLevelCount > sourceMipCount ||
    baseArrayLayer + arrayLayerCount > sourceSize.layerCount
  ) {
    return readbackFailure('texture view subresource is outside the recorded view extent');
  }
  return ok({
    ...requested,
    mipLevel: baseMipLevel + localMipLevel,
    arrayLayer: baseArrayLayer + localArrayLayer,
    aspect:
      requested?.aspect ??
      (viewDescriptor?.aspect === 'depth-only' || viewDescriptor?.aspect === 'stencil-only'
        ? viewDescriptor.aspect
        : 'all'),
  });
}

async function readBuffer(
  device: GPUDevice,
  entry: ResourceTableEntry,
  resourceId: string,
  subresource: ReplayReadbackRequest | undefined,
): Promise<Result<ReplayReadbackPayload, RhiDebugError>> {
  const size = numberField(recordField(entry.descriptor, 'desc'), 'size');
  if (size === undefined || !Number.isSafeInteger(size) || size < 0) {
    return readbackFailure(`buffer ${resourceId} has no valid recorded size`);
  }
  const usage = numberField(recordField(entry.descriptor, 'desc'), 'usage') ?? 0;
  if ((usage & 0x3) !== 0 && (usage & 0x4) === 0) {
    return readbackUnsupported(
      resourceId,
      'buffer',
      'a mappable staging buffer cannot be a copy source; read the buffer it was copied from',
    );
  }
  const request = isBufferRange(subresource) ? subresource : undefined;
  const offset = request?.offset ?? 0;
  const requestedSize = request?.size ?? size - offset;
  if (!validRange(offset, requestedSize, size)) {
    return readbackFailure(
      `buffer range ${offset}:${requestedSize} escapes ${resourceId} (${size} bytes)`,
    );
  }
  const bytes = await copyBufferBytes(
    device,
    entry.resource.value as GPUBuffer,
    offset,
    requestedSize,
  );
  if (!bytes.ok) return bytes;
  return ok({ resourceId, kind: 'buffer', bytes: bytes.value });
}

async function readTexture(
  device: GPUDevice,
  entry: ResourceTableEntry,
  resourceId: string,
  subresource: ReplayReadbackRequest | undefined,
  copyReader?: TextureCopyReader,
): Promise<Result<ReplayReadbackPayload, RhiDebugError>> {
  const descriptor = recordField(entry.descriptor, 'desc');
  const readCopy = (...args: Parameters<typeof copyTextureBytes>) =>
    copyReader === undefined || ((numberField(descriptor, 'usage') ?? 0) & 1) === 0
      ? copyTextureBytes(...args)
      : copyReader(args[1], args[3]);
  const format = stringField(descriptor, 'format');
  const dimension = stringField(descriptor, 'dimension') ?? '2d';
  if (format === undefined) return readbackFailure(`texture ${resourceId} has no recorded format`);
  if ((numberField(descriptor, 'sampleCount') ?? 1) > 1) {
    return readbackUnsupported(
      resourceId,
      format,
      'multisampled textures require a single-sample resolve target before readback',
    );
  }
  const texelBytes = textureBytesPerTexel(format);
  if (texelBytes === undefined) {
    return readbackUnsupported(
      resourceId,
      format,
      isCompressedFormat(format as GPUTextureFormat)
        ? 'compressed texture readback has no core decoder'
        : 'texture format is not in the v7 readback matrix',
    );
  }
  const size = projectTextureExtent(recordField(descriptor, 'size'));
  if (size === undefined) return readbackFailure('the texture descriptor has invalid dimensions');
  const mipLevel = textureSubresourceField(subresource, 'mipLevel') ?? 0;
  const arrayLayer = textureSubresourceField(subresource, 'arrayLayer') ?? 0;
  const mipCount = numberField(descriptor, 'mipLevelCount') ?? 1;
  if (
    !validIndex(mipLevel, mipCount) ||
    !Number.isInteger(arrayLayer) ||
    arrayLayer < 0 ||
    arrayLayer >= textureLayerExtent(size.layerCount, dimension, mipLevel)
  ) {
    return readbackFailure(`texture subresource for ${resourceId} is outside the recorded extent`);
  }
  const width = mipDimension(size.width, mipLevel);
  const height = mipDimension(size.height, mipLevel);
  const requestedAspect = textureAspect(subresource);
  const copySlice = async (
    bytesPerBlock: number,
    aspect: GPUTextureAspect,
  ): Promise<Result<ReplayReadbackPayload, RhiDebugError>> => {
    const { rowBytes, bytesPerRow, byteLength } = textureReadbackLayout(width, height, {
      blockWidth: 1,
      blockHeight: 1,
      bytesPerBlock,
    });
    const bytes = await readCopy(device, entry.resource.value as GPUTexture, byteLength, {
      mipLevel,
      arrayLayer,
      aspect,
      width,
      height,
      bytesPerRow,
      rowBytes,
    });
    return !bytes.ok
      ? bytes
      : ok({ resourceId, kind: 'texture', format, width, height, bytes: bytes.value });
  };
  if (isDepthStencilTextureFormat(format)) {
    if (requestedAspect === 'all') {
      return readbackUnsupported(
        resourceId,
        format,
        `${format} requires an explicit depth-only or stencil-only aspect`,
      );
    }
    if (requestedAspect === 'stencil-only') return copySlice(1, 'stencil-only');
  }
  if (isDepthTextureFormat(format)) {
    if (requestedAspect === 'stencil-only') {
      return readbackUnsupported(resourceId, format, `${format} has no stencil aspect`);
    }
    const bytes = await readbackDepthTexture(
      device,
      entry.resource.value as GPUTexture,
      width,
      height,
      mipLevel,
      arrayLayer,
      size.layerCount > 1 || stringField(descriptor, 'textureBindingViewDimension') === '2d-array',
      undefined,
      isDepth32FloatCopySource(format, numberField(descriptor, 'usage')),
    );
    return !bytes.ok
      ? bytes
      : ok({ resourceId, kind: 'texture', format, width, height, bytes: bytes.value });
  }
  return copySlice(texelBytes, requestedAspect);
}

function readbackUnsupported(
  resourceId: string,
  format: string,
  reason: string,
): Result<never, RhiDebugError> {
  return debugFailure('readback-unsupported', {
    stage: 'readback',
    resourceId,
    format,
    reason,
  });
}

async function copyBufferBytes(
  device: GPUDevice,
  source: GPUBuffer,
  sourceOffset: number,
  size: number,
): Promise<Result<Uint8Array, RhiDebugError>> {
  const alignedSourceOffset = sourceOffset - (sourceOffset % 4);
  const leadingBytes = sourceOffset - alignedSourceOffset;
  const copySize = align4(leadingBytes + size);
  let staging: GPUBuffer | undefined;
  let mapped = false;
  try {
    staging = device.createBuffer({
      size: Math.max(4, copySize),
      usage: COPY_DST_MAP_READ,
    });
    const encoder = device.createCommandEncoder({});
    encoder.copyBufferToBuffer(source, alignedSourceOffset, staging, 0, copySize);
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();
    await staging.mapAsync(GPU_MAP_MODE_READ);
    mapped = true;
    const range = staging.getMappedRange(0, Math.max(4, copySize));
    return ok(new Uint8Array(range).slice(leadingBytes, leadingBytes + size));
  } catch (cause) {
    return readbackFailure(`buffer readback failed: ${messageOf(cause)}`);
  } finally {
    if (mapped && staging !== undefined) {
      try {
        staging.unmap();
      } catch {
        // Ignore unmap errors on lost/destroyed buffers.
      }
    }
    staging?.destroy();
  }
}

function copyTextureBytes(
  device: GPUDevice,
  source: GPUTexture,
  _bufferSize: number,
  copy: {
    readonly mipLevel: number;
    readonly arrayLayer: number;
    readonly aspect: GPUTextureAspect;
    readonly width: number;
    readonly height: number;
    readonly bytesPerRow: number;
    readonly rowBytes: number;
  },
): Promise<Result<Uint8Array, RhiDebugError>> {
  return readbackSingleTextureSlice(device, 'texture', source, copy.width, copy.height, {
    bytesPerBlock: copy.rowBytes / copy.width,
    mipLevel: copy.mipLevel,
    baseArrayLayer: copy.arrayLayer,
    aspect: copy.aspect,
  });
}

function readbackFailure(cause: string): Result<never, RhiDebugErrorFor<'readback-failed'>> {
  return debugFailure('readback-failed', { stage: 'readback', cause });
}

function recordField(
  value: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined {
  const field = value?.[key];
  return field !== null && typeof field === 'object'
    ? (field as Record<string, unknown>)
    : undefined;
}

function stringField(value: Record<string, unknown> | undefined, key: string): string | undefined {
  const field = value?.[key];
  return typeof field === 'string' ? field : undefined;
}

function numberField(value: Record<string, unknown> | undefined, key: string): number | undefined {
  const field = value?.[key];
  return typeof field === 'number' ? field : undefined;
}

function textureSubresourceField(
  value: ReplayReadbackRequest | undefined,
  key: 'mipLevel' | 'arrayLayer',
): number | undefined {
  if (value === undefined || isBufferRange(value)) return undefined;
  return value[key];
}

function textureAspect(value: ReplayReadbackRequest | undefined): GPUTextureAspect {
  if (value === undefined || isBufferRange(value)) return 'all';
  return value.aspect ?? 'all';
}

function isBufferRange(value: ReplayReadbackRequest | undefined): value is BufferReadbackRange {
  return value !== undefined && 'offset' in value;
}

function validRange(offset: number, size: number, total: number): boolean {
  return (
    Number.isSafeInteger(offset) &&
    Number.isSafeInteger(size) &&
    offset >= 0 &&
    size >= 0 &&
    offset + size <= total
  );
}

function validIndex(value: number, count: number): boolean {
  return Number.isInteger(value) && value >= 0 && value < count;
}

function align4(value: number): number {
  return Math.ceil(value / 4) * 4;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
