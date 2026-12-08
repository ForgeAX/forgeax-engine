import type { RenderTextureSourceToken } from '@forgeax/engine-types';
import { mipDimension, numMipLevels } from '@forgeax/engine-types';
import type { RenderError } from '../errors/render';
import {
  RenderTargetCapabilityMissingError,
  RenderTargetDescriptorInvalidError,
  RenderTargetOperationFailedError,
  RenderTargetStateInvalidError,
} from '../errors/render';
import type { RenderResult } from '../render-contract';

export type RenderTargetFormat =
  | 'rgba16float'
  | 'rgba8unorm'
  | 'rgba8unorm-srgb'
  | 'r8unorm'
  | 'rg8unorm'
  | 'r16float'
  | 'rg16float'
  | 'r32float'
  | 'rg32float'
  | 'rgba32float';

/**
 * 32-bit float color: WebGPU filters, blends and multisamples it only with
 * `float32-filterable` and `float32-blendable`, and never with 4 samples.
 */
export function isFloat32TargetFormat(format: RenderTargetFormat): boolean {
  return format === 'r32float' || format === 'rg32float' || format === 'rgba32float';
}
/**
 * Closed target storage shapes. `3d` is a volume whose writers select one
 * depth slice; `2d-array` is a layered 2D texture whose writers select one
 * array layer. Both use {@link RenderTargetDescriptor.depthOrArrayLayers}.
 */
export type RenderTargetShape = '2d' | 'cube' | '3d' | '2d-array';
/** Shapes whose layer count is an authored descriptor fact. */
export type RenderTargetLayeredShape = '3d' | '2d-array';
export type RenderTargetMipLevels = 1 | 'full';
export type RenderTargetSampleCount = 1 | 4;
export type RenderTargetDepthFormat =
  | 'depth24plus-stencil8'
  | 'depth32float-stencil8'
  | 'depth32float';

interface RenderTargetDescriptorFacts {
  readonly width: number;
  readonly height: number;
  readonly format: RenderTargetFormat;
  readonly mipLevels: RenderTargetMipLevels;
  readonly sampleCount: RenderTargetSampleCount;
  readonly depth?: RenderTargetDepthFormat;
  /**
   * A material samples the depth attachment (`aspect: 'depth'`). A
   * multisampled target resolves its depth after each level-0 scene write
   * only when this is set.
   */
  readonly sampledDepth?: boolean;
  readonly sampled: boolean;
  readonly readback: boolean;
}

/**
 * Target descriptor. `2d` has one layer and `cube` six; `3d` and `2d-array`
 * name their depth-slice or array-layer count in `depthOrArrayLayers`.
 */
export type RenderTargetDescriptor =
  | (RenderTargetDescriptorFacts & {
      readonly shape: '2d' | 'cube';
      readonly depthOrArrayLayers?: never;
    })
  | (RenderTargetDescriptorFacts & {
      readonly shape: RenderTargetLayeredShape;
      readonly depthOrArrayLayers: number;
    });

/**
 * Writable layer count: array layers for `2d`/`cube`/`2d-array`, depth slices
 * for `3d`. Writers, readback, and resolution all index `0..count-1`.
 */
export function renderTargetLayerCount(descriptor: RenderTargetDescriptor): number {
  switch (descriptor.shape) {
    case '2d':
      return 1;
    case 'cube':
      return 6;
    case '3d':
    case '2d-array':
      return descriptor.depthOrArrayLayers;
  }
}

declare const RenderTargetBrand: unique symbol;
declare const RenderTargetReadbackTicketBrand: unique symbol;

/** Opaque logical target lease owned by one Renderer. */
export interface RenderTarget {
  readonly [RenderTargetBrand]: 'RenderTarget';
}

/**
 * `depth` samples the depth a 2D target's last scene write left (a multisampled one's sample 0):
 * reversed, 1 at the near plane, unfilterable, so its material parameter
 * declares `sampleType: 'unfilterable-float'` and loads texels.
 */
export type RenderTargetTextureAspect = 'color' | 'depth';

export interface RenderTargetTextureSourceOptions {
  readonly aspect: RenderTargetTextureAspect;
  readonly dimension: RenderTargetShape;
  readonly mipLevel: number;
  /**
   * `'chain'` samples every level of a 2D target from level 0, for receivers
   * that filter across mips. Omitted, the source views `mipLevel` alone.
   */
  readonly mipLevels?: 'chain';
}

/** Renderer-local runtime material source; it is not an asset handle. */
export interface RenderTargetTextureSource extends RenderTextureSourceToken {
  readonly source: 'target';
}

export interface RenderTargetReadbackRequest {
  readonly mipLevel: number;
  /**
   * Cube face, array layer, or 3D depth slice to copy, in
   * `[0, renderTargetLayerCount(descriptor) - 1]`. Omitted means layer 0.
   */
  readonly layer?: number;
}

/** One-shot readback request bound to a future matching FrameReceipt. */
export interface RenderTargetReadbackTicket {
  readonly [RenderTargetReadbackTicketBrand]: 'RenderTargetReadbackTicket';
}

/** Bytes released by observe after the ticket's matching frame completes. */
export interface RenderTargetReadbackData {
  readonly ticket: RenderTargetReadbackTicket;
  readonly bytes: Uint8Array;
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly mipLevel: number;
  readonly layer?: number;
  readonly bytesPerRow: number;
  readonly byteLength: number;
}

declare const FramebufferSnapshotTicketBrand: unique symbol;

export interface FramebufferSnapshotRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Copy one region of a submitted frame's linear-HDR scene color into a 2D
 * `rgba16float` RenderTarget. The copy is recorded in the next submitted frame,
 * after scene features and before post-processing, and the target keeps the
 * bytes until another writer replaces them.
 */
export interface FramebufferSnapshotRequest {
  /** Source rectangle in the camera's scene-color pixels (internal extent). */
  readonly region: FramebufferSnapshotRegion;
  /** Destination texel of the region's top-left corner; omitted means (0, 0). */
  readonly destination?: { readonly x: number; readonly y: number };
  /** Camera entity key; required for CameraView frames, omitted selects the display camera. */
  readonly camera?: number;
}

/** One-shot snapshot request bound to the next submitted FrameReceipt. */
export interface FramebufferSnapshotTicket {
  readonly [FramebufferSnapshotTicketBrand]: 'FramebufferSnapshotTicket';
}

/** Released by observe after the matching frame completed and the target holds the copy. */
export interface FramebufferSnapshotData {
  readonly ticket: FramebufferSnapshotTicket;
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly camera: number | undefined;
  readonly region: FramebufferSnapshotRegion;
  readonly destination: { readonly x: number; readonly y: number };
  readonly sourceExtent: { readonly width: number; readonly height: number };
}

export interface RenderTargetAdmissionLimits {
  readonly maxTextureDimension2D: number;
  readonly maxTextureDimension3D: number;
  readonly maxTextureArrayLayers: number;
  readonly maxBytesPerTarget: number;
  readonly renderableFormats: readonly RenderTargetFormat[];
  readonly sampleCounts: readonly RenderTargetSampleCount[];
  readonly depthFormats: readonly RenderTargetDepthFormat[];
}

export const RENDER_TARGET_FORMAT_BYTES: Readonly<Record<RenderTargetFormat, number>> = {
  rgba16float: 8,
  rgba8unorm: 4,
  'rgba8unorm-srgb': 4,
  r8unorm: 1,
  rg8unorm: 2,
  r16float: 2,
  rg16float: 4,
  r32float: 4,
  rg32float: 8,
  rgba32float: 16,
};

/** Shared writer depth/stencil storage, including targets with no authored depth input. */
export const RENDER_TARGET_DEPTH_ATTACHMENT = {
  format: 'depth32float-stencil8',
  bytesPerPixel: 8,
} as const;

export function renderTargetMipCount(descriptor: RenderTargetDescriptor): number {
  return descriptor.mipLevels === 1 ? 1 : numMipLevels(descriptor);
}

export function resolveRenderTargetMipExtent(
  descriptor: RenderTargetDescriptor,
  mipLevel: number,
): { readonly width: number; readonly height: number } {
  const level = Math.max(0, Math.min(mipLevel, renderTargetMipCount(descriptor) - 1));
  return {
    width: mipDimension(descriptor.width, level),
    height: mipDimension(descriptor.height, level),
  };
}

export function renderTargetAllocationBytes(descriptor: RenderTargetDescriptor): number {
  const layers = renderTargetLayerCount(descriptor);
  const basePixels = descriptor.width * descriptor.height;
  let colorPixels = 0;
  for (let level = 0; level < renderTargetMipCount(descriptor); level++) {
    const extent = resolveRenderTargetMipExtent(descriptor, level);
    colorPixels += extent.width * extent.height;
  }
  // The resolved color chain is always single-sample. MSAA adds one
  // separate base-level color attachment per layer, plus shared depth.
  if (descriptor.sampleCount > 1) colorPixels += basePixels * descriptor.sampleCount;
  return (
    colorPixels * layers * RENDER_TARGET_FORMAT_BYTES[descriptor.format] +
    basePixels * RENDER_TARGET_DEPTH_ATTACHMENT.bytesPerPixel * descriptor.sampleCount
  );
}

export const invalidTargetDescriptor = (
  field: string,
  value: unknown,
  expected: string,
): RenderResult<never, RenderError> => ({
  ok: false,
  error: new RenderTargetDescriptorInvalidError({ field, value, expected }),
});

export const invalidTargetState = (
  detail: ConstructorParameters<typeof RenderTargetStateInvalidError>[0],
): RenderResult<never, RenderError> => ({
  ok: false,
  error: new RenderTargetStateInvalidError(detail),
});

export const targetOperationFailed = (
  detail: ConstructorParameters<typeof RenderTargetOperationFailedError>[0],
): RenderResult<never, RenderError> => ({
  ok: false,
  error: new RenderTargetOperationFailedError(detail),
});

const missingCapability = (
  requested: string,
  capability: string,
  actual: string,
): RenderResult<never, RenderError> => ({
  ok: false,
  error: new RenderTargetCapabilityMissingError({
    operation: 'create',
    requested,
    capability,
    actual,
  }),
});

/** The checks each target shape adds: square cubes and bounded layers or slices. */
function admitRenderTargetShape(
  d: RenderTargetDescriptor,
  limits: RenderTargetAdmissionLimits,
): RenderResult<never, RenderError> | undefined {
  if (d.shape === 'cube' && d.width !== d.height)
    return invalidTargetDescriptor('shape', d.shape, 'cube width === height');
  if (d.shape === '2d-array' && d.depthOrArrayLayers > limits.maxTextureArrayLayers)
    return missingCapability(
      String(d.depthOrArrayLayers),
      'maxTextureArrayLayers',
      String(limits.maxTextureArrayLayers),
    );
  if (d.shape === '3d') {
    if (d.depthOrArrayLayers > limits.maxTextureDimension3D)
      return missingCapability(
        String(d.depthOrArrayLayers),
        'maxTextureDimension3D',
        String(limits.maxTextureDimension3D),
      );
    for (const field of ['sampleCount', 'mipLevels'] as const)
      if (d[field] !== 1) return invalidTargetDescriptor(field, d[field], '1 for a 3d target');
  }
  return undefined;
}

const isPosInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1;

/** Validate descriptor facts before a renderer allocates a physical target. */
export function admitRenderTargetDescriptor(
  d: RenderTargetDescriptor,
  limits: RenderTargetAdmissionLimits,
): RenderResult<RenderTargetDescriptor, RenderError> {
  for (const field of ['width', 'height'] as const)
    if (!isPosInt(d[field])) return invalidTargetDescriptor(field, d[field], 'an integer >= 1');
  const layered = d.shape === '3d' || d.shape === '2d-array';
  if (!layered && d.depthOrArrayLayers !== undefined)
    return invalidTargetDescriptor(
      'depthOrArrayLayers',
      d.depthOrArrayLayers,
      `omitted for a ${d.shape} target`,
    );
  if (layered && !isPosInt(d.depthOrArrayLayers))
    return invalidTargetDescriptor('depthOrArrayLayers', d.depthOrArrayLayers, 'an integer >= 1');
  const maxExtent = d.shape === '3d' ? limits.maxTextureDimension3D : limits.maxTextureDimension2D;
  if (d.width > maxExtent || d.height > maxExtent)
    return invalidTargetDescriptor(
      'extent',
      { width: d.width, height: d.height },
      `width and height <= ${maxExtent}`,
    );
  const shape = admitRenderTargetShape(d, limits);
  if (shape !== undefined) return shape;
  if (!limits.renderableFormats.includes(d.format))
    return missingCapability(d.format, 'renderableFormats', limits.renderableFormats.join(', '));
  if (d.sampleCount === 4 && isFloat32TargetFormat(d.format))
    return invalidTargetDescriptor('sampleCount', d.sampleCount, `1 for a ${d.format} target`);
  if (!limits.sampleCounts.includes(d.sampleCount))
    return missingCapability(String(d.sampleCount), 'sampleCounts', limits.sampleCounts.join(', '));
  if (d.depth !== undefined && !limits.depthFormats.includes(d.depth))
    return missingCapability(d.depth, 'depthFormats', limits.depthFormats.join(', '));
  const bytes = renderTargetAllocationBytes(d);
  if (bytes > limits.maxBytesPerTarget)
    return invalidTargetDescriptor(
      'bytes',
      bytes,
      `estimated allocation <= ${limits.maxBytesPerTarget}`,
    );
  return { ok: true, value: d };
}
