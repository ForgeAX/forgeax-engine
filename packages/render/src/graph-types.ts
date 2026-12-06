import type { TextureFormat } from '@forgeax/engine-rhi';

export const COLOR_VALUE_DOMAINS = ['linear-hdr', 'linear-ldr', 'display-encoded'] as const;
export type ColorValueDomain = (typeof COLOR_VALUE_DOMAINS)[number];

export type GraphExtent =
  | { readonly kind: 'swapchain'; readonly scale?: number | undefined }
  | {
      readonly kind?: 'fixed' | undefined;
      readonly width: number;
      readonly height: number;
      readonly depthOrArrayLayers?: number | undefined;
    };

export interface MaterialFrameEntry {
  readonly resource: import('./material-resource').MaterialResource;
  readonly snapshot: import('./render-system-extract').MaterialSnapshot;
  readonly passes: readonly unknown[];
  readonly bindings: number;
  readonly programs?: unknown;
}

export interface MaterialFrameLike {
  readonly revision: number;
  readonly cullingRevision?: number;
  readonly changedHandles: ReadonlySet<number>;
  get(key: import('./material-resource').MaterialResource | number): MaterialFrameEntry | undefined;
  changesSince(
    previous: MaterialFrameLike | undefined,
    visit: (
      material: MaterialFrameEntry,
      before: MaterialFrameEntry | undefined,
      after: MaterialFrameEntry | undefined,
    ) => void,
  ): boolean;
  with(material: import('./material-resource').MaterialResource): MaterialFrameLike;
}

export interface GraphTextureDescriptor {
  readonly format: TextureFormat;
  readonly size: GraphExtent;
  readonly lifetime?: 'transient' | 'persistent' | 'pass-local' | undefined;
  readonly usage?: number | undefined;
  readonly mipLevelCount?: number | undefined;
  readonly sampleCount?: number | undefined;
  readonly dimension?: GPUTextureDimension | undefined;
  readonly viewFormats?: readonly TextureFormat[] | undefined;
  readonly domain?: ColorValueDomain | undefined;
}

export interface ImportedTextureDescriptor extends GraphTextureDescriptor {
  readonly usage: number;
}

export interface GraphTextureViewDescriptor {
  readonly label?: string | undefined;
  readonly format?: TextureFormat | undefined;
  readonly dimension?: GPUTextureViewDimension | undefined;
  readonly aspect?: GPUTextureAspect | undefined;
  readonly baseMipLevel?: number | undefined;
  readonly mipLevelCount?: number | undefined;
  readonly baseArrayLayer?: number | undefined;
  readonly arrayLayerCount?: number | undefined;
}

export type GraphBufferAccess =
  | 'uniform-read'
  | 'storage-read'
  | 'storage-write'
  | 'storage-read-write'
  | 'indirect-read'
  | 'vertex-read'
  | 'index-read'
  | 'copy-src'
  | 'copy-dst';

export type GraphTextureAccess =
  | 'sampled-read'
  | 'storage-read'
  | 'storage-write'
  | 'storage-read-write'
  | 'sampled-storage-read-write'
  | 'sampled-storage-write'
  | 'color-attachment'
  | 'depth-stencil-read'
  | 'depth-stencil-write'
  | 'copy-src'
  | 'copy-dst';

export type SurfaceFailureKind =
  | 'allocation'
  | 'attachment'
  | 'sampled-read'
  | 'view-domain'
  | 'raw-endpoint';

export type SurfaceFailureCode = `surface-${SurfaceFailureKind}-failed`;

export interface RenderSurfaceFailureDetail {
  readonly lane: string;
  readonly stage: string;
  readonly target: string;
  readonly format: string;
  readonly domain: string;
  readonly endpoint: string;
  readonly capability: string;
}

export interface RenderGraphResourceAllocationInspection {
  readonly unit: 'engine-allocation-bytes';
  readonly physicalResidency: 'unknown';
  readonly liveBytes: number;
  readonly pendingRetirementBytes: number;
  readonly peakBytes: number;
  readonly successfulAllocationCount: number;
  readonly successfulAllocationBytes: number;
  readonly pendingRetirementCount: number;
  readonly retiredBytes: number;
  readonly failedAllocationRollbacks: number;
  readonly failedAllocationRollbackBytes: number;
  readonly unknownByteSizeCount: number;
  readonly importedResourceCount: number;
}

export interface RenderGraphGenerationAllocationEntry {
  readonly generation: number;
  readonly roles: readonly ('active' | 'candidate' | 'retiring')[];
  readonly retirement: 'active' | 'pending' | 'failed';
  readonly allocation: RenderGraphResourceAllocationInspection;
}

export interface RenderGraphGenerationAllocationInspection {
  readonly unit: 'engine-allocation-bytes';
  readonly physicalResidency: 'unknown';
  readonly availability: 'complete' | 'partial' | 'unavailable';
  readonly unavailableGenerationCount: number;
  readonly entries: readonly RenderGraphGenerationAllocationEntry[];
  readonly liveBytes: number;
  readonly pendingRetirementBytes: number;
  readonly peakBytes: number;
  readonly failedRetirementCount: number;
  readonly failedRetirementBytes: number;
}

export interface RenderGraphError extends Error {
  readonly code: string;
  readonly expected: string;
  readonly hint: string;
  readonly detail?: unknown;
}

export type RendererProducerRoot =
  | 'device'
  | 'pipeline-cache'
  | 'render-graph'
  | 'mesh-residency'
  | 'render-targets';

export interface RecoveryProductionEvidence {
  readonly producerRoots: readonly RendererProducerRoot[];
  readonly graph: {
    readonly ready: boolean;
    readonly generation: number;
    readonly passCount: number;
    readonly resourceCount: number;
  };
  readonly residency: { readonly meshResidencyEpoch: number };
  readonly submissions: {
    readonly count: number;
    readonly lastGeneration: number | undefined;
  };
}
