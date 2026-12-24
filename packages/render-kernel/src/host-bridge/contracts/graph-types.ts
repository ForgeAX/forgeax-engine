import type { TextureFormat } from '@forgeax/engine-types';
export const COLOR_VALUE_DOMAINS = ['linear-hdr', 'linear-ldr', 'display-encoded'] as const;
export type ColorValueDomain = (typeof COLOR_VALUE_DOMAINS)[number];
export type GraphExtent =
  | { readonly kind: 'swapchain'; readonly scale?: number | undefined }
  | (Readonly<Record<'width' | 'height', number>> & {
      readonly kind?: 'fixed' | undefined;
      readonly depthOrArrayLayers?: number | undefined;
    });
export type GraphTextureDescriptor = {
  readonly [K in 'usage' | 'mipLevelCount' | 'sampleCount']?: number | undefined;
} & {
  readonly lifetime?: 'transient' | 'persistent' | 'pass-local' | undefined;
  readonly viewFormats?: readonly TextureFormat[] | undefined;
  readonly format: TextureFormat;
  readonly size: GraphExtent;
  readonly dimension?: GPUTextureDimension | undefined;
  readonly domain?: ColorValueDomain | undefined;
};
export type GraphTextureViewDescriptor = {
  readonly [K in 'baseMipLevel' | 'mipLevelCount']?: number | undefined;
} & { readonly [K in 'baseArrayLayer' | 'arrayLayerCount']?: number | undefined } & {
  readonly dimension?: GPUTextureViewDimension | undefined;
  readonly label?: string | undefined;
  readonly format?: TextureFormat | undefined;
  readonly aspect?: GPUTextureAspect | undefined;
};
export type RenderGraphResourceAllocationInspection = Readonly<
  Record<'liveBytes' | 'pendingRetirementBytes' | 'peakBytes', number>
> &
  Readonly<Record<'successfulAllocationCount' | 'successfulAllocationBytes', number>> &
  Readonly<Record<'pendingRetirementCount' | 'retiredBytes', number>> &
  Readonly<Record<'failedAllocationRollbacks' | 'failedAllocationRollbackBytes', number>> &
  Readonly<Record<'unknownByteSizeCount' | 'importedResourceCount', number>> & {
    readonly unit: 'engine-allocation-bytes';
    readonly physicalResidency: 'unknown';
  };
type RendererProducerRootU0 = 'device' | 'pipeline-cache' | 'render-graph';
type RendererProducerRootU1 = 'mesh-residency' | 'render-targets';
export type RendererProducerRoot = RendererProducerRootU0 | RendererProducerRootU1;
export interface RecoveryProductionEvidence {
  readonly producerRoots: readonly RendererProducerRoot[];
  readonly graph: Readonly<Record<'generation' | 'passCount' | 'resourceCount', number>> & {
    readonly ready: boolean;
  };
  readonly residency: { readonly meshResidencyEpoch: number };
  readonly submissions: {
    readonly count: number;
    readonly lastGeneration: number | undefined;
  };
}
