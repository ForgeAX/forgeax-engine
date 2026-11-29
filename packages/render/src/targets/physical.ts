import type { RhiDevice, RhiError, Texture, TextureView } from '@forgeax/engine-rhi';
import type { RenderError } from '../errors/render';
import {
  RenderTargetDescriptorInvalidError,
  RenderTargetOperationFailedError,
} from '../errors/render';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import type { RenderResult } from '../render-contract';
import {
  RENDER_TARGET_DEPTH_ATTACHMENT,
  RENDER_TARGET_FORMAT_BYTES,
  type RenderTargetDescriptor,
  renderTargetAllocationBytes,
  renderTargetLayerCount,
  renderTargetMipCount,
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

type Created<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RhiError };

/**
 * The depth a material samples: a depth-only view of the attachment, or for a
 * multisampled target that declared `sampledDepth`, its single-sample resolve.
 */
function createSampledDepthViews(
  device: RhiDevice,
  descriptor: RenderTargetDescriptor,
  generation: number,
  depth: Texture,
  allocations: Texture[],
): Created<Pick<RenderTargetPhysical, 'depthSampleView' | 'depthResolve'>> {
  const depthOnly = device.createTextureView(depth, {
    dimension: '2d',
    aspect: 'depth-only',
    baseArrayLayer: 0,
    arrayLayerCount: 1,
  });
  if (!depthOnly.ok) return depthOnly;
  if (descriptor.sampleCount !== 4 || descriptor.sampledDepth !== true)
    return { ok: true, value: { depthSampleView: depthOnly.value } };
  const resolved = device.createTexture({
    label: `render-target.${generation}.depth-resolve`,
    size: { width: descriptor.width, height: descriptor.height, depthOrArrayLayers: 1 },
    mipLevelCount: 1,
    sampleCount: 1,
    dimension: '2d',
    format: RESOLVED_DEPTH_FORMAT,
    usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
    viewFormats: undefined,
    textureBindingViewDimension: undefined,
  });
  if (!resolved.ok) return resolved;
  allocations.push(resolved.value);
  const attachment = device.createTextureView(resolved.value, { dimension: '2d' });
  if (!attachment.ok) return attachment;
  return {
    ok: true,
    value: {
      depthSampleView: attachment.value,
      depthResolve: {
        source: depthOnly.value,
        texture: resolved.value,
        attachment: attachment.value,
      },
    },
  };
}

/**
 * The color each layer renders into: a per-layer multisampled texture that
 * resolves into the layered target, or the target's own layer view.
 */
function createLayerColorAttachments(
  device: RhiDevice,
  descriptor: RenderTargetDescriptor,
  generation: number,
  texture: Texture,
  resolveLayerViews: readonly TextureView[],
  fallback: TextureView,
  allocations: Texture[],
): Created<Pick<RenderTargetPhysical, 'colorTextures' | 'layerViews'>> {
  const layers = renderTargetLayerCount(descriptor);
  const colorTextures: Texture[] = [];
  const layerViews: TextureView[] = [];
  for (let layer = 0; layer < layers; layer += 1) {
    if (descriptor.sampleCount !== 4) {
      colorTextures.push(texture);
      layerViews.push(resolveLayerViews[layer] ?? fallback);
      continue;
    }
    const msaa = device.createTexture({
      label: `render-target.${generation}.msaa.${layer}`,
      size: { width: descriptor.width, height: descriptor.height, depthOrArrayLayers: 1 },
      format: descriptor.format,
      mipLevelCount: 1,
      sampleCount: 4,
      dimension: '2d',
      usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
      viewFormats: undefined,
      textureBindingViewDimension: undefined,
    });
    if (!msaa.ok) return msaa;
    allocations.push(msaa.value);
    const msaaView = device.createTextureView(msaa.value, {
      dimension: '2d',
      baseMipLevel: 0,
      mipLevelCount: 1,
      baseArrayLayer: 0,
      arrayLayerCount: 1,
    });
    if (!msaaView.ok) return msaaView;
    colorTextures.push(msaa.value);
    layerViews.push(msaaView.value);
  }
  return { ok: true, value: { colorTextures, layerViews } };
}

export function createRenderTargetPhysical(
  device: RhiDevice,
  descriptor: RenderTargetDescriptor,
  generation: number,
  sampledDepth = false,
  maxBytes = 256 * 1024 * 1024,
): RenderResult<RenderTargetPhysical, RenderError> {
  const allocations: Texture[] = [];
  const failed = (cause: RhiError): RenderResult<never, RenderError> => {
    const failures = destroyTextures(device, allocations);
    return {
      ok: false,
      error: new RenderTargetOperationFailedError({
        operation: 'create',
        stage: 'allocation',
        generation,
        cause:
          failures.length === 0
            ? cause
            : new AggregateError([cause, ...failures], 'Render target allocation failed'),
        recovery: 'retry',
      }),
    };
  };
  const layers = renderTargetLayerCount(descriptor);
  const volume = descriptor.shape === '3d';
  const arrayLayers = volume ? 1 : layers;
  const usage = renderTargetTextureUsage(descriptor);
  const created = device.createTexture({
    label: `render-target.${generation}`,
    size: { width: descriptor.width, height: descriptor.height, depthOrArrayLayers: layers },
    format: descriptor.format,
    mipLevelCount: renderTargetMipCount(descriptor),
    // WebGPU forbids multisampled array textures. The layered texture is
    // always the single-sample resolve destination; MSAA capture uses one
    // depth=1 color texture per layer below.
    sampleCount: 1,
    dimension: volume ? '3d' : '2d',
    usage,
    viewFormats: undefined,
    textureBindingViewDimension: descriptor.shape === '2d' ? undefined : descriptor.shape,
  });
  if (!created.ok) return failed(created.error);
  const texture = created.value;
  allocations.push(texture);
  const view = device.createTextureView(texture, {
    dimension: descriptor.shape,
    baseMipLevel: 0,
    mipLevelCount: renderTargetMipCount(descriptor),
    baseArrayLayer: 0,
    arrayLayerCount: arrayLayers,
  });
  if (!view.ok) return failed(view.error);
  const mipViews: TextureView[] = [];
  for (let mip = 0; mip < renderTargetMipCount(descriptor); mip += 1) {
    const mipView = device.createTextureView(texture, {
      dimension: descriptor.shape,
      baseMipLevel: mip,
      mipLevelCount: 1,
      baseArrayLayer: 0,
      arrayLayerCount: arrayLayers,
    });
    if (!mipView.ok) return failed(mipView.error);
    mipViews.push(mipView.value);
  }
  const resolveLayerViews: TextureView[] = [];
  if (volume) {
    const sliceView = mipViews[0] ?? view.value;
    for (let slice = 0; slice < layers; slice += 1) resolveLayerViews.push(sliceView);
  } else {
    for (let layer = 0; layer < layers; layer += 1) {
      const layerView = device.createTextureView(texture, {
        dimension: '2d',
        baseMipLevel: 0,
        mipLevelCount: 1,
        baseArrayLayer: layer,
        arrayLayerCount: 1,
      });
      if (!layerView.ok) return failed(layerView.error);
      resolveLayerViews.push(layerView.value);
    }
  }
  const depth = device.createTexture({
    label: `render-target.${generation}.depth`,
    size: { width: descriptor.width, height: descriptor.height, depthOrArrayLayers: 1 },
    mipLevelCount: 1,
    sampleCount: descriptor.sampleCount,
    dimension: '2d',
    format: RENDER_TARGET_DEPTH_ATTACHMENT.format,
    usage:
      GPU_TEXTURE_USAGE_RENDER_ATTACHMENT | (sampledDepth ? GPU_TEXTURE_USAGE_TEXTURE_BINDING : 0),
    viewFormats: undefined,
    textureBindingViewDimension: undefined,
  });
  if (!depth.ok) return failed(depth.error);
  allocations.push(depth.value);
  const depthView = device.createTextureView(depth.value, {
    dimension: '2d',
    baseArrayLayer: 0,
    arrayLayerCount: 1,
  });
  if (!depthView.ok) return failed(depthView.error);
  const sampled = sampledDepth
    ? createSampledDepthViews(device, descriptor, generation, depth.value, allocations)
    : undefined;
  if (sampled?.ok === false) return failed(sampled.error);
  const attachments = createLayerColorAttachments(
    device,
    descriptor,
    generation,
    texture,
    resolveLayerViews,
    view.value,
    allocations,
  );
  if (!attachments.ok) return failed(attachments.error);
  return {
    ok: true,
    value: {
      device,
      mipAttachments: new Map(),
      allocation: { bytes: renderTargetAllocationBytes(descriptor), limit: maxBytes },
      ...(sampledDepth ? { sampledDepth: true as const } : {}),
      generation,
      descriptor,
      texture,
      view: view.value,
      mipViews,
      ...attachments.value,
      depthTexture: depth.value,
      depthView: depthView.value,
      ...sampled?.value,
      ...(descriptor.sampleCount === 4 ? { resolveTexture: texture } : {}),
      resolveView: view.value,
      resolveLayerViews,
    },
  };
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
    : {
        ok: false,
        error: new RenderTargetOperationFailedError({
          operation: 'destroy',
          stage: 'retire',
          generation: physical.generation,
          cause: new AggregateError(failures, 'Render target retirement failed'),
          recovery: 'recover',
        }),
      };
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
  const invalid = (
    field: string,
    value: unknown,
    expected: string,
  ): RenderResult<never, RenderError> => ({
    ok: false,
    error: new RenderTargetDescriptorInvalidError({ field, value, expected }),
  });
  if (
    !Number.isSafeInteger(mip) ||
    mip < 0 ||
    mip >= renderTargetMipCount(physical.descriptor) ||
    (mip !== 0 && physical.descriptor.shape === '3d')
  )
    return invalid('mipLevel', mip, 'an admitted 2D or cube target mip');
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
  if (physical.allocation === undefined || physical.mipAttachments === undefined)
    return invalid('allocation', undefined, 'a renderer-owned physical target');
  if (physical.allocation.bytes + extraBytes > physical.allocation.limit)
    return invalid(
      'bytes',
      physical.allocation.bytes + extraBytes,
      `target allocation <= ${physical.allocation.limit}`,
    );
  const allocations: Texture[] = [];
  const get = <T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
    if (!result.ok) throw result.error;
    return result.value;
  };
  const texture = (
    label: string,
    format: RenderTargetDescriptor['format'] | 'depth32float-stencil8',
  ) => {
    const value = get(
      device.createTexture({
        label,
        format,
        size: { width: descriptor.width, height: descriptor.height, depthOrArrayLayers: 1 },
        mipLevelCount: 1,
        sampleCount: descriptor.sampleCount,
        dimension: '2d',
        usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
      }),
    );
    allocations.push(value);
    return value;
  };
  try {
    const depthTexture = texture(`target-mip-${mip}-depth`, 'depth32float-stencil8');
    const depthView = get(device.createTextureView(depthTexture, { dimension: '2d' }));
    const colorTextures: Texture[] = [],
      layerViews: TextureView[] = [],
      resolveLayerViews: TextureView[] = [];
    for (let layer = 0; layer < layers; layer++) {
      const view = get(
        device.createTextureView(physical.texture, {
          dimension: '2d',
          baseMipLevel: mip,
          mipLevelCount: 1,
          baseArrayLayer: layer,
          arrayLayerCount: 1,
        }),
      );
      resolveLayerViews.push(view);
      const color = msaa
        ? texture(`target-mip-${mip}-msaa-${layer}`, descriptor.format)
        : physical.texture;
      colorTextures.push(color);
      layerViews.push(msaa ? get(device.createTextureView(color, { dimension: '2d' })) : view);
    }
    const selected: RenderTargetPhysical = {
      ...physical,
      descriptor,
      depthTexture,
      depthView,
      colorTextures,
      layerViews,
      resolveLayerViews,
      resolveTexture: physical.texture,
    };
    physical.allocation.bytes += extraBytes;
    physical.mipAttachments.set(mip, selected);
    return { ok: true, value: selected };
  } catch (cause) {
    const failures = destroyTextures(device, allocations);
    return {
      ok: false,
      error: new RenderTargetOperationFailedError({
        operation: 'create',
        stage: 'allocation',
        generation: physical.generation,
        cause: failures.length === 0 ? cause : new AggregateError([cause, ...failures]),
        recovery: 'retry',
      }),
    };
  }
}
