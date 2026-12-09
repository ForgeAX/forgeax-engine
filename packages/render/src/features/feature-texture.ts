import type { SamplerDescriptor, TextureFormat } from '@forgeax/engine-rhi';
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
