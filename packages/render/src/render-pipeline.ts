import type { CloudShadowSpatialLayout } from './cloud/lighting/shadow-spatial-layout';
import { surfaceTextureView } from './record/surface-views';
// @forgeax/engine-render - typed render-pipeline topology contract.
//
// `RenderPipeline` is the typed topology contribution used by the Standard host.
// The host owns the single active pipeline identity and its lifecycle; producers
// contribute graph declarations through this interface instead of publishing a
// second renderer authority.
//
// Naming note (requirements line 155): `RenderPipeline` here is the forgeax engine
// concept name. The RHI GPU `RenderPipeline` handle (`@forgeax/engine-rhi`) is a
// separate, internal opaque-handle type distinguished by module path (AGENTS.md RHI
// form rules - "opaque handles distinguished by module path"); it is not exposed to
// AI users. Files importing both alias the RHI one locally.
//
// Pipelines declare topology once through a typed builder. The renderer compiles,
// executes, retires, finishes, and submits the resulting graph.

import type {
  ColorValueDomain,
  GraphAccess,
  GraphBuffer,
  GraphResourceResolver,
  GraphTexture,
  GraphTextureDescriptor,
  GraphTextureView,
  GraphTextureViewDescriptor,
  ImportedTextureDescriptor,
  RenderGraphBuilder,
  RenderGraphError,
  RenderGraphFrame,
} from '@forgeax/engine-render-graph';
import type {
  BindGroup,
  Buffer,
  RenderBundleEncoderDescriptor,
  RhiCaps,
  RhiError,
  RhiRenderPassEncoder,
  RenderPipeline as RhiRenderPipeline,
  Texture,
  TextureFormat,
  TextureView,
} from '@forgeax/engine-rhi';
import { ok, type Result } from '@forgeax/engine-types';
import type { CloudShadowFormat } from './cloud/lighting/shadow-format';
import type { Tonemap } from './components/camera';
import type { DepthOfFieldSide } from './components/depth-of-field';
import type { DirectionalShadowFilterLabel } from './components/directional-shadow-filter';
import type { RenderError } from './errors/render';
import type { RenderFeatureTargetKind } from './features/targets';
import type { RenderFeaturePlacement } from './features/types';
import type { GpuDrivenGraphProjection } from './gpu-driven/production-raster';
import type { ShadowViewGraphProjection, ShadowViewIdentity } from './gpu-driven/shadow-views';
import {
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
} from './gpu-texture-usage';
import type { RenderExtent } from './pipeline/render-extent';
import type { StandardTopologyInputValue } from './pipeline/standard-lighting/topology';
import { STANDARD_POST_STAGE_NAMES, type StandardProfile } from './pipeline/standard-profile';
import type { SurfaceProfile } from './record/render-context';
import type { FrameObservationDomain, RenderPipelineContext } from './render-contract';
import type { ShadowDepthLayers } from './shadow-depth-layers';
import type { SsrSpatialAdmission } from './ssr/admission';
import type { TransmissionDemand } from './transmission/projection';
import type { VolumetricFogLightKind } from './volume/capability';

export type { RenderPipelineContext } from './render-contract';

export type RenderColorDomain = 'linearHdr' | 'linearLdr' | 'displayEncoded';

/** Backend admission inputs used by the existing Render candidate owner. */
export interface DirectionalShadowBackendAdmissionInput {
  readonly backendKind: 'webgpu' | 'wgpu-webgl2' | 'null';
  readonly requested: 'off' | DirectionalShadowFilterLabel;
  readonly candidate: 'accepted' | 'failed';
  readonly lastKnownGood?: DirectionalShadowFilterLabel | undefined;
}

/** Bounded, truthful Directional effective-profile projection. */
export interface DirectionalShadowBackendAdmission {
  readonly requested: 'off' | DirectionalShadowFilterLabel;
  readonly effective: 'off' | DirectionalShadowFilterLabel | 'rhi-null-structural';
  readonly status: 'accepted' | 'fallback' | 'rejected';
  readonly fallbackReason?: 'webgl2-unsupported' | 'rhi-null-structural' | 'candidate-failed';
  readonly lastKnownGood: boolean;
  readonly pixelEvidence: 'available' | 'not-available';
}

/**
 * Resolve a Directional profile only after the selected production candidate
 * has been admitted. RhiNull retains structural admission;
 * capable candidate failure retains a compatible LKG and never silently maps
 * a failed PCSS request to PCF.
 */
export function resolveDirectionalShadowBackendAdmission(
  input: DirectionalShadowBackendAdmissionInput,
): DirectionalShadowBackendAdmission {
  const { requested, backendKind, candidate, lastKnownGood } = input;
  if (requested === 'off')
    return {
      requested: 'off',
      effective: 'off',
      status: 'accepted',
      lastKnownGood: false,
      pixelEvidence: 'not-available',
    };
  if (backendKind === 'null')
    return {
      requested,
      effective: 'rhi-null-structural',
      status: 'fallback',
      fallbackReason: 'rhi-null-structural',
      lastKnownGood: false,
      pixelEvidence: 'not-available',
    };
  if (candidate === 'accepted')
    return {
      requested,
      effective: requested,
      status: 'accepted',
      lastKnownGood: false,
      pixelEvidence: 'available',
    };
  return {
    requested,
    effective: lastKnownGood ?? requested,
    status: 'rejected',
    fallbackReason: 'candidate-failed',
    lastKnownGood: lastKnownGood !== undefined,
    pixelEvidence: 'available',
  };
}

export interface ToneOutputContract {
  readonly input: RenderColorDomain;
  readonly toneMapped: boolean;
  readonly mapped: 'linearLdr';
  readonly finalCapture: 'displayEncoded';
  readonly exposureStage: 'linearHdr' | 'none';
}

export type RenderPostStageName = (typeof STANDARD_POST_STAGE_NAMES)[number];
export type RenderPostDomainStage = readonly [
  RenderPostStageName,
  ColorValueDomain,
  ColorValueDomain,
];

/**
 * Single post-stage domain contract shared by the Standard lighting lanes.
 * The selected scene domain for transparent geometry is explicit; every later
 * stage follows the same linear blend, output-transform, anti-alias, post-effect, and present sequence.
 */
export function resolvePostColorDomainContract(
  sceneDomain: 'linear-ldr' | 'linear-hdr',
): readonly RenderPostDomainStage[] {
  const scene: ColorValueDomain = sceneDomain;
  const [transparentBlend, bloom, outputTransform, fxaa, postEffect, present] =
    STANDARD_POST_STAGE_NAMES;
  return [
    [transparentBlend, scene, scene],
    [bloom, 'linear-hdr', 'linear-hdr'],
    [outputTransform, scene, 'display-encoded'],
    [fxaa, 'display-encoded', 'display-encoded'],
    [postEffect, 'display-encoded', 'display-encoded'],
    [present, 'display-encoded', 'display-encoded'],
  ];
}

/**
 * Describe the built-in output stages without moving color-domain policy into
 * a mode name. Tone-enabled cameras render HDR, apply exposure and the
 * selected curve in the fullscreen pass, then reach the encoded surface.
 */
export function resolveToneOutputContract(tonemap: Tonemap): ToneOutputContract {
  const toneMapped = tonemap !== 'none';
  return {
    input: toneMapped ? 'linearHdr' : 'linearLdr',
    toneMapped,
    mapped: 'linearLdr',
    finalCapture: 'displayEncoded',
    exposureStage: toneMapped ? 'linearHdr' : 'none',
  };
}

type VolumeExtent3D = { readonly width: number; readonly height: number; readonly depth: number };

/** Stable facts that may change graph topology and therefore its compiled identity. */
export interface RenderPipelineTopology {
  /** Optional debug visualization topology bucket; absent in normal lit mode. */
  readonly viewportOutput?:
    | import('./viewport-output-contract').ViewportOutputTopologyBucket
    | undefined;
  /** Renderer-derived ordinary material depth bindings; changes rebuild the view graph. */
  readonly materialSceneDepth?: boolean | undefined;
  /** Derived from the active fullscreen declarations, never authored twice in pipeline config. */
  readonly preTemporalEffects?: readonly string[];
  readonly hdrOutputEffects?: readonly string[];
  readonly subsurface?: { readonly quality: 'low' | 'high' };
  /** One producer/reader layout for the entire Deferred view. */
  readonly compactGbuffer?: import('@forgeax/engine-types').CompactGBufferLayout;
  /** Optional receiver attachment for the inputs outside the fixed A-D record. */
  readonly compactReceiver?: 'channels' | 'context' | 'geometry';
  readonly forwardDirectionalShadow?: import('./pipeline/forward-shadow-admission').ForwardShadowAdmission;
  readonly forwardContactShadows?: boolean;
  readonly forwardCapsuleShadows?: boolean;
  readonly deferredCapsuleShadows?: boolean;
  readonly projectedDecals?: import('./decals/graph').ProjectedDecalTopology;
  readonly pipelineId: string;
  /** Same per-view admission catalog authorization and stock Standard graph production. */
  readonly sceneDataAdmission?: import('./temporal/scene-data').StandardSceneSurfaceAdmission;
  readonly sceneDataBindings?: readonly import('./temporal/scene-data').SceneDataSurfaceBinding[];
  readonly standardProfile?: StandardProfile | undefined;
  readonly config: import('@forgeax/engine-types').RenderPipelineAsset['config'];
  /**
   * The record stage had no Camera and injected the synthetic clear-only
   * snapshot.  Keep that fact explicit so a normal no-tone Camera still uses
   * the float Output Transform while the empty-scene contract can write its
   * clear directly to the surface.
   */
  readonly clearOnly?: boolean | undefined;
  /** Selected atmosphere requires the graph-owned sky producer and background. */
  readonly atmosphere?: boolean | undefined;
  /** Explicit background-only Atmosphere; materials and IBL do not consume it. */
  readonly atmosphereBackgroundOnly?: boolean | undefined;
  readonly perPixelAtmosphereTransmittance?: boolean;
  /** Finite-depth distance / exponential-height fog; no volume history. */
  readonly analyticFog?: boolean | undefined;
  /** Whether Standard main draws carry the producer-owned fallback MRT. */
  readonly deferredLightProbes?: true;
  readonly reflectionFallback?:
    | {
        readonly enabled: boolean;
        readonly localProbes?: true;
      }
    | undefined;
  readonly surface: {
    readonly width: number;
    readonly height: number;
    readonly storageFormat: import('@forgeax/engine-rhi').TextureFormat;
    readonly viewFormat: import('@forgeax/engine-rhi').TextureFormat;
    readonly profile?: SurfaceProfile | undefined;
  };
  /** Renderer-owned immutable dimensions for Standard graph consumers. */
  readonly extent?: RenderExtent;
  readonly camera: Pick<
    RenderPipelineContext['camera'],
    | 'postProcessing'
    | 'tonemap'
    | 'antialias'
    | 'bloom'
    | 'bloomQuality'
    | 'bloomIntensity'
    | 'dynamicResolution'
  > & {
    readonly bloomPrefilter?: true;
    /** Shape-only DoF admission; optical values remain per-frame UBO data. */
    readonly depthOfField?:
      | {
          readonly blurSide: DepthOfFieldSide;
          readonly useNear: boolean;
          readonly useFar: boolean;
        }
      | undefined;
    /** Shape-only barrel admission; numeric mapping stays per-frame data. */
    readonly barrelDistortion?: boolean | undefined;
    /** Vignette and grain after tone mapping. */
    readonly lensEffects?: boolean | undefined;
    /** Scene color fringe before Bloom and tone mapping. */
    readonly chromaticAberration?: boolean | undefined;
    readonly lensFlare?: boolean | undefined;
    /** Sun shafts added to linear HDR before temporal resolve. */
    readonly lightShafts?: boolean | undefined;
    /** True selects a screen-space silhouette. The HDR outline carries its largest jump. */
    readonly outline?:
      | boolean
      | { readonly kind: 'distance-field'; readonly firstStep: number }
      | undefined;
    readonly editorAssistance?: boolean | undefined;
    readonly editorOutline?: boolean | undefined;
  };
  /** Frame-stable Standard output policy; no raw RHI handles enter topology. */
  readonly output?: {
    readonly autoExposure: boolean;
    /** The UE histogram consumes the half-resolution scene color lattice. */
    readonly autoExposureHalfRes?: boolean;
    /** Camera-owned Bradford white balance is part of the same output pass. */
    readonly whiteBalance?: boolean;
    readonly temperature?: number;
    readonly tint?: number;
    readonly colorLut: boolean;
    readonly colorLutStrength: number;
    readonly lutSourceKey?: string;
    readonly lutSize?: number;
  };
  /** Detached spatial SSR admission; graph resources remain renderer-owned. */
  readonly ssr?: SsrSpatialAdmission | undefined;
  readonly inlineSsr?: true;
  readonly temporal?: {
    readonly taa: boolean;
    readonly motionBlur: boolean;
  };
  readonly shadow: {
    readonly directional:
      | 'disabled'
      | {
          readonly mapSize: number;
          readonly cascadeCount: 1 | 2 | 3 | 4;
          /**
           * `false` omits the GPU-driven static cascade layer, its passes and
           * its copy; each cascade rasters every caster. Absent keeps it.
           */
          readonly staticLayer?: false;
          readonly terrainReceivers?: readonly import('./terrain/shadow-family').TerrainShadowReceiver[];
        };
    /** Atlas slots whose owning lights explicitly requested a separate static depth layer. */
    readonly pointStaticMask?: number;
    readonly spotStaticMask?: number;
    readonly spotMapSize: number;
    readonly pointCount: number;
    readonly pointFaceSize: number;
    readonly spotCount: number;
  };
  /**
   * Authored volume topology facts.  Identity/generation/digest are runtime
   * residency facts and deliberately do not participate in graph topology.
   */
  readonly volumetricFog?: {
    readonly enabled: boolean;
    readonly additional?: readonly {
      readonly format: TextureFormat;
      readonly extent: VolumeExtent3D;
    }[];
    readonly lightKind?: VolumetricFogLightKind | undefined;
    readonly lightEntity?: number | undefined;
    readonly pointLightEntity?: number | undefined;
    readonly spotLightEntity?: number | undefined;
    readonly projector?:
      | {
          readonly guid: string;
          readonly generation: number;
          readonly revision: number;
        }
      | undefined;
    readonly format?: TextureFormat | undefined;
    readonly extent?: VolumeExtent3D | undefined;
    /** Renderer-owned froxel grid derived from the compiled surface extent. */
    readonly froxelExtent?: VolumeExtent3D | undefined;
    /** Renderer-owned 2D resolve/history extent derived from the same profile. */
    readonly resolvedExtent?: VolumeExtent3D | undefined;
  };
  readonly lane: {
    readonly compute: boolean;
    /** Storage-texture kernels require an explicit capability, independently of compute. */
    readonly storageTexture?: boolean | undefined;
    readonly storageBuffer: boolean;
    readonly multisample: boolean;
    readonly maxColorAttachments: number;
    readonly primitiveIndex?: boolean;
    readonly maxColorAttachmentBytesPerSample?: number;
  };
  readonly featureTopologySignature: string;
  readonly gpuDrivenTopologySignature: string;
  /** Stable Cluster transport/layout facts; excludes per-frame light payloads. */
  readonly standardLightingTopologySignature?: string | undefined;
  /** Deferred can drop extended lighting reads when the accepted light roster proves they are idle. */
  readonly deferredPcfLighting?: true;
  /** Internal graph fact; renderer callers do not configure transmission demand. */
  readonly transmissionDemand?: TransmissionDemand | undefined;
  /**
   * Full Deferred requires a second lighting-context word for per-pixel custom
   * data: colored Subsurface or the Two-Sided Foliage diffuse-transmission tint.
   */
  readonly extendedLightingContext?: true;
  /** Whether the extracted frame contains a single-layer medium Surface. */
  readonly singleLayerMedium?: boolean | undefined;
  readonly water?: true | undefined;
  readonly waterView?:
    | { readonly kind: 'available'; readonly underwater: boolean }
    | { readonly kind: 'unavailable' };
  /** An opaque material sets `renderState.fog: false`; the forward lane draws it after fog. */
  readonly unfoggedOpaque?: true | undefined;
  /**
   * Resolved weighted blended OIT shape. Present only when the view resolves
   * to `weighted-blended` and at least one transparent draw is eligible;
   * `residual` records the sorted pass for the ineligible draws.
   */
  readonly transparency?:
    | { readonly weightedBlended: true; readonly residual: boolean }
    | undefined;
  /** The view's planned opaque lane; the only Forward/Deferred and late-occlusion authority. */
  readonly opaque: import('./world/pass-plan-systems').OpaquePassPlan;
}

/** Resolve the built-in final-output dither policy from the pipeline asset. */
export function resolveOutputDither(
  config: import('@forgeax/engine-types').RenderPipelineAsset['config'],
): boolean {
  return config?.outputDither ?? true;
}

/** A final writer either has an authored dither value or reads the current view's policy. */
export type OutputDither = boolean | ((frame: RenderPipelineFrame) => boolean);

export function frameOutputDither(dither: OutputDither, frame: RenderPipelineFrame): boolean {
  return typeof dither === 'boolean' ? dither : dither(frame);
}

export interface RenderPipelineFrame extends RenderPipelineContext, RenderGraphFrame {
  readonly editorAssistance?: import('./features/editor-assistance/feature').EditorAssistanceViewPresentation;
  readonly probePlacement?: import('./raytracing/renderer-probe-placement').PreparedProbePlacement;
}

export interface RenderPipelineTarget {
  /** Built-in Scene depth dimensions for the view's sequential before-pass snapshots. */
  readonly currentMaterialDepthExtent?: import('./record/current-material-depth').MaterialDepthExtent;
  readonly texture: GraphTexture;
  readonly view: GraphTextureView;
  readonly format: TextureFormat;
  readonly sampleCount: 1 | 4;
  /** Pure authority of an imported persistent owner; never resolves a frame or allocates. */
  readonly residentView?: () => TextureView | undefined;
  readonly domain?: ColorValueDomain | undefined;
  readonly resolveTarget?: GraphTextureView | undefined;
  /** Exact semantic owner tokens authorized for this physical target. */
  readonly sceneDataBindings?: readonly import('./temporal/scene-data').SceneDataSurfaceBinding[];
}

export function createRenderPipelineTarget(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  label: string,
  descriptor: GraphTextureDescriptor,
  viewDescriptor: GraphTextureViewDescriptor = {},
): Result<RenderPipelineTarget, RenderGraphError> {
  const texture = graph.createTexture(label, descriptor);
  if (!texture.ok) return texture;
  const view = graph.view(texture.value, { label: `${label}.view`, ...viewDescriptor });
  if (!view.ok) return view;
  return ok({
    texture: texture.value,
    view: view.value,
    format: viewDescriptor.format ?? descriptor.format,
    sampleCount: descriptor.sampleCount === 4 ? 4 : 1,
    ...(descriptor.domain === undefined ? {} : { domain: descriptor.domain }),
  });
}

/** Import a single-sampled history surface. Both resolvers follow the frame's current slot. */
export function importHistorySurface(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  label: string,
  descriptor: Pick<ImportedTextureDescriptor, 'format' | 'size' | 'usage' | 'domain'>,
  surface: (frame: RenderPipelineFrame) => {
    readonly texture: Texture;
    readonly view: TextureView;
  },
  viewLabel = `${label}.view`,
): Result<RenderPipelineTarget, RenderGraphError> {
  const texture = graph.importTexture(label, descriptor, (frame) => surface(frame).texture);
  if (!texture.ok) return texture;
  const view = graph.importView(
    texture.value,
    { dimension: '2d', label: viewLabel },
    (frame) => surface(frame).view,
  );
  return view.ok
    ? ok({ texture: texture.value, view: view.value, format: descriptor.format, sampleCount: 1 })
    : view;
}

export function importRenderPipelineSurface(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  topology: RenderPipelineTopology,
): Result<
  { readonly display?: RenderPipelineTarget; readonly storage: RenderPipelineTarget },
  RenderGraphError
> {
  const { storageFormat, viewFormat, profile } = topology.surface;
  const texture = graph.importTexture(
    'surface',
    {
      format: storageFormat,
      size: 'surface',
      // The imported surface is the final encoded endpoint.  Keeping this
      // semantic fact on the graph resource lets detached inspection project
      // from the compiled graph instead of re-inferring it from format names.
      domain: 'display-encoded',
      usage:
        GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
        (profile?.kind === 'raw-only' ? 0 : GPU_TEXTURE_USAGE_COPY_SRC),
      viewFormats: [
        ...(profile?.viewFormats ?? (storageFormat === viewFormat ? [] : [viewFormat])),
      ],
    },
    (frame) => frame.outputTarget().texture,
  );
  if (!texture.ok) return texture;
  const display =
    profile?.hasDisplayEndpoint === false
      ? undefined
      : graph.importView(
          texture.value,
          { label: 'surface.display', format: viewFormat },
          (frame) => frame.outputTarget().view,
        );
  if (display !== undefined && !display.ok) return display;
  const storage = graph.importView(
    texture.value,
    { label: 'surface.storage', format: storageFormat },
    (frame) => {
      if (storageFormat === viewFormat) return frame.outputTarget().view;
      return surfaceTextureView(
        frame.runtime,
        frame.outputTarget().texture,
        storageFormat,
      ).unwrap();
    },
  );
  if (!storage.ok) return storage;
  const surfaceTarget = (view: GraphTextureView, format: TextureFormat): RenderPipelineTarget => ({
    texture: texture.value,
    view,
    format,
    sampleCount: 1,
    domain: 'display-encoded',
  });
  return ok({
    ...(display === undefined ? {} : { display: surfaceTarget(display.value, viewFormat) }),
    storage: surfaceTarget(storage.value, storageFormat),
  });
}

export interface RenderPipelineFeatureTarget {
  /** Optional semantic alias when a pipeline exposes multiple color roles. */
  readonly name?: string;
  readonly kind: RenderFeatureTargetKind;
  readonly texture: GraphTexture;
  readonly view: GraphTextureView;
  readonly resolveTarget?: GraphTextureView | undefined;
  readonly format: TextureFormat;
  readonly sampleCount: 1 | 4;
}

export interface RenderPipelineGpuDrivenSourcePreparation {
  isCurrent(): boolean;
  pipelineRequests(): Iterable<() => boolean>;
  prepareBundles(
    input: import('./gpu-driven/source-raster-bundles').SourceRasterPassBindings,
  ): Generator<void, Result<void, RhiError>>;
}

export interface RenderPipelineGpuDrivenTarget {
  readonly format: TextureFormat;
  readonly sampleCount: 1 | 4;
  readonly additionalColorFormats?: readonly TextureFormat[];
  /** Reserve the two-phase HZB occlusion path; see `addLateOcclusion`. */
  readonly lateOcclusion?: boolean;
}

export interface RenderPipelineGpuDrivenProjection {
  /** Actual indirect work bound to this ordinary camera. */
  readonly currentCameraWork?: () => boolean;
  readonly recordCameraOcclusion?: (
    graph: RenderGraphBuilder<RenderPipelineFrame>,
    inputs: {
      readonly depth: GraphTextureView;
      readonly view: GraphBuffer;
      readonly width: number;
      readonly height: number;
      readonly multisampled: boolean;
    },
  ) => Result<void, RenderGraphError>;
  readonly retainIndirectBundles?: boolean;
  /** @internal Stage prospective classes through this graph's actual Pass jobs. */
  readonly prepareSource?: (
    source: GpuDrivenGraphProjection,
    graphCurrent: () => boolean,
  ) => Generator<void, Result<RenderPipelineGpuDrivenSourcePreparation, RhiError>>;
  readonly accesses: readonly GraphAccess[];
  /** @internal Register actual graph pass facts without drawing or changing visibility. */
  readonly registerPipelinePreparation?: (
    formats: readonly TextureFormat[],
    filter?: RenderPipelineGpuDrivenFilter,
    fragmentEntryPoint?: string,
    coverageOnly?: boolean,
    sampleCount?: 1 | 4,
    seededDepth?: boolean,
    opaqueDepthPrimed?: boolean,
  ) => void;
  /** @internal Poll the registered real PSOs before any graph pass is encoded. */
  readonly preparePipelines?: (
    entries?: import('./record/frame-snapshot').DrawRows,
    artifacts?: ReadonlyMap<string, import('@forgeax/engine-shader').MaterialShaderArtifact>,
    onPending?: (reason: import('./render-contract').FramePresentationPendingReason) => void,
    materials?: import('./scene/material-dispatch').MaterialFrame,
  ) => boolean;
  /** Live CPU eligibility, before material/view culling; false proves no indirect work. */
  hasWork(filter?: RenderPipelineGpuDrivenFilter, fragmentEntryPoint?: string): boolean;
  encode(
    viewBindGroup: BindGroup,
    pass: RhiRenderPassEncoder,
    resources: GraphResourceResolver,
    frameResources: GpuDrivenStandardPbrFrameResources,
    filter?: RenderPipelineGpuDrivenFilter,
    fragmentEntryPoint?: string,
    /** Select binary coverage for a coverage or depth-writing pass. */
    coverageOnly?: boolean,
    /**
     * `late` draws only the candidates the HZB phase found newly visible.
     * Every other pass draws the full visible set.
     */
    phase?: GpuDrivenDrawPhase,
    /** The loaded depth is the exact prepass raster (see seededDepthRenderState). */
    seededDepth?: boolean,
    /** Main View slot shared with the pass's direct geometry. */
    viewOffset?: number,
  ): void;
  /**
   * Present when the projection reserved two-phase occlusion. The caller adds
   * the late HZB cull after the early geometry produced `pyramid`, then
   * encodes a `late` phase pass. Draws after it see the full visible set.
   */
  readonly addLateOcclusion?: (
    pyramid: GraphTextureView,
  ) => Result<readonly string[], RenderGraphError>;
}

/** Which subset of the GPU-driven visible set an indirect encode draws. */
export type GpuDrivenDrawPhase = 'all' | 'late';

/** Material family selected by a typed scene pass for GPU-driven encoding. */
export type RenderPipelineGpuDrivenFilter =
  | 'opaque'
  | 'opaque-depth-velocity'
  | 'deferred-opaque'
  | 'forward-only-opaque'
  | 'single-layer-medium';

/** Graph-paired inputs available to a single-layer medium Surface pass. */
export interface RenderPipelineSurfaceMediumPair {
  /** The resolved opaque scene color produced by the shared Standard owner. */
  readonly opaqueColor: GraphTextureView;
  /** Raw depth copy is backend-dependent and remains explicit when unavailable. */
  readonly rawDepth:
    | { readonly status: 'available'; readonly view: GraphTextureView }
    | {
        readonly status: 'unavailable';
        readonly reason: 'depth-copy-unavailable';
      };
}
/** Producer-owned Standard PBR resources resolved during graph execution. */
export interface GpuDrivenStandardPbrFrameResources {
  /** Resource generation of the actual scene-index/indirect producer. */
  readonly resourceGeneration?: number;
  /** Called only for a batch actually being recorded; prepares its exact physical binding. */
  prepareMaterialBinding(
    slot: number,
    standardMaterialLayoutIndex?: number,
    program?: string,
  ):
    | {
        readonly group: BindGroup;
        readonly byteOffset: number;
        readonly dynamicOffsetCount?: 0 | 1;
        readonly reflection?: import('./reflection/primitive-bindings').PrimitiveReflection;
      }
    | undefined;
  /** Record the selected material pipeline only when its indirect draw is encoded. */
  recordMaterialPipelineBinding?: (
    slot: number,
    pipeline: RhiRenderPipeline,
    group: BindGroup,
  ) => void;
  /** Frame-global material slots keyed by shared binding and its physical resource class. */
  materialSlotIndicesByBinding: import('./record/fold-buckets').MaterialBindingSlots;
  /** The current pass selects material membership and attachment formats. */
  selectedMaterialSlots?: ReadonlySet<number>;
  colorFormats?: readonly TextureFormat[];
  /** Pass-local depth compare policy shared by direct and scene-index draws. */
  opaqueDepthPrimed?: boolean;
  bundleDescriptor?: RenderBundleEncoderDescriptor;
  sampleCount?: number;
  /** Exact producer-owned numeric Material table consumed by scene-index PBR. */
  readonly sceneMaterialBuffer: Buffer;
  /** Renderer-owned generic Surface page and frame/range metadata. */
  readonly surfaceDynamicInput?: {
    readonly page: Buffer;
    readonly frame: Buffer;
    readonly sharedFrame: Buffer;
    readonly pageBytes: number;
    readonly frameBytes: number;
    readonly sharedFrameBytes: number;
  };
  /**
   * Resolve the complete direct Surface slot-3 closure for one retained draw.
   * The producer validates the stable draw identity and instance count before
   * publishing a bind group; record never derives a frame-row address.
   */
  readonly surfaceDirectInstances?: (input: {
    /** Set false when only native bindings are consumed. Physical membership is always validated. */
    readonly includeMemberIds?: boolean;
    readonly entityKey: number;
    readonly drawItemIndex: number;
    readonly instanceCount: number;
    readonly firstInstanceOrdinal?: number;
    readonly instanceBuffer: Buffer;
    readonly probeBuffer?: Buffer;
    readonly probeOffset?: number;
  }) => Result<
    {
      readonly bindGroup: BindGroup;
      readonly dynamicOffsets: readonly number[];
      readonly frameBase: number;
      /** Public Surface member identities covered by the recorded command. */
      readonly memberIds: readonly string[];
    },
    RhiError
  >;
  /** Frame-local sink fed only by actual Surface draw commands. */
  readonly surfaceSubmissionObservation?: import('./surface/submission-observation').SurfaceSubmissionCandidate;
}

export interface RenderPipelineBuildContext<FrameCtx extends RenderPipelineFrame> {
  /** Shared producer payload selected for this recording; resource shape is compiled separately. */
  readonly waterFluid?: {
    readonly publication: import('./water/fluid-graph').WaterFluidMaterialPublication;
    readonly read: (
      frame: FrameCtx,
    ) => import('./water/fluid-graph').WaterFluidMaterialPublication | undefined;
  };
  readonly getSharedGraphTextureBinding?: (
    name: string,
  ) => { readonly view: GraphTextureView; readonly format: TextureFormat } | undefined;
  readonly nativeInputs?: import('./record/native-graph-inputs').NativeGraphInputs;
  readonly graph: RenderGraphBuilder<FrameCtx>;
  /** Stable identity of the camera/view whose per-view resources are projected into this graph. */
  readonly viewIdentity?: string | undefined;
  /** Prepared Renderer transport; this callback only declares work in the same graph. */
  readonly contributeProbePlacement?: (
    targets: import('./raytracing/probe-placement-graph').ProbePlacementTargets,
  ) => Result<void, RenderPipelineBuildError>;
  readonly contributeDiffuseGi?: (
    targets: import('./raytracing/diffuse-graph').RayDiffuseTargets,
  ) => Result<void, RenderPipelineBuildError>;
  /** Per-frame camera values consumed by optical fullscreen features. */
  readonly camera?: {
    readonly depthOfField?:
      | import('./features/depth-of-field/depth-of-field-params').DepthOfFieldParams
      | undefined;
  };
  /** Optional Standard-only output-domain coverage producer input. */
  readonly targetCoverage?: import('./temporal/target-coverage-attachment').TargetCoverageAttachment;
  /** Explicit receipt-bound color domains requested for this frame. */
  readonly observationCaptureDomains?: readonly FrameObservationDomain[] | undefined;
  /**
   * The single prepared Standard lighting projection for this frame.  The
   * Forward and Deferred adapters consume this value; they never inspect raw
   * light snapshots, cluster config, or capability facts themselves.
   */
  readonly standardLighting?: StandardTopologyInputValue;
  /**
   * Renderer-owned render attachment support comes from live device probes.
   */
  readonly capabilities?: Pick<RhiCaps, 'rgba16floatRenderable' | 'rg16floatRenderable'> &
    Partial<Pick<RhiCaps, 'rg11b10ufloatRenderable'>>;
  /** Renderer-derived cloud shadow size shared by graph allocation and projection. */
  readonly cloudShadowLayout?: CloudShadowSpatialLayout;
  /** Raw size for callers that use the default one-pass ForgeaX filter. */
  readonly cloudShadowResolution?: number;
  /** Device-admitted format shared by both cloud shadow color attachments. */
  readonly cloudShadowFormat?: CloudShadowFormat;
  /** Prepared typed graph resources owned by RenderSystem/RenderFrameState. */
  readonly standardOutput?: {
    readonly autoExposure?: import('./pipeline/standard-output/auto-exposure/gpu').AutoExposureGraphResources;
    readonly colorLut?: import('./pipeline/standard-output/lut-gpu').StandardLutGraphProjection;
  };
  /**
   * Renderer-owned TAA history targets. The graph sees only imported typed
   * targets; opaque RHI handles remain inside RenderFrameState.
   */
  readonly taaHistory?: {
    readonly currentColor: RenderPipelineTarget;
    readonly previousColor: RenderPipelineTarget;
    readonly currentTemporal: RenderPipelineTarget;
    readonly previousTemporal: RenderPipelineTarget;
    readonly currentStability: RenderPipelineTarget;
    readonly previousStability: RenderPipelineTarget;
    /** TAA only; TSR has no flickering history. */
    readonly currentFlicker?: RenderPipelineTarget;
    readonly previousFlicker?: RenderPipelineTarget;
  };
  /**
   * Renderer-owned CloudLayer transport history.  Each pair is backed by the
   * same submit-fenced temporal owner as TAA, while the three attachments keep
   * radiance, transmittance and representative depth in separate typed lanes.
   */
  readonly cloudHistory?: {
    readonly currentRadiance: RenderPipelineTarget;
    readonly previousRadiance: RenderPipelineTarget;
    readonly currentTransmittance: RenderPipelineTarget;
    readonly previousTransmittance: RenderPipelineTarget;
    readonly currentDepth: RenderPipelineTarget;
    readonly previousDepth: RenderPipelineTarget;
  };
  /** Parameters for Deferred water ray and hit-color selection. */
  readonly waterSsr?: { readonly inputParams: GraphBuffer };
  /** Existing TAA scene color is a hit-color source, separate from reflected RGBA history. */
  readonly ssrSceneColorHistory?: RenderPipelineTarget;
  /** No-TAA HDR snapshot written after DoF and before Motion Blur/Bloom/output. */
  readonly ssrSceneColorOutput?: RenderPipelineTarget;
  /** Renderer-owned, prewarmed encoder for one graph mip level. */
  readonly encodeTransmissionMip?: (input: {
    readonly pass: RhiRenderPassEncoder;
    readonly frame: FrameCtx;
    readonly resources: GraphResourceResolver;
    readonly source: GraphTextureView;
    readonly destination: GraphTextureView;
    readonly format: TextureFormat;
    readonly level: number;
  }) => void;
  projectGpuDriven(
    target: RenderPipelineGpuDrivenTarget,
  ): Result<RenderPipelineGpuDrivenProjection | undefined, RenderPipelineBuildError>;
  /**
   * `cameraPyramid` offers the main camera's HZB to the view's caster cull;
   * the frame graph drops it whenever another consumer samples the shadows.
   */
  projectGpuDrivenShadow?(
    identity: ShadowViewIdentity,
    cameraPyramid?: GraphTextureView,
  ): Result<ShadowViewGraphProjection | undefined, RenderGraphError>;
  /** Renderer-owned static shadow layers the graph imports instead of allocating. */
  readonly gpuDrivenShadowDepthLayers?: ShadowDepthLayers;
  readonly shadowDepthLayers?: ShadowDepthLayers;
  /** Resolve a named feature-owned graph texture after its scene producer is projected. */
  getFeatureGraphTextureView?(name: string, viewIdentity: string): GraphTextureView | undefined;
  /** Resolve the storage format paired with a view-scoped feature texture. */
  getFeatureGraphTextureFormat?(name: string, viewIdentity: string): TextureFormat | undefined;
  /** Resolve a feature texture's scoped view and format as one consumer binding. */
  getFeatureGraphTextureBinding?(
    name: string,
    viewIdentity: string,
  ): Readonly<{ view: GraphTextureView; format: TextureFormat }> | undefined;
  /** Resolve all scoped feature graph textures whose names share a stable prefix. */
  getFeatureGraphTextureBindings?(
    prefix: string,
    viewIdentity: string,
    materialSourcesOnly?: boolean,
  ): ReadonlyMap<string, Readonly<{ view: GraphTextureView; format: TextureFormat }>>;
  /** Graph-owned storage and indirect inputs consumed by native Water draws. */
  getWaterMeshGraphAccesses?(): readonly GraphAccess[];
  contributeFeatures(input: {
    readonly targets: readonly RenderPipelineFeatureTarget[];
    readonly semanticTargets?: readonly RenderPipelineTarget[] | undefined;
    readonly namedTargets?: Readonly<Record<string, RenderPipelineTarget>> | undefined;
    readonly standardSurfaceAccesses?: readonly GraphAccess[] | undefined;
    readonly placement?: RenderFeaturePlacement | undefined;
    /** Only this depth view requires the output-lattice camera matrices. */
    readonly unjitteredDepth?: GraphTextureView | undefined;
    /** Project only these identities at this ordered stage. */
    readonly include?: readonly string[] | undefined;
    /** Keep these identities for a later ordered stage. */
    readonly exclude?: readonly string[] | undefined;
    readonly passNames?: readonly string[] | undefined;
    readonly atmosphere?: import('./environment/luts').GraphAtmosphere | undefined;
    readonly waterInfoTargets?:
      | import('./pipeline/standard-build-context').WaterInfoGraphTargets
      | undefined;
  }): Result<void, RenderPipelineBuildError>;
  /** Prepare feature-owned shadow draws and their early compute producers once. */
  contributeShadowFeatures?(): Result<
    import('./features/render-graph-raster').RenderFeatureShadowDraws<FrameCtx> | undefined,
    RenderPipelineBuildError
  >;
  /**
   * Add capture producers before scene consumers; return the optional planar
   * sampled view. The planar mirror records on this view's `shadows`.
   */
  contributeCubeCaptures?(
    environmentCube: import('./environment/ibl').GraphEnvironment | undefined,
    shadows: import('./typed-shadow-passes').TypedShadowTargets,
  ): Result<GraphTextureView | undefined, RenderPipelineBuildError>;
  /** Whether a producer-owned feature is installed for this graph build. */
  hasFeature?(identity: string): boolean;
  /** Attachment requirements of the selected after-tonemap work. */
  readonly afterTonemapOutput?:
    | {
        readonly needsIntermediate: boolean;
        readonly needsOutputDepth: boolean;
        readonly endpointFeatures: readonly string[];
      }
    | null
    | undefined;
  /** Whether a producer-owned feature has executable work at this graph build. */
  hasFeatureWork?(identity?: string, placement?: RenderFeaturePlacement): boolean;
  /** Whether a producer-owned feature has a resolved raster pass this frame. */
  hasFeatureRasterWork?(
    identity: string,
    placement?: RenderFeaturePlacement,
    passName?: string,
    sampledTarget?: string,
  ): boolean;
}

/** Project the six CloudLayer history attachments into feature target aliases. */
export function renderPipelineCloudHistoryTargets(
  input: NonNullable<RenderPipelineBuildContext<RenderPipelineFrame>['cloudHistory']>,
): readonly RenderPipelineFeatureTarget[] {
  const entries: readonly (readonly [string, RenderPipelineTarget])[] = [
    ['cloud-history-radiance-previous', input.previousRadiance],
    ['cloud-history-radiance-current', input.currentRadiance],
    ['cloud-history-transmittance-previous', input.previousTransmittance],
    ['cloud-history-transmittance-current', input.currentTransmittance],
    ['cloud-history-depth-previous', input.previousDepth],
    ['cloud-history-depth-current', input.currentDepth],
  ];
  return entries.map(([name, target]) => ({ name, kind: 'scene-color' as const, ...target }));
}

export type RenderPipelineBuildError = RenderGraphError | RenderError | RhiError;

/**
 * Registrable, installable, hot-swappable render topology.
 *
 * `build` declares resources and passes only. The renderer owns compilation,
 * last-known-good replacement, execution, retirement, and the single frame submit.
 * Feature contributions enter through `contributeFeatures`, so compute-produced
 * buffers and later raster reads remain inside the same typed dependency graph.
 */
export interface RenderPipeline<FrameCtx extends RenderPipelineFrame = RenderPipelineFrame> {
  build(
    context: RenderPipelineBuildContext<FrameCtx>,
    topology: RenderPipelineTopology,
  ): Result<void, RenderPipelineBuildError>;
}
