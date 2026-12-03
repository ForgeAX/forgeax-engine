// @forgeax/engine-runtime - RendererState record stage: frame-snapshot.
// Extracted from render-system-record.ts (feat-20260704 M3/w17, pure move).

import type { RenderReadVersion } from '@forgeax/engine-ecs/projection';
import { vec3 } from '@forgeax/engine-math';
import type {
  BoundRenderGraphResources,
  ResolvedColorTargetDescriptor,
} from '@forgeax/engine-render-graph';
import type {
  BindGroup,
  BindGroupDescriptor,
  BindGroupEntry,
  BindGroupLayout,
  Buffer,
  RhiDevice,
  Texture,
  TextureFormat,
  TextureView,
} from '@forgeax/engine-rhi';
import type { BarrelDistortionMapping } from '../barrel-distortion';
import type { ClusterBinScratch } from '../cluster-binner';
import type { DirectionalShadowQuality } from '../components/directional-shadow-filter';
import type { ShadowMeshReads } from '../device/mesh-changes';
import type { EnvironmentGeneration } from '../environment/generation';
import type { EnvironmentLifecycle } from '../environment/lifecycle';
import type { DepthOfFieldGraphInspection } from '../features/depth-of-field/depth-of-field-inspection';
import type { DepthOfFieldParams } from '../features/depth-of-field/depth-of-field-params';
import type { StagedMotionBlurExecution } from '../features/motion-blur/motion-blur-execution';
import type { GpuBuffer } from '../gpu-resource';
import type { MotionBlurExecutionReceipt } from '../inspection-types';
import type { InstanceBufferCacheKey } from '../instance-buffer-cache';
import type { InstanceProjectionStore } from '../instances';
import type { IblBindingInspection } from '../mesh-material-bindings';
import type { StandardLightingInspection } from '../pipeline/standard-lighting/inspection';
import type { StandardClusterMembershipOwner } from '../pipeline/standard-lighting/membership-owner';
import type { AutoExposureGpuResources } from '../pipeline/standard-output/auto-exposure/gpu';
import type { AutoExposureState } from '../pipeline/standard-output/auto-exposure/state';
import type { StandardLutGpuResources } from '../pipeline/standard-output/lut-gpu';
import type { StandardLutCandidate, StandardLutState } from '../pipeline/standard-output/lut-state';
import type { StandardProfile } from '../pipeline/standard-profile';
import type { PointShadowInspection } from '../point-shadow-inspection';
import type { RenderResourceScope } from '../publication/resource-scope';
import type { FramePresentationPendingReason } from '../render-contract';
import type { RenderSceneSlot } from '../scene/render-scene-types';
import type { SsrSpatialAdmission } from '../ssr/admission';
import type { TemporalGpuState } from '../temporal/gpu';
import type { CpuLodSelection } from './cpu-lod';
import type { GraphBindingViews } from './graph-binding-views';
import type { MaterialBgAssemblyCache } from './material-bg-assembly-cache';

/** CPU transaction metadata staged beside the renderer-owned GPU candidate. */
export interface PendingAutoExposureState {
  readonly state: AutoExposureState;
  readonly generation: number;
  readonly deviceEpoch: number;
  readonly frameId: number;
}

/** CPU POD staged beside the renderer-owned LUT resources until submit. */
export interface PendingStandardLutState {
  readonly state: StandardLutState;
  readonly candidate?: StandardLutCandidate;
  readonly remove: boolean;
  readonly targetGeneration: number;
  readonly deviceEpoch: number;
}
/**
 * Cache identity for a renderer-owned instance collection.
 *
 * A collection can be rebound from one entity to another while retaining the
 * same count, revision, and extraction archetype. The collection id is the
 * owner identity in that case; the entity cache key is only the compatibility
 * fallback for legacy snapshots that predate the collection field.
 */
export function instanceCollectionCacheKey(instance: {
  readonly cacheKey: number;
  readonly collectionId?: number;
  readonly cacheIdentity?: string;
}): InstanceBufferCacheKey {
  if (instance.cacheIdentity !== undefined) return `water:${instance.cacheIdentity}`;
  if (instance.collectionId !== undefined) return `collection:${instance.collectionId}`;
  return `legacy-instance:${instance.cacheKey}`;
}

export type MaterialBindingSources = Pick<
  MaterialSnapshot,
  | 'standardTextureMask'
  | 'emissiveTexture'
  | 'occlusionTexture'
  | 'textureHandles'
  | 'samplerHandles'
> & {
  readonly paramSnapshot?:
    | { readonly transmission?: unknown; readonly displacementMode?: unknown }
    | undefined;
};

/** Source and actual sampled view of one installed Canvas field. */
export interface CanvasFieldBinding {
  readonly local: import('../textures/canvas-texture').CanvasSourceSlot | undefined;
  readonly field: string;
  readonly owner: string;
  readonly id: number;
  readonly publicationKey: string;
  readonly view: TextureView;
}

/** Issued physical bindings and the source facts that keep them current. */
export interface MaterialBgAssemblyCacheEntry {
  /** Empty lit material layouts bind their tables without a dynamic uniform offset. */
  readonly dynamicOffsetCount?: 0 | 1;
  readonly inputs?: MaterialBindingSources;
  /** Ordinary draws resolve these live pixels. Prepared recordings require a pure witness. */
  readonly canvas?: {
    readonly fields: readonly CanvasFieldBinding[];
    readonly schema: MaterialSnapshot['materialParamSchema'];
    readonly defaultSampler: import('@forgeax/engine-rhi').Sampler;
  };

  readonly graphViews?: GraphBindingViews;
  readonly descriptor: BindGroupDescriptor & { readonly entries: readonly BindGroupEntry[] };
  /** Accepted source and physical binding currency, without a frame or old table binding. */
  readonly bindingsCurrent: () => boolean;
  readonly skylightBindingStart: number;
  /** Derived once on first observed hit; cold miss receipts stay detached. */
  iblMaterial?: IblBindingInspection['material'] | null;
  readonly uniformResources: object | undefined;
  readonly material: MaterialSnapshot;
  /** Exact asset versions and resident views used by this shared binding. */
  readonly materialResources: readonly {
    readonly handle: number;
    readonly kind: 'texture' | 'sampler';
    readonly revision: number | undefined;
    readonly view: TextureView | undefined;
  }[];
  /** A closed field roster, or the identity of an open-ended resource provider. */
  readonly preparedTextureDomain?: object | undefined;
  readonly preparedTextures: readonly {
    readonly parameter: string;
    readonly textureView: TextureView | undefined;
    readonly sampler: import('@forgeax/engine-rhi').Sampler | undefined;
  }[];
  readonly materialBgl: BindGroupLayout;
  /** Buffer identity changes when the shared material capacity grows. */
  readonly materialBuffer: Buffer | undefined;
  readonly sceneMaterialBuffer?: Buffer;
  readonly skylightResources: SkylightBindGroupResources;
  /**
   * Only planar-mirroring materials: the capture view and projection buffer this
   * binding was built with. Captures bind their own capture-view buffer, which
   * retires with its view.
   */
  readonly planarReflection?: { readonly view: TextureView | undefined; readonly uniform: Buffer };
  readonly bindGroup: BindGroup;
}

import type { CompiledRenderGraph } from '@forgeax/engine-render-graph';
import type { MaterialRenderState, RenderPipelineAsset } from '@forgeax/engine-types';
import type { MeshGpuHandles } from '../device/gpu-residency';
import type { SkylightBindGroupResources } from '../ibl/skylight-bind-group';
import type { InstanceBufferCacheEntry, InstanceBufferChunks } from '../instance-buffer-cache';
import type { CameraSnapshot, VolumetricFogFrameContext } from '../render-contract';
import type { RenderPipeline as RenderPipelineDef, RenderPipelineFrame } from '../render-pipeline';
import type {
  DispatchEntry,
  MaterialSnapshot,
  PointShadowSnapshot,
  RenderableSnapshot,
  SpotLightSnapshot,
} from '../render-system-extract';
import type { PersistentShadowCasterProjection } from '../scene/render-scene';
import type { ShadowAtlas } from '../shadow-atlas';
import type { TemporalFrameTransaction, TemporalViewHistory } from '../temporal/frame';
import type { VolumetricFogInspection } from '../volume/inspection';
import type { VolumeTemporalSignature } from '../volume/temporal';
import type { DirectionalCascadeCadenceState } from './directional-cascade-cadence';
import type { ShadowRasterLedger } from './shadow-raster-ledger';

/** Renderer-owned GPU cache entry for one object's 160B probe record. */
export interface ProbeBlendBufferCacheEntry {
  generation: number;
  readonly bytes: Uint8Array;
}

/**
 * feat-20260608-create-app-param-surface-trim / M1 / D-8 (q8 user lock):
 * fallback clear color when the world carries no Camera entity. Opaque
 * black `[0, 0, 0, 1]`, replacing the historical
 * `[0.06, 0.06, 0.08, 1.0]` dark-slate sentinel. Single SSOT consumed by
 * the synthetic CameraSnapshot built when `cameras.length === 0`
 * (Case B in `recordFrame`) and read directly by tests
 * (`zero-camera-clear-fallback.test.ts`). AC-05.
 */
export const ZERO_CAMERA_CLEAR_FALLBACK: readonly [number, number, number, number] = [0, 0, 0, 1];

export interface FrameObservationSource {
  readonly texture: Texture;
  readonly descriptor: ResolvedColorTargetDescriptor;
  readonly frameId: number;
  readonly pipelineId: 'forgeax::standard';
  readonly backendId: string;
}

/** Internal test/diagnostic view of one compiled graph color target. */
export interface CurrentGraphTarget {
  readonly name: string;
  readonly texture: Texture;
  /** Stable opaque identity for this RHI handle during the renderer lifetime. */
  readonly textureIdentity: number;
  readonly descriptor: ResolvedColorTargetDescriptor;
  /** RenderSystem-local recording number for the last encoded target frame. */
  readonly recordFrameNumber: number;
  /** Monotonic identity of the compiled graph that owns this texture. */
  readonly graphGeneration: number;
}

const textureIdentities = new WeakMap<object, number>();
let nextTextureIdentity = 1;

export { getOpaqueResourceIdentity } from '../opaque-resource-identity';

/**
 * Project an opaque RHI texture handle to a stable diagnostic identity.
 * RHI handles intentionally expose no serializable fields; object identity is
 * the only valid comparison boundary for a copy-time capture.
 */
export function getTextureIdentity(texture: Texture): number {
  const object = texture as object;
  const existing = textureIdentities.get(object);
  if (existing !== undefined) return existing;
  const identity = nextTextureIdentity++;
  textureIdentities.set(object, identity);
  return identity;
}

export type GraphTargetCaptureReadbackValidation =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code:
        | 'capture-readback-length'
        | 'capture-readback-untouched-sentinel'
        | 'capture-readback-empty'
        | 'capture-readback-non-finite';
    };

/** Validate a mapped color capture in its storage format before decoding. */
export function validateGraphTargetCaptureReadback(input: {
  readonly format: 'rgba8unorm' | 'rgba16float';
  readonly bytes: Uint8Array;
  readonly expectedByteLength: number;
  readonly sentinel?: Uint8Array;
  readonly allowZero?: boolean;
}): GraphTargetCaptureReadbackValidation {
  const { bytes, expectedByteLength, sentinel, allowZero = false } = input;
  if (bytes.byteLength !== expectedByteLength)
    return { ok: false, code: 'capture-readback-length' };
  if (sentinel?.every((value, index) => bytes[index] === value)) {
    return { ok: false, code: 'capture-readback-untouched-sentinel' };
  }
  if (!allowZero && bytes.every((value) => value === 0)) {
    return { ok: false, code: 'capture-readback-empty' };
  }
  if (input.format === 'rgba8unorm') return { ok: true };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let index = 0;
  // Inspect both half-float exponents per word. DataView also preserves
  // little-endian capture semantics for unaligned slices and host byte orders.
  for (; index + 3 < bytes.byteLength; index += 4) {
    const word = view.getUint32(index, true);
    if ((word & 0x7c00) === 0x7c00 || (word & 0x7c000000) === 0x7c000000)
      return { ok: false, code: 'capture-readback-non-finite' };
  }
  if (index + 1 < bytes.byteLength && (view.getUint16(index, true) & 0x7c00) === 0x7c00)
    return { ok: false, code: 'capture-readback-non-finite' };
  return { ok: true };
}

/**
 * Receipt delivered after a selected pass-replay raster pass has encoded.
 * The depth view and target handles are the frame-resolved objects used by
 * the graph; the numeric texture identity is derived by getTextureIdentity.
 */
export interface GraphTargetPassReplayReceipt {
  readonly passName: string;
  readonly executionIndex: number;
  readonly resolvedDepthStencilAttachmentView: TextureView;
  readonly graphGeneration: number;
  readonly targetName: string;
  readonly targetView: TextureView;
  readonly targetTexture: Texture;
  readonly targetTextureIdentity: number;
}

export type GraphTargetPassReplayCallback = (receipt: GraphTargetPassReplayReceipt) => void;

/** Receipt delivered once after a complete selected prefix reaches its boundary pass. */
export interface GraphTargetPassReplayPrefixReceipt extends GraphTargetPassReplayReceipt {
  /** The compiled-order prefix that was replayed. */
  readonly replayPassNames: readonly string[];
  /** The unique depth-bearing raster pass used as the observation anchor. */
  readonly depthAttachmentPassName: string;
  /** The final pass in the selected prefix. */
  readonly observeAfterPassName: string;
  readonly depthAttachmentExecutionIndex: number;
}

export type GraphTargetPassReplayPrefixCallback = (
  receipt: GraphTargetPassReplayPrefixReceipt,
) => void;

/** Internal readback request consumed by the record encoder in the same submit. */
export type GraphTargetCaptureRequest =
  | {
      /** The default preserves the original target-copy request shape. */
      readonly kind?: 'target-copy';
      readonly name: string;
      /** Optional one-shot pass selection for internal graph-target diagnostics. */
      readonly replayPassNames?: readonly string[];
      readonly buffer: Buffer;
      readonly bytesPerRow: number;
      readonly width: number;
      readonly height: number;
      /** Array layer copied from a 2d-array target; defaults to layer zero. */
      readonly layer?: number;
      /** Descriptor contract checked against the resolved target at copy time. */
      readonly expected: {
        readonly format: ResolvedColorTargetDescriptor['format'];
        readonly width: number;
        readonly height: number;
        readonly usage: number;
        /** Optional caller binding; when present it is checked at copy time. */
        readonly identity?: {
          readonly graphGeneration: number;
          readonly recordFrameNumber: number;
          readonly textureIdentity: number;
        };
      };
    }
  | {
      /** Execute selected compiled passes without requesting a target copy. */
      readonly kind: 'pass-replay';
      readonly replayPassNames: readonly string[];
      /** Optional graph target used to validate the selected pass attachment. */
      readonly targetName?: string;
      /** Optional callback invoked after each selected pass encodes. */
      readonly onPassEncoded?: GraphTargetPassReplayCallback;
      /** Optional one-shot callback invoked after the selected prefix boundary encodes. */
      readonly depthAttachmentPassName?: string;
      readonly observeAfterPassName?: string;
      readonly onPrefixEncoded?: GraphTargetPassReplayPrefixCallback;
    };

/** Renderer-private readback request for the Standard fallback MRT. */
export interface ReflectionFallbackReadbackRequest {
  readonly name: string;
  readonly buffer: Buffer;
  readonly bytesPerRow: number;
  readonly width: number;
  readonly height: number;
  readonly expected: {
    readonly format: ResolvedColorTargetDescriptor['format'];
    readonly width: number;
    readonly height: number;
    readonly usage: number;
    readonly graphGeneration: number;
    readonly frameId: number;
    readonly textureIdentity: number;
  };
  encoded: boolean;
}
/** The cameras a recording uses: the authored ones, else the stable fallback. */
export function activeFrameCameras(cameras: CameraSnapshot[]): CameraSnapshot[] {
  return cameras.length === 0 ? [makeZeroCameraFallbackSnapshot()] : cameras;
}

/** Stable internal parameters for clear/UI frames with no authored camera. */
export function makeZeroCameraFallbackSnapshot(): CameraSnapshot {
  // Identity world mat4 so `mat4.invert(world)` yields identity view.
  const identityWorld = new Float32Array(16);
  identityWorld[0] = 1;
  identityWorld[5] = 1;
  identityWorld[10] = 1;
  identityWorld[15] = 1;
  return {
    position: vec3.create(0, 0, 0),
    world: identityWorld,
    fov: Math.PI / 4,
    aspect: 1,
    near: 0.1,
    far: 100,
    // feat-20260613 M6 / w20: synthetic camera defaults to perspective so
    // the CSM extract path stays consistent with the previously-implicit
    // perspective shape (unchanged behavior; explicit field).
    projection: 'perspective',
    orthoLeft: -1,
    orthoRight: 1,
    orthoBottom: -1,
    orthoTop: 1,
    tonemap: 'none',
    exposure: 1.0,
    whitePoint: 4.0,
    antialias: 'none',
    bloom: 'off',
    bloomThreshold: 1.0,
    bloomIntensity: 1.0,
    bloomSmoothWidth: 0.01,
    bloomRadius: 0,
    clearColor: ZERO_CAMERA_CLEAR_FALLBACK,
  };
}

/** A written volume parameter slot and the CPU copy of its payload. */
export interface VolumetricFogParamsSlot {
  readonly slot: 0 | 1;
  readonly buffer: Buffer;
  readonly params: Float32Array;
}

/**
 * Two renderer-owned parameter buffers; only the pending slot is writable.
 * `pending` is promoted to `accepted` only after queue submission succeeds,
 * and `accepted` keeps the payload for degraded-frame restaging.
 */
export interface VolumetricFogParamsState {
  readonly slots: [VolumetricFogParamsSlot | null, VolumetricFogParamsSlot | null];
  pending: VolumetricFogParamsSlot | null;
  accepted: VolumetricFogParamsSlot | null;
}

/**
 * Facts produced while recording one frame. They are cleared before the next
 * recording starts and when device-bound frame state is dropped.
 */
export interface FrameRecordingOutputs {
  /** A display or capture scene graph reached the physical submit barrier. */
  sceneSubmitted: boolean;
  directionalShadowView: TextureView | null;
  spotShadowView: TextureView | null;
  /** Physical outputs projected by typed graph passes for downstream observers. */
  observationSource: FrameObservationSource | undefined;
}

export const emptyFrameRecordingOutputs = (): FrameRecordingOutputs => ({
  sceneSubmitted: false,
  directionalShadowView: null,
  spotShadowView: null,
  observationSource: undefined,
});

export function resetFrameRecordingOutputs(outputs: FrameRecordingOutputs): void {
  outputs.sceneSubmitted = false;
  outputs.directionalShadowView = null;
  outputs.spotShadowView = null;
  outputs.observationSource = undefined;
}

/**
 * Inspection projections published together when a frame is submitted (or a
 * recovery candidate is published) and dropped together with device-bound
 * frame state.
 */
export interface SubmittedFrameInspection {
  readonly forwardShadow?: import('../pipeline/forward-shadow-admission').ForwardShadowInspection;
  readonly viewConfiguration?: import('../render-contract').RenderInspection['viewConfiguration'];
  /** Prepared Standard transport facts. */
  readonly standardLighting: StandardLightingInspection;
  /** Point-shadow atlas budget. */
  readonly pointShadow: PointShadowInspection;
  /** Capsule-shadow admission. */
  readonly capsuleShadow:
    | import('../capsule-shadow/inspection').CapsuleShadowInspection
    | undefined;
  /** Display-view transparency resolution. */
  readonly transparency: import('../oit/view').TransparencyInspection | undefined;
}

/** Color-target lookup minted with an installed compiled graph. */
export interface FrameGraphTargets {
  readonly getColorTargetDescriptor: (key: string) => ResolvedColorTargetDescriptor | undefined;
  readonly getColorTargetView: (key: string) => TextureView | undefined;
  readonly getColorTargetTexture: (key: string) => Texture | undefined;
  readonly graphGeneration: number;
}

/** A compiled graph together with the topology key and target lookup installed with it. */
/** Physical target retention requested at graph construction. Copy buffers stay with their frame. */
export type GraphCaptureLayout = string | readonly ['pass-replay', string | undefined];

export interface InstalledFrameGraph {
  /** Physical operand and preparation authority, shared by Source and recording. */
  readonly nativeResources: BoundRenderGraphResources;
  /** The exact device lifetime which allocated this physical view binding. */
  readonly deviceScope: import('../device/device-scope').DeviceScope | undefined;
  /** The physical pass roster declares the lens stage. */
  readonly hasBarrelDistortionPass: boolean;
  readonly scenePasses: readonly import('./scene-pass-work').ScenePassRequest[];
  /** A fixed Cluster binding or current Forward draw inputs. */
  readonly standardLighting:
    | import('../pipeline/standard-lighting/topology').StandardLightingDeclaration
    | 'current';
  readonly retainedPolicy?: import('./frame-graph-key').RetainedFrameGraphPolicy;
  /** Physical ports of an ordered Standard or premultiplied display, retained by this view until replacement. */
  readonly displayPorts?: import('./display-ports').DisplayPorts;
  /** Imported planar shadow owner used by the ordered physical binding. */
  readonly displayShadowDepthLayers?: import('../shadow-depth-layers').ShadowDepthLayers;
  readonly captureLayout?: GraphCaptureLayout;
  readonly depthOfField?: DepthOfFieldGraphInspection;
  readonly ambientOcclusion?: import('../pipeline/standard-lighting/inspection').AmbientOcclusionViewFacts;
  readonly transmissionBackdrop?: Omit<
    import('../transmission/backdrop').TransmissionBackdropResourceFacts,
    'deviceGeneration' | 'format'
  > & { readonly format: TextureFormat };
  readonly volumetricFogTextures?: import('../volume/resources').VolumetricFogResourceFacts;
  /** An admitted compatible receiver roster can be reused while its Source is inactive. */
  readonly forwardShadowCoverage?: true | undefined;
  readonly forwardDirectionalShadow?:
    | import('../pipeline/forward-shadow-admission').ForwardShadowAdmission
    | undefined;
  readonly atmosphereTransport?:
    | import('../environment/inspection').AtmosphereTransportInspection
    | undefined;
  /** Configuration of the most recent accepted scene recorded by this physical graph. */
  configurationRevision?: number | undefined;
  readonly waterFluidBodyDescriptor?: import('../water/fluid-graph').WaterFluidBodyDescriptorReader;
  readonly prepareGpuDrivenSource?: import('../render-pipeline').RenderPipelineGpuDrivenProjection['prepareSource'];
  readonly scenePipelinePreparations?: readonly import('./scene-pipeline-preparation').ScenePipelinePreparation[];
  /** Pure demand from the same graph's retained shadow target/raster owner. */
  readonly requiresShadowPipelinePreparation?: (
    frame: import('../render-pipeline').RenderPipelineFrame,
    identity: import('../gpu-driven/shadow-views').ShadowViewIdentity,
    includeStaticLayer?: boolean,
  ) => boolean;
  /** Private graph-owned real GPU-driven PSO completion gate. */
  readonly prepareGpuDrivenPipelines?: (
    entries?: DrawRows,
    artifacts?: ReadonlyMap<string, import('@forgeax/engine-shader').MaterialShaderArtifact>,
    onPending?: (reason: import('../render-contract').FramePresentationPendingReason) => void,
    materials?: import('../scene/material-dispatch').MaterialFrame,
  ) => boolean;
  /** Stock pipeline directional views actually projected during this graph build.
   * Absent for custom/legacy graphs: their preparation retains the full capacity. */
  readonly directionalShadowViewCount?: number | 'current';
  readonly directionalShadowWriterPasses?: number;
  readonly graph: CompiledRenderGraph<RenderPipelineFrame>;
  readonly topologyKey: import('./frame-graph-identity').FrameGraphIdentity;
  /** Last prepared-resource replacement imported by this graph; rollback follows the graph. */
  readonly preparedResourceKey?: string;
  readonly targets: FrameGraphTargets;
}

/** A resource can stay readable for retirement after it loses recording authority. */
export function viewGraphDeviceIsCurrent(
  binding: InstalledFrameGraph,
  scope: InstalledFrameGraph['deviceScope'],
): boolean {
  return binding.deviceScope === scope && (scope === undefined || scope.isAlive());
}

/**
 * Per-RendererState mutable frame state.
 *
 * Owned by the `createRendererState` closure; advanced once per
 * `recordFrame` invocation. The `instanceBuffers` map holds the per-entity
 * GPU storage buffers for Instances-bearing entities (cache key = the
 * renderer-owned collection id, with the packed Entity u32 retained only for
 * legacy snapshots); entries are recreated when the `archVersion` bumps or
 * `byteLength` changes.
 *
 * feat-20260518-pbr-direct-lighting-mvp M3 / w14 (AC-17 a): the
 * `warnedZeroLightStandard` flag latches the first-frame warning that
 * fires when the world contains a StandardMaterial entity but zero
 * DirectionalLight entries — once latched the next 100 frames suppress
 * the warning so the AI user is not flooded with repeated noise (charter
 * P3 silent failure -> explicit warning at most once per RendererState
 * lifetime).
 */
export interface RenderFrameState {
  /** Admission for the current ordered display, independent of physical attachments. */
  forwardDisplayReceiver?: InstalledFrameGraph['forwardDirectionalShadow'];
  compactSubsurfaceProfiles?: readonly number[] | undefined;
  /** Opaque identity of this recorder's graph allocation domain. */
  readonly graphResourceOwner: object;
  /** Graph-owned light-texture preparation queued by this view for its shared frame encoder. */
  pendingLightTextureResamples?: import('../prepare/extended-lighting/light-texture-resample').ScheduledLightTextureResample[];
  /** A required non-drawing pipeline request has not completed this record. */
  pipelinePreparationPending?: boolean;
  pipelinePreparationPendingReason?: FramePresentationPendingReason;
  candidatePipelinePreparations?: import('./candidate-pipeline-preparation').CandidatePipelinePreparationOwner;
  /** This view's retained direct-draw phases (bins and transparent order), by consumer. */
  drawPhases?: import('./direct-draw-phase').ViewDrawPhases;
  /** CPU selection storage borrowed by one synchronous geometry pass at a time. */
  geometryPassWorkspace?: import('./main-pass-geometry').GeometryPassWorkspace;
  frameNumber: number;
  materialUboCounters?: {
    -readonly [K in keyof import('../inspection-types').MaterialUniformCacheInspection]: import('../inspection-types').MaterialUniformCacheInspection[K];
  };
  /** Renderer-lifetime render-bundle segment reuse tally across scene passes. */
  renderBundleCounters?: import('./geometry-recording').RenderBundleCounters;
  dynamicResolution?: import('../pipeline/dynamic-resolution').DynamicResolutionController;
  rayDiffuse?: import('../raytracing/renderer-diffuse').RendererRayDiffuse | undefined;
  irradianceField?:
    | import('../raytracing/renderer-irradiance-field').RendererIrradianceField
    | undefined;
  screenProbe?: import('../raytracing/renderer-screen-probe').RendererScreenProbe | undefined;
  bakedField?: import('../raytracing/renderer-baked-field').RendererBakedField | undefined;
  probePlacement?:
    | import('../raytracing/renderer-probe-placement').RendererProbePlacement
    | undefined;
  probePlacementFrame?:
    | import('../raytracing/renderer-probe-placement').PreparedProbePlacement
    | undefined;
  /** Actual Surface commands staged for the renderer-owned submission fence. */
  surfaceSubmissionObservation:
    | import('../surface/submission-observation').SurfaceSubmissionCandidate
    | undefined;
  /** Last successful Motion Blur compute execution; failed submits retain the prior receipt. */
  motionBlurExecution?: MotionBlurExecutionReceipt;
  /** This frame's Motion Blur receipt, staged for RenderCommit; `receipt: undefined` clears the last one. */
  stagedMotionBlurExecution?: StagedMotionBlurExecution;
  /** Final-submit Standard IBL binding-chain receipt for this frame. */
  iblBindings?: import('./ibl-binding-observation').IblBindingObservation;
  /** Physical AO region requested inside the no-storage Cluster texture. */
  standardClusterTextureExtent?:
    | import('../pipeline/standard-lighting/texture').StandardClusterTextureExtent
    | undefined;
  gtaoHistory?: import('../pipeline/gtao-history').GtaoHistory | undefined;
  gtaoCandidateHistory?: RenderFrameState['gtaoHistory'];
  /** Renderer-internal conformance selection; never populated from authored pipeline data. */
  gtaoExecutionOverride?: 'fragment' | 'compute' | undefined;
  /** Current selected view's Standard surface producer admission for stock graph validation. */
  standardSceneSurfaceAdmission?:
    | import('../temporal/scene-data').StandardSceneSurfaceAdmission
    | undefined;
  /** One-shot internal candidate-preparation fault, scoped to the arming device generation. */
  gtaoCandidatePreparationFailureGeneration?: number | undefined;
  /** Default-off scalar Cluster write receipt for AO conformance measurements. */
  standardClusterWorkConformance?:
    | import('./cluster-work-conformance').ClusterWorkConformanceState
    | undefined;
  /** Demand for the frame-local Standard fallback MRT. */
  reflectionFallbackDemand?: boolean;
  /** Whether the active camera explicitly requested SSR this frame. */
  ssrRequested?: boolean | undefined;
  /** The reflection-fallback projection generation SSR history last admitted. */
  ssrFallbackGeneration?: number | undefined;
  /** Current renderer-owned SSR spatial admission projection. */
  ssrSpatialAdmission?: SsrSpatialAdmission | undefined;
  /** Monotonic compiled-graph identity used by diagnostic readbacks. */
  graphGeneration: number;
  /** The sole transaction that advances temporal history after queue.submit. */
  readonly temporalFrameTransaction: TemporalFrameTransaction;
  graphTargetCapture?: GraphTargetCaptureRequest | undefined;
  /** One-frame producer-owned copy target for fallback MRT readback. */
  reflectionFallbackReadback?: ReflectionFallbackReadbackRequest | undefined;
  /** Last successfully rendered static directional shadow atlas token. */
  directionalShadowCache: DirectionalShadowCache | null;
  /** Latest actual Direct-shadow LOD query; independent of accepted depth. */
  directionalShadowLod?: CpuLodSelection | undefined;
  /** Projection/stale evidence promoted only by the last submitted CPU frame. */
  directionalCascadeCadence?: DirectionalCascadeCadenceState | undefined;
  /**
   * The shadow state this frame's recording staged: the submitted cascade
   * cadence and depth-cache candidate, and the mesh lease it still owns. The
   * Render World light systems commit or release it.
   */
  shadowCandidate?: StagedShadowCandidate | undefined;
  /** Last successfully submitted camera post-process mode. */
  lastSuccessfulBloom: 'off' | 'on';
  /** Bloom record receipts staged by this frame; cleared on abort. */
  bloomFrameReceipts?:
    | { -readonly [K in keyof BloomFrameReceipts]: BloomFrameReceipts[K] }
    | undefined;
  /** Set by a directional shadow pass when this frame refreshed the atlas. */
  directionalShadowCacheRecorded: boolean;
  /** Shadow view hit/miss decisions and draw counts of the staged and last submitted frame. */
  readonly shadowRaster: ShadowRasterLedger;
  viewTargetAllocation?: import('../gpu-driven/resource-allocation').GpuResourceAllocationLedger;
  viewTargetTextures?: import('./view-target-textures').ViewTargetTextures | undefined;
  shadowRasterRows?: import('./shadow-raster-rows').ShadowRasterRows;
  currentOcclusionDepth?:
    | import('../depth-pyramid/current-occlusion').CurrentOcclusionDepth
    | undefined;
  currentTransmissionTargets?:
    | import('../transmission/current-backdrop').CurrentTransmissionTargets
    | undefined;
  weightedTransparencyTargets?:
    | import('../oit/current-targets').CurrentTransparencyTargets
    | undefined;
  ordinaryMaterialDepth?: import('./current-material-depth').CurrentMaterialDepth | undefined;
  shadowDepthLayers?: import('../shadow-depth-layers').ShadowDepthLayers | undefined;
  /** The sole compiled owner for compute, copy, feature, and raster work. */
  compiledFrameGraph: InstalledFrameGraph | null;
  /** One candidate owns all graph facts until the frame submits or rolls back. */
  compiledFrameGraphCandidate?:
    | {
        readonly installed: InstalledFrameGraph;
        readonly previous: {
          readonly installed: InstalledFrameGraph | null;
          readonly graphGeneration: number;
        };
      }
    | undefined;
  /**
   * A compiled graph whose frame did not submit (for example, while its new
   * pipelines were still preparing). The next frame with the same topology key
   * promotes it again instead of compiling an identical graph.
   */
  unsubmittedCompiledFrameGraph?: InstalledFrameGraph | undefined;
  /** DoF graph/params detached at the same successful-submit boundary. */
  depthOfFieldAccepted?:
    | {
        readonly params: DepthOfFieldParams;
        readonly graph: DepthOfFieldGraphInspection;
        readonly deviceGeneration: number;
      }
    | undefined;
  /** A DoF candidate was present when the frame failed to submit. */
  depthOfFieldLastSubmitFailed?: boolean | undefined;
  volumetricFogParams: VolumetricFogParamsState;
  /** Last candidate/accepted volume projection exposed through inspect(). */
  volumetricFogInspection: VolumetricFogInspection;
  /** Accepted volume POD/context retained while a later candidate degrades. */
  /** The submitted fog candidate; the Render World environment systems promote or drop it. */
  volumetricFogCandidate?: import('./volumetric-fog-commit').StagedVolumetricFog | undefined;
  volumetricFogAccepted: import('../render-system-extract').ExtractedVolumetricFog | undefined;
  volumetricFogAcceptedContext: VolumetricFogFrameContext | undefined;
  /** Accepted graph identity and ping-pong slot for temporal volume history. */
  volumetricFogHistoryGraph: CompiledRenderGraph<RenderPipelineFrame> | null;
  volumetricFogHistorySlot: 0 | 1 | null;
  volumetricFogHistorySignature: VolumeTemporalSignature | null;
  readonly retiredCompiledFrameGraphs: Set<CompiledRenderGraph<RenderPipelineFrame>>;
  /** Views and observation outputs projected by the current frame's recording. */
  readonly frameOutputs: FrameRecordingOutputs;
  /** Completed-frame source for the producer-owned fallback MRT. */
  reflectionFallbackObservationSource?: FrameObservationSource | undefined;
  /** Completion fence for the producer-owned fallback row/readback promotion. */
  reflectionFallbackCompletion?: Promise<void> | undefined;
  /** Camera antialias mode for the last successfully submitted graph. */
  lastSuccessfulCameraAntialias: CameraSnapshot['antialias'] | undefined;
  /** Last accepted output-space barrel mapping, promoted with the picture. */
  lastSuccessfulBarrelDistortion: BarrelDistortionMapping | undefined;
  /** Whether the current frame graph was retained from an accepted LKG. */
  barrelDistortionGraphResolution?: 'accepted' | 'retained';
  /** Staged TAA GPU state is promoted only after queue.submit succeeds. */
  temporalGpuState: TemporalGpuState | undefined;
  /** This view's native output parameters survive unrelated graph replacements. */
  standardOutputParameters?: { readonly device: RhiDevice; readonly buffer: Buffer } | undefined;
  /** Device-scoped auto-exposure buffers imported by the Standard graph. */
  autoExposureGpuResources?: AutoExposureGpuResources | undefined;
  /** Candidate auto-exposure buffers; promoted only after queue.submit succeeds. */
  pendingAutoExposureGpuResources?: AutoExposureGpuResources | undefined;
  /** Accepted auto-exposure inspection state; promoted only after submit. */
  autoExposureState?: AutoExposureState | undefined;
  /** Candidate auto-exposure inspection state; cleared on any failed frame. */
  pendingAutoExposureState?: PendingAutoExposureState | undefined;
  /** Prepared ordinary TextureAsset LUT candidate for the Standard graph. */
  standardLutGpuResources?: StandardLutGpuResources | undefined;
  /** Candidate LUT resources; promoted only after queue.submit succeeds. */
  pendingStandardLutGpuResources?: StandardLutGpuResources | undefined;
  /** Accepted LUT inspection state; promoted only after submit. */
  standardLutState: StandardLutState;
  /** Candidate LUT inspection state; cleared on any failed frame. */
  pendingStandardLutState?: PendingStandardLutState | undefined;
  /** Last successful TAA GPU state; candidate replacement stays staged until submit. */
  activeTemporalGpuState: TemporalGpuState | undefined;
  /** Submitted temporal generations retained until their queue fence resolves. */
  readonly retiringTemporalGpuStates: Set<TemporalGpuState>;
  /** The accepted graph currently owns CloudLayer ping-pong history. */
  cloudHistoryActive?: boolean;
  /** Candidate CloudLayer history ownership, promoted only after submit. */
  pendingCloudHistoryActive?: boolean;
  cloudHistoryFormat?: import('../cloud/reconstruction/history').CloudTransportFormat;
  pendingCloudHistoryFormat?: import('../cloud/reconstruction/history').CloudTransportFormat;
  /** The display camera's submit-gated TemporalView history. */
  readonly temporalView: TemporalViewHistory;
  /** Staged environment generation is promoted only after queue.submit succeeds. */
  environmentGeneration: EnvironmentGeneration | undefined;
  /** The prepared GPU-driven frame of this attempt; the Render World scene-row systems commit or abort it. */
  gpuDrivenFrame?: StagedGpuDrivenFrame | undefined;
  /** The stage at which this frame's submission was rejected; cleared by the Render World cleanup. */
  /** Declared Feature work admitted for this view's encoding and submission. */
  viewFeatures?: import('../features/view-feature-work').AdmittedViewFeatures | undefined;
  previousViewFeatures?: import('../features/view-feature-work').AdmittedViewFeatures | undefined;
  /** Current compile provenance; only the successful graph encoder stages its consumption. */
  featureGraphReceipt?:
    | import('../features/graphics-projection').RenderFeatureGraphReceipt
    | undefined;
  /** Graph execution products owned by the Render World submission systems. */
  displaySubmission?: import('../world/display-submission-systems').DisplaySubmission | undefined;
  graphSubmission?: import('../world/graph-submission-systems').GraphSubmission | undefined;
  rejectedStage?: import('../assembly/renderer-frame-transaction').RendererFrameStage | undefined;
  environmentFrame?: import('../environment/frame').SelectedEnvironmentFrame | undefined;
  pendingAtmospherePublish?: (() => void) | undefined;
  readonly environmentLifecycle: EnvironmentLifecycle;
  readonly instanceBuffers: Map<InstanceBufferCacheKey, InstanceBufferCacheEntry>;
  /** Renderer-private World projection receiving record-stage residency facts. */
  readonly instanceCollections?: InstanceProjectionStore;
  /** Stable buffers for renderer-owned collections split by device cap. */
  readonly instanceBufferChunks?: InstanceBufferChunks;
  /** Per-object ProbeBlendRecord buffers; upload is one atomic 160B write. */
  readonly probeBlendBuffers: Map<number, ProbeBlendBufferCacheEntry>;
  /** One renderer-owned record array; each object selects its 256B-aligned lane. */
  deferredLightProbes?: boolean;
  probeBlendRecordBuffer?: GpuBuffer;
  probeBlendRecordBufferCapacity: number;
  /** Packed rows in transit to the current record array. Retired with that array. */
  probeBlendRecordTransfer?: { readonly buffer: GpuBuffer; readonly bytes: Uint8Array };
  /** Last producer revision fully uploaded to the current device buffer. */
  probeBlendRecordProjection?: {
    readonly projection: import('../scene/probe-blend').ProbeBlendBufferProjection;
    readonly device: RhiDevice;
    readonly buffer: GpuBuffer | undefined;
  };
  readonly hdrpClusterBinScratch: ClusterBinScratch;
  /** Immutable stock Cluster membership retained by this view until its numeric inputs change. */
  readonly standardClusterMembership: StandardClusterMembershipOwner;
  /** Device-owned membership binding; layout and device must match the active pipeline. */
  hdrpClusterMembership: {
    readonly device: RhiDevice;
    readonly layout: BindGroupLayout;
    readonly bindGroup: BindGroup;
    /** Cluster buffer identity keeps this group aligned with grown bundles. */
    readonly clusterGridBuffer: Buffer;
  } | null;
  /** Renderer.inspect() projections of the last submitted frame. */
  submittedInspection?: SubmittedFrameInspection | undefined;
  /** Capsule tile binning of the display view in the current frame. */
  capsuleShadowSubmission?:
    | import('../capsule-shadow/inspection').CapsuleShadowSubmission
    | undefined;
  /** True when the HWRT directional shadow pass wrote visibility into `diffuseGiBaseline` this frame. */
  hwrtDirectionalShadowActive?: boolean;
  transientInstanceBuffers: InstanceBufferCacheEntry[];
  warnedZeroLightStandard: boolean;
  /**
   * feat-20260630-equirect-kind-internalized-ibl-declarative-skyligh M3 / w19:
   * once-warn latches for >1 Skylight / >1 SkyboxBackground entity. Fire at most
   * once per RendererState lifetime so the multi-entity warn (which names the
   * winning entity handle, F-8) does not flood the console every frame.
   */
  warnedMultiSkylight: boolean;
  warnedMultiSkybox: boolean;
  /** Once-warn latch for castShadow DirectionalLights beyond the CSM owner. */
  warnedIgnoredDirectionalShadow: boolean;
  /** Once-warn latch for local lights the Standard Cluster dropped over its limit. */
  warnedStandardLocalLightCap: boolean;
  /** Once-warn latch for Cluster entries dropped under the per-cluster cap K. */
  warnedStandardClusterEntryCap: boolean;
  /** The SSR admission failure last reported for a requesting camera; a new failure warns again. */
  warnedSsrUnavailable?: string;
  /** feat-20260531-skybox-env-background M3 / w20: once-warn when camera
   * tonemap is 'none' but a SkyboxBackground entity exists. Skybox needs
   * the HDR render target allocated by the tonemap path; without it the
   * skybox pass is skipped (plan-strategy D-2 NOTE). */
  warnedSkyboxTonemapNone: boolean;
  /**
   * Per-handle warn-once anchor for the missing baseColor-texture fallback,
   * shared by every textured material path (sprite / sprite-lit / standard-pbr
   * / pbr-skin / unlit — feat-20260520-2d-sprite-layer-mvp M-3 / w25 seeded it
   * for sprites; feat-future-pbr-missing-texture-fallback-explicit generalised
   * it to PBR/skin so GLB textures that fail to reach the GPU no longer render
   * silently flat). A `Set<number>` keyed by the raw Handle<TextureAsset> id -
   * the writer fires `console.warn` exactly once per missing texture handle per
   * RendererState lifetime so AI users see a single actionable message without
   * per-frame log flooding. The set lives across frames so the second frame on
   * the same missing handle stays silent (charter P3 explicit failure:
   * warn-once preserves signal / noise floor while structured RhiError below
   * stays per-frame fire).
   *
   * Note on the WeakSet/Set choice: plan-strategy mentions WeakSet but
   * Handle values are numeric brand u32s (not object references), so
   * WeakSet<object> is not applicable; Set<number> gives identical
   * warn-once-per-handle semantics at zero additional cost (charter F1
   * minimal surface; the per-RendererState lifetime cap is the upper
   * bound).
   */
  readonly warnedMissingBaseColorTextureHandles: Set<number>;
  /**
   * feat-20260527-sprite-nineslice M2 / w11 + M4 / w16 (AC-16): once-per-
   * renderable guard for the `nineslice.scale-too-small` metric increment.
   * Keyed by `renderableIndex` so the second frame on the same mis-scaled
   * entity does NOT keep bumping the counter — AI users see one counter
   * tick per offending entity per RendererState lifetime, matching the
   * single-event semantics of the structured fail-fast (charter P3:
   * machine-readable signal, not a per-frame inflation). M4 retired the
   * placeholder console.warn; the increment lands on the per-Renderer
   * EngineMetrics through `runtime.metrics.increment(...)`.
   */
  readonly warnedNineSliceScaleEntities: Set<number>;
  /**
   * feat-20260630-equirect-kind-internalized-ibl-declarative-skyligh M3 / w18:
   * per-handle fire-once anchor for the lazy equirect-to-cubemap projection
   * failure. A `Set<number>` keyed by the raw Handle<EquirectAsset> id - the
   * record arm fires the structured `EquirectProjectionFailedError` exactly
   * once per failed source per RendererState lifetime (the store records
   * `status:'failed'` permanently and never retries, R-2 / AC-09; without this
   * latch the record arm would re-fire the error every frame). The set lives
   * across frames so the second frame on the same failed handle stays silent
   * (charter P3: warn-once preserves signal / noise floor).
   */
  readonly firedEquirectProjectionFailedHandles: Set<number>;
  /**
   * feat-20260622-handle-to-id-allocator-elimination M1 / w3: per-frame
   * bind group caches converted to nested WeakMap chain roots (D-3).
   * Each root is a WeakMap<object, WeakMap<...>> walked by
   * getOrCreateFromChain; the chain depth varies by variant
   * (view-main = 7, mesh = 1, hdrp-unified = 5, skin = 2).
   * Roots are stable between device recoveries and replaced when the renderer
   * swaps to a fresh device. Chain keys are always inner buffer handles, never
   * wrappers (D-3).
   */
  viewBindGroupCache: WeakMap<object, unknown>;
  meshBindGroupCache: WeakMap<object, unknown>;
  /**
   * feat-20260622-handle-to-id-allocator-elimination M1 / w2: per-entity
   * bind group caches scoped by entityKey (packed u32 as number).
   * Outer Map<number, WeakMap<handle, ...>> lets GC collect entries for
   * destroyed entities whose handles are unreachable; per-entity material
   * and instances share the same two-level shape (D-1). The inner WeakMap
   * value is opaque (`unknown`) because `getOrCreateFromChain` walks a
   * variable-depth chain — intermediate handles map to nested WeakMaps and
   * only the final handle maps to the variant->BindGroup leaf Map. Direct
   * readers (HDRP shadow-instances read end) assert the leaf shape locally.
   */
  /** Source entity handle to identity-keyed bindings, owned by this Renderer. */
  readonly materialBgPerEntity: Map<number, WeakMap<object, unknown>>;
  /** Source entity handle to identity-keyed bindings, owned by this Renderer. */
  readonly instancesBgPerEntity: Map<number, WeakMap<object, unknown>>;
  /** Identity-keyed instances BGs shared across entities using the same buffer. */
  readonly instancesBgShared: WeakMap<object, unknown>;
  /** Physical groups and accepted resource bindings for this renderer. */
  readonly materialBgAssemblyCache: MaterialBgAssemblyCache;
  /** Opaque shadow fallback bindings follow physical resources across scene replacement. */
  shadowMaterialBindGroups: WeakMap<object, unknown>;
  /**
   * Post-process bind group cache: nested WeakMap chain root shared by the
   * built-in bloom (bright / blur-H / blur-V / composite), FXAA, and HDRP SSAO
   * (calc / blur) fullscreen passes. Each of these passes samples graph-owned
   * transient render targets (hdrColor / ldrColor / bloom* / ssaoRaw /
   * gbuf0 / hdrDepth); on canvas resize the graph retires the old physical
   * textures and allocates new ones, so the bind group must be rebuilt to
   * reference the new TextureView identity. Keying the cache on the physical
   * TextureView (or `::tex` texture handle for passes that recreate their bound
   * view every frame) makes invalidation automatic: a resized target yields a
   * new key object -> WeakMap miss -> factory rebuild, and dead views are GC'd
   * (same identity-invalidation mechanism as view/mesh caches, D-3). Replaces
   * the pre-fix `pp.*BindGroup === null` single-slot caches that never
   * invalidated on resize and submitted destroyed textures.
   */
  postProcessBgCache: WeakMap<object, unknown>;
  /**
   * Raw handle of the currently installed RenderPipelineAsset (0 = builtin).
   * Installation brands the next candidate topology; the prior compiled graph
   * remains last-known-good until the candidate compiles successfully.
   */
  installedPipelineHandle: number;
  /**
   * Active topology declaration resolved from the pipeline registry.
   */
  activePipeline: RenderPipelineDef;
  /**
   * Install-time config projected into `RenderPipelineTopology.config`.
   */
  installedPipelineConfig: RenderPipelineAsset['config'];
  /** Effective Standard profile for this private view; never renderer author state. */
  cameraStandardProfile?: StandardProfile | undefined;
  /** Per-view viewport debug output resolution when an extension is active; undefined in lit mode. */
  viewportOutputResolution?:
    | import('../viewport-output-contract').ViewportOutputResolution
    | undefined;
  /**
   * The view's Standard install authority. `configured` is the install-time
   * config each camera configuration derives from; `built` the
   * `installedPipelineHandle` whose Feature graph state the view contributed;
   * `cameraConfigured` marks initial admission and `cameraFailure` holds the
   * last reported failure.
   */
  readonly standardInstall: {
    configured: RenderPipelineAsset['config'];
    built: number;
    cameraConfigured: boolean;
    cameraFailure: string;
  };
  /**
   * feat-20260608-cluster-lighting M5 / w20 + M6 / w23 + M5 / w22:
   * once-per-frame fire dedup set for Standard per-frame fail-soft errors. Cleared
   * at the end of each frame so the next frame re-fires if the condition
   * persists. Set<string> keyed by RenderErrorCode literal.
   */
  standardOncePerFrameFired: Set<string>;
  /**
   * feat-20260612-point-light-shadows-urp-hdrp M3 / T-M3-2 (plan-strategy §D-1).
   * Lazily-allocated cube_array shadow atlas owned by the RendererState
   * lifetime. `null` until the first frame whose `lights.pointShadow` is
   * non-empty (zero-shadow scenes never allocate; AC-09). The atlas is
   * disposed by the renderer dispose path; subsequent frames with a non-empty
   * snapshot list re-allocate.
   */
  pointShadowAtlas: ShadowAtlas | null;
  /**
   * feat-20260612-point-light-shadows-urp-hdrp M3 / T-M3-2 (plan-strategy §D-3):
   * per-frame projection of `lights.pointShadow` from the extract stage. The
   * typed point-shadow pass reads this list to drive the 6 x N face iteration.
   * Empty array means the topology declares no point-shadow passes.
   */
  pointShadowSnapshots: readonly PointShadowSnapshot[];
  /**
   * feat-20260622-chunk-gpu-instancing-sprite-tilemap M1 / w4 (D-1):
   * last fold-pass output, computed at `recordFrame` entry from the
   * transparent-sort-ordered dispatch + mode-gate (D-5: only mode 0
   * folds; other modes yield singleton buckets). Currently an
   * observational compute — the drawIndexed swap (1 instanced draw per
   * fold bucket) is the follow-on integration that wires each bucket
   * into the sprite-pass / geometry-pass dispatch loops. The bucket
   * count is the source of truth for `render.instancing.foldedDraws`
   * metric (M3 / w13) — every fold-eligible bucket (bucketSize >= 1
   * under mode 0 AND not bypassed) contributes one increment.
   */
  lastFoldBucketCount: number;
  /**
   * feat-20260625-spot-light-shadow-mapping M2 / w9 (D-2): per-frame projection
   * of `lights.spot` from the extract stage. The typed spot-shadow graph
   * pass reads this list to render each
   * castShadow spot's perspective depth into its `spotShadowDepth` atlas tile
   * (viewport keyed on `shadowAtlasTile`). `recordFrame` writes it before
   * graph execution. Spots with `shadowAtlasTile < 0` (castShadow:false,
   * degenerate direction, or clipped beyond cap 4) are skipped — zero
   * shadow-casting spots means zero spot shadow passes (AC-03).
   */
  spotShadowSnapshots: readonly SpotLightSnapshot[];
  /**
   * Shadow views whose light emits zero radiance this frame (point atlas
   * layers, spot tiles). Their casters are not rastered while dark; the view
   * re-rasters in full on the first frame it emits again.
   */
  darkShadowViews?: { readonly point: ReadonlySet<number>; readonly spot: ReadonlySet<number> };
  /**
   * The shadow params buffer and the retained light roster arrays its last
   * accepted write came from; an unchanged roster skips the rewrite.
   */
  shadowParamsSource?: {
    readonly buffer: unknown;
    readonly point: readonly PointShadowSnapshot[];
    readonly spot: readonly SpotLightSnapshot[];
  };
}

/**
 * feat-20260518-pbr-direct-lighting-mvp M5 / w22.11 (D-2 + D-10 + AC-06):
 * mutable per-frame dispatch counter object owned by `createRendererState`
 * and bumped here at the actual `pass.setPipeline(...)` call site (the
 * only point with both `mat.materialShaderId` and `mesh.layoutProjection` in scope).
 * Unlit / custom shader pipeline dispatch tracked here.
 */
export interface DispatchCounts {
  unlit: number;
}

/**
 * feat-20260531-per-frame-bind-group-cache M1 / w4: per-frame
 * createBindGroup counter. Closure-mutable object aligned with
 * DispatchCounts precedent. Reset in draw(world) entry, bumped on
 * cache-miss createBindGroup calls (M2-M4).
 */
export interface BindGroupCounts {
  createBindGroup: number;
  /**
   * Debug-only: records the variant of every cache-miss BindGroup created via
   * `getOrCreateFromChain` for unit-test observability. Production paths do
   * not read this array.
   */
  keys: string[];
}

/**
 * Successful Bloom record operations staged for the current frame. These
 * counters are promoted only after the shared renderer queue submission.
 */
export interface BloomFrameReceipts {
  readonly uploadCount: number;
  readonly bindGroupCount: number;
  readonly encodeCount: number;
}

export type DrawRows = import('../scene/frame-list').FrameList<ValidatedRenderable>;

/**
 * A renderable resolved against the AssetRegistry for the current frame:
 * its source snapshot, the GPU mesh handles, the row index used to correlate
 * transparent-sort output back to this entry, and an optional per-material
 * renderState override (bug-20260527-renderstate-pipeline-dispatch-gap D-4).
 * Module-scoped so RenderPipelineContext can type `validated` / `validatedOrdered`
 * without a dynamic type escape (was a recordFrame-local interface before F-4).
 */
export interface ValidatedRenderable {
  /** Per-camera hard LOD ranges in original instance order; residency remains source-owned. */
  readonly cpuInstanceLods?: readonly import('./cpu-lod').CpuInstanceLodRun[] | undefined;
  /** Physical source-transform slot, independent of this pass's row index. */
  readonly meshSlot: number;
  /** A fold head writes identity here; captures continue to use meshSlot. */
  readonly foldedMeshSlot?: number | undefined;
  /** Exact source submeshes selected by native batch execution; absent selects the whole mesh. */
  readonly submeshIndices?: readonly number[] | undefined;
  readonly source: RenderableSnapshot;
  /** Current matrix of a placed source during one synchronous recording callback. */
  readonly recordingPose?: import('../scene/captured-transform').RecordingScenePose | undefined;
  /**
   * Scene row the draw was selected from. Consumers address the row's
   * retained facts (draw address, culling bounds, GPU-lane ownership) through
   * it instead of an identity lookup per pass and view.
   */
  readonly sceneSlot?: RenderSceneSlot;
  /** RenderResourceScope that owns the renderable's asset handles and material snapshots. */
  readonly world?: RenderResourceScope | undefined;
  readonly mesh: MeshGpuHandles;
  readonly renderableIndex: number;
  readonly renderState: MaterialRenderState | undefined;
  /**
   * Canonical authored material-variant request folded from the selected
   * pass's `defines` map. Capability axes are merged at the renderer seam;
   * this field carries only the pass-owned selection into record.
   */
  readonly variantSet?: string | undefined;
  /**
   * w10: per-pass stencil reference value folded from
   * {@link DispatchEntry.stencilReference} (draw-call dynamic state). The draw
   * loop calls `pass.setStencilReference(stencilReference ?? 0)` before each
   * draw; `undefined` falls back to the WebGPU default 0 (semantic no-op).
   */
  readonly stencilReference: number | undefined;
}

/**
 * Cross-frame validity token for the directional shadow atlas.
 *
 * The atlas is a render target, not authored state. Keeping its validity
 * token beside the other RenderFrameState caches lets recordFrame skip a
 * static caster submission without teaching the public render-pipeline
 * contract about caching. Every source that can change caster depth is part
 * of the token: world mutation or persistent caster content, selected material resources, graph/target identity, CSM matrices, and each validated caster's
 * resident Mesh publications and actual CPU LOD selection.
 *
 * @internal
 */
export interface DirectionalShadowCache {
  readonly sourceScope: RenderResourceScope;
  readonly worldStateToken: DirectionalShadowWorldState | undefined;
  readonly shadowMaterials?:
    | readonly import('../scene/material-shadow-content').ShadowMaterialContent[]
    | undefined;
  readonly pipelineHandle: number;
  /** Ordinary display records the actual submitted depth allocation. Custom graphs own their layout. */
  readonly depthTarget: Texture | InstalledFrameGraph['topologyKey'] | undefined;
  readonly shadowMapSize: number;
  readonly cascadeCount: number;
  readonly directionalShadowQuality: DirectionalShadowQuality;
  readonly lightViewProj: readonly Float32Array[];
  readonly meshReads: ShadowMeshReads;
  readonly meshEpoch: number;
  readonly lodSelection: object | undefined;
  /** Persistent caster evidence; absent when the frame had no persistent scene. */
  readonly casterContent: PersistentShadowCasterProjection['content'] | undefined;
}

/**
 * ECS state that can change the contents of a directional shadow map.
 *
 * The ECS-owned RenderReadLease is the only render-facing mutation boundary.
 * Its version is intentionally conservative: any published RenderResourceScope change
 * invalidates the cached atlas, while render never reaches through RenderResourceScope for
 * component-clock storage.
 */
export interface DirectionalShadowWorldState {
  readonly worldIdentity: string;
  readonly version: RenderReadVersion;
}

/** Shadow history a recording staged for the Render World light systems. */
export interface StagedShadowCandidate {
  readonly cadence?: DirectionalCascadeCadenceState | undefined;
  readonly cache?: ReturnType<
    typeof import('./directional-shadow-cache').prepareDirectionalShadowCache
  >;
  readonly lease?: import('./directional-shadow-cache').ShadowMeshInput | undefined;
}

/** A prepared GPU-driven frame and, once display recording reached submission, what its commit applies. */
export interface StagedGpuDrivenFrame {
  readonly prepared: import('../gpu-driven/production-raster').PreparedGpuDrivenFrame;
  readonly commit?: {
    readonly shadowGraphGeneration: number | undefined;
    readonly frameNumber: number;
  };
}
