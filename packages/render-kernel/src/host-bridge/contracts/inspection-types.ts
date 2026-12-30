import type { DirectionalShadowFilterLabel } from './color-space.js';
import type { RenderGraphResourceAllocationInspection } from './graph-types.js';
export type GBufferOrderDiagnosticInspection = Readonly<Record<string, unknown>>;
export type ShadowViewInspection = Readonly<
  Record<'generation' | 'sourceRevision' | 'candidateCount', number>
> &
  Readonly<Record<'batchCount' | 'resourceGeneration' | 'graphGeneration', number>> & {
    readonly [key: string]: unknown;
    readonly preparation?: Readonly<Record<string, unknown>>;
    readonly shadowBundles?: Readonly<Record<string, unknown>>;
    readonly identity: ShadowViewIdentity;
    readonly cache: 'hit' | 'invalidated' | 'rebuilt';
    readonly invalidationReason?: RenderShadowViewInvalidationReason;
  };
type Extent2D = Readonly<Record<'width' | 'height', number>>;
type FrameGenerationStamp = Readonly<
  Record<'frameId' | 'deviceGeneration' | 'graphGeneration', number>
>;
interface ResourceClassSplitFields {
  readonly resourceClassCount?: number;
  readonly resourceClassSplits?: readonly {
    readonly resourceIdentity: string;
    readonly batchIds: readonly number[];
    readonly candidateCount: number;
  }[];
  readonly resourceClassSplitReasons?: readonly string[];
}
export type BloomGraphStatus = 'empty' | 'valid' | 'invalid';
export type BloomInspection = Readonly<
  Record<'levelCount' | 'horizontalPassCount' | 'verticalPassCount', number>
> &
  Readonly<Record<'targetCount' | 'targetBytes' | 'resourceCount' | 'passCount', number>> &
  Readonly<Record<'encodeCount' | 'bindGroupCount' | 'uploadCount', number>> &
  Readonly<Record<'residentChildBytes' | 'generation', number>> & {
    readonly graphStatus: BloomGraphStatus;
    readonly enabled: boolean;
    readonly levelDimensions: readonly Extent2D[];
    readonly state: 'off' | 'active' | 'retiring';
  };
export type GpuResourceAllocationInspection = Omit<
  RenderGraphResourceAllocationInspection,
  'unknownByteSizeCount' | 'importedResourceCount'
>;
export type SharedFeatureGraphInspection = Readonly<
  Record<'nativeFrames' | 'fallbackFrames' | 'emptyFrames', number>
> &
  Readonly<Record<'shellBuilds' | 'shellReuses' | 'encodeFailures', number>> & {
    readonly last: Readonly<Record<'frame' | 'generation', number>> & {
      readonly route: 'none' | 'empty' | 'native-commands' | 'compiled-graph' | 'failed';
      readonly receipt: 'empty' | 'commands' | 'compiled' | undefined;
      readonly encoded: boolean;
    };
  };
export type RenderFeatureGraphInspection = Readonly<
  Record<'planRevision' | 'signatureValidationCalls', number>
> &
  Readonly<Record<'signatureValidationBytes' | 'signatureValidationChars', number>> &
  Readonly<Record<'signatureValidationCpuMs' | 'signatureValidationCacheHits', number>> &
  Readonly<Record<'signatureValidationCacheMisses' | 'ensureCalls' | 'reuseHits', number>> &
  Readonly<Record<'rebuildAttempts' | 'compileAttempts' | 'compileSuccesses', number>> &
  Readonly<Record<'compileFailures' | 'validationFailures' | 'buildFailures', number>> &
  Readonly<Record<'compileCpuMs' | 'buildCpuMs', number>> &
  Readonly<Record<'candidatesWithPreparedBatches' | 'preparedKeyChanges', number>> &
  Readonly<Record<'accepted' | 'rejected' | 'abandoned', number>> & {
    readonly candidatePipelines?: Readonly<
      Record<'warmAttempts' | 'warmReady' | 'warmQueued', number>
    > &
      Readonly<Record<'unavailableDemand' | 'unsupportedGraph', number>>;
    readonly recentCompileChanges?: readonly {
      readonly frame: number;
      readonly changes: readonly Readonly<Record<'dependency' | 'before' | 'after', string>>[];
    }[];
    readonly transientViewGraphs?: Readonly<
      Record<'selectedPlans' | 'childBuilds' | 'childBuildCpuMs', number>
    > &
      Readonly<Record<'childCompiles' | 'childCompileCpuMs' | 'childFailures', number>> &
      Readonly<Record<'commandFrames' | 'commandPasses', number>>;
    readonly last: Readonly<Record<'topologyKey' | 'preparedResourceKey', string | undefined>> & {
      readonly planSignature: string;
    };
    readonly sharedFrame?: SharedFeatureGraphInspection;
    readonly compilePrimaryCauses: Readonly<Record<string, number>>;
    readonly compileChangedDependencies: Readonly<Record<string, number>>;
    readonly unsubmittedGraphReuses?: number;
  };
export const DYNAMIC_GI_FEATURE_IDENTITY = 'kernel.dynamic-gi' as const;
export type GiRequestedMode = 'off' | 'dynamic-gi';
export type GiEffectiveMode = 'off' | 'dynamic-gi';
type GiFallbackReasonU0 = 'disabled-by-config' | 'backend-has-no-ray-query';
type GiFallbackReasonU1 = 'adapter-lacks-feature' | 'native-tlas-unavailable';
export type GiFallbackReason =
  | GiFallbackReasonU0
  | GiFallbackReasonU1
  | 'feature-init-failed'
  | 'pipeline-missing-gbuffer';
export interface GiDiagnostics {
  readonly requestedMode: GiRequestedMode;
  readonly effectiveMode: GiEffectiveMode;
  readonly gather: import('./standard-profile.js').StandardDynamicGiMode | null;
  readonly fallbackReason: GiFallbackReason | null;
  readonly active: boolean;
  readonly activePasses: readonly string[];
  readonly error?: string | undefined;
}
export interface MaterialTextureSourceInspection {
  readonly sourceFieldsVisited: number;
  readonly producerRoutes: Readonly<Record<string, number>>;
}
export type GpuDrivenLane = 'gpu' | 'cpu-semantic' | 'cpu-deformation' | 'blocked';
type U0 = 'none' | 'reflection-fallback-mrt' | 'capability' | 'unsupported';
type U1 = 'resource-not-ready' | 'shadow-ownership' | 'capacity' | 'overflow';
type U2 = 'stale-generation' | 'device-recovery' | 'skin-bounds-missing';
export type GpuDrivenLaneReason = U0 | U1 | U2 | 'skin-address-missing';
export type GpuDrivenLaneSummary = Readonly<
  Record<'viewIndex' | 'drawCount' | 'totalDrawCount', number>
> &
  Readonly<Record<'claimedDrawCount' | 'residualDrawCount', number>> & {
    readonly viewPass: 'main' | 'directional-shadow' | 'point-shadow' | 'spot-shadow';
    readonly face?: number;
    readonly lane: GpuDrivenLane;
    readonly reason: GpuDrivenLaneReason;
  };
export type GpuDrivenStructureMetrics = Readonly<
  Record<'worldEntitiesScanned' | 'sceneTableUploadBytes', number>
>;
export type GpuDrivenProductionInspection = GpuDrivenStructureMetrics &
  ResourceClassSplitFields &
  Readonly<Record<'surfaceFrameRangeBuilds' | 'surfaceFrameMemberScans', number>> &
  Readonly<Record<'surfaceFrameRowAllocations' | 'surfaceFrameTimeWrites', number>> &
  Readonly<Record<'cpuValidationScans' | 'cpuValidationCacheHits', number>> &
  Readonly<Record<'paletteUploadBytes' | 'gpuOwnedSnapshotsMaterialized', number>> &
  Readonly<Record<'filteredPlanBuilds' | 'preparedBatchBuilds', number>> &
  Readonly<Record<'filteredBatchBuilds' | 'planRebuildBatches', number>> &
  Readonly<Record<'preparedAssemblyHits' | 'planRebuildCandidates', number>> &
  Readonly<Record<'shadowCasterFlips' | 'shadowCasterPendingPromotions', number>> &
  Readonly<Record<'gpuOwnedEntityCount' | 'sharedInputUploadBytes', number>> &
  Readonly<Record<'suppressionUploadBytes' | 'batchUploadBytes', number>> &
  Readonly<Record<'viewConstantsUploadBytes' | 'batchBindGroupCreates', number>> &
  Readonly<Record<'viewBindGroupCreates' | 'validatedGpuOwnedRows', number>> &
  Readonly<Record<'cpuFallbackDrawItems' | 'geometryWork' | 'rootGeometryWork', number>> &
  Readonly<Record<'geometryWorkReduction' | 'batchCount' | 'indirectDrawCount', number>> &
  Readonly<Record<'encodedIndirectDraws' | 'candidateCapacity' | 'batchCapacity', number>> &
  Readonly<Record<'indirectCapacity' | 'recoveryCount' | 'retryCount', number>> & {
    readonly [K in 'submissionWindowRelocations' | 'submissionVisibleCapacity']?: number;
  } & { readonly [K in 'submissionReservedVisibleEntries']?: number } & {
    readonly [K in 'visibleBufferCapacity' | 'submissionWindowCompactions']?: number;
  } & { readonly [K in 'filteredAssemblyPublicationHits' | 'filteredAssemblyHits']?: number } & {
    readonly [K in 'filteredAssemblyBuilds' | 'filteredAssemblyChurnFallbacks']?: number;
  } & { readonly [K in 'visibleWindowCreates' | 'visibleWindowHits']?: number } & {
    readonly [K in 'visibleWindowResets' | 'preparedBundleHits']?: number;
  } & { readonly [K in 'preparedBundleFixedHits' | 'preparedBundleBuilds']?: number } & {
    readonly [K in 'preparedBundleCommands' | 'preparedBundleEvictions']?: number;
  } & Readonly<Record<'topologyRevision' | 'resourceGeneration', number | undefined>> & {
    readonly surfaceArtifact?: Readonly<
      Record<'material' | 'layoutIdentity' | 'receiptIdentity', string>
    > &
      Readonly<Record<'directEntry' | 'sceneIndexEntry', string>> &
      Readonly<Record<'specializationKey' | 'variantSet', string | undefined>> & {
        readonly receiptGeneration: number;
      };
    readonly resourceAllocationOwners?: {
      readonly gpuDrivenView?: GpuResourceAllocationInspection;
      readonly materialRaster?: GpuResourceAllocationInspection;
      readonly skinRaster?: GpuResourceAllocationInspection;
    };
    readonly graphIdentityChanges?: Readonly<Record<string, number>>;
    readonly gbufferBatchOrderDiagnostic?: GBufferOrderDiagnosticInspection;
    readonly shadowViews: readonly ShadowViewInspection[];
    readonly lastKnownGoodGeneration: number | undefined;
    readonly channels: readonly GpuDrivenLaneSummary[];
    readonly overflow: boolean;
    readonly submitted: boolean;
    readonly resourceAllocation?: GpuResourceAllocationInspection;
  };
export type DirectionalShadowEffectiveProfile =
  | 'off'
  | DirectionalShadowFilterLabel
  | 'rhi-null-structural';
export type DirectionalShadowProfile = 'off' | DirectionalShadowFilterLabel;
export type DirectionalShadowInspectionError = Readonly<
  Record<'code' | 'expected' | 'hint', string>
> & { readonly detail?: unknown };
export type DirectionalShadowInspection = Readonly<
  Record<'cascadeCount' | 'mapSize' | 'shadowMapBytes' | 'writerPasses', number>
> &
  Readonly<Record<'blockerTaps' | 'filterTapUpperBound' | 'seamTapUpperBound', number>> &
  Readonly<Record<'deviceGeneration' | 'graphGeneration', number>> & {
    readonly settlement?: Readonly<Record<'submitted' | 'sceneSubmitted' | 'accepted', boolean>> & {
      readonly scope: 'settled-view-record-attempt';
      readonly renderAttempt: number;
      readonly observationFrameId: number | undefined;
    };
    readonly status: 'accepted' | 'fallback' | 'rejected';
    readonly fallbackReason?: 'webgl2-unsupported' | 'rhi-null-structural' | 'candidate-failed';
    readonly forwardReceiver?: Readonly<Record<string, unknown>>;
    readonly requested: DirectionalShadowProfile;
    readonly effective: DirectionalShadowEffectiveProfile;
    readonly lastKnownGood: boolean;
    readonly pixelEvidence: 'available' | 'not-available';
    readonly shadowAngularRadius: number | undefined;
    readonly maxPenumbraTexels: number | undefined;
    readonly error?: DirectionalShadowInspectionError;
  };
export type ShadowViewKind = 'directional' | 'point' | 'spot';
export interface ShadowViewIdentity {
  readonly kind: ShadowViewKind;
  readonly index: number;
  readonly face?: number;
  readonly terrainReceiver?: { readonly entityKey: number };
  readonly layer?: 'static';
}
type U3 = 'graph-compiled' | 'feature-draws' | 'uncached' | 'first-publication';
type U4 = 'submit-aborted' | 'artifact-changed' | 'skin-task-demand';
type U5 = 'view-clipping-changed' | 'static-layer-changed' | 'merged-static-layer';
type U6 = 'configuration-changed' | 'source-changed' | 'content-changed';
type U7 = 'membership-changed' | 'view-changed' | 'camera-culled';
export type RenderShadowViewInvalidationReason = U3 | U4 | U5 | U6 | U7;
export type ShadowCacheStatistics = Readonly<
  Record<'decisions' | 'hits' | 'rebuilds' | 'drawCount', number>
> & {
  readonly invalidations: Readonly<Partial<Record<RenderShadowViewInvalidationReason, number>>>;
};
export type ShadowWorkloadCommands = Readonly<
  Record<'directDraws' | 'directIndexedDraws' | 'indirectDraws', number>
> &
  Readonly<Record<'indexedIndirectDraws' | 'bundleCalls', number>> &
  Readonly<Record<'knownBundleIndirectDraws' | 'knownBundleIndexedIndirectDraws', number>> & {
    readonly directVertexInstances: number | null;
    readonly directIndexInstances: number | null;
  };
interface ShadowViewDecisionBase {
  readonly identity: ShadowViewIdentity;
  readonly cache: 'hit' | 'miss';
  readonly invalidationReason?: RenderShadowViewInvalidationReason;
}
export type ShadowWorkloadPass = ShadowViewDecisionBase &
  Readonly<Record<'indirectActual' | 'bundleContents', 'unobserved'>> & {
    readonly lastCullingObservation?: Readonly<
      Record<'resourceGeneration' | 'indirectBufferIdentity', number>
    > &
      Readonly<Record<'planRevision' | 'candidateCount' | 'batchCount', number>> &
      Readonly<Record<'visible' | 'texelCulled' | 'cameraCulled', number>> & {
        readonly producer: unknown;
        readonly overflow: boolean;
      };
    readonly passName: string | null;
    readonly commands: ShadowWorkloadCommands;
  };
export interface ShadowWorkloadObservation extends FrameGenerationStamp {
  readonly status: 'complete' | 'unavailable';
  readonly reason?: 'ui-only' | 'view-not-captured' | 'held-view' | 'observation-budget';
  readonly scope: 'display-views';
  readonly views: readonly (Readonly<Record<'viewKey' | 'attachmentId', string>> &
    Readonly<Record<'viewId' | 'viewGeneration' | 'graphGeneration', number>> & {
      readonly eye?: 'left' | 'right';
      readonly state: 'rendered' | 'held';
      readonly passes: readonly ShadowWorkloadPass[];
    })[];
}
export type ShadowRasterViewInspection = ShadowViewDecisionBase & {
  readonly [K in 'texelCulled' | 'cameraCulled' | 'dirtyRectCount']?: number;
} & { readonly statistics: ShadowCacheStatistics; readonly drawCount: number };
export type ShadowRasterInspection = Readonly<Record<'passCount' | 'drawCount', number>> & {
  readonly views: readonly ShadowRasterViewInspection[];
};
export type FrameCacheCounters = Readonly<Record<'hits' | 'misses', number>>;
export type MaterialUniformCacheInspection = Readonly<
  Record<'packHits' | 'packMisses' | 'uploadRanges', number>
> &
  Readonly<Record<'uploadedLogicalBytes' | 'skippedUploads', number>>;
export type RenderFrameCacheInspection = Readonly<
  Record<'visibilityProjection' | 'temporalSnapshots', FrameCacheCounters>
> & {
  readonly materialPipelineRequests?: FrameCacheCounters & { readonly keyCharacters: number };
  readonly renderBundles: FrameCacheCounters &
    ({ readonly [K in 'visitedDraws' | 'preparedHits']?: number } & {
      readonly geometry?: Record<
        string,
        Partial<Record<string, { ranges: number; draws: number }>>
      >;
    });
  readonly materialUniforms?: MaterialUniformCacheInspection;
  readonly transparentSort: FrameCacheCounters;
};
export type CameraViewInspection = Readonly<
  Record<'entityKey' | 'width' | 'height' | 'renderedFrames', number>
> & {
  readonly dynamicResolution:
    | import('./standard-profile.js').DynamicResolutionInspection
    | undefined;
  readonly eye?: 'left' | 'right';
  readonly viewport: readonly [number, number, number, number];
  readonly temporal: import('./scene-data-catalog.js').TemporalInspection;
  readonly frustum: { readonly total: number; readonly culled: number };
  readonly visibility: { readonly explicitlyHidden: number };
  readonly bloom: BloomInspection;
  readonly ssr: SsrSpatialInspection;
  readonly output: 'screen' | 'texture';
  readonly passes: readonly string[];
};
type DeformationRejectionU0 = 'binding-asset-unavailable' | 'display-mesh-unavailable';
type DeformationRejectionU1 = 'display-mesh-mismatch' | 'display-mesh-layout-unsupported';
type DeformationRejectionU2 = 'mesh-upload-failed' | 'cloth-and-flesh-on-one-entity';
export type DeformationRejection =
  | DeformationRejectionU0
  | DeformationRejectionU1
  | DeformationRejectionU2;
export interface SkinningInspection {
  readonly skinned: number;
  readonly palettes: number;
  readonly dualQuaternion: number;
  readonly linearFallback: readonly { readonly entity: number; readonly joint: number }[];
  readonly lastSync: {
    readonly jointReads: number;
    readonly paletteBuilds: number;
    readonly uploads: number;
  };
}
export type DeformationInspection = Readonly<Record<'posed' | 'uploads', number>> & {
  readonly rejected: readonly { readonly entity: number; readonly reason: DeformationRejection }[];
};
export type SsrAdmissionIdentity = Readonly<
  Readonly<Record<'sourceHead' | 'sourceTree' | 'lockSha256' | 'buildSha256', string>>
>;
export type SsrAdmissionWork = Readonly<
  Record<'attachmentCount' | 'passCount' | 'bindingCount', number>
> & { readonly resourceCount: number; readonly historyCount: 0; readonly temporalDemand: 0 };
export type SsrAdmissionBudget = Readonly<Record<'resetCount' | 'rebuildCount', 0>> & {
  readonly probeExecutions: 0 | 1;
};
export type SsrDependenciesInspection = {
  readonly [K in 'reflectionFallback' | 'format' | 'temporal' | 'admission']?: unknown;
} & {
  readonly failure: Readonly<Record<'code' | 'expected' | 'hint', string>> | undefined;
  readonly status: 'admitted' | 'fallback-only';
  readonly identity: SsrAdmissionIdentity | undefined;
  readonly requested: boolean;
  readonly work: SsrAdmissionWork;
  readonly budget: SsrAdmissionBudget;
};
export type SsrSpatialHistoryInspection = Readonly<Record<'bytes' | 'resetCount', number>> & {
  readonly state: 'not-owned' | 'valid' | 'reset';
};
export type SsrSpatialInspectionFailure = Error & { readonly code?: string };
export type SsrSpatialInspection = { readonly [K in 'lane' | 'fallbackSource']?: string } & {
  readonly status: 'not-requested' | 'requested' | 'admitted' | 'fallback-only' | 'structural-only';
  readonly coverage?: { readonly width: number; readonly height: number };
  readonly history?: SsrSpatialHistoryInspection;
  readonly passRoster?: readonly string[];
  readonly failure?: SsrSpatialInspectionFailure;
};
