import type { ImportedTextureDescriptor } from '@forgeax/engine-render-graph';
import type {
  RhiDevice,
  RhiError,
  SamplerDescriptor,
  Texture,
  TextureFormat,
  TextureView,
} from '@forgeax/engine-rhi';
import { ok, type Result } from '@forgeax/engine-types';
import type { DeviceScope } from '../device/device-scope';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_STORAGE_BINDING,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';

const FEATURE_TEXTURE_USAGE = {
  sampled: GPU_TEXTURE_USAGE_TEXTURE_BINDING,
  storage: GPU_TEXTURE_USAGE_STORAGE_BINDING,
  'copy-src': GPU_TEXTURE_USAGE_COPY_SRC,
  'copy-dst': GPU_TEXTURE_USAGE_COPY_DST,
} as const;

/** Portable generation-owned compute texture. The renderer allocates, derives
 * graph hazards, binds and retires it; producers never receive a device. */
export interface RenderFeatureTextureDescriptor {
  readonly width: number;
  readonly height: number;
  readonly layers?: number;
  readonly format: TextureFormat;
  readonly dimension?: '2d' | '2d-array';
  readonly usage: readonly (keyof typeof FEATURE_TEXTURE_USAGE)[];
  /** Ordinary scene materials sample this output after feature production. */
  readonly consumer?: 'material';
}
export type RenderFeatureSamplerDescriptor = Omit<SamplerDescriptor, 'label'>;
/** The exact admitted RHI usage mask, or zero for an invalid feature texture. */
export function featureTextureUsage(value: RenderFeatureTextureDescriptor): number {
  const layers = value.layers ?? 1;
  if (
    !Number.isSafeInteger(value.width) ||
    value.width <= 0 ||
    !Number.isSafeInteger(value.height) ||
    value.height <= 0 ||
    !Number.isSafeInteger(layers) ||
    layers <= 0 ||
    ((value.dimension ?? '2d') !== '2d-array' && layers !== 1)
  )
    return 0;
  let usage = 0;
  for (const role of value.usage) {
    if (typeof role !== 'string' || !Object.hasOwn(FEATURE_TEXTURE_USAGE, role)) return 0;
    usage |= FEATURE_TEXTURE_USAGE[role];
  }
  return usage;
}

export interface OwnedFeatureTexture {
  readonly texture: Texture;
  readonly view: TextureView;
  readonly graph: ImportedTextureDescriptor & {
    readonly size: {
      readonly width: number;
      readonly height: number;
      readonly depthOrArrayLayers: number;
    };
  };
  readonly dimension: NonNullable<RenderFeatureTextureDescriptor['dimension']>;
  readonly consumer: RenderFeatureTextureDescriptor['consumer'];
  release(): Result<void, RhiError>;
}
/** Called exclusively by the RenderFeature GPU session. Allocation and fence
 * retirement share its DeviceScope and never escape to producer callbacks. */
export function allocateFeatureTexture(
  scope: DeviceScope,
  device: RhiDevice,
  name: string,
  source: RenderFeatureTextureDescriptor,
  usage: number,
): Result<OwnedFeatureTexture, RhiError> {
  const dimension = source.dimension ?? '2d';
  const size = {
    width: source.width,
    height: source.height,
    depthOrArrayLayers: source.layers ?? 1,
  };
  const allocated = scope.allocate(
    'texture',
    () =>
      device.createTexture({
        label: name,
        size,
        format: source.format,
        usage,
        dimension: '2d',
        mipLevelCount: 1,
        sampleCount: 1,
        textureBindingViewDimension: source.layers === 6 ? undefined : dimension,
      }),
    (texture) => device.destroyTexture(texture),
  );
  if (!allocated.ok) return allocated;
  const texture = allocated.value.reference.value;
  const view = device.createTextureView(texture, {
    label: `${name}.view`,
    dimension,
  });
  if (!view.ok) {
    const cleanup = allocated.value.release();
    if (!cleanup.ok) return cleanup;
    return view;
  }
  return ok({
    texture,
    view: view.value,
    dimension,
    consumer: source.consumer,
    graph: {
      format: source.format,
      size,
      usage,
      mipLevelCount: 1,
      sampleCount: 1,
      dimension: '2d',
    },
    release: () => allocated.value.release(),
  });
}
