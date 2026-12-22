import type {
  KernelLightShaftBloomInspection,
  KernelLightShaftOcclusionInspection,
} from '@forgeax/engine-shader/kernel-srp';
import type {
  AssetHandle,
  MaterialSurfacePassKind,
  MeshAsset,
  Result,
  TextureFormat,
} from '@forgeax/engine-types';
import type {
  RhiCanvasSurfacePresentationProof,
  RhiCaps,
} from '@forgeax/engine-types/internal/rhi';
import {
  type GpuPassTimingEntry,
  type GpuPassTimingFrame,
  type GpuPassTimingPassIdentity,
  summarizeGpuPassTimingIntervals,
} from '../../core-index.js';
import type * as C from './index.js';
import type {
  Antialias,
  CameraExposure,
  ColorValueDomain,
  FramebufferSnapshotTicket,
  GpuDrivenLaneReason,
  GpuDrivenProductionInspection,
  OutputColorSpace,
  OutputColorSpaceReport,
  RenderError,
  RenderFrameCacheInspection,
  RenderGraphResourceAllocationInspection,
  RenderResult,
  RenderTarget,
  RenderTargetDescriptor,
  RenderTargetReadbackTicket,
  RenderTargetTextureSource,
  RenderTargetTextureSourceOptions,
  ResolvedMeshMaterialBinding,
  SsrAdmissionIdentity,
} from './index.js';

export type MeshResidencyPhaseObserver = (event: {
  readonly phase: string;
  readonly count?: number;
  readonly finish?: () => void;
}) => void;

export type RenderGraphGenerationAllocationInspection = Readonly<Record<'generation', number>> &
  RenderGraphResourceAllocationInspection;

export type DepthOfFieldQuality = 'low' | 'medium' | 'high';
export type DepthOfFieldSide = 'both' | 'near' | 'far';
export interface DepthOfFieldParams {
  readonly focusDistance: number;
  readonly fStop: number;
  readonly sensorHeight: number;
  readonly maxRadiusPixels: number;
  readonly quality: DepthOfFieldQuality;
  readonly blurSide: DepthOfFieldSide;
  readonly focalLength: number;
}
export type DepthOfFieldErrorCode =
  | 'depth-of-field-invalid-params'
  | 'depth-of-field-orthographic-unsupported';
export interface DepthOfFieldInvalidParamsDetail {
  readonly field: string;
  readonly value: unknown;
  readonly expected: string;
  readonly bound?: readonly [number, number] | undefined;
}
export interface DepthOfFieldOrthographicDetail {
  readonly projection: 'orthographic';
}
export type DepthOfFieldErrorDetail =
  | DepthOfFieldInvalidParamsDetail
  | DepthOfFieldOrthographicDetail;
export interface DepthOfFieldRequestFailure {
  readonly code: DepthOfFieldErrorCode;
  readonly detail: DepthOfFieldErrorDetail;
  readonly expected: string;
  readonly hint: string;
}

export interface SurfaceGpuIndirectParameters {
  readonly sequence: number;
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly resourceGeneration: number | undefined;
  readonly viewIdentity: 'main:0';
  readonly pass: MaterialSurfacePassKind;
  readonly kind: 'draw-indirect' | 'draw-indexed-indirect';
  readonly indirectBufferIdentity: number;
  readonly indirectOffset: number;
  readonly count: number;
  readonly first: number;
  readonly instanceCount: number;
  readonly baseVertex: number;
  readonly firstInstance: number;
}

export type TransparencyMode = 'sorted' | 'weighted-blended';
export type TransparencyViewReason = 'capability-absent' | 'forward-direct-output';
export interface TransparencyInspection {
  readonly requested: TransparencyMode;
  readonly resolved: TransparencyMode;
  readonly reason?: TransparencyViewReason;
  readonly capability?: 'rgba16floatRenderable';
  readonly accumulatedDrawCount: number;
  readonly sortedDrawCount: number;
  readonly ineligible: Readonly<Record<string, number>>;
}

export interface RenderAutoExposureInspection {
  readonly requested: CameraExposure;
  readonly actual: number | null;
  readonly actualState: 'accepted' | 'fallback' | 'gpu-resident';
  readonly fallback: number;
  readonly lastKnownGood: number;
  readonly targetGeneration: number;
  readonly recentFailure?: unknown;
  readonly reset: readonly ('camera-change' | 'manual-mode' | 'device-lost' | 'stale-generation')[];
  readonly cost: {
    readonly histogramBytes: number;
    readonly passCount: number;
    readonly physicalPassCount: number;
  };
  readonly receipt: { readonly frameId: number; readonly committed: boolean };
}

interface Extent2D {
  readonly width: number;
  readonly height: number;
}
interface FrameGenerationStamp {
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
}
interface ResourceClassSplitFields {
  readonly resourceClassCount?: number;
  readonly resourceClassSplits?: readonly {
    readonly resourceIdentity: string;
    readonly batchIds: readonly number[];
    readonly candidateCount: number;
  }[];
  readonly resourceClassSplitReasons?: readonly string[];
}

export type EnvironmentInspectionStatus = 'empty' | 'active' | 'candidate' | 'failed';

export interface EnvironmentInspectionFailure {
  readonly stage: 'prepare' | 'build' | 'execute' | 'finish' | 'submit';
  readonly code: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface EnvironmentInspectionGeneration {
  readonly signature: string;
  readonly generation: number;
  readonly source: 'none' | 'image' | 'atmosphere';
  readonly resourceCount: number;
  readonly bytes: number;
  readonly residentBytes: number;
  readonly retiringBytes: number;
}

export interface AtmosphereTransportInspection {
  readonly solar: 'none' | 'ground' | 'per-pixel';
  readonly aerial: 'none' | 'rgb' | 'fast';
  readonly carrier: 'none' | 'volume' | 'cluster-texture';
  readonly opaqueApplication: 'none' | 'screen';
}

export interface EnvironmentInspection {
  readonly transport?: AtmosphereTransportInspection | undefined;
  readonly signature: string | undefined;
  readonly generation: number | undefined;
  readonly retired: boolean | undefined;
  readonly source: 'none' | 'image' | 'atmosphere' | undefined;
  readonly status: EnvironmentInspectionStatus;
  readonly environmentSignature: string | undefined;
  readonly fogSignature: string | undefined;
  readonly activeSignature: string | undefined;
  readonly lkgSignature: string | undefined;
  readonly candidate: EnvironmentInspectionGeneration | undefined;
  readonly active: EnvironmentInspectionGeneration | undefined;
  readonly lkg: EnvironmentInspectionGeneration | undefined;
  readonly bytes: number;
  readonly resourceCount: number;
  readonly residentBytes: number;
  readonly retiringBytes: number;
  readonly lastCandidateFailure: EnvironmentInspectionFailure | undefined;
  readonly recovery:
    | {
        readonly token: number;
        readonly deviceGeneration: number;
        readonly status: 'uninitialized';
        readonly fallback: 'skylight';
      }
    | undefined;
}

type CloudShadowFormat = 'rg11b10ufloat' | 'rgba16float' | 'rgba32float';
/** Evidence level for bytes owned by the prepared GPU path. */
export type CloudGpuResourceEvidence = 'unavailable' | 'declared' | 'measured';

export interface CloudLayerResourceFacts {
  readonly generation: number;
  /** CPU-side packed formation payload; this is not GPU residency. */
  readonly cacheBytes: number;
  /** Measured GPU bytes, or zero when no prepared-owner receipt was supplied. */
  readonly shadowBytes: number;
  readonly historyBytes: number;
  readonly inFlightBytes: number;
  readonly residentBytes: number;
  readonly resourceCount: number;
  /** Whether the GPU byte fields are measured, only graph-declared, or unknown. */
  readonly gpuEvidence: CloudGpuResourceEvidence;
  /** Descriptor-derived allocation sizes, independent from physical residency. */
  readonly declaredShadowBytes: number;
  readonly declaredHistoryBytes: number;
  readonly declaredResidentBytes: number;
  readonly declaredResourceCount: number;
  /** Measured GPU resource count, kept separate from logical declarations. */
  readonly measuredGpuResourceCount: number;
  readonly cacheResolution: number;
  readonly shadowResolution: number;
}

export type CloudTemporalResetReason =
  | 'authoring-generation'
  | 'camera-cut'
  | 'resize'
  | 'recovery'
  | 'time-discontinuity'
  | 'cloud-shadow-revision'
  | 'device-generation'
  | 'history-missing'
  | 'reprojection-outside'
  | 'scene-depth-disocclusion';

export type CloudLayerInspectionStatus = 'off' | 'available' | 'unavailable' | 'degraded';
export type CloudLayerResourceStage = 'none' | 'candidate' | 'accepted' | 'lkg' | 'recovering';
/** Physical-adapter evidence is explicit; RHI backend labels cannot prove it. */
export type CloudPhysicalGpuEvidence = 'unknown' | 'available' | 'unavailable';

export interface CloudLayerBudgetObservation {
  readonly measured: boolean;
  readonly physicalGpu: CloudPhysicalGpuEvidence;
  readonly gpuTimestamp: boolean;
  readonly quality: 'low' | 'medium' | 'high' | undefined;
  readonly warmupFrames: number;
  readonly sampleFrames: number;
  readonly p50GpuMs: number | undefined;
  readonly p95GpuMs: number | undefined;
  readonly coldGenerationMs: number | undefined;
  readonly frameBudgetMs: number | undefined;
  readonly reason?: string;
}

/**
 * Detached effective inputs of cloud work recorded for this view and confirmed
 * by the exact ready Renderer receipt. Missing keys carry no claim.
 */
export interface CloudCompletedAdoption {
  readonly requestRevision: number;
  readonly worldIdentity: string;
  readonly entity: number;
  readonly frameId: number;
  readonly deviceGeneration: number;
  /** Submitted FrameReceipt graph identity; the compositor for camera-view output. */
  readonly graphGeneration: number;
  readonly path: 'analytic' | 'sampled' | 'program';
  readonly materialGuid?: string;
  readonly instanceGuid?: string;
  readonly cookIdentity: string;
  readonly programIdentity?: string;
  readonly values: Readonly<Record<string, unknown>>;
  /** Custom material uniforms and static switches, separate from engine layer fields. */
  readonly materialValues?: Readonly<Record<string, unknown>>;
  readonly unavailableFields: Readonly<Record<string, 'inactive' | 'unsupported'>>;
}

export interface CloudLayerInspection {
  readonly completedAdoption?: CloudCompletedAdoption;
  readonly mode0?: {
    readonly viewId: string;
    readonly deviceGeneration: number;
    readonly materialIdentity: string;
    readonly historyValid: boolean;
    readonly preparedPhase: number;
    readonly acceptedFrame: number | undefined;
    readonly acceptedPhase: number | undefined;
    readonly resetReasons: readonly string[];
    /** Shadow attachments and midpoint budget declared for this view. */
    readonly shadowMap?: {
      readonly format: CloudShadowFormat;
      readonly rawResolution: number;
      readonly filteredResolution: number;
      readonly spatialPasses: number;
      readonly traceSamples: number;
      readonly originMeters: readonly [number, number, number];
      readonly fullWidthMeters: number;
    };
    readonly diagnostic?: {
      readonly mode: number;
      readonly status: 'inactive' | 'display' | 'probe' | 'unsupported';
      readonly reason?: string;
    };
  };
  readonly status: CloudLayerInspectionStatus;
  /** Renderer requirement that the selected view or device cannot satisfy. */
  readonly unavailableReason?: string;
  readonly resourceStage: CloudLayerResourceStage;
  readonly sourceKey: string | undefined;
  readonly generation: number | undefined;
  readonly candidateGeneration: number | undefined;
  readonly lkgGeneration: number | undefined;
  readonly shadowRevision: number | undefined;
  readonly temporalResets: number;
  readonly lastTemporalReset: CloudTemporalResetReason | undefined;
  readonly resourceFacts: CloudLayerResourceFacts | undefined;
  readonly capability: {
    readonly compute: boolean;
    readonly storageBuffer: boolean;
    readonly rgba16floatRenderable: boolean;
    readonly physicalGpu: CloudPhysicalGpuEvidence;
    readonly timestampQuery: boolean;
  };
  readonly budget: CloudLayerBudgetObservation;
}

export interface TransmissionBackdropExtent {
  readonly width: number;
  readonly height: number;
}

export type TransmissionLifecycleState = 'inactive' | 'preparing' | 'active' | 'fallback';

export type TransmissionRecoveryState = 'steady' | 'rebuilding' | 'fallback' | 'device-lost';

export type TransmissionCapabilityFact =
  | 'format'
  | 'renderAttachment'
  | 'copySrc'
  | 'textureBinding'
  | 'mipView'
  | 'filteringSampler'
  | 'bindGroupLayout'
  | 'msaaResolve'
  | 'resourceCreation';

export type TransmissionCapabilityVerdict =
  | { readonly ok: true; readonly missing: readonly [] }
  | { readonly ok: false; readonly missing: readonly TransmissionCapabilityFact[] };

export interface TransmissionInspection {
  readonly activeCount: number;
  readonly needsRoughMips: boolean;
  readonly extent: TransmissionBackdropExtent;
  readonly format: string;
  /** Total resident mip levels, including level zero. */
  readonly mipCount: number;
  readonly bytes: number;
  readonly copyCount: number;
  readonly transmissionDrawCount: number;
  readonly fallbackCount: number;
  readonly generation: number;
  readonly singleLayer: true;
  readonly lifecycle: TransmissionLifecycleState;
  readonly lastKnownGood: boolean;
  readonly recovery: TransmissionRecoveryState;
  readonly capability: TransmissionCapabilityVerdict;
}

export type StandardLutResetReason = 'device-recovered' | 'resource-removed' | 'validation-failed';

/** Bounded preparation failure retained for recovery and detached inspection. */
export interface StandardLutFailure {
  readonly code: string;
  readonly expected: string;
  readonly hint: string;
  readonly detail: Readonly<Record<string, number | string | boolean>>;
}

export interface StandardLutState {
  readonly resident: string | null;
  readonly lastKnownGood: string | null;
  readonly sourceKey: string | null;
  readonly targetGeneration: number;
  readonly deviceEpoch: number;
  readonly recentFailure?: StandardLutFailure;
  readonly reset: readonly StandardLutResetReason[];
  readonly receipt: Readonly<{ frameId: number; committed: boolean }>;
}

export type VolumeTimingObservation =
  | {
      readonly status: 'ready';
      readonly unit: 'ms';
      /** Envelope of authored volumetric pass boundaries, including gaps and overlap. */
      readonly totalMs: number;
      /** Derived envelope of all graph pass boundaries, not a native outer query or FPS. */
      readonly frameMs: number;
      readonly passes: readonly { readonly name: string; readonly milliseconds: number }[];
      /** Cloud producer timings captured by the same physical timestamp lane. */
      readonly cloud?: {
        readonly totalMs: number;
        readonly passes: readonly { readonly name: string; readonly milliseconds: number }[];
      };
    }
  | {
      readonly status: 'unavailable';
      readonly reason: string;
    };

export interface ClusterOccupancyReport {
  readonly conservative: { readonly max: number; readonly mean: number };
  readonly exact: { readonly max: number; readonly mean: number };
}

export interface StandardAmbientOcclusionInspection {
  readonly requested: boolean;
  readonly status: 'off' | 'active' | 'requested-unavailable';
  readonly algorithm: 'ssao' | 'gtao';
  readonly requestedMethod: StandardAmbientOcclusionInspection['algorithm'];
  readonly effectiveMethod: StandardAmbientOcclusionInspection['algorithm'];
  readonly methodFallback?: 'forward-only-ssao';
  readonly levels: number;
  readonly historyFrames?: number | undefined;
  readonly execution: 'none' | 'fragment' | 'compute';
  readonly reason?:
    | 'disabled'
    | 'requested-passes-not-in-active-graph'
    | 'forward-direct-output'
    | 'forward-prepass-disabled';
  readonly producerId: 'forgeax::standard::surface-data';
  readonly input: {
    readonly normalSchema:
      | 'forgeax::scene-data::standard-gbuffer-normal-v2'
      | 'forgeax::scene-data::standard-surface-normal-v1'
      | 'standard-gbuffer/4'
      | 'depth-reconstruction';
    readonly normalSpace: 'world' | 'view';
    readonly normalEncoding:
      | 'xyz10-valid30-dfg31-roughness8-occlusion8'
      | 'octahedral-normal-x12-y12-roughness-u8'
      | 'xyz10'
      | 'depth-reconstructed';
    readonly normalFormat: 'rg32uint' | 'r32uint' | 'none';
    readonly depthSchema: 'forgeax::scene-data::standard-surface-depth-v1';
    readonly depthSpace: 'camera-device-depth';
    readonly depthEncoding: 'rhi-zero-to-one';
    readonly depthFormat: 'depth32float-stencil8';
    readonly coverage: 'opaque-alpha-mask';
    readonly extent?: { readonly width: number; readonly height: number };
    readonly bytes?: number;
    readonly additionalBytes?: number;
  };
  readonly numerical: {
    readonly radius: number;
    readonly bias: number;
    readonly intensity: number;
    readonly thickness: number;
    readonly distanceExponent: number;
    readonly distanceFallOff: number;
    readonly resolutionScale: number;
    readonly quality: number | 'low' | 'medium' | 'high';
    readonly sampleBudget: number;
    readonly rawIntensityApplication: 'ssao-output' | 'gtao-spatial' | 'none';
    readonly filter: 'quad-normal' | 'gtao-depth-plane' | 'none';
  };
  readonly output: {
    readonly rawFormat: 'rgba8unorm' | 'r8unorm';
    readonly filteredFormat: 'r8unorm' | 'rgba8unorm';
    readonly channel?: 'a';
    readonly extent?: { readonly width: number; readonly height: number };
    readonly rawBytes?: number;
    readonly filteredBytes?: number;
    readonly horizontalBytes?: number;
    readonly clusterRegionBytes: number;
  };
  readonly work: {
    readonly rawPixels: number;
    readonly filterTapBudget: number;
    readonly depthCandidateBudget: number;
  };
  readonly passes: readonly string[];
  readonly graphGeneration?: number;
  readonly deviceGeneration: number;
  readonly failure?: {
    readonly stage: 'active-graph';
    readonly code: 'requested-passes-not-in-active-graph';
    readonly recovery: 'retry-or-rebuild-standard-pipeline';
  };
}

export interface StandardClusterGridShape {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface StandardClusterTransportInspection {
  readonly renderPath: 'forward' | 'deferred';
  readonly transport: 'compute-storage' | 'cpu-storage' | 'cpu-texture';
  readonly producer: 'gpu' | 'gpu-compute' | 'cpu';
  readonly requested: number;
  readonly admitted: number;
  readonly droppedLocalLights: number;
  readonly clusterEntryCapK: number | null;
  readonly droppedClusterEntries: number;
  readonly shadowed: number;
  readonly maxLights: number;
  readonly indexCount: number;
  readonly occupied: number;
  readonly clusterGridBytes: number;
  readonly lightIndexListBytes: number;
  readonly lightDataBytes: number;
  readonly lightBoundsBytes: number;
  readonly grid: StandardClusterGridShape;
  readonly lightsPerCluster?: ClusterOccupancyReport;
  readonly ambientOcclusion: StandardAmbientOcclusionInspection;
}

export interface StandardNoLocalLightingInspection {
  readonly renderPath: 'forward' | 'deferred';
  readonly transport: 'not-required';
  readonly producer: 'none';
  readonly requested: 0;
  readonly admitted: 0;
  readonly droppedLocalLights: 0;
  readonly clusterEntryCapK: null;
  readonly droppedClusterEntries: 0;
  readonly shadowed: 0;
  readonly maxLights: number;
  readonly indexCount: 0;
  readonly occupied: 0;
  readonly clusterGridBytes: 0;
  readonly lightIndexListBytes: 0;
  readonly lightDataBytes: 0;
  readonly lightBoundsBytes: 0;
  readonly grid: StandardClusterGridShape;
  readonly ambientOcclusion: StandardAmbientOcclusionInspection;
}

export type StandardLightingInspection =
  | StandardClusterTransportInspection
  | StandardNoLocalLightingInspection;

export const LOD_OCCLUSION_INSPECTION_SCHEMA = 'forgeax::lod-occlusion-inspection::v4' as const;
export const LOD_OCCLUSION_INSPECTION_MAX_BYTES = 16 * 1024;

export interface LodOcclusionInspectionSample {
  readonly primitiveSlot: number;
  readonly level: number;
  readonly visible: boolean;
}

export interface LodOcclusionInspectionRow {
  readonly root: { readonly guid: string; readonly sourceKey: string };
  readonly view: {
    readonly attachmentId: string;
    readonly cameraEntity: number;
    readonly viewRole: 'main' | 'shadow' | 'reflection' | 'probe';
    readonly viewGeneration: number;
  };
  readonly slot: { readonly primitiveSlot: number; readonly slotGeneration: number };
  readonly generation: number;
  readonly count: {
    readonly candidates: number;
    readonly visible: number;
    readonly occluded: number;
  };
  readonly lodHistogram: readonly { readonly level: number; readonly count: number }[];
  readonly samples: readonly LodOcclusionInspectionSample[];
}

export interface LodOcclusionInspectionSubmit {
  readonly frameId: number;
  readonly build: string;
  readonly deviceGeneration: number;
}

/** GPU counters are authoritative only for the same submit as this inspection. */
export type LodOcclusionAttribution =
  | { readonly status: 'unavailable'; readonly reason: 'projection-only' }
  | { readonly status: 'same-submit'; readonly submit: LodOcclusionInspectionSubmit };

/** Whole GPU selector, independent of the inspection's optional LOD subset. */
export interface LodOcclusionGpuSelection {
  readonly candidateCount: number;
  /** Submitted instances; a LOD crossfade may submit a candidate twice. */
  readonly visible: number;
  readonly frustumCulled: number;
  readonly texelCulled: number;
  readonly cameraCulled: number;
  readonly overflow: boolean;
  readonly geometryWork: number;
  readonly rootGeometryWork: number;
  /** Late pyramid tests, including early draws; not an exclusive partition. */
  readonly occlusion?: { readonly culled: number; readonly late: number };
}

export interface LodOcclusionInspection extends LodOcclusionInspectionRow {
  readonly schema: typeof LOD_OCCLUSION_INSPECTION_SCHEMA;
  /** Atomic identity for the submit that produced every row below. */
  readonly submit: LodOcclusionInspectionSubmit;
  readonly attribution: LodOcclusionAttribution;
  /** Absent for CPU projections and producers without same-submit GPU facts. */
  readonly gpu?: LodOcclusionGpuSelection;
}

export type LodOcclusionReceiptViewState = 'rendered' | 'held';

/** One display Camera's identity and existing selector facts for a FrameReceipt. */
export interface LodOcclusionReceiptViewObservation {
  readonly viewKey: string;
  readonly entityKey: number;
  readonly attachmentId: string;
  /** The Camera.historyVersion captured for this submitted view. */
  readonly viewGeneration: number;
  /** This view's graph generation; it is not the composite graph generation. */
  readonly graphGeneration: number;
  readonly state: LodOcclusionReceiptViewState;
  /** Present only when this view produced LOD facts for this receipt. */
  readonly lodOcclusion?: LodOcclusionInspection;
}

export type LodOcclusionReceiptUnavailableReason =
  | 'not-captured'
  | 'superseded'
  | 'empty-display-roster'
  | 'held-view'
  | 'attachment-unavailable'
  | 'lease-detached'
  | 'view-retired'
  | 'camera-generation-mismatch'
  | 'graph-generation-mismatch'
  | 'lod-readback-unavailable'
  | 'source-attribution-unavailable'
  | 'unsupported-lod-lane'
  | 'snapshot-too-large';

export type LodOcclusionReceiptCompleteViewObservation = Omit<
  LodOcclusionReceiptViewObservation,
  'state' | 'lodOcclusion'
> & {
  readonly state: 'rendered';
  readonly lodOcclusion: LodOcclusionInspection;
};

/** Detached, bounded LOD facts for every display view in one completed receipt. */
export type LodOcclusionReceiptObservation =
  | {
      readonly status: 'complete';
      readonly views: readonly LodOcclusionReceiptCompleteViewObservation[];
    }
  | {
      readonly status: 'unavailable';
      readonly reason: LodOcclusionReceiptUnavailableReason;
      readonly views: readonly LodOcclusionReceiptViewObservation[];
    };

/**
 * SSR M0 inspection is a detached projection of the consumer admission
 * result. The admission owner remains in `ssr/admission`; this re-export
 * keeps inspection callers on the same typed identity and status vocabulary.
 */

export interface LightInspectionInput {
  readonly generation: number;
  readonly candidate: string | undefined;
  readonly accepted: string | undefined;
  readonly lastKnownGood: string | undefined;
  readonly failure: string | undefined;
  readonly failureKeys: readonly string[];
  readonly resourceCount: number;
  readonly uploadBytes: number;
}

export type LightInspection = Readonly<LightInspectionInput>;

export interface PointsLinesInspectionCache {
  readonly hit: boolean;
  readonly rebuilds: number;
  readonly evictions: number;
}

export type PointsLinesInspectionRefusal = Pick<
  {
    readonly code: string;
    readonly expected: string;
    readonly hint: string;
    readonly detail: unknown;
  },
  'code' | 'expected' | 'hint' | 'detail'
> & {
  readonly generation: number;
  readonly lastKnownGood: boolean;
};

export interface PointsLinesInspection {
  readonly entityKey: number;
  readonly component: 'Points' | 'Lines';
  readonly meshHandle: number;
  readonly meshGeneration: number;
  readonly materialHandle: number;
  readonly materialGeneration: number;
  readonly style: unknown;
  readonly topology: 'point-list' | 'line-list' | 'line-strip';
  readonly lane: string;
  readonly pointCount: number;
  readonly segmentCount: number;
  readonly sourceBytes: number;
  readonly derivedBytes: number;
  readonly cache: PointsLinesInspectionCache;
  readonly drawCount: number;
  readonly uploadBytes: number;
  readonly lastKnownGood: boolean;
  readonly refusal?: PointsLinesInspectionRefusal;
}

export interface BatchTopologyInspection extends ResourceClassSplitFields {
  readonly windowCompactions?: number;
  readonly windowRelocations?: number;
  readonly revision: number;
  readonly batchCount: number;
  readonly candidateCount: number;
  readonly rebuilds: number;
  readonly patches: number;
  readonly ineligible: number;
  /** Content-only updates that advanced a batch contentEpoch in place. */
  readonly contentPatches?: number;
  /** Submission plan publications (cumulative). */
  readonly planBuilds?: number;
  /** Frozen batches re-published by those plan builds (cumulative). */
  readonly batchesRebuilt?: number;
  /** Number of retained-slot descriptor comparisons. */
  readonly membershipChecks?: number;
  /** Candidate membership records materialized by the owner. */
  readonly membershipAllocations?: number;
  readonly candidateAdds?: number;
  readonly candidateRemoves?: number;
}

/**
 * Logical Engine allocation facts in the RenderGraph vocabulary; physical VRAM
 * residency is intentionally unknown. Token ledgers own no imported or
 * byte-unknown handles, so those graph-only counters are absent.
 */

export interface RenderFeatureHostInspection {
  /** Explicit experiment only: current preparation, not a GPU completion receipt. */
  readonly featureReadOnlyDepthBatchDiagnostic?: {
    readonly frameNumber: number;
    readonly generation: number;
    readonly stage: 'prepared';
    readonly scopes: number;
    readonly beforePasses: number;
    readonly afterPasses: number;
    readonly removedRasterPasses: number;
    readonly admittedPasses: number;
  };
  readonly signatures: readonly {
    readonly featureIdentity: string;
    readonly calls: number;
    readonly typedArrayBytes: number;
    readonly outputChars: number;
    /** Scoped private execution publications; zero/absent means the raw path. */
    readonly nativeCalls?: number;
    readonly cpuMs: number;
    /** Number of exact structural comparisons that reused a detached snapshot. */
    readonly cacheHits: number;
    /** Number of structural changes that allocated a new signature revision. */
    readonly cacheMisses: number;
  }[];
  readonly prepared: {
    readonly retained: number;
    readonly submitted: number;
    readonly released: number;
    readonly releaseFailures: number;
  };
}

/** Renderer-frame shared work; counters are separate from per-view Standard graph compiles. */

export interface GpuSceneTableInspection {
  readonly capacity: number;
  readonly bytes: number;
}

type GpuSceneTableName = 'primitive' | 'instance' | 'transform' | 'material';

export interface GpuScenePinWorkspaceInspection {
  /** Roster objects acquired when no retired workspace was available. */
  readonly created: number;
  /** New typed index backing allocations, including the first reservation. */
  readonly growths: number;
  /** Empty slots the Scene can reuse without creating a new backing. */
  readonly idleCapacity: number;
}

export interface GpuSceneInspection {
  readonly capacity: number;
  readonly tables: Readonly<Record<GpuSceneTableName, GpuSceneTableInspection>>;
  readonly uploadRanges: number;
  readonly uploadBytes: number;
  readonly capacityGrows: number;
  readonly pinWorkspaces?: {
    readonly materials: GpuScenePinWorkspaceInspection;
    readonly meshes: GpuScenePinWorkspaceInspection;
  };
  /** Successful reductions, failed private copies and bytes in the current staging copy. */
  readonly tableReclamation?: {
    readonly reductions: number;
    readonly failures: number;
    readonly privateBytes: number;
  };
  readonly fullRebuilds: number;
  readonly clearedSlots: number;
  readonly noChangeFrames: number;
  /** Instance transform rows visited by instance-only updates; O(dirty rows) on the range path. */
  readonly instanceRowsVisited: number;
  /** Reusable physical address journal for the latest instance upload. */
  readonly instanceUploadBackingBytes?: number;
}

/**
 * Closed GPU-driven execution lanes exposed by the detached inspection
 * surface.  `cpu-semantic` keeps the existing material/authoring semantics,
 * while `cpu-deformation` is reserved for skin data that cannot be safely
 * represented by the GPU palette contract.  `blocked` means the renderer
 * refused to promote an incomplete candidate instead of silently changing
 * its meaning.
 */

export type ReflectionProbeSelectionInspection =
  | { readonly kind: 'probe'; readonly entityKey: number }
  | { readonly kind: 'skylight' };

export type ReflectionFallbackSource = 'probe' | 'skylight' | 'neutral';

export type ReflectionFallbackState = 'candidate' | 'active' | 'lkg' | 'neutral' | 'unavailable';

/** Detached committed fallback facts; never exposes a live GPU handle. */
export interface ReflectionFallbackReceipt {
  /** Device-scope owner that identifies the renderer transaction. */
  readonly rendererId?: string;
  /** Stable producer identity for this detached projection. */
  readonly producerId?: string;
  /** Stable main-pass renderable identity, when this is a per-renderable row. */
  readonly renderableKey?: string;
  /** Stable producer source identity, never a physical resource handle. */
  readonly sourceKey?: string;
  /** Frame number that produced this detached receipt. */
  readonly frameId?: number;
  readonly source: ReflectionFallbackSource;
  readonly sourceGeneration: number;
  readonly projectionGeneration: number;
  readonly deviceGeneration: number;
  readonly state: ReflectionFallbackState;
  readonly candidateVisible: false;
  readonly coverage: number;
  readonly extent?: readonly [number, number, number];
  readonly brdfSignature: string;
  /** Exact host identity of the detached producer transaction, when bound. */
  readonly identity?: SsrAdmissionIdentity;
}

/**
 * Completed fallback attachment proof, available only when the renderer opts
 * into captureReflectionFallbackReadback. Normal rendering publishes source
 * receipts after GPU completion without copying, mapping, or hashing pixels.
 *
 * This is an aggregate attachment fact, not a per-renderable row.  Row
 * receipts deliberately carry source/coverage identity only, so one pixel
 * cannot be mistaken for every renderable's BRDF result.
 */
export interface ReflectionFallbackReadbackReceipt extends FrameGenerationStamp {
  readonly rendererId: string;
  readonly producerId: string;
  readonly textureIdentity: number;
  readonly format: string;
  readonly size: Extent2D;
  readonly linearHdr: readonly [number, number, number, number];
  readonly readbackHash: string;
  readonly readbackStatus: 'complete';
}

export type ReflectionFallbackFailureStage =
  | 'prepare'
  | 'filter'
  | 'build'
  | 'encode'
  | 'finish'
  | 'submit'
  | 'completion';

export type ReflectionFallbackRecoveryAction =
  | 'use-LKG'
  | 'use-Skylight'
  | 'use-neutral'
  | 'recapture'
  | 'rebuild'
  | 'retry';

export interface ReflectionFallbackInspection {
  readonly receipt: ReflectionFallbackReceipt;
  readonly failureStage?: ReflectionFallbackFailureStage;
  readonly failureCode?: string;
  readonly expected?: string;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly recoveryAction: ReflectionFallbackRecoveryAction;
}

export interface ReflectionProbeInspection {
  readonly pmremArrays?: {
    readonly activeBytes: number;
    readonly migrationBytes: number;
    readonly retiringBytes: number;
    readonly scratchBytes: number;
    readonly totalBytes: number;
    readonly classes: readonly {
      readonly key: string;
      readonly size: number;
      readonly capacity: number;
      readonly leasedLayers: number;
      readonly generation: number;
      readonly pendingGrowth: boolean;
    }[];
    readonly admissionFailure?: 'byte-budget' | 'layer-limit' | 'native-resource-failed';
  };
  readonly rawCaptureBytes?: number;
  readonly lastResourceAdmission?: 'ready' | 'waiting-for-retirement';
  readonly workBudgetPerFrame?: number;
  readonly updates?: readonly {
    readonly entityKey: number;
    readonly intent: 'once' | 'on-change' | 'continuous';
    readonly activeGeneration: number;
    readonly requestedRevision: number;
    readonly capturedRevision: number;
    readonly pending: boolean;
    readonly captureStartedFrame: number;
    readonly lastCompletedFrame: number;
    readonly latencyFrames: number | undefined;
  }[];
  readonly selection: ReflectionProbeSelectionInspection;
  readonly factCount: number;
  readonly acceptedCount: number;
  readonly activeCount: number;
  readonly rawFacesCaptured: number;
  readonly filteredStepsCompleted: number;
  readonly filteredMipLevels: readonly number[];
  readonly scheduledRawFaces: number;
  readonly scheduledFilteredSteps: number;
  readonly pipelineReady: boolean;
  readonly pipelineWarmupAttempts: number;
  readonly pipelineWarmupFailure?: string;
  readonly reflectionFallback: ReflectionFallbackReceipt;
  /** Latest bounded fallback failure and owner-directed recovery action. */
  readonly reflectionFallbackInspection: ReflectionFallbackInspection;
  /** Bounded per-renderable projections; no live graph resources are included. */
  readonly reflectionFallbacks?: readonly ReflectionFallbackReceipt[];
  /** Completed frame attachment readback; separate from per-renderable rows. */
  readonly reflectionFallbackReadback?: ReflectionFallbackReadbackReceipt;
}

/** Detached semantic descriptor for the Standard scene-temporal producer. */
export interface TemporalTargetInspection {
  readonly identity: 'standard-scene-temporal';
  readonly producerId: 'forgeax::standard::scene-data';
  readonly schema: 'forgeax::scene-data::temporal-v1';
  readonly targetCount: 1;
  readonly descriptor: {
    readonly format: 'rgba16float';
    readonly width: number;
    readonly height: number;
    readonly sampleCount: 1;
    readonly bytes: number;
  };
}

/** Detached, bounded Motion Blur facts; no graph, device, target, or history handle. */
export type MotionBlurInspectionStatus = 'off' | 'active' | 'reset' | 'limited' | 'invalid';
export type MotionBlurInspectionLane = 'compute' | 'raster-limited';

/**
 * Submission receipt for the admitted compute lane. This is derived from the
 * compiled graph and the resolved feature dispatches after a successful
 * queue submit; capability intent alone never produces this receipt.
 */
export interface MotionBlurExecutionPass {
  readonly name: 'motion-blur-tile-summary' | 'motion-blur';
  readonly kind: 'compute';
  readonly entryPoint: 'tile_summary' | 'reconstruct';
  readonly workgroups: readonly [number, number, number];
}

export interface MotionBlurExecutionReceipt extends FrameGenerationStamp {
  readonly program: 'motion-blur-compute';
  readonly outputFormat: 'rgba16float';
  readonly passes: readonly [MotionBlurExecutionPass, MotionBlurExecutionPass];
}

/** Bounded renderer-owned Depth of Field facts; no graph or GPU handles. */
export type DepthOfFieldInspectionStatus = 'off' | 'active' | 'reset' | 'invalid' | 'unsupported';

export interface DepthOfFieldInspection {
  readonly enabled: boolean;
  readonly status: DepthOfFieldInspectionStatus;
  readonly requested: {
    readonly focusDistance: number;
    readonly fStop: number;
    readonly sensorHeight: number;
    readonly maxRadiusPixels: number;
    readonly quality: 'low' | 'medium' | 'high';
    readonly blurSide: 'both' | 'near' | 'far';
  };
  readonly effective?: DepthOfFieldInspection['requested'];
  readonly focalLength: number;
  readonly outputExtent: Extent2D;
  readonly workExtent: Extent2D;
  readonly tapCount: 0 | 16 | 32 | 64;
  readonly passCount: number;
  readonly textureBytes: number;
  readonly transparentPolicy: 'opaque-depth-approximation';
  readonly graphGeneration: number;
  readonly deviceGeneration: number;
  readonly lastKnownGood: boolean;
  /** Structured authoring validation facts, when admission rejected the request. */
  readonly error?: DepthOfFieldRequestFailure;
  readonly fallbackReason?:
    | 'zero-radius'
    | 'orthographic-unsupported'
    | 'invalid-params'
    | 'shader-not-ready'
    | 'candidate-failed'
    | 'capability-unavailable'
    | undefined;
}

export interface LightShaftsInspection {
  readonly profile: C.StandardLightShaftsProfile;
  readonly occlusion: Omit<KernelLightShaftOcclusionInspection, 'estimatedTransientBytes'>;
  readonly bloom: Omit<KernelLightShaftBloomInspection, 'estimatedTransientBytes'>;
  readonly estimatedTransientBytes: number;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
}

export interface MotionBlurInspection {
  readonly enabled: boolean;
  readonly status: MotionBlurInspectionStatus;
  /** Capability-selected implementation lane; raster is explicitly limited. */
  readonly lane: MotionBlurInspectionLane;
  readonly shutterAngle: number;
  readonly maxRadiusPixels: number;
  readonly sampleCount: number;
  /** Target presentation rate used by the accepted exposure calculation. */
  readonly targetFps: number;
  /** Bounded tier selected from the authored sample budget. */
  readonly effectiveSampleCount: 0 | 4 | 8 | 16;
  readonly temporalDemand: 'none' | 'scene-data-temporal-v1';
  readonly passName: 'motion-blur';
  readonly historyWrites: 0;
  /** Zero when demand is disabled; compute uses one summary plus one fused pass. */
  readonly passCount: 0 | 1 | 2;
  readonly tapBudget: 0 | 4 | 8 | 16;
  /** Present only when the current accepted frame executed both compute passes. */
  readonly execution?: MotionBlurExecutionReceipt;
  readonly resetReason?: string;
  readonly lastFailure?: 'invalid-params' | 'scene-data-unavailable' | 'submit-failure';
}

export type RenderSceneResyncReason =
  | 'attach'
  | 'asset-catalog-changed'
  | 'shared-ref-changed'
  | 'unsupported-change'
  | 'non-rigid-lane'
  | 'explicit-invalidate';

export interface PersistentRenderSceneInspection {
  /** Numeric backing of this Scene's retained row and GPU content history. */
  readonly changeJournalBackingBytes?: number;
  /** Numeric backing of active culling bounds pages in this Scene. */
  readonly cullingBoundsBackingBytes?: number;
  readonly worldEntitiesScanned: number;
  readonly fullRebuilds: number;
  readonly noChangeFrames: number;
  readonly deltaFrames: number;
  readonly transformUpdates: number;
  readonly lastResyncReason: RenderSceneResyncReason | undefined;
  readonly projectionRecords: number;
  /** Allocation/cache evidence for instance bounds derivation. */
  readonly instanceBoundsCache?: {
    readonly hits: number;
    readonly misses: number;
    readonly derives: number;
    readonly invalidations: number;
  };
  readonly topology: BatchTopologyInspection;
  readonly gpu:
    | { readonly status: 'inactive' }
    | ({ readonly status: 'resident' } & GpuSceneInspection)
    | { readonly status: 'rebuild-pending' }
    | { readonly status: 'error' };
  /** Bounded retained authoring observations; no graph or backend handles. */
  readonly pointsLines: readonly PointsLinesInspection[];
  /** Last actually encoded Surface work, fenced by the renderer submission owner. */
  readonly submission?: {
    readonly sequence: number;
    readonly frameId: number;
    readonly requestedLane: 'direct' | 'gpu-driven';
    readonly actualLane: 'direct' | 'gpu-driven';
    /** Current-frame topology fact when a normal GPU lane was intentionally bypassed. */
    readonly actualLaneReason?: GpuDrivenLaneReason;
    readonly deviceGeneration: number;
    readonly graphGeneration: number;
    readonly viewIdentity: 'main:0';
    readonly resourceGeneration: number | undefined;
    readonly status: 'submitted' | 'completed';
    readonly passes: readonly {
      readonly pass: MaterialSurfacePassKind;
      /** Total commands actually encoded, including rows beyond the bounded sample. */
      readonly commandCount: number;
      readonly totalCommandCount: number;
      readonly savedCommandCount: number;
      readonly droppedCommandCount: number;
      readonly truncated: boolean;
      readonly memberEvidence:
        | 'direct-command-members'
        | 'direct-command-members-truncated'
        | 'indirect-readback-required'
        | 'indirect-visible-readback'
        | 'indirect-visible-readback-truncated';
      readonly memberIds?: readonly string[];
      /** Decoded GPU command words bound to this submission/readback fence. */
      readonly indirectParameters?: readonly SurfaceGpuIndirectParameters[];
      readonly commands: readonly ({
        readonly pipelineIdentity: number;
        readonly programEvidence: 'producer-receipt' | 'missing';
        readonly receiptIdentity?: string;
        readonly receiptGeneration?: number;
      } & (
        | {
            readonly kind: 'draw' | 'draw-indexed';
            readonly count: number;
            readonly first: number;
            readonly instanceCount: number;
            readonly firstInstance: number;
            readonly surfaceFrameBase: number;
            readonly memberIds: readonly string[];
            readonly materialProgramKey?: string;
          }
        | {
            readonly kind: 'draw-indirect' | 'draw-indexed-indirect';
            readonly indirectBufferIdentity: number;
            readonly indirectOffset: number;
          }
      ))[];
    }[];
  };
}

/** Lifetime hit/miss counts of one per-frame cache; sample twice for a rate. */

export type RenderSceneInspection = PersistentRenderSceneInspection & {
  readonly gpuDriven: GpuDrivenProductionInspection;
  readonly frameCaches: RenderFrameCacheInspection;
};

export type InstanceCollectionId = number & {
  readonly __forgeaxInstanceCollectionId: unique symbol;
};
export interface InstanceCollectionInfo {
  readonly collectionId: InstanceCollectionId;
  readonly count: number;
  readonly revision: number;
}
export interface InstanceDirtyRange {
  start: number;
  end: number;
}
export interface InstanceCollectionSnapshot extends InstanceCollectionInfo {
  /**
   * Detached matrices of this revision. A renderer-owned buffer is reused two
   * revisions later, so a holder must not read revision `r` after `r + 2` has
   * been projected (the RenderScene retains at most the current and the
   * submitted revision, and seeds motion when the submitted one is older).
   */
  readonly transforms: Float32Array;
  readonly generations: Uint32Array;
  /** Rows that differ from `revision - 1`; absent when the whole column may differ. */
  readonly dirtyRanges?: readonly InstanceDirtyRange[];
}

/**
 * Row-level change evidence of the authored `Instances.transforms` column.
 * `changedSince` answers element (f32) ranges written after an epoch, or
 * `'whole'` when the source cannot prove them (see `World.setArrayRange`).
 */

export type InstanceSubmissionLane =
  | 'unresident'
  | 'direct-storage'
  | 'chunked-storage'
  | 'direct-uniform'
  | 'chunked-uniform'
  /** Drawn from the slot's GPU Scene rows; bytes are its instance transform rows. */
  | 'gpu-scene'
  | 'unavailable';
export type InstanceBackendKind = 'webgpu' | 'wgpu-native' | 'wgpu-webgl2' | 'null' | 'unknown';
export type InstanceCollectionFailureCode = string | 'queue-write-buffer-failed';
export interface InstanceCollectionFailureFacts {
  readonly requestedBytes: number;
  readonly supportedBytes: number | undefined;
  readonly backend: InstanceBackendKind;
  readonly owner: 'renderer.instances';
  readonly cause: string;
  readonly recovery: string;
}
export interface InstanceCollectionInspection extends InstanceCollectionInfo {
  readonly residentGeneration: number | undefined;
  readonly lane: InstanceSubmissionLane;
  readonly uploadRanges: readonly InstanceDirtyRange[];
  readonly uploadedBytes: number;
  readonly requestedBytes: number;
  readonly supportedBytes: number | undefined;
  readonly backend: InstanceBackendKind;
  readonly owner: 'renderer.instances';
  readonly error:
    | {
        readonly code: InstanceCollectionFailureCode;
        readonly expected: string;
        readonly hint: string;
        readonly detail: InstanceCollectionFailureFacts;
      }
    | undefined;
}

export interface IblBindingResourceInspection {
  readonly viewIdentity: number;
  readonly samplerIdentity: number;
  readonly deviceGeneration: number;
}

export interface IblBindingEntryInspection {
  readonly binding: number;
  readonly kind: 'textureView' | 'sampler' | 'buffer';
  readonly resourceIdentity: number;
}

export interface IblBindingInspection {
  readonly status: 'binding-chain-consistent' | 'binding-chain-mismatch';
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly active: 'active' | 'fallback';
  readonly cache: {
    readonly identity: number;
    readonly generation: number;
    readonly prefilterMipCount: number;
    readonly prefilterViewMipCount: number;
  };
  readonly sampler: {
    readonly expected: {
      readonly magFilter: 'linear';
      readonly minFilter: 'linear';
      readonly mipmapFilter: 'linear';
      readonly addressModeU: 'clamp-to-edge';
      readonly addressModeV: 'clamp-to-edge';
      readonly addressModeW: 'clamp-to-edge';
    };
    readonly identities: readonly number[];
  };
  readonly resources: {
    readonly irradiance: IblBindingResourceInspection;
    readonly prefilter: IblBindingResourceInspection;
    readonly brdfLut: IblBindingResourceInspection;
    readonly intensityBufferIdentity: number;
  };
  readonly material?: {
    readonly bindGroupIdentity: number;
    readonly materialBglIdentity: number;
    readonly cache: 'hit' | 'miss';
    readonly skylightBindingStart: number;
    readonly entries: readonly IblBindingEntryInspection[];
    readonly reflectionBindings: readonly number[];
  };
  readonly pipeline?: {
    readonly pipelineIdentity: number;
    readonly effectiveMaterialLayoutIdentity: string | undefined;
    readonly materialBglIdentity: number;
    readonly bindGroupIdentity: number;
    readonly drawFrameId: number;
  };
  readonly errors: readonly string[];
}

export type SurfaceAlphaMode = 'opaque' | 'premultiplied';
export type MeshMaterialBindingReadiness = 'ready' | 'pending' | 'failed' | 'last-known-good';
export interface MeshMaterialBindingPreparationFailure {
  readonly code: string;
  readonly expected: string;
  readonly hint: string;
  readonly detail?: Readonly<Record<string, unknown>>;
}
export interface MeshMaterialBindingSamplerObservation {
  readonly handle: number;
  readonly resident: boolean;
}
export interface MeshMaterialBindingTextureObservation {
  readonly handle: number;
  readonly mipLevelCount: number;
}
export interface MeshMaterialBindingResidency {
  readonly readiness: MeshMaterialBindingReadiness;
  readonly samplers: readonly MeshMaterialBindingSamplerObservation[];
  readonly textures: readonly MeshMaterialBindingTextureObservation[];
  readonly preparationFailure?: MeshMaterialBindingPreparationFailure;
}
export interface MeshMaterialBindingObservation {
  readonly worldId?: number;
  readonly worldIdentity?: string;
  readonly entityKey: number;
  readonly bindings: readonly ResolvedMeshMaterialBinding[];
  readonly diagnostics: readonly (Readonly<Record<'slotIndex', number>> & {
    readonly code: string;
    readonly handle?: number;
    readonly detail?: Readonly<Record<string, unknown>>;
  })[];
  readonly residency: readonly MeshMaterialBindingResidency[];
}

export type TemporalView = Readonly<Record<string, unknown>>;

export type CameraOutputSnapshot = Readonly<
  Record<'temperature' | 'tint' | 'colorLut' | 'colorLutStrength', number>
> & {
  readonly exposure: CameraExposure;
};

export const STANDARD_OUTPUT_TRANSFORM_FEATURE_ID = 'forgeax::standard::output-transform';

export type FeatureTextureKey = Readonly<
  Record<'featureIdentity' | 'name' | 'targetName', string>
> & {
  readonly viewIdentity?: string;
};

export type StructuredErrorReceipt = Readonly<Record<'code' | 'expected' | 'hint', string>> & {
  readonly detail?: unknown;
};

export type DebugOverlayShader = Readonly<
  Record<'vertexWgsl' | 'fragmentWgsl' | 'vertexEntry' | 'fragmentEntry', string>
> & {
  readonly attributes: readonly (Readonly<Record<'offset' | 'shaderLocation', number>> & {
    readonly format: 'float32x3' | 'unorm8x4';
  })[];
  readonly vertexStrideBytes: number;
};

export interface DebugOverlayBatch {
  readonly bytes: Uint8Array;
  readonly vertexCount: number;
  readonly truncated: boolean;
}

export interface RenderDebugOverlay {
  take(): DebugOverlayBatch | null;
  readonly shader: DebugOverlayShader;
}

export type DebugOverlayFailureCode =
  | 'overlay-source-failed'
  | 'overlay-upload-failed'
  | 'overlay-pipeline-failed';

export type DebugOverlayOutcome =
  | { readonly kind: 'none'; readonly frame: number }
  | (Readonly<Record<'frame' | 'vertexCount', number>> & {
      readonly kind: 'staged';
      readonly truncated: boolean;
    })
  | {
      readonly kind: 'failed';
      readonly frame: number;
      readonly code: DebugOverlayFailureCode;
      readonly cause: unknown;
    };

export interface DebugOverlayInspection {
  readonly frame: number;
  readonly kind: DebugOverlayOutcome['kind'];
  readonly vertexCount?: number;
  readonly truncated?: boolean;
  readonly code?: DebugOverlayFailureCode;
}

export interface RenderPreparationSchedule {
  readonly checkpoint: () => Promise<void>;
  readonly signal?: AbortSignal;
  readonly isCurrent?: () => boolean;
}

export type RendererState = 'alive' | 'device-lost' | 'recovering' | 'faulted' | 'disposed';

export interface FrameCamera {
  readonly entityKey?: number;
}

const FRAME_OBSERVATION_DOMAINS = [
  'linear-hdr',
  'linear-ldr',
  'final-display',
  'visible-surface',
  'geometry-routing',
  'feature-texture',
] as const;

export type FrameObservationDomain = (typeof FRAME_OBSERVATION_DOMAINS)[number];

export type FrameObservationInclude =
  | 'timings'
  | 'draws'
  | 'bindings'
  | 'target-readbacks'
  | 'lod-occlusion'
  | FrameObservationDomain;

export interface FrameObservationRequest {
  readonly include: readonly FrameObservationInclude[];
  readonly targetReadbacks?: readonly RenderTargetReadbackTicket[];
  readonly framebufferSnapshots?: readonly FramebufferSnapshotTicket[];
}

export type RenderGraphPassProfilePhase = `record/graph-execute/pass/${string}`;

export type RenderPassCpuIdentity = Readonly<Record<'owner' | 'passName', string>> &
  Readonly<Record<'deviceGeneration' | 'graphGeneration' | 'graphExecutionIndex', number>> & {
    readonly gpuIdentityStatus: 'available' | 'not-requested' | 'unavailable' | 'not-recorded';
    readonly passKind: 'raster' | 'compute' | 'copy';
    readonly phase: RenderGraphPassProfilePhase;
    readonly viewId?: number;
    readonly gpuIdentity?: GpuPassTimingPassIdentity;
  };

export type FramePresentation = 'pending' | 'ready';

export type FramePresentationPendingReason = {
  readonly [K in 'entity' | 'submesh' | 'section']?: number;
} & { readonly [K in 'featureIdentity' | 'view' | 'pass' | 'shader']?: string } & {
  readonly [K in 'resource' | 'operation' | 'reason']?: string;
} & {
  readonly code:
    | 'environment-not-ready'
    | 'feature-preparation'
    | 'scene-pipeline-preparation'
    | 'material-pipeline-preparation'
    | 'shadow-pipeline-preparation'
    | 'pipeline-preparation'
    | 'sky-cubemap'
    | 'compiled-graph-unavailable'
    | 'draw-entity-missing'
    | 'mesh-residency'
    | 'draw-terrain-missing'
    | 'draw-submesh-missing'
    | 'material-residency'
    | 'directional-shadow'
    | 'point-shadow'
    | 'spot-shadow'
    | 'ui-only'
    | 'camera-view-pending';
  readonly preparationStage?:
    | 'source-guard'
    | 'source-plan'
    | 'native-admission'
    | 'resource-preparation'
    | 'graphics-pipeline'
    | 'plan-projection'
    | 'capability';
};

export interface RecordedPipelineReference {
  readonly captureGeneration: number;
  readonly handleId: string;
}

interface FrameAttachmentObservation {
  readonly bytes: Uint8Array;
  readonly metadata: Readonly<Record<'frameId' | 'deviceGeneration' | 'graphGeneration', number>> &
    Readonly<Record<'textureIdentity' | 'readbackIdentity' | 'width', number>> &
    Readonly<Record<'height' | 'bytesPerRow', number>> & {
      readonly footprint: {
        readonly resourceCount: number;
        readonly bindGroupCount: number;
      };
      readonly backendId?: RhiCaps['backendKind'];
      readonly format: TextureFormat;
    };
}

export type FrameDomainObservation = FrameAttachmentObservation &
  (
    | { readonly domain: 'linear-hdr' | 'linear-ldr' }
    | {
        readonly domain: 'final-display';
        readonly colorSpace: OutputColorSpace;
      }
    | { readonly domain: 'geometry-routing' }
    | { readonly domain: 'visible-surface'; readonly records: Uint32Array }
    | ({ readonly domain: 'feature-texture' } & FeatureTextureKey)
  );

export type FeatureTextureObservation = Extract<
  FrameDomainObservation,
  { readonly domain: 'feature-texture' }
>;

export type FeatureTextureReadbackResult =
  | { readonly ok: true; readonly value: readonly FeatureTextureObservation[] }
  | { readonly ok: false; readonly error: StructuredErrorReceipt };

export type RenderStandardOutputColorInspection = Readonly<
  Record<'width' | 'height' | 'sampleCount' | 'usage', number>
> & {
  readonly format: TextureFormat;
  readonly domain?: ColorValueDomain;
};

export type RenderOutputInspection = Readonly<
  Record<'surfaceStorage' | 'surfaceDisplay', TextureFormat>
> & {
  readonly capability: 'rgba16float-renderable' | 'surface-raw-endpoint' | 'unavailable';
  readonly autoExposure?: RenderAutoExposureInspection;
  readonly standardLut?: StandardLutState;
  readonly outputTransform?: typeof STANDARD_OUTPUT_TRANSFORM_FEATURE_ID;
  readonly displayEncoded: boolean;
  readonly intermediateFormat?: TextureFormat;
  readonly surfaceProfile?: 'dual-view' | 'raw-only';
  readonly colorSpace: OutputColorSpaceReport;
  readonly graphPassNames: readonly string[];
  readonly standardOutputColor?: RenderStandardOutputColorInspection;
  readonly endpoint: 'surface.storage.raw';
  readonly presentationProof?: RhiCanvasSurfacePresentationProof;
  readonly error: StructuredErrorReceipt | undefined;
};

export interface RenderObservationInspection {
  readonly observationId: string;
  readonly frameId: number;
  readonly antialias?: Antialias;
  readonly surfaceProfile?: 'dual-view' | 'raw-only';
  readonly rgba16floatRenderable?: boolean;
  readonly passNames: readonly string[];
  readonly standardOutputColor?: RenderStandardOutputColorInspection;
  readonly resourceStats?: Readonly<
    Record<'allocationCount' | 'liveCount' | 'peakLiveCount', number>
  > &
    Readonly<Record<'mapCount' | 'readbackCount' | 'liveByteLength', number>>;
}

export type ReceivedAssetRefusal = Readonly<Record<'kind' | 'code', string>> & {
  readonly sourceHandle: number;
  readonly guid?: string;
};

export type RasterPassRequestInspection = Readonly<
  Record<'requestedVariant' | 'layout' | 'waterInfoFormat' | 'pipelineLabel', string | undefined>
> & {
  readonly selection: 'registered' | 'fallback' | 'unavailable';
  readonly preparing: boolean;
  readonly attachments: {
    readonly colorFormats: readonly GPUTextureFormat[];
    readonly depthFormat: GPUTextureFormat | undefined;
    readonly sampleCount: 1 | 4;
  };
  readonly shader: Readonly<Record<'id' | 'passKind', string>> & {
    readonly [K in 'vertexEntry' | 'fragmentEntry']?: string;
  } & { readonly [K in 'constants']?: Readonly<Record<string, number>> | undefined } & {
    readonly variantSet: string | undefined;
    readonly vertexConstants?: Readonly<Record<string, number>> | undefined;
  };
  readonly material: string;
  readonly viewTextures?: readonly { readonly binding: number; readonly visibility: number }[];
  readonly nativeRecipe?: {
    readonly localIdentity: number;
    readonly identity: string | null;
  };
};

export type RenderTargetWrite = Readonly<
  Record<'clearColor' | 'clearDepth' | 'clearStencil', boolean>
> & {
  readonly target: RenderTarget;
  readonly layer?: number;
  readonly mipLevel?: number;
  readonly clearOnly?: boolean;
  readonly viewport?: readonly [number, number, number, number];
  readonly scissor?: readonly [number, number, number, number];
  readonly generateMipmaps?: boolean;
};

export type DisplayComposition = {
  readonly [K in 'clearColor']?: readonly [number, number, number, number];
} & { readonly scissor?: readonly [number, number, number, number] };

export const RENDER_PHASE_CATALOG: readonly string[] =
  'extract,extract/resource-frame,extract/follow-adoption,extract/derive-view,extract/derive-view/cull,extract-schedule,stage-inputs,post-prepare,prepare,queue,queue-resume,bind-groups,features,sort,record-schedule,commit-schedule,cleanup-schedule,record,submission/presentation,submission/finish,submission/submit,submission/receipt-issue,capture/prepare,graph/key-match,graph/build,graph/compile,graph/bind-ordered-resources,finally-cleanup,record/scene-state,record/swapchain,record/render-graph,record/target-views,record/validation,record/dispatch-plan,record/uploads,record/bind-groups,record/graph-execute'.split(
    ',',
  );

export type AndroidBackendPolicy = 'conservative' | 'permissive';

export interface RenderTargetAuthoring {
  createRenderTarget(descriptor: RenderTargetDescriptor): RenderResult<RenderTarget, RenderError>;
  resizeRenderTarget(
    target: RenderTarget,
    descriptor: RenderTargetDescriptor,
  ): RenderResult<void, RenderError>;
  createRenderTargetTextureSource(
    target: RenderTarget,
    sourceOptions: RenderTargetTextureSourceOptions,
  ): RenderResult<RenderTargetTextureSource, RenderError>;
  destroyRenderTarget(target: RenderTarget): RenderResult<void, RenderError>;
}

export type SkyGpuPassTimingGroup =
  | { readonly status: 'ready'; readonly milliseconds: number; readonly passCount: number }
  | { readonly status: 'unavailable'; readonly reason: string };

export interface SkyGpuPassTimingSummary {
  readonly completeSky: SkyGpuPassTimingGroup;
  readonly cloud: SkyGpuPassTimingGroup;
}

const SKY_CLOUD_PASSES: ReadonlySet<string> = new Set([
  'cloud-layer-shadow',
  'cloud-layer-shadow-filter',
  'cloud-layer-shadow-filter-2',
  'cloud-layer-shadow-filter-3',
  'cloud-layer-shadow-filter-4',
  'cloud-analytic-trace',
  'cloud-sampled-trace',
  'cloud-mode0-history-clear',
  'cloud-layer-transport',
  'cloud-layer-resolve',
]);

const SKY_ATMOS_FOG_PASSES: ReadonlySet<string> = new Set([
  'atmosphere-transmittance',
  'atmosphere-multiple-scattering',
  'atmosphere-distant-sky-light',
  'atmosphere-capture-sky-view',
  'atmosphere-sky-view',
  'atmosphere-aerial-perspective',
  'atmosphere-transmittance-fragment',
  'atmosphere-multiple-scattering-fragment',
  'atmosphere-sky-view-fragment',
  'atmosphere-capture-sky-view-fragment',
  'atmosphere-background',
  'atmosphere-opaque-composition',
  'analytic-fog',
  'volume-inject',
  'volume-integrate',
  'volume-temporal',
  'volume-composite',
  'sky-sh-prepare',
  'sky-sh-project',
  'sky-sh-reduce',
  'sky-sh-reduce-0',
  'sky-sh-reduce-1',
  'sky-sh-publish',
  ...Array.from({ length: 6 }, (_, face) => `atmosphere-cube-${face}`),
  ...Array.from({ length: 7 }, (_, level) => [
    `atmosphere-prefilter-${level}`,
    `atmosphere-prefilter-copy-${level}`,
  ]).flat(),
]);

function summarizeSkyGroup(
  passes: readonly GpuPassTimingEntry[],
  timestampPeriodNanoseconds: number,
): SkyGpuPassTimingGroup {
  if (passes.length === 0) return { status: 'unavailable', reason: 'no-selected-passes' };
  const unmeasured = passes.find((pass) => pass.status === 'unmeasured');
  if (unmeasured !== undefined) return { status: 'unavailable', reason: unmeasured.reason.code };
  const summary = summarizeGpuPassTimingIntervals(passes, timestampPeriodNanoseconds);
  if (!summary.ok) return { status: 'unavailable', reason: summary.error.code };
  const milliseconds = summary.value.unionNanoseconds / 1_000_000;
  if (milliseconds === 0) return { status: 'unavailable', reason: 'timestamp-resolution' };
  return { status: 'ready', milliseconds, passCount: summary.value.measuredPassCount };
}

export function summarizeSkyGpuPassTiming(frame: GpuPassTimingFrame): SkyGpuPassTimingSummary {
  if (frame.droppedPassCount !== 0 || frame.passes.length !== frame.executedPassCount) {
    const dropped: SkyGpuPassTimingGroup = {
      status: 'unavailable',
      reason: 'query-budget-exceeded',
    };
    return { completeSky: dropped, cloud: dropped };
  }
  const sky: GpuPassTimingEntry[] = [];
  const cloud: GpuPassTimingEntry[] = [];
  for (const pass of frame.passes) {
    if (pass.viewId === undefined) continue;
    if (SKY_CLOUD_PASSES.has(pass.passName)) {
      sky.push(pass);
      cloud.push(pass);
    } else if (SKY_ATMOS_FOG_PASSES.has(pass.passName)) {
      sky.push(pass);
    }
  }
  return {
    completeSky: summarizeSkyGroup(sky, frame.timestampPeriodNanoseconds),
    cloud: summarizeSkyGroup(cloud, frame.timestampPeriodNanoseconds),
  };
}

export type RenderInspectionCore<TShaderTemplates, TRhiCaps, TWaterGraph> = Readonly<
  Record<'features' | 'perFramePassNames', readonly string[]>
> & {
  readonly shaderTemplates?: TShaderTemplates;
  readonly rasterPassRequests?: Readonly<Record<'deviceGeneration' | 'overwritten', number>> & {
    readonly requests: readonly C.RasterPassRequestInspection[];
  };
  readonly viewportOutput?: C.ViewportOutputInspection;
  readonly views?: readonly C.CameraViewInspection[];
  readonly recovery: Readonly<
    Record<'fromGeneration' | 'candidateGeneration' | 'attempt', number>
  > &
    Readonly<Record<'elapsedMs' | 'rehydratedRoots' | 'staleLossEvents', number>> & {
      readonly [K in 'failedOwner' | 'failedResourceKind']?: string;
    } & { readonly phase: C.RecoveryPhase | null; readonly lastOutcome: C.RecoveryOutcome };
  readonly viewConfiguration?: {
    readonly requested: {
      readonly renderPath: C.RenderProfile['renderPath'];
      readonly antialias: C.Antialias;
    };
    readonly effective: {
      readonly renderPath: C.StandardProfile['renderPath'];
      readonly antialias: C.Antialias;
      readonly geometrySampleCount: number;
    };
  };
  readonly deviceInfo?: {
    readonly deviceGeneration: number;
    readonly adapterInfo:
      | (Readonly<Record<'vendor' | 'architecture' | 'device' | 'description', string>> & {
          readonly isFallbackAdapter: boolean | null;
          readonly nativeBackend?: string;
        })
      | null;
  };
  readonly frame: {
    readonly frameId: number;
    readonly deviceGeneration: number;
    readonly pendingCompletionCount?: number;
    readonly pendingCompletions?: readonly (Readonly<
      Record<'frameId' | 'deviceGeneration', number>
    > & {
      readonly presentation: C.FramePresentation;
      readonly queue: 'pending' | 'fulfilled' | 'rejected';
      readonly reflection: 'pending' | 'fulfilled' | 'rejected' | 'not-required';
    })[];
  };
  readonly deviceMemory?: { readonly kernelBytes: number };
  readonly materialTextureSources?: C.MaterialTextureSourceInspection;
  readonly receivedAssets?: { readonly refused: readonly C.ReceivedAssetRefusal[] };
  readonly meshResidency?: {
    readonly publication?: Readonly<Record<'preparedBytes' | 'reservedTransferBytes', number>> &
      Readonly<Record<'peakBudgetBytes' | 'limitBytes', number>>;
    readonly gpuBuffers: { readonly activeBytes: number; readonly retiringBytes: number };
  };
  readonly textureGeneration?: {
    readonly reservedBytes: number;
    readonly groups: readonly {
      readonly guid: string;
      readonly world: string;
      readonly status: 'preparing' | 'queued' | 'generating' | 'ready' | 'failed';
      readonly acceptedGeneration?: number;
      readonly candidateGeneration?: number;
      readonly hasAccepted: boolean;
      readonly error?: Readonly<Record<'code' | 'expected' | 'hint', string>>;
    }[];
  };
  readonly viewTargetAllocation?: C.GpuResourceAllocationInspection;
  readonly waterGraph?: TWaterGraph;
  readonly capsuleShadow?: C.CapsuleShadowInspection;
  readonly bindGroupCounts: { readonly createBindGroup: number; readonly keys: readonly string[] };
  readonly recoveryEvidence: C.RecoveryProductionEvidence & {
    readonly receipts: C.RecoveryProductionEvidence['submissions'];
  };
  readonly dynamicResolution?: C.DynamicResolutionInspection;
  readonly debugOverlay?: C.DebugOverlayInspection;
  readonly state: C.RendererState;
  readonly surface: 'available' | 'released';
  readonly profile: C.StandardProfile;
  readonly capabilities: Readonly<TRhiCaps>;
  readonly limits?: Readonly<Record<string, number>>;
  readonly volumetricFog?: C.VolumetricFogInspection;
  readonly cloudLayer?: Readonly<Record<string, C.CloudLayerInspection>>;
  readonly featureDiagnostics: readonly C.RenderFeatureDiagnostics[];
  readonly featureHost?: C.RenderFeatureHostInspection;
  readonly featureGraph?: C.RenderFeatureGraphInspection;
  readonly visibilityBuffer?: import('@forgeax/engine-shader/kernel-srp').VisibilityBufferFrameDiagnostics;
  readonly geometryInventory?: import('../../pipeline/scene-geometry-inventory.js').SceneGeometryInventory;
  readonly clusterLod?: import('@forgeax/engine-shader/kernel-srp').ClusterLodFrameDiagnostics;
  readonly virtualShadowMap?: import('@forgeax/engine-shader/kernel-srp').VirtualShadowMapFrameDiagnostics;
  readonly frustumStats: { readonly culled: number; readonly total: number };
  readonly visibilityStats: { readonly explicitlyHidden: number };
  readonly instanceCollections: readonly C.InstanceCollectionInspection[];
  readonly dynamicGeometry?: C.DynamicGeometryInspection;
  readonly renderScene: C.RenderSceneInspection;
  readonly renderGraphResourceAllocation?: C.RenderGraphResourceAllocationInspection;
  readonly renderGraphGenerationAllocation?: C.RenderGraphGenerationAllocationInspection;
  readonly reflectionProbes: C.ReflectionProbeInspection;
  readonly ssrDependencies: C.SsrDependenciesInspection;
  readonly ssr: C.SsrSpatialInspection;
  readonly transmission?: C.TransmissionInspection;
  readonly standardLighting?: C.StandardLightingInspection;
  readonly pointShadow?: C.PointShadowInspection;
  readonly transparency?: C.TransparencyInspection;
  readonly meshMaterialBindings: readonly C.MeshMaterialBindingObservation[];
  readonly iblBinding?: C.IblBindingInspection;
  readonly output: C.RenderOutputInspection;
  readonly observation: C.RenderObservationInspection;
  readonly environment: C.EnvironmentInspection;
  readonly temporal: C.TemporalInspection;
  readonly gi: C.GiDiagnostics;
  readonly bloom: C.BloomInspection;
  readonly extendedLighting: C.LightInspection;
  readonly directionalShadow: C.DirectionalShadowInspection;
  readonly shadowRaster: C.ShadowRasterInspection;
  readonly temporalTarget?: C.TemporalTargetInspection;
  readonly motionBlur?: C.MotionBlurInspection;
  readonly depthOfField?: C.DepthOfFieldInspection;
  readonly lightShafts: C.LightShaftsInspection;
  readonly lodOcclusion?: C.LodOcclusionInspection;
  readonly deformation?: C.DeformationInspection;
  readonly skinning?: C.SkinningInspection;
};

export type CameraSnapshotCore = Readonly<
  Record<
    | 'fov'
    | 'aspect'
    | 'near'
    | 'far'
    | 'orthoLeft'
    | 'orthoRight'
    | 'orthoBottom'
    | 'orthoTop'
    | 'exposure'
    | 'whitePoint'
    | 'bloomThreshold'
    | 'bloomIntensity'
    | 'bloomSmoothWidth'
    | 'bloomRadius',
    number
  >
> & {
  readonly clearColor: readonly [number, number, number, number];
  readonly bloom: import('./index.js').BloomEnabled;
  readonly antialias: import('./index.js').Antialias;
  readonly tonemap: import('./index.js').Tonemap;
  readonly projection: import('./index.js').CameraProjection;
  readonly cullMask?: number;
  readonly orderOpaqueByLayer?: boolean;
  readonly projectedDecals?: readonly unknown[];
  readonly entityKey?: number;
  readonly target?: import('./index.js').RenderTarget;
  readonly targetLayer?: number;
  readonly historyVersion?: number;
  readonly captureProjection?: Float32Array;
  readonly autoAspect?: boolean;
  readonly projectionOffset?: readonly [number, number];
  readonly stereo?: Readonly<Record<string, unknown>>;
  readonly eye?: Readonly<Record<string, unknown>>;
  readonly asymmetricFov?: Readonly<Record<'tanLeft' | 'tanRight' | 'tanUp' | 'tanDown', number>>;
  readonly postProcessing?: boolean;
  readonly output?: import('./index.js').CameraOutputSnapshot;
  readonly taaFlickering?: boolean;
  readonly transparency?: number;
  readonly bloomQuality?: import('./index.js').BloomQuality;
  readonly temporal?: import('./index.js').TemporalView;
  readonly depthOfField?: import('./index.js').DepthOfFieldParams;
  readonly depthOfFieldError?: import('./index.js').DepthOfFieldRequestFailure;
  readonly motionBlur?: Readonly<
    Record<'shutterAngle' | 'maxRadiusPixels' | 'sampleCount', number>
  > & { readonly targetFps?: number };
  readonly lensFlare?: import('./index.js').LensFlareSnapshot;
};

export type DrawObservationCore<TDraw> =
  | { readonly status: 'complete'; readonly draws: readonly TDraw[] }
  | {
      readonly status: 'unavailable';
      readonly reason:
        | 'source-unavailable'
        | 'capture-unavailable'
        | 'unsupported-lane'
        | 'snapshot-too-large'
        | 'presentation-pending'
        | 'superseded'
        | 'lease-detached'
        | 'view-retired'
        | 'graph-generation-mismatch'
        | 'held-view'
        | 'not-captured';
      readonly draws: readonly [];
    };

export type FrameReceiptObservationCore<TDraw> = Readonly<
  Record<'frameId' | 'deviceGeneration', number>
> & {
  readonly draws?: DrawObservationCore<TDraw>;
  readonly include: readonly import('./index.js').FrameObservationInclude[];
  readonly timings?: import('../../core-index.js').GpuPassTimingObservation | undefined;
  readonly volumeTimings?: import('./index.js').VolumeTimingObservation | undefined;
  readonly targetReadbacks?: readonly import('./index.js').RenderTargetReadbackData[];
  readonly framebufferSnapshots?: readonly import('./index.js').FramebufferSnapshotData[];
  readonly lodOcclusion?: import('./index.js').LodOcclusionReceiptObservation;
  readonly observations?: readonly import('./index.js').FrameDomainObservation[] | undefined;
};

export type FrameReceiptCore<TEditorAssist, TProfileToken, TBackendKind> = {
  readonly [K in 'configurationRevision' | 'graphGeneration']?: number;
} & Readonly<Record<'frameId' | 'deviceGeneration', number>> & {
    readonly [K in 'preparationCompleted']?: Promise<
      RenderResult<void, import('./render-errors.js').RenderError>
    >;
  } & {
    readonly editorAssistance?: TEditorAssist;
    readonly shadowWorkload?: import('./inspection-types.js').ShadowWorkloadObservation;
    readonly profileFrame?: TProfileToken;
    readonly renderPassCpuIdentities?: readonly RenderPassCpuIdentity[];
    readonly renderPassCpuIdentitiesComplete?: boolean;
    readonly presentation: FramePresentation;
    readonly presentationPendingReason?: FramePresentationPendingReason;
    readonly observationDomains?: readonly FrameObservationDomain[];
    readonly backendId?: TBackendKind;
    readonly completed: Promise<RenderResult<void, import('./render-errors.js').RenderError>>;
    readonly creditCompleted?: Promise<
      RenderResult<void, import('./render-errors.js').RenderError>
    >;
  };

export type RendererOptionsCore<
  TTasks,
  TUi,
  TPubId,
  TFeature,
  TRecvSys,
  TWater,
  TProfiler,
  TCanvasTarget,
> = {
  readonly [P in 'maxRenderShortSide' | 'dynamicGeometryMeshBudgetBytes']?: number;
} & { readonly [K in 'staticShadowBudgetBytes' | 'assetBudgetBytes']?: number } & {
  readonly [K in 'featureTextureReadbackBudgetBytes' | 'textureMipSkip']?: number;
} & { readonly [K in 'shadowWorkload' | 'viewportHitWarmup']?: boolean } & {
  readonly [K in 'captureGpuTimings']?: boolean | undefined;
} & {
  readonly viewportOutput?:
    | import('./viewport-output-contract.js').ViewportOutputExtension
    | undefined;
  readonly tasks?: TTasks | undefined;
  readonly deviceFaults?:
    | {
        beforeSubmit?(): { readonly code?: string; readonly hint?: string } | undefined;
        deviceLost?(): Promise<{ readonly reason: string; readonly message: string }>;
      }
    | undefined;
  readonly gpuDeviceObserver?:
    | {
        deviceCreated(device: GPUDevice): void | Promise<void>;
        frameSubmitted?(): void;
        deviceRetired?(reason: string): void;
        readonly journalBudgetBytes?: number | undefined;
        journalCreated?(
          read: () =>
            | { readonly ok: true; readonly bytes: Uint8Array }
            | { readonly ok: false; readonly reason: string },
        ): void;
      }
    | undefined;
  readonly androidBackendPolicy?: AndroidBackendPolicy;
  readonly retainIndirectBundles?: boolean;
  readonly ui?: TUi;
  readonly publicationSource?: TPubId;
  readonly features?: readonly TFeature[] | undefined;
  readonly receivedWorldSystems?: readonly TRecvSys[] | undefined;
  readonly water?: TWater | undefined;
  readonly standardProfile?: import('./color-space.js').RenderProfile | undefined;
  readonly outputColorSpace?: import('./output-color-space.js').OutputColorSpace | undefined;
  readonly surfaceAlphaMode?: SurfaceAlphaMode | undefined;
  readonly renderBackend?: 'auto' | 'webgpu' | 'webgl2' | undefined;
  readonly renderKernel?: 'auto' | 'wasm' | undefined;
  readonly profiler?: TProfiler | undefined;
  readonly captureReflectionFallbackReadback?: boolean | undefined;
  readonly resolveRecoveryCanvas?: (signal: AbortSignal) => Promise<TCanvasTarget>;
  readonly gpuPassTiming?: import('../../gpu-pass-timing.js').GpuPassTimingOptions | undefined;
  readonly ssrIdentity?: SsrAdmissionIdentity | undefined;
};

export interface RenderSceneBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}
export type PublishedCanvasFrame = Readonly<Record<'flipY' | 'disposed', boolean>> & {
  readonly id: string;
  readonly version: number;
  readonly snapshot?: 'replace' | 'reuse';
  readonly frame?: VideoFrame;
};
export interface ReceivedCanvasFrame {
  frame?: VideoFrame | undefined;
  version: number;
  flipY: boolean;
  readonly key: object;
  readonly signal: AbortSignal;
}
export interface RenderPublicationIdentity {
  readonly source: string;
  readonly epoch: number;
}
export interface PublishedMeshPreparation extends RenderPublicationIdentity {
  readonly meshHandle: AssetHandle<'mesh'>;
  readonly revision: number;
  readonly mesh: MeshAsset;
  readonly pipelinePreparation?: {
    readonly entity: number;
    readonly materials: unknown;
    readonly transform: unknown;
    readonly template: unknown;
    readonly programs: unknown;
  };
}
export interface PublishedMeshTransferReservation {
  readonly bytes: number;
  release(): void;
}
export interface PublishedMeshPreparationOptions {
  readonly signal?: AbortSignal;
  readonly reservation?: PublishedMeshTransferReservation;
  readonly onRetired?: (deviceGeneration: number) => void;
}
export interface PreparedPublishedMeshResidency<
  TFrameReceipt = FrameReceiptCore<unknown, unknown, unknown>,
> {
  readonly deviceGeneration: number;
  isCurrent(): boolean;
  release(evict?: boolean): Promise<void> | undefined;
  consumeRecordStage(
    frame: TFrameReceipt,
    entity: number,
  ): C.DynamicGeometryRecordStageLane | undefined;
  recordStageLane(
    frame: TFrameReceipt,
    entity: number,
  ): Result<C.DynamicGeometryRecordStageLane | undefined, C.RenderPublicationError>;
}
export interface PublishedRenderFrameInput<
  TPublication extends RenderPublicationIdentity & {
    readonly revision: number;
    readonly record: ArrayBuffer;
  } = RenderPublicationIdentity & {
    readonly revision: number;
    readonly record: ArrayBuffer;
    // biome-ignore lint/suspicious/noExplicitAny: decoupled split-worker publication side payload
    readonly side?: any;
  },
  TGeometryLane = unknown,
> {
  readonly publication: TPublication;
  readonly displayFrameId?: number;
  readonly onPublicationAccepted?: (
    accepted: RenderPublicationIdentity & { readonly revision: number },
  ) => void;
  readonly geometryObservation?: true;
  readonly geometryObservationSourceWorldIdentity?: string;
  readonly geometryLane?: TGeometryLane;
  readonly onSourceSceneIndexDemand?: () => void;
  readonly onFeatureSourceSubmitted?: (
    identity: string,
    feedback: unknown,
    submission?: import('./feature-plan-host.js').RenderFeatureSubmission,
  ) => void;
  readonly onFeatureSourceCompleted?: (
    completion: import('./feature-plan-types.js').RenderFeatureCompletion,
    observations: Promise<RenderResult<readonly FrameDomainObservation[], C.RenderError>>,
    settleReadbackFlight: () => void,
  ) => void;
}
export class PublishedHostExtrasStore<TWorld extends object = object, TEntity = number> {
  private readonly frames = new Map<number, unknown>();
  private readonly worlds = new WeakSet<object>();
  constructor(private readonly videoProviderKey?: unknown) {}
  syncVideo(
    world: TWorld,
    list: readonly { readonly clip: number; readonly frame: unknown }[],
    providerKey?: unknown,
  ): void {
    const key = providerKey ?? this.videoProviderKey;
    const w = world as { insertResource?(k: unknown, v: unknown): void };
    if (key !== undefined && !this.worlds.has(world)) {
      this.worlds.add(world);
      w.insertResource?.(key, {
        getSource: (_e: unknown, clip: unknown) => this.frames.get(Number(clip)),
      });
    }
    for (const r of list) {
      const p = this.frames.get(r.clip);
      if (p && p !== r.frame) (p as { close?: () => void }).close?.();
      this.frames.set(r.clip, r.frame);
    }
  }
  clearVideo(): void {
    for (const p of this.frames.values()) (p as { close?: () => void }).close?.();
    this.frames.clear();
  }
  syncEntityExtras(
    world: TWorld,
    entity: TEntity,
    ex: Partial<Record<'terrain', Record<string, unknown> | undefined>> & {
      readonly skin?: { readonly skeleton: unknown; readonly joints: Uint32Array } | undefined;
      readonly instances?: { readonly transforms: Float32Array } | undefined;
      readonly morph?: { readonly weights: Float32Array } | undefined;
    },
    comps: Record<'Terrain' | 'Instances' | 'MorphWeights' | 'Skin', unknown>,
  ): void {
    const w = world as {
      hasComponent(e: TEntity, c: unknown): boolean;
      set(e: TEntity, c: unknown, d: unknown): void;
      addComponent(e: TEntity, s: { component: unknown; data: unknown }): void;
    };
    const put = (c: unknown, d: unknown) => {
      if (w.hasComponent(entity, c)) w.set(entity, c, d);
      else w.addComponent(entity, { component: c, data: d });
    };
    if (ex.terrain) put(comps.Terrain, ex.terrain);
    if (ex.instances) put(comps.Instances, { transforms: ex.instances.transforms });
    if (ex.morph) put(comps.MorphWeights, { weights: ex.morph.weights });
    if (ex.skin) put(comps.Skin, { skeleton: ex.skin.skeleton, joints: ex.skin.joints });
  }
}
