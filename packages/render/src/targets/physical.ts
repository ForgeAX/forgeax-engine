import type { RhiDevice, Texture, TextureView } from '@forgeax/engine-rhi';
import type { RenderError } from '../errors/render';
import { RenderTargetOperationFailedError } from '../errors/render';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import type { RenderResult } from '../render-contract';
import {
  invalidTargetDescriptor,
  RENDER_TARGET_DEPTH_ATTACHMENT,
  RENDER_TARGET_FORMAT_BYTES,
  type RenderTargetDescriptor,
  renderTargetAllocationBytes,
  renderTargetLayerCount,
  renderTargetMipCount,
  targetOperationFailed,
} from './contracts';
import { RESOLVED_DEPTH_FORMAT } from './depth-resolve';

/**
 * Renderer-private physical storage for one logical target generation.
 *
 * `layerViews[layer]` is the color attachment for one writable layer (cube
 * face, array layer, or 3D depth slice). For `3d`, every entry is the same
 * mip-0 `3d` view and the writer selects the slice with the attachment's
 * `depthSlice`; other shapes use a single-layer `2d` view per layer. One
 * transient depth attachment is shared by every layer write: each write
 * clears it, so its contents never outlive one pass.
 */
export interface RenderTargetPhysical {
  readonly mipAttachments?: Map<number, RenderTargetPhysical>;
  readonly allocation?: { bytes: number; readonly limit: number };
  readonly device: RhiDevice;
  readonly sampledDepth?: true;
  readonly generation: number;
  readonly descriptor: RenderTargetDescriptor;
  readonly texture: Texture;
  readonly view: TextureView;
  readonly mipViews: readonly TextureView[];
  readonly colorTextures: readonly Texture[];
  readonly layerViews: readonly TextureView[];
  readonly depthTexture: Texture;
  readonly depthView: TextureView;
  /** The depth a material samples: the depth itself, or a multisampled target's resolve. */
  readonly depthSampleView?: TextureView;
  /** A multisampled sampled depth: its depth-only source and single-sample resolve. */
  readonly depthResolve?: {
    readonly source: TextureView;
    readonly texture: Texture;
    readonly attachment: TextureView;
  };
  readonly resolveTexture?: Texture;
  readonly resolveView: TextureView;
  readonly resolveLayerViews: readonly TextureView[];
}

function renderTargetTextureUsage(descriptor: RenderTargetDescriptor): number {
  // COPY_DST admits framebuffer snapshots into renderer-owned 2D targets.
  return (
    GPU_TEXTURE_USAGE_COPY_DST |
    GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
    (descriptor.sampled ? GPU_TEXTURE_USAGE_TEXTURE_BINDING : 0) |
    (descriptor.readback || (descriptor.shape === 'cube' && descriptor.sampled)
      ? GPU_TEXTURE_USAGE_COPY_SRC
      : 0)
  );
}

type AllocTex2d = (
  label: string,
  width: number,
  height: number,
  format: RenderTargetDescriptor['format'] | typeof RESOLVED_DEPTH_FORMAT | 'depth32float-stencil8',
  sampleCount: 1 | 4,
  usage: number,
) => Texture;

function runTargetAllocation<T>(
  device: RhiDevice,
  generation: number,
  build: (track: (tex: Texture) => Texture, alloc2d: AllocTex2d) => T,
): RenderResult<T, RenderError> {
  const allocations: Texture[] = [];
  const track = (tex: Texture): Texture => {
    allocations.push(tex);
    return tex;
  };
  const alloc2d: AllocTex2d = (label, width, height, format, sampleCount, usage) =>
    track(
      device
        .createTexture({
          label,
          size: { width, height, depthOrArrayLayers: 1 },
          mipLevelCount: 1,
          sampleCount,
          dimension: '2d',
          format,
          usage,
        })
        .unwrap(),
    );
  try {
    return { ok: true, value: build(track, alloc2d) };
  } catch (cause) {
    const failures = destroyTextures(device, allocations);
    return targetOperationFailed({
      operation: 'create',
      stage: 'allocation',
      generation,
      cause:
        failures.length === 0
          ? cause
          : new AggregateError([cause, ...failures], 'Render target allocation failed'),
      recovery: 'retry',
    });
  }
}

function viewSlice(
  device: RhiDevice,
  texture: Texture,
  dimension: RenderTargetDescriptor['shape'] = '2d',
  baseMipLevel = 0,
  mipLevelCount = 1,
  baseArrayLayer = 0,
  arrayLayerCount = 1,
): TextureView {
  return device
    .createTextureView(texture, {
      dimension,
      baseMipLevel,
      mipLevelCount,
      baseArrayLayer,
      arrayLayerCount,
    })
    .unwrap();
}

function createSampledDepthViews(
  device: RhiDevice,
  descriptor: RenderTargetDescriptor,
  generation: number,
  depth: Texture,
  alloc2d: AllocTex2d,
): Pick<RenderTargetPhysical, 'depthSampleView' | 'depthResolve'> {
  const depthOnly = device
    .createTextureView(depth, {
      dimension: '2d',
      aspect: 'depth-only',
      baseArrayLayer: 0,
      arrayLayerCount: 1,
    })
    .unwrap();
  if (descriptor.sampleCount !== 4 || descriptor.sampledDepth !== true)
    return { depthSampleView: depthOnly };
  const resolved = alloc2d(
    `render-target.${generation}.depth-resolve`,
    descriptor.width,
    descriptor.height,
    RESOLVED_DEPTH_FORMAT,
    1,
    GPU_TEXTURE_USAGE_RENDER_ATTACHMENT | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
  );
  const attachment = device.createTextureView(resolved, { dimension: '2d' }).unwrap();
  return {
    depthSampleView: attachment,
    depthResolve: { source: depthOnly, texture: resolved, attachment },
  };
}

function createLayerColorAttachments(
  device: RhiDevice,
  descriptor: RenderTargetDescriptor,
  labelPrefix: string,
  texture: Texture,
  resolveLayerViews: readonly TextureView[],
  fallback: TextureView,
  alloc2d: AllocTex2d,
): Pick<RenderTargetPhysical, 'colorTextures' | 'layerViews'> {
  const layers = renderTargetLayerCount(descriptor);
  const colorTextures: Texture[] = [];
  const layerViews: TextureView[] = [];
  for (let layer = 0; layer < layers; layer += 1) {
    if (descriptor.sampleCount !== 4) {
      colorTextures.push(texture);
      layerViews.push(resolveLayerViews[layer] ?? fallback);
      continue;
    }
    const msaa = alloc2d(
      `${labelPrefix}.${layer}`,
      descriptor.width,
      descriptor.height,
      descriptor.format,
      4,
      GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
    );
    colorTextures.push(msaa);
    layerViews.push(viewSlice(device, msaa));
  }
  return { colorTextures, layerViews };
}

export function createRenderTargetPhysical(
  device: RhiDevice,
  descriptor: RenderTargetDescriptor,
  generation: number,
  sampledDepth = false,
  maxBytes = 256 * 1024 * 1024,
): RenderResult<RenderTargetPhysical, RenderError> {
  return runTargetAllocation(device, generation, (track, alloc2d) => {
    const layers = renderTargetLayerCount(descriptor);
    const mipCount = renderTargetMipCount(descriptor);
    const volume = descriptor.shape === '3d';
    const arrayLayers = volume ? 1 : layers;
    const texture = track(
      device
        .createTexture({
          label: `render-target.${generation}`,
          size: { width: descriptor.width, height: descriptor.height, depthOrArrayLayers: layers },
          format: descriptor.format,
          mipLevelCount: mipCount,
          // WebGPU forbids multisampled array textures; MSAA capture uses one
          // depth=1 color texture per layer below.
          sampleCount: 1,
          dimension: volume ? '3d' : '2d',
          usage: renderTargetTextureUsage(descriptor),
          textureBindingViewDimension: descriptor.shape === '2d' ? undefined : descriptor.shape,
        })
        .unwrap(),
    );
    const view = viewSlice(device, texture, descriptor.shape, 0, mipCount, 0, arrayLayers);
    const mipViews = Array.from({ length: mipCount }, (_, mip) =>
      viewSlice(device, texture, descriptor.shape, mip, 1, 0, arrayLayers),
    );
    const resolveLayerViews = volume
      ? Array.from({ length: layers }, () => mipViews[0] ?? view)
      : Array.from({ length: layers }, (_, layer) => viewSlice(device, texture, '2d', 0, 1, layer));
    const depth = alloc2d(
      `render-target.${generation}.depth`,
      descriptor.width,
      descriptor.height,
      RENDER_TARGET_DEPTH_ATTACHMENT.format,
      descriptor.sampleCount,
      GPU_TEXTURE_USAGE_RENDER_ATTACHMENT | (sampledDepth ? GPU_TEXTURE_USAGE_TEXTURE_BINDING : 0),
    );
    const depthView = device
      .createTextureView(depth, { dimension: '2d', baseArrayLayer: 0, arrayLayerCount: 1 })
      .unwrap();
    const sampled = sampledDepth
      ? createSampledDepthViews(device, descriptor, generation, depth, alloc2d)
      : undefined;
    const attachments = createLayerColorAttachments(
      device,
      descriptor,
      `render-target.${generation}.msaa`,
      texture,
      resolveLayerViews,
      view,
      alloc2d,
    );
    return {
      device,
      mipAttachments: new Map(),
      allocation: { bytes: renderTargetAllocationBytes(descriptor), limit: maxBytes },
      ...(sampledDepth ? { sampledDepth: true as const } : {}),
      generation,
      descriptor,
      texture,
      view,
      mipViews,
      ...attachments,
      depthTexture: depth,
      depthView,
      ...sampled,
      ...(descriptor.sampleCount === 4 ? { resolveTexture: texture } : {}),
      resolveView: view,
      resolveLayerViews,
    };
  });
}

export function destroyRenderTargetPhysical(
  physical: RenderTargetPhysical | undefined,
): RenderResult<void, RenderError> {
  if (physical === undefined) return { ok: true, value: undefined };
  const device = physical.device;
  const textures = new Set<Texture>();
  textures.add(physical.texture);
  if (physical.resolveTexture !== undefined) textures.add(physical.resolveTexture);
  for (const texture of physical.colorTextures) textures.add(texture);
  textures.add(physical.depthTexture);
  if (physical.depthResolve !== undefined) textures.add(physical.depthResolve.texture);
  for (const attachment of physical.mipAttachments?.values() ?? []) {
    for (const texture of attachment.colorTextures)
      if (texture !== physical.texture) textures.add(texture);
    textures.add(attachment.depthTexture);
  }
  physical.mipAttachments?.clear();
  const failures = destroyTextures(device, textures);
  return failures.length === 0
    ? { ok: true, value: undefined }
    : targetOperationFailed({
        operation: 'destroy',
        stage: 'retire',
        generation: physical.generation,
        cause: new AggregateError(failures, 'Render target retirement failed'),
        recovery: 'recover',
      });
}

/** Retire on the allocation queue and route asynchronous failures to its owner. */
export function retireRenderTargetPhysical(
  physical: RenderTargetPhysical,
  reportError: (error: RenderError) => void,
): void {
  const release = () => {
    const result = destroyRenderTargetPhysical(physical);
    if (!result.ok) reportError(result.error);
  };
  try {
    void physical.device.queue.onSubmittedWorkDone().then(release, release);
  } catch (cause) {
    release();
    reportError(
      new RenderTargetOperationFailedError({
        operation: 'destroy',
        stage: 'retire',
        generation: physical.generation,
        cause,
        recovery: 'recover',
      }),
    );
  }
}

function destroyTextures(device: RhiDevice, textures: Iterable<Texture>): unknown[] {
  const failures: unknown[] = [];
  for (const texture of textures) {
    try {
      const destroyed = device.destroyTexture(texture);
      if (!destroyed.ok) failures.push(destroyed.error);
    } catch (cause) {
      failures.push(cause);
    }
  }
  return failures;
}

/** Borrow attachments for an explicit mip write; allocations retire with the parent. */
export function renderTargetMipPhysical(
  physical: RenderTargetPhysical,
  mip: number,
): RenderResult<RenderTargetPhysical, RenderError> {
  if (
    !Number.isSafeInteger(mip) ||
    mip < 0 ||
    mip >= renderTargetMipCount(physical.descriptor) ||
    (mip !== 0 && physical.descriptor.shape === '3d')
  )
    return invalidTargetDescriptor('mipLevel', mip, 'an admitted 2D or cube target mip');
  if (mip === 0) return { ok: true, value: physical };
  const previous = physical.mipAttachments?.get(mip);
  if (previous !== undefined) return { ok: true, value: previous };
  const descriptor = {
    ...physical.descriptor,
    width: Math.max(1, physical.descriptor.width >> mip),
    height: Math.max(1, physical.descriptor.height >> mip),
    mipLevels: 1 as const,
  };
  const device = physical.device,
    layers = renderTargetLayerCount(descriptor),
    msaa = descriptor.sampleCount === 4;
  const extraBytes =
    descriptor.width *
    descriptor.height *
    (8 * descriptor.sampleCount +
      (msaa ? layers * 4 * RENDER_TARGET_FORMAT_BYTES[descriptor.format] : 0));
  const { allocation, mipAttachments } = physical;
  if (allocation === undefined || mipAttachments === undefined)
    return invalidTargetDescriptor('allocation', undefined, 'a renderer-owned physical target');
  if (allocation.bytes + extraBytes > allocation.limit)
    return invalidTargetDescriptor(
      'bytes',
      allocation.bytes + extraBytes,
      `target allocation <= ${allocation.limit}`,
    );
  return runTargetAllocation(device, physical.generation, (_track, alloc2d) => {
    const depthTexture = alloc2d(
      `target-mip-${mip}-depth`,
      descriptor.width,
      descriptor.height,
      'depth32float-stencil8',
      descriptor.sampleCount,
      GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
    );
    const depthView = device.createTextureView(depthTexture, { dimension: '2d' }).unwrap();
    const resolveLayerViews = Array.from({ length: layers }, (_, layer) =>
      viewSlice(device, physical.texture, '2d', mip, 1, layer),
    );
    const attachments = createLayerColorAttachments(
      device,
      descriptor,
      `target-mip-${mip}-msaa`,
      physical.texture,
      resolveLayerViews,
      physical.view,
      alloc2d,
    );
    const selected: RenderTargetPhysical = {
      ...physical,
      descriptor,
      depthTexture,
      depthView,
      ...attachments,
      resolveLayerViews,
      resolveTexture: physical.texture,
    };
    allocation.bytes += extraBytes;
    mipAttachments.set(mip, selected);
    return selected;
  });
}
