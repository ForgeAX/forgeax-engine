import type { MaterialRenderProjection } from '@forgeax/engine-assets-runtime';
import type { World } from '@forgeax/engine-ecs';
import type { RenderReadLease } from '@forgeax/engine-ecs/projection';
import type { Vec3 } from '@forgeax/engine-math';
import type { MaterialCookProgramContext } from '@forgeax/engine-pack';
import type { ProfileFrameToken, Profiler } from '@forgeax/engine-profiler';
import type * as K from '@forgeax/engine-render-kernel';
import type { ShaderRegistry } from '@forgeax/engine-shader';
import type {
  AssetHandle,
  ClippingOptions,
  Result,
  TaskExecutor,
  UiPaintSource,
} from '@forgeax/engine-types';
import type { RhiCanvasTarget, RhiCaps } from '@forgeax/engine-types/internal/rhi';
import type { AmbientOcclusionData } from './components/ambient-occlusion.js';
import type { DynamicResolutionData } from './components/dynamic-resolution.js';
import type {
  CameraViewData,
  PlanarReflectionData,
  ScreenSpaceReflectionData,
} from './components/index';
import type { SubmittedEditorAssistanceFrame } from './features/editor-assistance/state';
import type { RenderFeature } from './features/plan';
import type {
  PreparedPublishedMeshResidency,
  PublishedMeshPreparation,
  PublishedMeshPreparationOptions,
  PublishedMeshTransferReservation,
  PublishedRenderFrameInput,
  RenderPublicationError,
  RenderPublicationIdentity,
  RenderSceneBounds,
} from './resource-scope';
import type { ExternalTexture, ExternalTextureInput } from './textures/external-texture';
import type { SurfaceDynamicInputFrame } from './water/dynamic-input';
import type { WaterRenderGraphInspection } from './water/inspection';

export {
  type AndroidBackendPolicy,
  type CameraOutputSnapshot,
  type CloudLayerInspection,
  type DebugOverlayBatch,
  type DebugOverlayFailureCode,
  type DebugOverlayInspection,
  type DebugOverlayOutcome,
  type DebugOverlayShader,
  type DepthOfFieldInspection,
  type DepthOfFieldParams,
  type DepthOfFieldRequestFailure,
  type DisplayComposition,
  type EnvironmentInspection,
  type FeatureTextureKey,
  type FeatureTextureObservation,
  type FeatureTextureReadbackResult,
  type FrameCamera,
  type FrameDomainObservation,
  type FrameObservationDomain,
  type FrameObservationInclude,
  type FrameObservationRequest,
  type FramePresentation,
  type FramePresentationPendingReason,
  type IblBindingInspection,
  type InstanceCollectionInspection,
  type LightInspection,
  type LightShaftsInspection,
  type LodOcclusionInspection,
  type LodOcclusionReceiptObservation,
  type MeshMaterialBindingObservation,
  type MeshResidencyPhaseObserver,
  type MotionBlurInspection,
  type RasterPassRequestInspection,
  RENDER_PHASE_CATALOG,
  type ReceivedAssetRefusal,
  type RecordedPipelineReference,
  type ReflectionProbeInspection,
  type RenderDebugOverlay,
  type RendererState,
  type RenderFeatureHostInspection,
  type RenderGraphGenerationAllocationInspection,
  type RenderGraphPassProfilePhase,
  type RenderObservationInspection,
  type RenderOutputInspection,
  type RenderPassCpuIdentity,
  type RenderPreparationSchedule,
  type RenderProfile,
  type RenderResult,
  type RenderSceneInspection,
  type RenderStandardOutputColorInspection,
  type RenderTargetWrite,
  type SsrAdmissionIdentity,
  STANDARD_OUTPUT_TRANSFORM_FEATURE_ID,
  type StandardLightingInspection,
  type StandardLutState,
  type StructuredErrorReceipt,
  type SurfaceAlphaMode,
  type TemporalTargetInspection,
  type TemporalView,
  type TransmissionInspection,
  type TransparencyInspection,
  type VolumeTimingObservation,
} from '@forgeax/engine-render-kernel';
export type AutoExposureInspection = K.RenderAutoExposureInspection;
export type DynamicGeometryPrepareInput = K.DynamicGeometryPrepareInput<World>;
export type RenderWorldLease = RenderReadLease;
export type CameraSnapshot = K.CameraSnapshotCore & {
  readonly world: Float32Array;
  readonly position: Vec3;
  readonly clipping?: ClippingOptions;
  readonly planarReflection?: Omit<PlanarReflectionData, 'target'>;
  readonly view?: CameraViewData;
  readonly dynamicResolution?: DynamicResolutionData;
  readonly ambientOcclusion?: AmbientOcclusionData;
  readonly screenSpaceReflection?: ScreenSpaceReflectionData;
};
export interface FrameDrawCommonOptions {
  readonly sampleTimeSeconds?: number;
  readonly targetWrite?: K.RenderTargetWrite;
  readonly displayComposition?: K.DisplayComposition;
  readonly temporalReset?: boolean;
  readonly profileFrame?: ProfileFrameToken;
  readonly geometryObservation?: true;
  readonly geometryLane?: 'automatic' | 'direct';
}
export interface RenderInspectionOptions<
  K extends keyof RenderInspection = keyof RenderInspection,
> {
  readonly fields?: readonly K[];
  readonly receipt?:
    | {
        readonly frameId: number;
        readonly deviceGeneration: number;
        readonly graphGeneration?: number | undefined;
      }
    | undefined;
}
export interface Renderer {
  captureRenderTargetEnvironment(
    target: K.RenderTarget,
    options: RenderTargetEnvironmentCapture,
  ): Promise<K.RenderResult<K.RenderTargetEnvironmentLease, K.RenderError>>;
  prepareRenderTargetEnvironment(
    target: K.RenderTarget,
  ): Promise<K.RenderResult<K.RenderTargetEnvironmentLease, K.RenderError>>;
  prepareTextureResidency(
    world: World,
    textureHandle: AssetHandle<'texture'>,
  ): Result<void, K.TextureResidencyError>;
  prepareDynamicGeometryPipelines(
    candidates: readonly K.DynamicGeometryCandidate[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<Result<void, K.DynamicGeometryError>>;
  setSurfaceDynamicInput(frame: SurfaceDynamicInputFrame | undefined): void;
  attach(world: World): K.RenderResult<RenderWorldLease, K.RenderError>;
  prepareDynamicGeometry(
    input: DynamicGeometryPrepareInput,
  ): Result<K.DynamicGeometryCandidate, K.DynamicGeometryError>;
  prepareDynamicGeometryCandidates(
    inputs: readonly DynamicGeometryPrepareInput[],
  ): Result<readonly K.DynamicGeometryCandidate[], K.DynamicGeometryError>;
  reservePublishedMeshTransfer(
    bytes: number,
  ): Result<PublishedMeshTransferReservation, RenderPublicationError | K.MeshResidencyError>;
  preparePublishedMeshResidency(
    input: PublishedMeshPreparation,
    inputOwnership?: 'received',
    options?: PublishedMeshPreparationOptions,
  ): Promise<Result<PreparedPublishedMeshResidency, RenderPublicationError | K.MeshResidencyError>>;
  prepareEntityResidency(world: World, entity: import('@forgeax/engine-ecs').EntityHandle): boolean;
  prepareMeshResidency(
    world: World,
    meshHandle: AssetHandle<'mesh'>,
    observePhase?: K.MeshResidencyPhaseObserver,
  ): Result<K.PreparedMeshResidency, K.MeshResidencyError>;
  acceptDynamicGeometry(
    candidate: K.DynamicGeometryCandidate,
    ordering: K.DynamicGeometryOrdering,
  ): Result<K.DynamicGeometryCandidate, K.DynamicGeometryError>;
  acceptDynamicGeometryCandidates(
    candidates: readonly K.DynamicGeometryCandidate[],
    ordering: K.DynamicGeometryOrdering,
  ): Result<readonly K.DynamicGeometryCandidate[], K.DynamicGeometryError>;
  isDynamicGeometryCurrent(candidate: K.DynamicGeometryCandidate): boolean;
  dynamicGeometryReceipt(
    candidate: K.DynamicGeometryCandidate,
  ): K.DynamicGeometryReceipt | undefined;
  cancelDynamicGeometry(
    candidate: K.DynamicGeometryCandidate,
  ): Result<void, K.DynamicGeometryError>;
  retireDynamicGeometry(
    candidate: K.DynamicGeometryCandidate,
  ): Result<void, K.DynamicGeometryError>;
  retireSupersededDynamicGeometry(
    candidate: K.DynamicGeometryCandidate,
    successor: K.DynamicGeometryCandidate,
  ): Result<void, K.DynamicGeometryError>;
  draw(
    input: RenderFrameInput | PublishedRenderFrameInput,
  ): K.RenderResult<FrameReceipt, K.RenderError>;
  drawScheduled?: (
    input: PublishedRenderFrameInput,
    schedule: K.RenderPreparationSchedule,
  ) => Promise<K.RenderResult<FrameReceipt, K.RenderError>>;
  requestObservation?: (
    domains: readonly K.FrameObservationDomain[],
  ) => K.RenderResult<void, K.RenderError>;
  createRenderTarget(
    descriptor: K.RenderTargetDescriptor,
  ): K.RenderResult<K.RenderTarget, K.RenderError>;
  resizeRenderTarget(
    target: K.RenderTarget,
    descriptor: K.RenderTargetDescriptor,
  ): K.RenderResult<void, K.RenderError>;
  createRenderTargetTextureSource(
    target: K.RenderTarget,
    options: K.RenderTargetTextureSourceOptions,
  ): K.RenderResult<K.RenderTargetTextureSource, K.RenderError>;
  requestTargetReadback(
    target: K.RenderTarget,
    request: K.RenderTargetReadbackRequest,
  ): K.RenderResult<K.RenderTargetReadbackTicket, K.RenderError>;
  requestFramebufferSnapshot(
    target: K.RenderTarget,
    request: K.FramebufferSnapshotRequest,
  ): K.RenderResult<K.FramebufferSnapshotTicket, K.RenderError>;
  destroyRenderTarget(target: K.RenderTarget): K.RenderResult<void, K.RenderError>;
  importTexture(
    input: ExternalTextureInput,
  ): Promise<K.RenderResult<ExternalTexture, K.RenderError>>;
  nativeDevice(): K.RenderResult<GPUDevice, K.RenderError>;
  setProfile(profile: K.RenderProfile): K.RenderResult<void, K.RenderError>;
  setOutputColorSpace(colorSpace: K.OutputColorSpace): K.RenderResult<void, K.RenderError>;
  setViewportOutput?: (
    mode: K.ViewportOutputMode,
  ) => K.RenderResult<K.ViewportOutputInspection, K.RenderError>;
  getViewportOutput?: () => K.ViewportOutputInspection;
  readonly clusterLodStreaming?: import('./kernel/ecs-cluster-lod-streaming').EcsClusterLodStreamingController;
  state(): K.RendererState;
  currentDeviceGeneration?: () => number;
  bounds(world: World | RenderPublicationIdentity, entity: number): RenderSceneBounds | undefined;
  inspect<K extends keyof RenderInspection = keyof RenderInspection>(
    options?: RenderInspectionOptions<K>,
  ): Pick<RenderInspection, K>;
  requestViewportHit?: (
    request: K.ViewportHitRequest,
    signal?: AbortSignal,
  ) => Promise<K.ViewportHitResult>;
  observeGeometry?: (receipt: FrameReceipt) => Promise<K.GeometryObservation>;
  observe(
    receipt: FrameReceipt,
    request: K.FrameObservationRequest,
  ): Promise<K.RenderResult<FrameReceiptObservation, K.RenderError>>;
  subscribe(listener: (event: RendererEvent) => void): () => void;
  releaseSurface(): K.RenderResult<void, K.RenderError>;
  restoreSurface(): K.RenderResult<void, K.RenderError>;
  recover(): Promise<K.RenderResult<void, K.RenderError>>;
  dispose(): Promise<K.RenderResult<void, K.RenderError>>;
}
export type RendererEvent =
  | (Readonly<Record<'previous' | 'current', K.RendererState>> & { readonly kind: 'state-changed' })
  | { readonly kind: 'error'; readonly error: K.RenderError }
  | (Readonly<Record<'frameId' | 'deviceGeneration', number>> & {
      readonly kind: 'frame-submitted';
      readonly graphGeneration?: number;
      readonly receipt: FrameReceipt;
    });
export type FrameReceipt = K.FrameReceiptCore<
  SubmittedEditorAssistanceFrame,
  ProfileFrameToken,
  RhiCaps['backendKind']
>;
export type RenderFrameInput = (
  | { readonly source: RenderWorldLease; readonly camera?: K.FrameCamera }
  | { readonly source: null; readonly camera?: never }
) &
  FrameDrawCommonOptions & { readonly fixedStep?: number };
export type MaterialDrawObservation = Readonly<
  Record<'entityKey' | 'submeshIndex' | 'materialHandle', number>
> & {
  readonly pipeline: K.RecordedPipelineReference;
  readonly program: Readonly<Record<'pass' | 'specializationKey' | 'artifactHash', string>> & {
    readonly context: MaterialCookProgramContext;
    readonly address: 'direct';
  };
  readonly publication: Pick<
    MaterialRenderProjection,
    'materialGuid' | 'publicationGeneration' | 'specializationKey' | 'artifactHash'
  >;
  readonly worldIdentity: string;
  readonly sourceRevision?: number;
};
export type DrawObservation = K.DrawObservationCore<MaterialDrawObservation>;
export type FrameReceiptObservation = K.FrameReceiptObservationCore<MaterialDrawObservation>;
export type RenderInspection = K.RenderInspectionCore<
  ReturnType<ShaderRegistry['programTemplateInspection']>,
  RhiCaps,
  WaterRenderGraphInspection
>;
export interface RenderTargetEnvironmentCapture {
  readonly prepareFace: (
    layer: number,
  ) => RenderTargetEnvironmentFace | Promise<RenderTargetEnvironmentFace>;
  readonly onFaceSubmitted?: (layer: number, receipt: FrameReceipt) => void;
  readonly blurSigma?: number | undefined;
}
export type RenderTargetEnvironmentFace = Omit<
  Extract<RenderFrameInput, { source: RenderWorldLease }>,
  'targetWrite'
> &
  Pick<K.RenderTargetWrite, 'clearColor' | 'clearDepth' | 'clearStencil'>;
export interface ReceivedWorldSystems {
  reconcile(): void;
  dispose(): Promise<void> | undefined;
}
export type InstallReceivedWorldSystems = (
  world: import('@forgeax/engine-ecs').World,
  assets: import('@forgeax/engine-assets-runtime').AssetRegistry,
) => ReceivedWorldSystems;
export type RendererOptions = K.RendererOptionsCore<
  TaskExecutor,
  UiPaintSource,
  RenderPublicationIdentity,
  RenderFeature<unknown>,
  InstallReceivedWorldSystems,
  import('./water/kernel-water').CreateKernelWater,
  Profiler,
  RhiCanvasTarget
>;
