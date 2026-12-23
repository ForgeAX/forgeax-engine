import { type RenderPublicationMessage, RenderPublicationTargetOwner } from './publication/record';
// `Renderer`-compatible adapter over `createKernelRenderer` / `KernelRenderHost`.
// Allows `createApp`, `tools/view` viewports/previews, and full-featured ECS apps (input,
// picking, debug-draw, Cordis plugins, observation readback) to run on the unified RenderKernel
// pipeline without touching legacy `packages/render/src/world/*` or `packages/render-graph`.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, Time, type World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  ANTIALIAS_NONE,
  ANTIALIAS_TSR,
  appliedOutputColorSpace,
  Camera,
  DEFAULT_STANDARD_PROFILE,
  type DynamicGeometryCandidate,
  defaultViewportOutputInspection,
  type FramebufferSnapshotTicket,
  type FrameDomainObservation,
  type FrameReceipt,
  type FrameReceiptObservation,
  getActiveCamera,
  type InstallReceivedWorldSystems,
  isOutputColorSpace,
  isViewportOutputMode,
  MeshRenderer,
  type OutputColorSpace,
  type OutputColorSpaceReport,
  type RenderAblation,
  type RenderError,
  type Renderer,
  type RendererOptions,
  type RenderFeature,
  type RenderFrameInput,
  type RenderProfile,
  type RenderTargetReadbackTicket,
  type RenderWorldLease,
  type SsrAdmissionIdentity,
  type SurfaceDynamicInputFrame,
  type ViewportHitRequest,
  type ViewportHitResult,
  type ViewportOutputInspection,
  type ViewportOutputMode,
  validateRenderProfile,
} from '@forgeax/engine-render';
import type { DebugDrawSource } from '@forgeax/engine-render/debug-draw';
import {
  createViewportHitCapture,
  RenderFeatureRegistrationConflictError,
  renderGraphCompileCount,
  type ViewportHitCapture,
} from '@forgeax/engine-render/internal';
import type { BundlerOptions } from '@forgeax/engine-render/internal/host-contract';
import type { KernelRenderHost } from '@forgeax/engine-render/kernel';
import type {
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
  KernelStandardCameraInput,
  KernelStandardPipelineFrame,
  TextureOrTempId,
} from '@forgeax/engine-render-kernel';
import {
  type AssetDecoderContributionRef,
  err,
  type MaterialAsset,
  ok,
  type Result,
} from '@forgeax/engine-types';
import type { RhiCanvasTarget } from '@forgeax/engine-types/internal/rhi';
import { stagePublicationAssets } from './asset-publication';
import {
  type CreateKernelRendererOptions,
  createKernelRenderer,
  type KernelRuntimeRenderer,
} from './createKernelRenderer';
import { createEngineMetrics } from './engine-metrics-internal';
import { installAssetDecoderContributions } from './install-asset-decoders';
import {
  appendCompatShadowPassNames,
  createCompatInstanceTracker,
  createCompatPublishedMeshResidencyStore,
} from './kernel-compat-extras';
import {
  allocateReadbackTicketSet,
  applyStandardCompatOutputPolicy,
  applyStandardProfileGtao,
  applyStandardProfileOcclusion,
  buildClusterWorkObservationTrace,
  buildStandardOutputWorldOptions,
  CAPTURABLE_COMPAT_GRAPH_TEXTURES,
  type CompatObservationDomain,
  type CompatObservationInclude,
  checkFeatureTextureReadbackBudget,
  clearOptionalPostRenderSurfaceHook,
  collectExecutedCompatPassNames,
  collectWrittenBuilderTextureIds,
  compatFormatBytesPerTexel,
  countTicketSetEntries,
  createBlackUiBackdropWorld,
  createCompatGtaoState,
  createCompatInitialization,
  createCompatKernelReadbackDevice,
  createDebugLineSync,
  createStandardCompatOutputPolicy,
  createSubmissionCompletion,
  createTextureGenerationTracker,
  DEFAULT_STATIC_SHADOW_BUDGET_BYTES,
  estimateTicketSetBytes,
  forwardOptionalHostConfigureStandard,
  getOptionalHostGraphTarget,
  getOptionalHostRhiDevice,
  type InternalBuilderPassDecl,
  type InternalBuilderTextureDecl,
  installBootMaterialShaderManifest,
  isAmbientOcclusionActive,
  isCompatGpuDrivenLane,
  isCompatKernelReadbackBuffer,
  isExplicitProfileAoConfig,
  MAX_UNREAD_VISIBLE_SURFACE_OBSERVATIONS,
  makeKernelCompatError,
  pruneEmptyReceiptTicketSet,
  type ReceiptReadbackTicketSet,
  readEffectiveAmbientOcclusion,
  resolveAblatedViewportSize,
  resolveCompatBackendId,
  resolveDrawTimingStep,
  resolveObservedDomainBuffers,
  resolveObservedTargetAndSnapshotExtras,
  runCompatDisposeSteps,
  submitKernelWorldChecked,
  submitOffscreenTargetPasses,
  syncUiPaintSource,
  trackDisplaySubmission,
  updateExplicitProfileAoState,
  validateCompatStartupBudgets,
  worldHasCamera,
  worldHasVideoSourceProvider,
  wrapCompatPreparedBufferFeature,
} from './kernel-compat-helpers';
import {
  buildCompatCapabilities,
  buildShadowWorkloadObservation,
  type CompatInspectOptions,
  collectShadowCastersMeta,
  countExplicitlyHiddenEntities,
  createCompatInspection,
  hasPublishedPointShadowProgram,
  inspectForwardScreenShadowEligibility,
  readActiveDeferredSsr,
  resolveCameraAntialiasLabel,
  resolveWorldShadowClippingSignature,
  type SsrFormatProbeState,
  worldHasActiveSsr,
} from './kernel-compat-inspection';
import { KernelCompatPublicationReceiver } from './kernel-compat-publication';
import {
  computeEntityWorldBounds,
  createKernelDynamicGeometryController,
  createKernelExternalTextureController,
  createKernelFrameRetentionTracker,
  detectCompactReceiverChannels,
  type EvaluatedPublishedFeatureFeedback,
  encodeNativeTextureReadback,
  evaluatePublishedFeatures,
  freezeDisplayCamera,
  inspectCanvasExtentForDraw,
  type KernelCompatCurrentFrameObservation,
  type NativeSurfaceReadbackCapture,
  observeCurrentCompatFrame,
  validateCompactGbufferScene,
  validateDeferredSubsurfaceScene,
  worldHasIndirectAmbientSource,
} from './kernel-compat-surface-helpers';
import {
  KernelCompatTargetRegistry,
  type PreparedCompatTargetFrame,
  type PreparedDisplayViews,
} from './kernel-compat-targets';
import { createCompatTemporalTracker } from './kernel-compat-temporal';
import { createCompatTimingRetentionController } from './kernel-compat-timings';
import { createKernelCompatVolumetricTracker } from './kernel-compat-volumetric';
import {
  createKernelGpuHitProxyFeeder,
  createViewportHitRequests,
  type KernelGpuHitProxyFeeder,
} from './kernel-gpu-hit-proxy';
import { createMaterialSourceCompiler } from './material-source-compiler';
import type { SubmittedDisplayMapping } from './picking/display-picking';
import { worldReadsDestinationAlpha } from './scene-destination-alpha';
import { stagePublicationShaders } from './shader-publication';
export type KernelCompatViewportHitPicker = (
  world: World,
  request: ViewportHitRequest,
  mapping: SubmittedDisplayMapping,
) => EntityHandle | null;

export interface CreateKernelCompatRendererOptions extends CreateKernelRendererOptions {
  readonly maxRenderShortSide?: RendererOptions['maxRenderShortSide'];
  /** Optional bundler/publication options (`shaderManifestUrl`, `importTransport`, etc.). */
  readonly bundler?: BundlerOptions | undefined;
  /** Optional physics draw validator supplied when physics is active in the realm. */
  readonly validateWorldPhysics?:
    | ((world: World, pending: readonly DynamicGeometryCandidate[] | undefined) => boolean)
    | undefined;
  /** Optional CPU/geometry ray-pick resolver invoked by `renderer.requestViewportHit`. */
  readonly pickViewportHit?: KernelCompatViewportHitPicker | undefined;
  /** Optional initial `RenderFeature` list to adapt onto `KernelRenderHost`. */
  readonly features?: readonly RenderFeature<unknown>[] | undefined;
  /** Systems installed on the render World built from a publication passed to `draw`. */
  readonly receivedWorldSystems?: readonly InstallReceivedWorldSystems[] | undefined;
  /** Optional standard render profile (`renderPath`, `ambientOcclusion`, etc.). */
  readonly standardProfile?: RenderProfile | undefined;
  /** Explicit per-frame byte budget for `'feature-texture'` observation readbacks. */
  readonly featureTextureReadbackBudgetBytes?: number | undefined;
  /** Exact host/build identity opting into one SSR format-capability probe during init. */
  readonly ssrIdentity?: SsrAdmissionIdentity | undefined;
  /** Opt into detached reflection fallback readback receipts on `inspect().reflectionProbes`. */
  readonly captureReflectionFallbackReadback?: boolean | undefined;
  /** Static shadow depth ceiling in bytes (non-negative safe integer; default 64 MiB). */
  readonly staticShadowBudgetBytes?: number | undefined;
  /** Opt into receipt-owned CPU shadow workload census on submitted `FrameReceipt`s. */
  readonly shadowWorkload?: boolean | undefined;
  /** Optional diagnostic render ablation applied realm-wide (`RenderAblation` or query string). */
  readonly renderAblation?: RenderAblation | string | undefined;
  /** Optional CPU/frame profiler forwarded from `createApp` / execution diagnostics. */
  readonly profiler?: RendererOptions['profiler'];
  /** Optional UI input for CPU pixels, sparse strips or native GPU recordings. */
  readonly ui?:
    | RendererOptions['ui']
    | {
        readonly kind: 'native';
        readonly paint: Parameters<KernelRenderHost['renderer']['paintNativeUi']>[3];
      };
  /** Optional publication source identity for worker/publication-mode frames. */
  readonly publicationSource?: RendererOptions['publicationSource'];
  /** Optional GPU pass timing flag forwarded from `createRenderer`. */
  readonly captureGpuTimings?: RendererOptions['captureGpuTimings'];
  /** Optional texture mip skip level forwarded from `createRenderer`. */
  readonly textureMipSkip?: RendererOptions['textureMipSkip'];
  /** Optional dynamic geometry mesh byte budget forwarded from `createRenderer`. */
  readonly dynamicGeometryMeshBudgetBytes?: RendererOptions['dynamicGeometryMeshBudgetBytes'];
  /** Optional asset byte budget forwarded from `createRenderer`. */
  readonly assetBudgetBytes?: RendererOptions['assetBudgetBytes'];
  /** Optional host-owned replacement presentation surface factory for device recovery. */
  readonly resolveRecoveryCanvas?: RendererOptions['resolveRecoveryCanvas'];
}

export interface KernelCompatDebugDrawHost {
  readonly initialization: Promise<Result<void, RenderError>>;
  readonly device?: unknown;
  onError(listener: (error: RenderError) => void): () => void;
  configureStandard(options?: Readonly<Record<string, unknown>>): void;
  detachScene(world?: World): void;
  health(): {
    readonly state: 'alive' | 'device-lost' | 'recovering' | 'disposed';
    readonly deviceGeneration: number;
    readonly graphGeneration: number;
    readonly frameId: number;
  };
  readonly perFramePassNames: readonly string[];
  renderFeatureDiagnostics(): readonly unknown[];
  readonly perFrameGraphInfo:
    | {
        readonly generation: number;
        readonly resources: readonly unknown[];
        readonly passes: readonly { readonly name: string }[];
      }
    | undefined;
  getCurrentGraphTarget(name: string):
    | {
        readonly name: string;
        readonly recordFrameNumber: number;
        readonly graphGeneration: number;
        readonly textureIdentity: number;
        readonly descriptor: {
          readonly format: string;
          readonly width: number;
          readonly height: number;
          readonly size: { readonly width: number; readonly height: number };
          readonly usage: number;
          readonly sample: number;
        };
      }
    | undefined;
  requestGraphTargetCapture(request: unknown): void;
  cancelGraphTargetCapture?(requestOrName: unknown): void;
  setClusterWorkObservationForConformance?(enabled: boolean): void;
  clusterWorkObservationForConformance?(requestedFrameId?: number): unknown;
  clusterWorkFrameTraceForConformance?(requestedFrameId?: number): unknown;
  setGtaoExecutionOverrideForConformance?(execution: 'compute' | 'fragment' | undefined): void;
  armGtaoCandidatePreparationFailureForConformance?(): void;
  observeCurrentFrame(options: {
    readonly semantic: string;
    readonly readback?: unknown;
  }): Promise<Result<KernelCompatCurrentFrameObservation, RenderError>>;
  /** @internal */
  _internal_setRenderOverlay(source: DebugDrawSource | undefined): void;
}

export interface KernelCompatFeatureHost {
  installRenderFeature(feature: RenderFeature<unknown>): Promise<Result<void, RenderError>>;
  uninstallRenderFeature(feature: RenderFeature<unknown>): Promise<Result<void, RenderError>>;
}

export interface KernelCompatRendererHost {
  readonly renderer: Renderer;
  readonly host: KernelRenderHost;
  readonly kernelRenderer: KernelRuntimeRenderer;
  readonly device?: unknown;
  readonly assets: AssetRegistry;
  readonly initialization: Promise<Result<void, RenderError>>;
  readonly debugDrawHost: KernelCompatDebugDrawHost;
  readonly featureHost: KernelCompatFeatureHost;
}

const RECOVERY_PROBE_TEXTURE_USAGE_COPY_SRC = 0x01;
const RECOVERY_PROBE_TEXTURE_USAGE_RENDER_ATTACHMENT = 0x10;
const RECOVERY_PROBE_BUFFER_USAGE_MAP_READ = 0x01;
const RECOVERY_PROBE_BUFFER_USAGE_COPY_DST = 0x08;
const RECOVERY_PROBE_READBACK_BYTES_PER_ROW = 256;
const RECOVERY_PROBE_CLEAR: readonly [number, number, number, number] = [0.125, 0.25, 0.5, 1];

async function probeCandidateGpuDeviceExecution(
  device: GPUDevice,
): Promise<Result<void, RenderError>> {
  let texture: GPUTexture | undefined;
  let readback: GPUBuffer | undefined;
  let mapped = false;
  let outcome: Result<void, RenderError> = err(
    makeKernelCompatError(
      'candidate device probe did not complete with a mapped pixel',
      'recovery-failed',
    ),
  );
  try {
    texture = device.createTexture({
      label: 'renderer-recovery-device-probe.texture',
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      mipLevelCount: 1,
      sampleCount: 1,
      dimension: '2d',
      format: 'rgba8unorm',
      usage: RECOVERY_PROBE_TEXTURE_USAGE_RENDER_ATTACHMENT | RECOVERY_PROBE_TEXTURE_USAGE_COPY_SRC,
    });
    const view = texture.createView({
      label: 'renderer-recovery-device-probe.view',
      dimension: '2d',
    });
    readback = device.createBuffer({
      label: 'renderer-recovery-device-probe.readback',
      size: RECOVERY_PROBE_READBACK_BYTES_PER_ROW,
      usage: RECOVERY_PROBE_BUFFER_USAGE_MAP_READ | RECOVERY_PROBE_BUFFER_USAGE_COPY_DST,
      mappedAtCreation: false,
    });
    const encoder = device.createCommandEncoder({
      label: 'renderer-recovery-device-probe.encoder',
    });
    const pass = encoder.beginRenderPass({
      label: 'renderer-recovery-device-probe.pass',
      colorAttachments: [
        {
          view,
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: {
            r: RECOVERY_PROBE_CLEAR[0],
            g: RECOVERY_PROBE_CLEAR[1],
            b: RECOVERY_PROBE_CLEAR[2],
            a: RECOVERY_PROBE_CLEAR[3],
          },
        },
      ],
    });
    pass.end();
    encoder.copyTextureToBuffer(
      { texture },
      { buffer: readback, bytesPerRow: RECOVERY_PROBE_READBACK_BYTES_PER_ROW, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 },
    );
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();
    await readback.mapAsync(RECOVERY_PROBE_BUFFER_USAGE_MAP_READ);
    mapped = true;
    const range = readback.getMappedRange(0, 4);
    const bytes = new Uint8Array(range);
    const actual = [0, 1, 2, 3].map((channel) => (bytes[channel] ?? 0) / 255);
    const epsilon = 2 / 255;
    if (
      !actual.every(
        (value, index) => Math.abs(value - (RECOVERY_PROBE_CLEAR[index] ?? 0)) <= epsilon,
      )
    ) {
      outcome = err(
        makeKernelCompatError(
          `candidate device probe returned ${actual.map((value) => value.toFixed(4)).join(',')}`,
          'recovery-failed',
        ),
      );
      return outcome;
    }
    outcome = ok(undefined);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    outcome = err(
      makeKernelCompatError(
        `candidate device execution probe failed: ${detail}`,
        'recovery-failed',
        {
          cause: detail,
        },
      ),
    );
  } finally {
    if (mapped && readback !== undefined) {
      try {
        readback.unmap();
      } catch (cause) {
        if (outcome.ok) {
          const detail = cause instanceof Error ? cause.message : String(cause);
          outcome = err(
            makeKernelCompatError(
              `candidate device probe unmap failed: ${detail}`,
              'recovery-failed',
            ),
          );
        }
      }
    }
    if (readback !== undefined) {
      try {
        readback.destroy();
      } catch (cause) {
        if (outcome.ok) {
          const detail = cause instanceof Error ? cause.message : String(cause);
          outcome = err(
            makeKernelCompatError(
              `candidate device probe readback destroy failed: ${detail}`,
              'recovery-failed',
            ),
          );
        }
      }
    }
    if (texture !== undefined) {
      try {
        texture.destroy();
      } catch (cause) {
        if (outcome.ok) {
          const detail = cause instanceof Error ? cause.message : String(cause);
          outcome = err(
            makeKernelCompatError(
              `candidate device probe texture destroy failed: ${detail}`,
              'recovery-failed',
            ),
          );
        }
      }
    }
  }
  return outcome;
}

export async function createKernelCompatRenderer(
  canvas: RhiCanvasTarget | null | undefined,
  options: CreateKernelCompatRendererOptions = {},
): Promise<Result<KernelCompatRendererHost, Error>> {
  const validated = validateCompatStartupBudgets(options);
  if (!validated.ok) return err(validated.error as unknown as Error);
  if (options.features !== undefined) {
    const seenFeatures = new Map<string, number>();
    for (let i = 0; i < options.features.length; i++) {
      const feature = options.features[i];
      if (feature === undefined) continue;
      const conflictingOrder = seenFeatures.get(feature.identity);
      if (conflictingOrder !== undefined) {
        return err(
          new RenderFeatureRegistrationConflictError(
            feature.identity,
            i,
            conflictingOrder,
          ) as unknown as Error,
        );
      }
      seenFeatures.set(feature.identity, i);
    }
  }
  let effectiveAssets = options.assets;
  let publicationReady: Promise<unknown> | undefined;
  const deferPublication = options.bundler?.readShaderManifest !== undefined;
  let publicationSucceeded = !deferPublication;
  let resolvedDecoderContributions: readonly AssetDecoderContributionRef[] | undefined =
    options.assetDecoderContributions;
  if (resolvedDecoderContributions === undefined && effectiveAssets === undefined) {
    const { defaultAssetDecoderContributions } = await import('./asset-contributions');
    resolvedDecoderContributions = defaultAssetDecoderContributions;
  }
  if (
    effectiveAssets === undefined &&
    (options.bundler !== undefined || options.publicationSource !== undefined)
  ) {
    const shaderPub = stagePublicationShaders(options.bundler);
    const staged = stagePublicationAssets(options.bundler, { shaderPublication: shaderPub });
    staged.assets.setMaterialSourceCompiler(
      createMaterialSourceCompiler(staged.assets.shaderRegistry, undefined),
    );
    if (resolvedDecoderContributions !== undefined) {
      installAssetDecoderContributions(staged.assets, resolvedDecoderContributions);
    }
    effectiveAssets = staged.assets;
    publicationReady = staged.ready;
  }
  if (publicationReady !== undefined && !deferPublication) {
    await publicationReady;
  }
  const templateSources = effectiveAssets?.shaderRegistry?.shaderTemplateSources?.();
  let specularAaWgsl = templateSources?.['forgeax_pbr::specular_aa'];
  if (specularAaWgsl === undefined && templateSources !== undefined) {
    for (const src of Object.values(templateSources)) {
      if (src.includes('#define_import_path forgeax_pbr::specular_aa')) {
        specularAaWgsl = src;
        break;
      }
      if (
        /fn specularAntiAliasedRoughness\w*\(\s*\w+\s*:\s*f32[^{]*\{\s*return\s+\w+\s*;/.test(src)
      ) {
        specularAaWgsl =
          'fn geometricNormalSpread(worldNormal : vec3<f32>) -> f32 { let d = dpdx(worldNormal) + dpdy(worldNormal); return dot(d, d); }\nfn specularAntiAliasedRoughness(roughness : f32, normalSpread : f32) -> f32 { return roughness; }';
        break;
      }
    }
  }
  let environmentMultiScatteringWgsl: string | undefined;
  if (templateSources !== undefined) {
    const iblSrc = templateSources['forgeax_pbr::ibl_sampling'];
    const candidates = iblSrc !== undefined ? [iblSrc] : Object.values(templateSources);
    for (const src of candidates) {
      const m = src.match(
        /fn environmentMultiScattering\w*\([^{}]*\)\s*->\s*vec3<f32>\s*\{[^{}]*\}/,
      );
      if (m !== null) {
        environmentMultiScatteringWgsl = m[0].replace(
          /^fn environmentMultiScattering\w*\(/,
          'fn environmentMultiScattering(',
        );
        break;
      }
    }
  }
  let forwardPositionOnlyDepth: boolean | undefined;
  if (templateSources !== undefined && Object.keys(templateSources).length > 0) {
    let hasPositionOnly = false;
    for (const src of Object.values(templateSources)) {
      if (src.includes('fn vs_position_only(')) {
        hasPositionOnly = true;
        break;
      }
    }
    forwardPositionOnlyDepth = hasPositionOnly;
  }
  const resolvedDeviceFaults =
    options.deviceFaults?.deviceLost !== undefined && options.deviceFaults.deviceLost.length > 0
      ? options.deviceFaults.beforeSubmit === undefined
        ? undefined
        : { beforeSubmit: options.deviceFaults.beforeSubmit }
      : options.deviceFaults;
  const created = await createKernelRenderer(canvas, {
    ...options,
    deviceFaults: resolvedDeviceFaults,
    ...(resolvedDecoderContributions === undefined
      ? {}
      : { assetDecoderContributions: resolvedDecoderContributions }),
    ...(effectiveAssets === undefined ? {} : { assets: effectiveAssets }),
    ...(specularAaWgsl === undefined ? {} : { specularAaWgsl }),
    ...(environmentMultiScatteringWgsl === undefined ? {} : { environmentMultiScatteringWgsl }),
    ...(forwardPositionOnlyDepth === undefined ? {} : { forwardPositionOnlyDepth }),
  } as CreateKernelRendererOptions);
  if (!created.ok) return created;
  let activeCanvas = canvas;
  let activeRecoveryAbort: AbortController | undefined;
  let staleLossEvents = 0;
  let kernelRenderer = created.value;
  let host = kernelRenderer.host;
  const assets = kernelRenderer.assets;
  if (assets._getMetrics?.() === null) assets.setMetrics(createEngineMetrics());
  if (publicationSucceeded) {
    installBootMaterialShaderManifest(assets.shaderRegistry, kernelRenderer.kernelDeviceCaps);
  }
  const ownsAssets = options.assets === undefined;
  let outputColorSpaceReport: OutputColorSpaceReport =
    kernelRenderer.outputColorSpaceReport ?? appliedOutputColorSpace('srgb');

  let currentProfile: RenderProfile = {
    ...DEFAULT_STANDARD_PROFILE,
    ...options.standardProfile,
  };
  const standardOutputPolicy = createStandardCompatOutputPolicy();
  const gtaoState = createCompatGtaoState();
  const occlusionState = { installed: false, refused: false };
  const compatReadbackDevice = createCompatKernelReadbackDevice();
  const installWrappedFeature = (feature: RenderFeature<unknown>) =>
    host.installRenderFeature(
      wrapCompatPreparedBufferFeature(
        feature,
        () =>
          (host as unknown as { readonly assets?: { readonly readBuffer?: unknown } }).assets
            ?.readBuffer !== undefined,
        compatReadbackDevice.trackWork,
      ),
    );
  const installedFeatures: RenderFeature<unknown>[] = [];
  // On CPU software/fallback WebGPU adapters (SwiftShader, llvmpipe), full multi-pass
  // TSR compute shaders take seconds per frame; degrade inherited TSR to NONE while
  // still honoring explicit Camera.antialias choices and full hardware GPU tier defaults.
  const effectiveDefaultAntialias = (): number | undefined =>
    kernelRenderer.isSoftwareAdapter === true && currentProfile.defaultAntialias === ANTIALIAS_TSR
      ? ANTIALIAS_NONE
      : currentProfile.defaultAntialias;
  // Device recovery and live profile changes must publish the same inputs as startup.
  const applyRenderingProfile = (explicit: boolean) => {
    if (explicit) {
      applyStandardProfileOcclusion(host, currentProfile, occlusionState);
      applyStandardProfileGtao(host, currentProfile, gtaoState);
    }
    host.setQualityBudgets?.(currentProfile.quality);
    host.setDefaultAntialias?.(effectiveDefaultAntialias());
    if (explicit) host.setGiConfig(currentProfile.gi);
    host.setLightShaftsProfile(currentProfile.lightShafts);
    host.setRoughRefractionEnabled(currentProfile.roughRefraction === true);
    const atmosphere = currentProfile.atmosphere;
    host.setAtmosphereAerialQuality(
      atmosphere?.aerialPerspectiveQuality,
      atmosphere?.sampleCountMaxPerSlice,
      atmosphere?.skyAtmosphereAffectsHeightFog,
      atmosphere?.diffuseIrradiance,
    );
  };
  if (
    options.standardProfile !== undefined &&
    isExplicitProfileAoConfig(options.standardProfile.ambientOcclusion)
  ) {
    gtaoState.explicitProfileAo = true;
  }
  applyRenderingProfile(options.standardProfile !== undefined);
  if (options.features !== undefined) {
    for (const feature of options.features) {
      installedFeatures.push(feature);
      installWrappedFeature(feature);
    }
  }

  const staticShadowBudgetBytes =
    options.staticShadowBudgetBytes ?? DEFAULT_STATIC_SHADOW_BUDGET_BYTES;
  const captureReflectionFallbackReadback = options.captureReflectionFallbackReadback === true;
  const textureGenerationTracker = createTextureGenerationTracker(assets);
  // SSR needs r32float colour targets. WebGPU makes them renderable; the kernel's WebGL2
  // device makes no such promise, and an explicit kernel reports no capabilities here.
  const ssrFormatKnown =
    options.ssrIdentity !== undefined && kernelRenderer.kernelDeviceCaps !== undefined;
  const ssrProbe: SsrFormatProbeState = {
    probeExecutions: ssrFormatKnown ? 1 : 0,
    probeCompleted: ssrFormatKnown,
    probeOk: ssrFormatKnown && kernelRenderer.kernelDeviceCaps?.backendKind === 'webgpu',
  };
  const renderTargetOwner = new RenderPublicationTargetOwner();
  const targetRegistry = new KernelCompatTargetRegistry(renderTargetOwner, host);
  host.setRenderTargetResolver((w, ref) => targetRegistry.resolveTargetForHost(w, ref));
  let gpuHitProxyFeeder: KernelGpuHitProxyFeeder | undefined =
    kernelRenderer.ownedGpuDevice !== undefined
      ? createKernelGpuHitProxyFeeder(kernelRenderer.ownedGpuDevice)
      : undefined;
  let sparseUiCompositor:
    | Awaited<ReturnType<KernelRenderHost['createSparseUiCompositor']>>
    | undefined;
  const createSparseUiCompositorForDevice = async (
    targetHost: KernelRenderHost,
    targetRenderer: KernelRuntimeRenderer,
  ): Promise<typeof sparseUiCompositor> => {
    if (
      options.ui?.kind !== 'sparse-strips' ||
      !Object.values(options.ui.shaders).every(
        (s) => typeof s === 'string' && s.trim().length > 0,
      ) ||
      targetRenderer.ownedGpuDevice === undefined
    ) {
      return undefined;
    }
    return targetHost.createSparseUiCompositor({
      source: options.ui,
      device: targetRenderer.ownedGpuDevice,
      format: targetRenderer.outputFormat,
      createShaderModule: async (dev, code) => dev.createShaderModule({ code }),
      retire: (owner, release) => {
        void owner.queue.onSubmittedWorkDone().then(
          () => {
            try {
              release();
            } catch {
              // Ignore cleanup after device disposal.
            }
          },
          () => {},
        );
      },
    });
  };
  sparseUiCompositor = await createSparseUiCompositorForDevice(host, kernelRenderer);
  const sparseUiDisplayReadbacks = new Map<number, NativeSurfaceReadbackCapture>();
  const warmedUiScenePipelines = new Map<string, 'pending' | 'ready'>();
  let uiWarmShaderModule: GPUShaderModule | undefined;
  let uiWarmShaderDevice: GPUDevice | undefined;
  let uiScenePipelinePending = false;
  const checkUiScenePipelinePending = (world: World | undefined): boolean => {
    if (sparseUiCompositor === undefined || world === undefined || !publicationSucceeded) {
      return false;
    }
    if (!worldHasCamera(world)) return false;
    const mq = world.query({ read: [MeshRenderer] });
    if (!mq.ok) return false;
    const worldAssets = (world.assets as typeof assets | undefined) ?? assets;
    const seenHandles = new Set<number>();
    let sigParts: string[] | undefined;
    mq.value.forEach((row) => {
      const mr = row.get(MeshRenderer);
      const handle = mr.materials?.[0];
      if (handle === undefined) return;
      const handleNum = Number(handle);
      if (seenHandles.has(handleNum)) return;
      seenHandles.add(handleNum);
      const snap = worldAssets.snapshot(handle);
      if (!snap.ok) return;
      try {
        const readRes = snap.value.read<{
          readonly passes?: readonly {
            readonly renderState?: {
              readonly depthWriteEnabled?: boolean;
              readonly cullMode?: string;
            };
          }[];
        }>(handle);
        if (!readRes.ok) return;
        const rs = readRes.value.passes?.[0]?.renderState;
        const part = `${rs?.depthWriteEnabled ?? true}:${rs?.cullMode ?? 'back'}`;
        sigParts ??= [];
        if (!sigParts.includes(part)) sigParts.push(part);
      } finally {
        snap.value.dispose();
      }
    });
    if (sigParts === undefined || sigParts.length === 0) return false;
    const sig = sigParts.sort().join('|');
    const existing = warmedUiScenePipelines.get(sig);
    if (existing === 'ready') return false;
    if (existing === 'pending') return true;
    const nativeDev = kernelRenderer.ownedGpuDevice;
    if (nativeDev === undefined || typeof nativeDev.createRenderPipelineAsync !== 'function') {
      warmedUiScenePipelines.set(sig, 'ready');
      return false;
    }
    if (uiWarmShaderDevice !== nativeDev || uiWarmShaderModule === undefined) {
      uiWarmShaderDevice = nativeDev;
      uiWarmShaderModule = nativeDev.createShaderModule({
        label: 'forgeax::ui-scene-pipeline-warm',
        code: `@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
@fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }`,
      });
    }
    warmedUiScenePipelines.set(sig, 'pending');
    const depthWriteEnabled = !sig.includes('false:');
    void nativeDev
      .createRenderPipelineAsync({
        label: 'forgeax::ui-scene-pipeline-warm',
        layout: 'auto',
        vertex: { module: uiWarmShaderModule, entryPoint: 'vs' },
        fragment: {
          module: uiWarmShaderModule,
          entryPoint: 'fs',
          targets: [{ format: kernelRenderer.outputFormat }],
        },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled,
          depthCompare: 'greater-equal',
        },
      })
      .then(
        () => {
          warmedUiScenePipelines.set(sig, 'ready');
        },
        () => {
          warmedUiScenePipelines.set(sig, 'ready');
        },
      );
    return true;
  };
  const debugLineSync = createDebugLineSync();
  /** Per-frame overlay sources drawn over the scene: the UI paint source, then debug lines. */
  const syncOverlays = (
    world: Parameters<typeof debugLineSync.sync>[0],
    sampleTime: number,
    width: number,
    height: number,
  ): RenderError | undefined => {
    uiScenePipelinePending = checkUiScenePipelinePending(world);
    if (sparseUiCompositor !== undefined) {
      const uiOutcome = sparseUiCompositor.prepare(
        frameId + 1,
        sampleTime * 1000,
        width,
        height,
        outputColorSpaceReport.effective,
        false,
      );
      if (uiOutcome.kind === 'failed') {
        const uiErrObj = makeKernelCompatError(uiOutcome.detail, uiOutcome.code);
        emit({ kind: 'error', error: uiErrObj });
        return uiErrObj;
      }
    } else if (options.ui?.kind === 'native') {
      const painted = host.renderer.paintNativeUi(
        sampleTime * 1000,
        width,
        height,
        options.ui.paint,
      );
      if (!painted.ok) {
        const error = makeKernelCompatError(painted.error.message, 'native-ui-paint-failed');
        emit({ kind: 'error', error });
        return error;
      }
    } else {
      const uiErr = syncUiPaintSource(options.ui, host, sampleTime * 1000, width, height, emit);
      if (uiErr !== undefined) return uiErr;
    }
    return debugLineSync.sync(world, host);
  };
  let publicationReceiver: KernelCompatPublicationReceiver | undefined;
  let bridgePublishedFeatures: ReadonlyMap<string, unknown> | undefined;
  const pipelineCollectionHolder: { handle: { dispose(): void } | undefined } = {
    handle: undefined,
  };
  const initialization = createCompatInitialization(
    deferPublication && publicationReady !== undefined
      ? {
          promise: publicationReady,
          onSucceeded: () => {
            publicationSucceeded = true;
            installBootMaterialShaderManifest(
              assets.shaderRegistry,
              kernelRenderer.kernelDeviceCaps,
            );
          },
        }
      : undefined,
  );

  const timingRetention = createCompatTimingRetentionController({
    gpuPassTiming: options.gpuPassTiming,
    getKernelRenderer: () => kernelRenderer,
    getHost: () => host,
    getState: () => state,
    getDeviceGeneration: () => deviceGeneration,
    getGraphGeneration: () => graphGeneration,
  });
  const observationStats = {
    liveByteLength: 0,
    liveCount: 0,
    allocationCount: 0,
    peakLiveCount: 0,
    readbackCount: 0,
    mapCount: 0,
  };
  const countUnreadVisibleSurfaceObservations = (): number => {
    let count = 0;
    for (const set of receiptReadbackTickets.values()) {
      if (set.visibleSurfaceTicketId !== undefined) count += 1;
    }
    return count;
  };
  let state: 'alive' | 'device-lost' | 'recovering' | 'disposed' = 'alive';
  // Concurrent recover() calls share the one rebuild they would otherwise each start.
  let recovery: Promise<Result<void, RenderError>> | undefined;
  let surfaceAvailable = true;
  interface PendingGraphTargetCaptureRequest {
    readonly name: string;
    readonly buffer: GPUBuffer;
    readonly bytesPerRow: number;
    readonly width: number;
    readonly height: number;
    readonly expected?: {
      readonly format?: string;
      readonly width?: number;
      readonly height?: number;
      readonly usage?: number;
      readonly identity?: {
        readonly graphGeneration: number;
        readonly recordFrameNumber: number;
        readonly textureIdentity: number;
      };
    };
  }
  interface RecordedGraphTargetSnapshot {
    readonly name: string;
    readonly recordFrameNumber: number;
    readonly graphGeneration: number;
    readonly textureIdentity: number;
    readonly descriptor: {
      readonly format: string;
      readonly width: number;
      readonly height: number;
      readonly size: { readonly width: number; readonly height: number };
      readonly usage: number;
      readonly sample: number;
    };
  }
  let pendingGraphTargetCapture: PendingGraphTargetCaptureRequest | undefined;
  let activeGraphTargetCaptureMappedName: string | undefined;
  let activeGraphTargetCaptureCandidates: ReadonlySet<string> | undefined;
  let activeGraphTargetCaptureTicketId = 0;
  let activeGraphTargetCaptureExecuted = false;
  let compatCaptureFeatureRegistered = false;
  let nextGraphTargetTextureIdentity = 1;
  const poolTextureIdentities = new WeakMap<object, number>();
  const graphResourceIdentities = new Map<string, number>();
  const getStableTextureIdentity = (tex: object): number => {
    let id = poolTextureIdentities.get(tex);
    if (id === undefined) {
      id = nextGraphTargetTextureIdentity++;
      poolTextureIdentities.set(tex, id);
    }
    return id;
  };
  const getStableGraphResourceIdentity = (key: string): number => {
    let id = graphResourceIdentities.get(key);
    if (id === undefined) {
      id = nextGraphTargetTextureIdentity++;
      graphResourceIdentities.set(key, id);
    }
    return id;
  };
  const COMPAT_GRAPH_TARGET_CAPTURE_FEATURE_NAME = '__compat-graph-target-capture';
  const compatGraphTargetCaptureFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: COMPAT_GRAPH_TARGET_CAPTURE_FEATURE_NAME,
    stage: 'after-post',
    install(builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>) {
      const internalBuilder = builder as unknown as {
        readonly textures?: readonly InternalBuilderTextureDecl[];
        readonly passes?: readonly InternalBuilderPassDecl[];
      };
      const writtenIds = collectWrittenBuilderTextureIds(internalBuilder.passes);
      const declaredTextures = internalBuilder.textures ?? [];
      for (const tex of declaredTextures) {
        if (!CAPTURABLE_COMPAT_GRAPH_TEXTURES.has(tex.name)) continue;
        if (tex.origin === 'transient' && !writtenIds.has(tex.id)) continue;
        const handle: KernelGraphTextureHandle = {
          kind: 'graph-texture',
          id: tex.id,
          name: tex.name,
          origin: tex.origin,
          format: tex.format,
        };
        const texName = tex.name;
        const rbRes = builder.addReadbackPass(`__compat-capture.${texName}`, {
          source: handle,
          ticketId: () => activeGraphTargetCaptureTicketId,
          when: () => {
            if (
              activeGraphTargetCaptureTicketId !== 0 &&
              !activeGraphTargetCaptureExecuted &&
              (activeGraphTargetCaptureMappedName === texName ||
                activeGraphTargetCaptureCandidates?.has(texName) === true)
            ) {
              activeGraphTargetCaptureExecuted = true;
              return true;
            }
            return false;
          },
        });
        if (!rbRes.ok) return rbRes;
      }
      if (!host.renderer.supportsScene4Bgl) {
        const clusterRes = builder.importTexture(
          '__compat-cluster-tables',
          { format: 'rgba32uint' },
          (frame) => (frame.fallbackClusterTexId ?? 0) as TextureOrTempId,
        );
        if (clusterRes.ok) {
          const rbRes = builder.addReadbackPass('__compat-capture.standard-cluster-tables', {
            source: clusterRes.value,
            ticketId: () => activeGraphTargetCaptureTicketId,
            when: (frame) => {
              if (
                activeGraphTargetCaptureTicketId !== 0 &&
                activeGraphTargetCaptureMappedName === 'standard-cluster-tables' &&
                (frame.fallbackClusterTexId ?? 0) !== 0
              ) {
                activeGraphTargetCaptureExecuted = true;
                return true;
              }
              return false;
            },
          });
          if (!rbRes.ok) return rbRes;
        }
      }
      return ok(undefined);
    },
  };
  const setCompatCaptureFeatureInstalled = (enabled: boolean): void => {
    if (enabled === compatCaptureFeatureRegistered) return;
    if (enabled) {
      const reg = host.renderer.registerFeature(compatGraphTargetCaptureFeature);
      if (reg.ok) compatCaptureFeatureRegistered = true;
    } else {
      host.renderer.unregisterFeature(COMPAT_GRAPH_TARGET_CAPTURE_FEATURE_NAME);
      compatCaptureFeatureRegistered = false;
    }
  };
  const resolveCompatGraphTargetCandidates = (name: string): readonly string[] => {
    if (name === 'scene-depth') {
      return [
        'standard-scene-surface-center',
        'hdrp-depth',
        'standard-scene-depth',
        'standard-gbuf-depth',
      ];
    }
    if (name === 'ssao-calc' || name === 'ssao-blurred') {
      return ['standard-forward-ssao', 'kernel.gtao.ao'];
    }
    if (name === 'ssao-raw') return ['kernel.gtao.raw'];
    if (name === 'gtao-resolve') return ['standard-deferred-ssao'];
    if (name === 'gbuffer-normal-roughness') {
      return ['standard-gbuffer-normal-packed', 'standard-gbuf-normal', 'gbuf-normal'];
    }
    if (name === 'standard-grade-output') {
      return ['standard-grade-output', 'standard-ldr-color', 'standard-encoded-ldr'];
    }
    return [name];
  };
  const resolveCompatGraphTargetMappedName = (name: string): string | undefined => {
    if (name === 'standard-cluster-tables') {
      if (!host.renderer.supportsScene4Bgl) {
        const fallback = host.getLastClusterFallbackUpload();
        if (fallback.rows > 0 && fallback.rowBytes > 0) return 'standard-cluster-tables';
      }
      return undefined;
    }
    const graph = host.inspectGraph();
    if (graph === undefined) return undefined;
    const hasResource = (candidate: string) =>
      graph.resources.some((r) => r.name === candidate && r.name !== '__compat-cluster-tables');
    if (name === 'ssao-calc' || name === 'ssao-blurred') {
      const hasForwardFullDepthSsao = graph.passes.some((p) => p.name === 'ssao-calc');
      const candidates = hasForwardFullDepthSsao
        ? ['standard-forward-ssao', 'kernel.gtao.ao']
        : ['kernel.gtao.ao', 'standard-forward-ssao'];
      for (const candidate of candidates) {
        if (hasResource(candidate)) return candidate;
      }
      return undefined;
    }
    for (const candidate of resolveCompatGraphTargetCandidates(name)) {
      if (hasResource(candidate)) return candidate;
    }
    return undefined;
  };
  const resolveCompatGraphTarget = (
    name: string,
    recordFrameOverride?: number,
  ): RecordedGraphTargetSnapshot | undefined => {
    const recordFrameNumber = recordFrameOverride ?? Math.max(0, frameId - 1);
    const real = getOptionalHostGraphTarget(host, name);
    if (real !== undefined) {
      return {
        name,
        recordFrameNumber,
        graphGeneration,
        textureIdentity: getStableTextureIdentity(real.texture),
        descriptor: {
          format: real.format,
          width: real.width,
          height: real.height,
          size: { width: real.width, height: real.height },
          usage: real.usage,
          sample: real.sampleCount ?? 1,
        },
      };
    }
    if (name === 'standard-cluster-tables') {
      if (!host.renderer.supportsScene4Bgl) {
        const fallback = host.getLastClusterFallbackUpload();
        if (fallback.rows > 0 && fallback.rowBytes > 0) {
          const width = Math.max(1, Math.trunc(fallback.rowBytes / 16));
          const height = fallback.rows;
          const textureIdentity = getStableGraphResourceIdentity(
            `cluster:${fallback.generation}:${width}x${height}`,
          );
          return {
            name,
            recordFrameNumber,
            graphGeneration,
            textureIdentity,
            descriptor: {
              format: 'rgba32uint',
              width,
              height,
              size: { width, height },
              usage: 0x17,
              sample: 1,
            },
          };
        }
      }
      return undefined;
    }
    const graph = host.inspectGraph();
    if (graph === undefined) return recordedGraphTargetSnapshots.get(name);
    const mapped = resolveCompatGraphTargetMappedName(name);
    if (mapped === undefined) return recordedGraphTargetSnapshots.get(name);
    const info = graph.resources.find((r) => r.name === mapped);
    if (info === undefined) return recordedGraphTargetSnapshots.get(name);
    const textureIdentity = getStableGraphResourceIdentity(
      `graph:${graphGeneration}:${info.name}:${info.format}:${info.width}x${info.height}:${info.sampleCount}`,
    );
    return {
      name,
      recordFrameNumber,
      graphGeneration,
      textureIdentity,
      descriptor: {
        format: info.format,
        width: info.width,
        height: info.height,
        size: { width: info.width, height: info.height },
        usage: info.derivedUsage,
        sample: info.sampleCount,
      },
    };
  };
  let clusterWorkObservationEnabled = false;
  let lastGraphTargetCopy:
    | {
        readonly targetName: string;
        readonly recordFrameNumber: number;
        readonly encoded: boolean;
        readonly reason: string | undefined;
        readonly expectedIdentity?:
          | {
              readonly graphGeneration: number;
              readonly recordFrameNumber: number;
              readonly textureIdentity: number;
            }
          | undefined;
        readonly actualIdentity?:
          | {
              readonly graphGeneration: number;
              readonly recordFrameNumber: number;
              readonly textureIdentity: number;
            }
          | undefined;
      }
    | undefined;
  let lastConformanceTrace: Record<string, unknown> | undefined;
  let lastLocalLightFingerprint: string | undefined;
  let lastClusterTransportGen = 0;
  const conformanceTraceByFrame = new Map<number, Record<string, unknown>>();
  const recordedGraphTargetSnapshots = new Map<string, RecordedGraphTargetSnapshot>();
  let deviceGeneration = 0;
  let graphGeneration = 1;
  let lastRequestedLane: 'automatic' | 'direct' | 'gpu-driven' = 'automatic';
  let frameId = 0;
  let lastSampleTime = 0;
  let nextReadbackTicket = 70_000;
  let armedObservationDomains: readonly CompatObservationDomain[] | undefined;
  let lastObservationDomains: readonly CompatObservationDomain[] = [];
  let attachedWorld: World | undefined;
  let lastSubmittedWorld: World | undefined;
  let lastSubmittedMapping: SubmittedDisplayMapping | undefined;
  let lastPublishedReceipt: FrameReceipt | undefined;
  let committedPerFramePassNames: readonly string[] | undefined;
  let committedCameraViews:
    | ReturnType<KernelCompatTargetRegistry['inspectCameraViews']>
    | undefined;
  let lastShadowClippingSig: string | undefined;
  let lastStaticShadowInvalidationReason: string | undefined;
  let disposeInFlight: Promise<Result<void, RenderError>> | undefined;
  let viewportOutputMode: ViewportOutputMode = 'lit';
  let viewportOutput: ViewportOutputInspection = defaultViewportOutputInspection(true);
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const receiptReadbackTickets = new Map<number, ReceiptReadbackTicketSet>();
  const receiptTicketFootprints = new Map<number, { count: number; bytes: number }>();
  const refreshLiveObservationStats = (): void => {
    let liveCount = 0;
    let liveByteLength = 0;
    for (const fp of receiptTicketFootprints.values()) {
      liveCount += fp.count;
      liveByteLength += fp.bytes;
    }
    observationStats.liveCount = liveCount;
    observationStats.liveByteLength = liveByteLength;
    if (liveCount > observationStats.peakLiveCount) {
      observationStats.peakLiveCount = liveCount;
    }
  };
  const clearAllObservationTicketState = (): void => {
    for (const set of receiptReadbackTickets.values()) {
      if (set.visibleSurfaceTicketId !== undefined) {
        host.discardReadbackTicket(set.visibleSurfaceTicketId);
      }
    }
    receiptReadbackTickets.clear();
    receiptTicketFootprints.clear();
    for (const capture of sparseUiDisplayReadbacks.values()) {
      capture.dispose();
    }
    sparseUiDisplayReadbacks.clear();
    observationStats.liveCount = 0;
    observationStats.liveByteLength = 0;
  };
  const leaseWorldMap = new WeakMap<object, World>();
  let uiOnlyWorld: World | undefined;
  const isReceiptCurrent = (receipt: FrameReceipt): boolean =>
    state === 'alive' && receipt.deviceGeneration === deviceGeneration;

  const emit = (event: Record<string, unknown>): void => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Subscriber errors must not break render submission.
      }
    }
  };

  const externalTextures = createKernelExternalTextureController({
    getOwningKernelAssets: () => host.renderer.kernel.assets,
    getGeneration: () => deviceGeneration,
    isDeviceLost: () => state === 'device-lost' || state === 'recovering',
    onError: (error) => emit({ kind: 'error', error }),
  });
  const bindFeatureErrorListener = (targetHost: KernelRenderHost): void => {
    targetHost.setFeatureErrorListener((error) => {
      if (targetHost !== host || state === 'disposed') return;
      emit({ kind: 'error', error });
    });
  };
  host.setExternalTextureResolver(externalTextures);
  host.setFallbackShaderRegistry(assets.shaderRegistry);
  bindFeatureErrorListener(host);
  const dynamicGeometry = createKernelDynamicGeometryController({
    getGeneration: () => deviceGeneration,
    getAttachedWorld: () => attachedWorld,
    prepareBinding: (world, entity) =>
      state === 'alive' && host.prepareEntityResources(world, entity),
    getAssets: () => assets,
    getNativeDevice: () => {
      if (state !== 'alive') return undefined;
      return externalTextures.peekNativeDevice();
    },
    getRenderPath: () =>
      currentProfile.renderPath === 'auto' ? undefined : currentProfile.renderPath,
    maxMeshBytes: options.dynamicGeometryMeshBudgetBytes,
    ...(options.validateWorldPhysics === undefined
      ? {}
      : { validateWorldPhysics: options.validateWorldPhysics }),
  });
  const frameRetention = createKernelFrameRetentionTracker();
  const volumetricTracker = createKernelCompatVolumetricTracker();
  const temporalTracker = createCompatTemporalTracker();
  const sceneExtrasTracker = createCompatInstanceTracker();
  const publishedMeshes = createCompatPublishedMeshResidencyStore({
    budgetBytes: options.dynamicGeometryMeshBudgetBytes,
    getGeneration: () => deviceGeneration,
    isAlive: () => state === 'alive',
    getLastPublishedReceipt: () => lastPublishedReceipt,
  });

  // Read through a call so a check after an await is not narrowed by the one before it.
  const currentState = (): typeof state => state;
  async function rebuildAfterDeviceLoss(): Promise<Result<void, RenderError>> {
    if (state !== 'device-lost') {
      return err(
        makeKernelCompatError(
          state === 'disposed'
            ? 'KernelCompatRenderer is disposed and cannot recover'
            : 'KernelCompatRenderer is not device-lost',
          'renderer-state-invalid',
        ),
      );
    }
    transitionState('recovering');
    unsubscribeDeviceError?.();
    unsubscribeDeviceError = undefined;
    kernelRenderer.dispose();
    let recoveryCanvas = activeCanvas;
    if (options.resolveRecoveryCanvas !== undefined) {
      const abortController = new AbortController();
      activeRecoveryAbort = abortController;
      try {
        recoveryCanvas = await options.resolveRecoveryCanvas(abortController.signal);
      } catch (cause) {
        if (activeRecoveryAbort === abortController) activeRecoveryAbort = undefined;
        if (currentState() !== 'recovering') {
          return err(
            makeKernelCompatError(
              'KernelCompatRenderer was disposed during recovery',
              'renderer-state-invalid',
            ),
          );
        }
        transitionState('device-lost');
        const message = cause instanceof Error ? cause.message : String(cause);
        return err(
          makeKernelCompatError(`recovery canvas request failed: ${message}`, 'recovery-failed'),
        );
      }
      if (activeRecoveryAbort === abortController) activeRecoveryAbort = undefined;
      if (currentState() !== 'recovering') {
        return err(
          makeKernelCompatError(
            'KernelCompatRenderer was disposed during recovery',
            'renderer-state-invalid',
          ),
        );
      }
    }
    const recreated = await createKernelRenderer(recoveryCanvas, {
      ...options,
      deviceFaults: resolvedDeviceFaults,
      ...(resolvedDecoderContributions === undefined
        ? {}
        : { assetDecoderContributions: resolvedDecoderContributions }),
      assets,
      ...(specularAaWgsl === undefined ? {} : { specularAaWgsl }),
      ...(environmentMultiScatteringWgsl === undefined ? {} : { environmentMultiScatteringWgsl }),
      ...(forwardPositionOnlyDepth === undefined ? {} : { forwardPositionOnlyDepth }),
    } as CreateKernelRendererOptions);
    if (currentState() !== 'recovering') {
      if (recreated.ok) recreated.value.dispose();
      return err(
        makeKernelCompatError(
          'KernelCompatRenderer was disposed during recovery',
          'renderer-state-invalid',
        ),
      );
    }
    if (!recreated.ok) {
      transitionState('device-lost');
      return err(makeKernelCompatError(recreated.error.message, 'recovery-failed'));
    }
    if (recreated.value.ownedGpuDevice !== undefined) {
      const probe = await probeCandidateGpuDeviceExecution(recreated.value.ownedGpuDevice);
      if (currentState() !== 'recovering') {
        recreated.value.dispose();
        return err(
          makeKernelCompatError(
            'KernelCompatRenderer was disposed during recovery',
            'renderer-state-invalid',
          ),
        );
      }
      if (!probe.ok) {
        recreated.value.dispose();
        transitionState('device-lost');
        return probe;
      }
    }
    activeCanvas = recoveryCanvas;
    kernelRenderer = recreated.value;
    host = kernelRenderer.host;
    if (publicationSucceeded) {
      installBootMaterialShaderManifest(assets.shaderRegistry, kernelRenderer.kernelDeviceCaps);
    }
    const nextSsrFormatKnown =
      options.ssrIdentity !== undefined && kernelRenderer.kernelDeviceCaps !== undefined;
    ssrProbe.probeExecutions = nextSsrFormatKnown ? 1 : 0;
    ssrProbe.probeCompleted = nextSsrFormatKnown;
    ssrProbe.probeOk =
      nextSsrFormatKnown && kernelRenderer.kernelDeviceCaps?.backendKind === 'webgpu';
    host.setDeviceGeneration(deviceGeneration + 2);
    outputColorSpaceReport =
      kernelRenderer.outputColorSpaceReport ?? appliedOutputColorSpace('srgb');
    gtaoState.installed = false;
    gtaoState.active = false;
    gtaoState.historyFrames = 0;
    occlusionState.installed = false;
    occlusionState.refused = false;
    applyRenderingProfile(true);
    for (const feature of installedFeatures) {
      installWrappedFeature(feature);
    }
    compatCaptureFeatureRegistered = false;
    if (clusterWorkObservationEnabled) {
      setCompatCaptureFeatureInstalled(true);
    }
    compatReadbackDevice.drainAll();
    viewportOutput = host.setViewportOutputMode(viewportOutputMode);
    host.clearSubmittedTerrainReceipts();
    timingRetention.clearAll();
    clearAllObservationTicketState();
    targetRegistry.rebindHost(host);
    host.setRenderTargetResolver((w, ref) => targetRegistry.resolveTargetForHost(w, ref));
    externalTextures.recover();
    host.setExternalTextureResolver(externalTextures);
    host.setFallbackShaderRegistry(assets.shaderRegistry);
    bindFeatureErrorListener(host);
    dynamicGeometry.reset();
    frameRetention.reset();
    volumetricTracker.reset();
    temporalTracker.reset();
    sceneExtrasTracker.reset();
    publishedMeshes.reset();
    committedPerFramePassNames = undefined;
    committedCameraViews = undefined;
    lastSubmittedMapping = undefined;
    gpuHitProxyFeeder?.dispose();
    gpuHitProxyFeeder =
      kernelRenderer.ownedGpuDevice !== undefined
        ? createKernelGpuHitProxyFeeder(kernelRenderer.ownedGpuDevice)
        : undefined;
    warmedUiScenePipelines.clear();
    uiWarmShaderModule = undefined;
    uiWarmShaderDevice = undefined;
    if (sparseUiCompositor !== undefined) {
      if (kernelRenderer.ownedGpuDevice !== undefined) {
        await sparseUiCompositor.recover(kernelRenderer.ownedGpuDevice);
      } else {
        sparseUiCompositor.dispose();
        sparseUiCompositor = undefined;
      }
    } else if (kernelRenderer.ownedGpuDevice !== undefined) {
      sparseUiCompositor = await createSparseUiCompositorForDevice(host, kernelRenderer);
    }
    if (currentState() !== 'recovering') {
      sparseUiCompositor?.dispose();
      sparseUiCompositor = undefined;
      return err(
        makeKernelCompatError(
          'KernelCompatRenderer was disposed during recovery',
          'renderer-state-invalid',
        ),
      );
    }
    viewportHitRequests.invalidate('device-generation');
    activeHitFrameState = undefined;
    deviceGeneration += 1;
    graphGeneration += 1;
    transitionState('alive');
    watchDeviceLoss(kernelRenderer);
    return ok(undefined);
  }

  const transitionState = (nextState: typeof state): void => {
    const previous = state;
    if (previous === nextState) return;
    state = nextState;
    emit({ kind: 'state-changed', previous, current: nextState });
  };

  const pendingSubmissionAbort = new Set<(error: RenderError) => void>();
  let displaySubmission: ReturnType<typeof trackDisplaySubmission> | undefined;
  const drainDisplaySubmission = () => {
    const active = displaySubmission;
    displaySubmission = undefined;
    active?.drain();
  };
  const pendingObservationAbort = new Set<(reason: 'device-lost' | 'disposed') => void>();
  let activeHitFrameState: object | undefined;
  const viewportHitRequests = createViewportHitRequests({
    warmup: false,
    device: () => kernelRenderer.ownedGpuDevice,
    generation: () => deviceGeneration,
    shader: async (dev, code) => dev.createShaderModule({ code }),
    trackMeshes() {},
  });
  let unsubscribeDeviceError: (() => void) | undefined;
  const watchDeviceLoss = (target: KernelRuntimeRenderer): void => {
    unsubscribeDeviceError?.();
    unsubscribeDeviceError = target.onDeviceError?.((deviceError) => {
      if (state !== 'alive' || target !== kernelRenderer) return;
      emit({ kind: 'error', error: deviceError as unknown as RenderError });
    });
    const lostPromise = target.deviceLost;
    if (lostPromise === undefined) return;
    void lostPromise.then((info) => {
      if (target !== kernelRenderer) {
        staleLossEvents += 1;
        return;
      }
      if (state !== 'alive') return;
      const reason = String((info as { readonly reason?: unknown } | null)?.reason ?? 'unknown');
      drainDisplaySubmission();
      timingRetention.clearAll();
      lastSubmittedMapping = undefined;
      const message = String((info as { readonly message?: unknown } | null)?.message ?? 'unknown');
      const lossHint = `device-lost reason: ${reason}; message: ${message}`;
      const lossError = makeKernelCompatError(lossHint, 'device-operation-failed', {
        operation: 'renderer-event',
        cause: { code: 'device-lost', reason, message, hint: lossHint },
      });
      for (const abort of pendingSubmissionAbort) abort(lossError);
      pendingSubmissionAbort.clear();
      host.abortInFlightReadbacks();
      host.clearSubmittedTerrainReceipts();
      clearAllObservationTicketState();
      for (const abortObs of [...pendingObservationAbort]) abortObs('device-lost');
      pendingObservationAbort.clear();
      viewportHitRequests.invalidate('device-generation');
      activeHitFrameState = undefined;
      transitionState('device-lost');
      emit({
        kind: 'error',
        error: lossError,
      });
    });
  };
  watchDeviceLoss(kernelRenderer);

  const resolveLeaseWorld = (source: RenderFrameInput['source']): World | undefined => {
    if (source === null || source === undefined) return undefined;
    const mapped = leaseWorldMap.get(source as object);
    if (mapped !== undefined) return mapped;
    const candidate = (source as { readonly world?: World }).world;
    return candidate ?? attachedWorld;
  };

  const resolveInputWorld = (input: RenderFrameInput): Result<World | undefined, RenderError> => {
    const publication = (input as { readonly publication?: RenderPublicationMessage }).publication;
    if (publication !== undefined) {
      publicationReceiver ??= new KernelCompatPublicationReceiver({
        resolvePreparedMesh: publishedMeshes.resolveMesh,
        onPreparedMeshAdopted: publishedMeshes.retireSupersededHandleRevisions,
        shaderRegistry: assets.shaderRegistry,
        syncPublishedTargets: (targets, targetSources) =>
          targetRegistry.syncPublishedTargets(targets, targetSources),
        worldSystems: options.receivedWorldSystems,
        ...(resolvedDecoderContributions === undefined
          ? {}
          : { assetDecoderContributions: resolvedDecoderContributions }),
      });
      const accepted = publicationReceiver.accept(publication);
      if (!accepted.ok) return err(accepted.error);
      const lastPacket = publicationReceiver.lastAcceptedPacket();
      host.syncPublishedCanvasFrames(lastPacket?.canvasFrames);
      host.syncPublishedCloudLayer(accepted.value, lastPacket?.metadata.cloudLayer);
      host.setPublishedEditorAssistance(
        publicationReceiver.getEditorAssistance(),
        publicationReceiver.resolvePublishedMesh,
      );
      return ok(accepted.value);
    }
    return ok(resolveLeaseWorld(input.source));
  };

  const resolveDrawWorldElapsed = (
    input: RenderFrameInput,
    world: World | undefined,
    fallbackSampleTime: number,
  ): number =>
    input.sampleTimeSeconds === undefined && world !== undefined && world.hasResource(Time)
      ? world.getResource(Time).elapsed
      : fallbackSampleTime;

  const finalizeFrameSubmissionTracking = (
    world: World | undefined,
    renderTargetWorld: World | undefined,
    ticketSet: ReturnType<typeof allocateReadbackTicketSet>,
    targetFrame: PreparedCompatTargetFrame,
    publication: RenderPublicationMessage | undefined,
    receipt: FrameReceipt,
    completed: ReturnType<typeof createSubmissionCompletion>,
    width: number,
    height: number,
  ): void => {
    targetFrame.commit(frameId, deviceGeneration);
    if (ticketSet !== undefined) {
      if (ticketSet.visibleSurfaceTicketId !== undefined) {
        const records = host.getLastVisibleSurfaceRecords();
        ticketSet.visibleSurfaceRecords = new Uint32Array(records);
        const paddedRow = (width * 16 + 255) & ~255;
        ticketSet.visibleSurfaceByteLength = paddedRow * height;
      }
      const ticketCount = countTicketSetEntries(ticketSet);
      if (ticketCount > 0) {
        receiptReadbackTickets.set(frameId, ticketSet);
        const bytes = estimateTicketSetBytes(ticketSet, width, height);
        receiptTicketFootprints.set(frameId, { count: ticketCount, bytes });
        observationStats.allocationCount += ticketCount;
        refreshLiveObservationStats();
      }
    }
    if (renderTargetWorld !== undefined) timingRetention.retainFrame(frameId, completed);
    lastPublishedReceipt = publication !== undefined ? receipt : undefined;
    if (publication !== undefined && publicationReceiver !== undefined) {
      publishedMeshes.recordFrame(frameId, publicationReceiver.drawnEntityMeshes());
    }
    host.captureSubmittedGeometryReceipt?.({
      frameId: receipt.frameId,
      deviceGeneration: receipt.deviceGeneration,
      graphGeneration: receipt.graphGeneration ?? graphGeneration,
      width,
      height,
      world: renderTargetWorld ?? world,
      captureGpuCounters: ticketSet?.geometryRoutingTicketId !== undefined,
    });
    if (world !== undefined) {
      host.registerSubmittedTerrainReceipt(world, receipt, isReceiptCurrent);
      dynamicGeometry.onFrameSubmitted(world, { frameId, deviceGeneration, completed });
    }
  };

  const resolveRenderTargetWorld = (world: World | undefined): World | undefined => {
    const useBlackUiBackdrop =
      options.ui !== undefined &&
      (world === undefined || !publicationSucceeded || !worldHasCamera(world));
    if (!useBlackUiBackdrop) return world;
    if (uiOnlyWorld === undefined) {
      uiOnlyWorld = createBlackUiBackdropWorld();
    }
    return uiOnlyWorld;
  };

  const commitSubmittedWorldState = (
    world: World | undefined,
    mapping: SubmittedDisplayMapping | undefined,
    width: number,
    height: number,
    cameraEntityKey?: number | undefined,
  ): void => {
    if (world === undefined) return;
    lastSubmittedWorld = world;
    lastSubmittedMapping = mapping;
    const nextShadowClipSig = resolveWorldShadowClippingSignature(world, cameraEntityKey);
    lastStaticShadowInvalidationReason =
      lastShadowClippingSig !== undefined && nextShadowClipSig !== lastShadowClippingSig
        ? 'view-clipping-changed'
        : undefined;
    lastShadowClippingSig = nextShadowClipSig;
    volumetricTracker.onDrawSucceeded(
      host.inspectVolumetricFog(volumetricTracker.getParameterBufferSlots()),
      deviceGeneration,
    );
    sceneExtrasTracker.afterDraw(world, host.stats().objectCount);
    const committedExecuted = host.getExecutedPassNames();
    const committedRaw =
      committedExecuted.length > 0
        ? committedExecuted
        : (host.inspectGraph()?.passes.map((p) => p.name) ?? []);
    const committedAntialias = resolveCameraAntialiasLabel(
      world,
      cameraEntityKey,
      effectiveDefaultAntialias(),
    );
    temporalTracker.afterDraw(world, committedAntialias, width, height, cameraEntityKey);
    const committedGpuDriven = isCompatGpuDrivenLane(
      lastRequestedLane,
      host.renderer.supportsScene4Bgl,
    );
    committedPerFramePassNames = collectExecutedCompatPassNames(committedRaw, {
      gpuDriven: committedGpuDriven,
    });
    const { capabilities: committedCaps } = buildCompatCapabilities(
      kernelRenderer.kernelDeviceCaps,
      kernelRenderer.backendKind,
    );
    const committedRasterTsr = !committedCaps.compute || !committedCaps.storageTexture;
    const committedShadowMeta = collectShadowCastersMeta(world);
    const committedPassesWithShadow = appendCompatShadowPassNames(
      committedPerFramePassNames,
      committedShadowMeta.directionalCascades,
      committedShadowMeta.pointShadows,
    );
    committedCameraViews = targetRegistry.inspectCameraViews(
      world,
      width,
      height,
      deviceGeneration,
      committedPassesWithShadow,
      countExplicitlyHiddenEntities(world),
      committedRasterTsr,
      publicationReceiver?.resolveCameraEntityKey,
    );
  };

  const buildSubmittedFrameReceipt = (params: {
    readonly world: World | undefined;
    readonly domains: readonly CompatObservationDomain[] | undefined;
    readonly mapping: SubmittedDisplayMapping | undefined;
    readonly completed: ReturnType<typeof createSubmissionCompletion>;
    readonly coldVolumePending: boolean;
  }): FrameReceipt => {
    const shadowWorkload =
      options.shadowWorkload === true && params.world !== undefined
        ? buildShadowWorkloadObservation(
            params.world,
            frameId,
            deviceGeneration,
            graphGeneration,
            host.stats().objectCount,
          )
        : undefined;
    const rawEditor = host.getLastEditorAssistance();
    const editorAssistance =
      rawEditor === undefined
        ? undefined
        : Object.freeze({ ...rawEditor, frameId, deviceGeneration });
    const encodedTexturesPending = host.hasPendingEncodedTextures();
    const presentation =
      publicationSucceeded &&
      params.world !== undefined &&
      !params.coldVolumePending &&
      !encodedTexturesPending &&
      !uiScenePipelinePending
        ? ('ready' as const)
        : ('pending' as const);
    return {
      frameId,
      deviceGeneration,
      backendId: resolveCompatBackendId(kernelRenderer),
      graphGeneration,
      presentation,
      ...(currentProfile.configurationRevision === undefined
        ? {}
        : { configurationRevision: currentProfile.configurationRevision }),
      ...(params.coldVolumePending
        ? {
            presentationPendingReason: Object.freeze({
              code: 'feature-pipeline-preparation' as const,
              pass: 'volumetric-fog' as const,
            }),
            preparationCompleted: Promise.resolve(ok(undefined)),
          }
        : {}),
      ...(params.domains === undefined ? {} : { observationDomains: params.domains }),
      ...(params.mapping === undefined ? {} : { displayMapping: params.mapping }),
      ...(shadowWorkload === undefined ? {} : { shadowWorkload }),
      ...(editorAssistance === undefined ? {} : { editorAssistance }),
      completed: params.completed,
    } as unknown as FrameReceipt;
  };

  const preparePublishedFeaturesForDraw = (
    input: RenderFrameInput,
    width: number,
    height: number,
  ): readonly EvaluatedPublishedFeatureFeedback[] => {
    const publishedInput = input as {
      readonly publication?: RenderPublicationMessage;
      readonly onPublicationAccepted?: (accepted: {
        readonly source: string;
        readonly epoch: number;
        readonly revision: number;
      }) => void;
    };
    if (publishedInput.publication === undefined) {
      if (bridgePublishedFeatures !== undefined) {
        host.setPendingPublishedFeatures(bridgePublishedFeatures);
        bridgePublishedFeatures = undefined;
      } else {
        host.setPendingPublishedFeatures(undefined);
      }
      return [];
    }
    const acceptedPacket = publicationReceiver?.lastAcceptedPacket();
    if (acceptedPacket === undefined) {
      host.setPendingPublishedFeatures(undefined);
      return [];
    }
    publishedInput.onPublicationAccepted?.({
      source: acceptedPacket.source,
      epoch: acceptedPacket.epoch,
      revision: acceptedPacket.revision,
    });
    const payloads = new Map<string, unknown>();
    const nonAdaptedRows: (typeof acceptedPacket.features)[number][] = [];
    for (const row of acceptedPacket.features) {
      if (row.failure !== undefined) continue;
      if (host.hasAdaptedFeature(row.identity)) {
        payloads.set(row.identity, row.data);
      } else {
        nonAdaptedRows.push(row);
      }
    }
    host.setPendingPublishedFeatures(payloads.size > 0 ? payloads : undefined);
    return evaluatePublishedFeatures({
      rows: nonAdaptedRows,
      installedFeatures,
      width,
      height,
      frameNumber: frameId + 1,
      outputFormat: kernelRenderer.outputFormat,
    });
  };

  const notifyPublishedFeatureCallbacks = (
    input: RenderFrameInput,
    publishedFeatures: readonly EvaluatedPublishedFeatureFeedback[],
    receipt: FrameReceipt,
  ): void => {
    const publishedInput = input as {
      readonly publication?: RenderPublicationMessage;
      readonly onFeatureSourceSubmitted?: (
        identity: string,
        feedback: unknown,
        submission?: unknown,
      ) => void;
      readonly onFeatureSourceCompleted?: (
        completion: {
          readonly frameId: number;
          readonly deviceGeneration: number;
          readonly graphGeneration?: number;
        },
        observations: Promise<Result<readonly unknown[], RenderError>>,
        settleReadbackFlight: () => void,
      ) => void;
    };
    if (publishedInput.publication === undefined) return;
    const adaptedFeedback = host.collectFeatureSourceFeedback();
    if (publishedFeatures.length === 0 && adaptedFeedback.length === 0) return;
    for (const row of adaptedFeedback) {
      publishedInput.onFeatureSourceSubmitted?.(row.identity, row.feedback, row.submission);
    }
    for (const row of publishedFeatures) {
      publishedInput.onFeatureSourceSubmitted?.(row.identity, row.feedback);
    }
    publishedInput.onFeatureSourceCompleted?.(
      {
        frameId: receipt.frameId,
        deviceGeneration: receipt.deviceGeneration,
        ...(receipt.graphGeneration === undefined
          ? {}
          : { graphGeneration: receipt.graphGeneration }),
      },
      Promise.resolve(ok([])),
      () => {},
    );
  };

  const prepareAndSubmitDisplayViews = (
    renderTargetWorld: World,
    targetFrame: PreparedCompatTargetFrame,
    cameraEntityKey: number | undefined,
    width: number,
    height: number,
    dt: number,
    sampleTime: number,
    geometryLane?: 'automatic' | 'direct',
    sceneHdrFormat?: 'rgba16float' | 'rg11b10ufloat' | undefined,
  ): Result<
    PreparedDisplayViews & {
      readonly lightFunctionCameraPositions:
        | readonly (readonly [number, number, number])[]
        | undefined;
      readonly useMultiViewBatch: boolean;
      readonly pendingRenderedMarks: readonly (() => void)[];
    },
    RenderError
  > => {
    const display =
      cameraEntityKey === undefined
        ? targetRegistry.prepareDisplayViews(
            renderTargetWorld,
            width,
            height,
            kernelRenderer.outputFormat,
            frameId + 1,
          )
        : ok({ directCamera: cameraEntityKey as EntityHandle, views: [] });
    if (!display.ok) return display;
    const displayViews = display.value.views;
    const useMultiViewBatch =
      targetFrame.offscreenPasses.length +
        targetFrame.cameraViewSnapshotPasses.length +
        displayViews.length >
      0;
    if (useMultiViewBatch) host.beginFrameBatch();
    if (displayViews.length > 0) {
      host.prepareBatchFeatures(
        renderTargetWorld,
        displayViews.map((v) => ({
          cameraEntity: v.cameraEntity,
          width: v.width,
          height: v.height,
          render: v.needsRender,
        })),
        frameId + 1,
      );
    }
    const lightFunctionCameraPositions =
      displayViews.length === 0 ? undefined : displayViews.map((view) => view.cameraPosition);
    const pendingRenderedMarks: (() => void)[] = [];
    const offscreenRes = submitOffscreenTargetPasses(
      host,
      renderTargetWorld,
      targetFrame.offscreenPasses,
      targetFrame.cameraViewSnapshotPasses,
      targetRegistry,
      kernelRenderer.outputFormat,
      dt,
      sampleTime,
      frameId + 1,
      lightFunctionCameraPositions,
      currentProfile.renderPath,
      pendingRenderedMarks,
      geometryLane,
    );
    if (!offscreenRes.ok) {
      if (useMultiViewBatch) host.abortFrameBatch();
      emit({ kind: 'error', error: offscreenRes.error });
      return offscreenRes;
    }
    timingRetention.clearPendingDisplayParts();
    for (const view of displayViews) {
      if (!view.needsRender) continue;
      const viewDeferredSsr =
        currentProfile.renderPath === 'deferred'
          ? readActiveDeferredSsr(renderTargetWorld, view.cameraEntity)
          : undefined;
      const result = submitKernelWorldChecked(host, renderTargetWorld, {
        width: view.width,
        height: view.height,
        deviceGeneration,
        cameraEntity: view.cameraEntity,
        outputTextureId: view.textureId,
        ...(view.format === kernelRenderer.outputFormat
          ? {}
          : { outputTextureFormats: [view.format] }),
        deltaSeconds: dt,
        elapsedSeconds: sampleTime,
        frameId: frameId + 1,
        lightFunctionCameraPositions,
        renderPath: currentProfile.renderPath,
        ...(currentProfile.lightCount !== undefined
          ? { maxLocalLights: currentProfile.lightCount }
          : {}),
        ...(currentProfile.subsurfaceQuality !== undefined
          ? { subsurfaceQuality: currentProfile.subsurfaceQuality }
          : {}),
        forwardPrepass: currentProfile.forwardPrepass,
        directOutput: currentProfile.directOutput,
        ...buildStandardOutputWorldOptions(
          standardOutputPolicy,
          currentProfile,
          outputColorSpaceReport.effective,
        ),
        ...(sceneHdrFormat !== undefined ? { sceneHdrFormat } : {}),
        ...(geometryLane !== undefined ? { geometryLane } : {}),
        ...(viewDeferredSsr !== undefined ? { deferredSsr: viewDeferredSsr } : {}),
      });
      if (!result.ok) {
        timingRetention.clearPendingDisplayParts();
        if (useMultiViewBatch) host.abortFrameBatch();
        emit({ kind: 'error', error: result.error });
        return err(result.error);
      }
      timingRetention.captureDisplayViewPart();
      const viewExecuted = host.getExecutedPassNames();
      const viewRawPasses =
        viewExecuted.length > 0
          ? viewExecuted
          : (host.inspectGraph()?.passes.map((p) => p.name) ?? []);
      const viewGpuDriven = isCompatGpuDrivenLane(geometryLane, host.renderer.supportsScene4Bgl);
      const viewExecutedPasses = collectExecutedCompatPassNames(viewRawPasses, {
        gpuDriven: viewGpuDriven,
      });
      pendingRenderedMarks.push(() => view.markRendered(viewExecutedPasses));
    }
    return ok({
      ...display.value,
      lightFunctionCameraPositions,
      useMultiViewBatch,
      pendingRenderedMarks,
    });
  };

  const validateRenderTargetWorldScene = (renderTargetWorld: World): Result<void, RenderError> => {
    const sssValid = validateDeferredSubsurfaceScene(
      renderTargetWorld,
      assets,
      currentProfile.renderPath,
    );
    if (!sssValid.ok) {
      emit({ kind: 'error', error: sssValid.error });
      return sssValid;
    }
    const compactValid = validateCompactGbufferScene(
      renderTargetWorld,
      assets,
      currentProfile.renderPath,
      currentProfile.gbufferFormat,
    );
    if (!compactValid.ok) {
      emit({ kind: 'error', error: compactValid.error });
      return compactValid;
    }
    return ok(undefined);
  };

  const resolveForwardAndGtaoState = (renderTargetWorld: World, pointShadowsPublished: boolean) => {
    const forwardScreenEligibility = inspectForwardScreenShadowEligibility(
      renderTargetWorld,
      currentProfile,
      pointShadowsPublished,
    );
    const forwardAoActive =
      currentProfile.renderPath === 'forward' &&
      isAmbientOcclusionActive(renderTargetWorld, currentProfile, gtaoState);
    const forwardAoResolved = forwardAoActive
      ? readEffectiveAmbientOcclusion(renderTargetWorld, currentProfile)
      : undefined;
    const isWebGl2Backend =
      kernelRenderer.kernelDeviceCaps?.backendKind === 'wgpu-webgl2' ||
      kernelRenderer.backendKind === 'wgpu-webgl2';
    const forwardScreenShadowActive =
      forwardScreenEligibility.eligible &&
      !isWebGl2Backend &&
      !worldHasActiveSsr(renderTargetWorld);
    const hasForwardScreenShadowLights =
      forwardScreenEligibility.hasDirectionalShadow ||
      forwardScreenEligibility.localShadowCount > 0;
    const forwardScreenShadowWillProject =
      forwardScreenShadowActive &&
      hasForwardScreenShadowLights &&
      (!forwardAoActive || forwardScreenEligibility.inlineAoPossible);
    const isForwardStandardPath =
      currentProfile.renderPath !== 'deferred' &&
      currentProfile.directOutput !== true &&
      currentProfile.forwardPrepass !== false &&
      !forwardScreenShadowWillProject;
    const activeFwdSsrRaw = isForwardStandardPath
      ? readActiveDeferredSsr(renderTargetWorld)
      : undefined;
    const useForwardInlineSsr = activeFwdSsrRaw !== undefined;
    const useForwardFullDepthSsao = isForwardStandardPath && forwardAoActive;
    const inlineForwardAoActive =
      forwardScreenShadowActive && forwardAoActive && forwardScreenEligibility.inlineAoPossible;
    syncForwardGtaoFeature(inlineForwardAoActive || useForwardFullDepthSsao, renderTargetWorld);
    return {
      forwardScreenEligibility,
      forwardAoActive,
      forwardAoResolved,
      isForwardStandardPath,
      useForwardInlineSsr,
      useForwardFullDepthSsao,
    };
  };

  const syncForwardGtaoFeature = (disableGtao: boolean, renderTargetWorld: World): void => {
    if (disableGtao) {
      if (gtaoState.installed && gtaoState.active) {
        host.setFeatureEnabled('kernel.gtao', false);
        gtaoState.active = false;
      }
      return;
    }
    applyStandardProfileGtao(host, currentProfile, gtaoState, renderTargetWorld, true);
  };

  const resolveSceneHdrFormat = (
    renderTargetWorld: World,
    isDeferred: boolean,
    ticketSet: ReceiptReadbackTicketSet | undefined,
  ): 'rgba16float' | 'rg11b10ufloat' | undefined => {
    if (isDeferred || currentProfile.directOutput === true) return undefined;
    const canUseRg11 =
      options.surfaceAlphaMode !== 'premultiplied' &&
      kernelRenderer.kernelDeviceCaps?.rg11b10ufloatRenderable === true &&
      ticketSet?.hdrTicketId === undefined &&
      ticketSet?.ldrTicketId === undefined;
    if (canUseRg11 && !worldReadsDestinationAlpha(renderTargetWorld, assets)) {
      return 'rg11b10ufloat';
    }
    return kernelRenderer.kernelDeviceCaps?.rgba16floatRenderable === true
      ? 'rgba16float'
      : undefined;
  };

  const resolveCameraHistoryVersion = (
    renderTargetWorld: World,
    directCamera: EntityHandle | undefined,
  ): number => {
    const targetCamera =
      directCamera ?? (getActiveCamera(renderTargetWorld)?.entity as EntityHandle | undefined);
    if (targetCamera !== undefined) {
      const version = renderTargetWorld[worldRead].getFieldValue(
        targetCamera,
        Camera,
        'historyVersion',
      );
      if (version !== undefined) return version;
    }
    const cq = renderTargetWorld.query({ read: [Camera] });
    if (!cq.ok) return 0;
    let version = 0;
    let foundCam = false;
    cq.value.forEach((row) => {
      if (foundCam) return;
      foundCam = true;
      version =
        renderTargetWorld[worldRead].getFieldValue(row.entity, Camera, 'historyVersion') ?? 0;
    });
    return version;
  };

  const buildDeferredAoSubmitOption = (renderTargetWorld: World, isDeferred: boolean) => {
    if (!isDeferred || !isAmbientOcclusionActive(renderTargetWorld, currentProfile, gtaoState)) {
      return undefined;
    }
    const resolved = readEffectiveAmbientOcclusion(renderTargetWorld, currentProfile);
    const radius =
      resolved.ecsAo !== undefined &&
      typeof resolved.ecsAo.radius === 'number' &&
      Number.isFinite(resolved.ecsAo.radius)
        ? resolved.ecsAo.radius
        : typeof currentProfile.ambientOcclusion?.radius === 'number' &&
            Number.isFinite(currentProfile.ambientOcclusion.radius)
          ? currentProfile.ambientOcclusion.radius
          : 2.0;
    const q = resolved.quality;
    const qualityPermutation = q <= 20 ? 0 : q <= 45 ? 1 : q <= 70 ? 2 : q <= 90 ? 3 : 4;
    return {
      enabled: true,
      method: resolved.method,
      radius,
      intensity: resolved.intensity,
      spatialFilter: resolved.spatialFilter,
      temporalFilter: currentProfile.ambientOcclusion?.gtao?.temporalFilter,
      downsample: currentProfile.ambientOcclusion?.gtao?.downsample,
      useNormals: currentProfile.ambientOcclusion?.gtao?.useNormals,
      execution: gtaoState.executionOverride,
      power: currentProfile.ambientOcclusion?.power,
      bias: currentProfile.ambientOcclusion?.bias,
      fadeDistance: currentProfile.ambientOcclusion?.fadeDistance,
      fadeRadius: currentProfile.ambientOcclusion?.fadeRadius,
      falloffEnd: currentProfile.ambientOcclusion?.gtao?.falloffEnd,
      thicknessBlend: currentProfile.ambientOcclusion?.gtao?.thicknessBlend,
      numAngles: currentProfile.ambientOcclusion?.gtao?.numAngles,
      filterWidth: currentProfile.ambientOcclusion?.gtao?.filterWidth,
      temporalBlendWeight: currentProfile.ambientOcclusion?.gtao?.temporalBlendWeight,
      qualityPermutation,
    };
  };

  const beginDrawHitCapture = (
    renderTargetWorld: World,
    mapping: SubmittedDisplayMapping | undefined,
  ): ViewportHitCapture | undefined => {
    const hitCapture = createViewportHitCapture(
      (mapping?.camera ?? {}) as never,
      !viewportHitRequests.collectingDraws,
    );
    if (gpuHitProxyFeeder !== undefined) {
      gpuHitProxyFeeder.populate(renderTargetWorld, assets, mapping, hitCapture);
    } else {
      host.beginViewportHitCapture(hitCapture);
    }
    return hitCapture;
  };

  const armGraphTargetCapture = (): number => {
    activeGraphTargetCaptureMappedName = undefined;
    activeGraphTargetCaptureCandidates = undefined;
    activeGraphTargetCaptureTicketId = 0;
    activeGraphTargetCaptureExecuted = false;
    if (pendingGraphTargetCapture === undefined) return 0;
    const mappedName = resolveCompatGraphTargetMappedName(pendingGraphTargetCapture.name);
    const candidates = resolveCompatGraphTargetCandidates(pendingGraphTargetCapture.name);
    const capturableCandidates = candidates.filter((c) => CAPTURABLE_COMPAT_GRAPH_TEXTURES.has(c));
    if (mappedName === undefined && capturableCandidates.length === 0) return 0;
    setCompatCaptureFeatureInstalled(true);
    const ticketId = nextReadbackTicket++;
    activeGraphTargetCaptureMappedName = mappedName;
    activeGraphTargetCaptureCandidates =
      mappedName === undefined && capturableCandidates.length > 0
        ? new Set(capturableCandidates)
        : undefined;
    activeGraphTargetCaptureTicketId = ticketId;
    activeGraphTargetCaptureExecuted = false;
    return ticketId;
  };

  const buildForwardScreenShadowOption = (
    renderTargetWorld: World,
    forwardState: ReturnType<typeof resolveForwardAndGtaoState>,
    pointShadowsPublished: boolean,
  ) => {
    if (!forwardState.forwardScreenEligibility.eligible || currentProfile.directOutput === true) {
      return undefined;
    }
    return {
      enabled: true,
      ambientOcclusion: forwardState.forwardAoActive,
      aoRadius: forwardState.forwardAoResolved?.radius ?? 0.5,
      aoBias: forwardState.forwardAoResolved?.bias,
      aoIntensity: forwardState.forwardAoResolved?.intensity ?? 1.0,
      aoStrength: worldHasIndirectAmbientSource(renderTargetWorld) ? 1.0 : 0.0,
      gatherSpot:
        (currentProfile as { readonly forwardShadowSpotFilter?: string })
          .forwardShadowSpotFilter === 'gather',
      viewFade:
        (currentProfile as { readonly forwardShadowViewFade?: boolean }).forwardShadowViewFade ===
        true,
      pointShadowsPublished,
    };
  };

  const finalizeDrawHitCapture = (
    submitOk: boolean,
    hitCapture: ViewportHitCapture | undefined,
    mapping: SubmittedDisplayMapping | undefined,
    width: number,
    height: number,
    displayViewsCount: number,
  ): void => {
    if (submitOk && hitCapture !== undefined) {
      activeHitFrameState = {};
      viewportHitRequests.capture({
        state: activeHitFrameState,
        capture: hitCapture,
        mapping,
        width,
        height,
        gpuDriven: false,
        unsupportedView: displayViewsCount > 1,
      });
    } else {
      activeHitFrameState = undefined;
      viewportHitRequests.discardFrame();
    }
  };

  const checkUnresolvedVideos = (renderTargetWorld: World): void => {
    const unresolvedVideos =
      (
        host.ecsSource as { consumeUnresolvedVideoErrorCount?: () => number }
      ).consumeUnresolvedVideoErrorCount?.() ?? 0;
    if (unresolvedVideos > 0 && !worldHasVideoSourceProvider(renderTargetWorld)) {
      emit({
        kind: 'error',
        error: makeKernelCompatError(
          'Video texture upload unsupported: no live video frame source or importExternalTexture capability',
          'device-operation-failed',
          {
            cause: {
              code: 'video-upload-unsupported',
              expected: 'a live VIDEO_SOURCE_PROVIDER_KEY source or WebGPU importExternalTexture',
              hint: 'insert VIDEO_SOURCE_PROVIDER_KEY on the World or run on a backend with importExternalTexture support',
            },
          },
        ),
      });
    }
  };

  const captureGraphTargetDirect = (
    cap: NonNullable<typeof pendingGraphTargetCapture>,
    dev: NonNullable<ReturnType<typeof getOptionalHostRhiDevice>>,
    realTarget: ReturnType<typeof getOptionalHostGraphTarget>,
    srcTexture: NonNullable<NonNullable<ReturnType<typeof getOptionalHostGraphTarget>>['texture']>,
  ): void => {
    const encRes = dev.createCommandEncoder({ label: 'compat-graph-target-capture' });
    if (!encRes.ok) return;
    encRes.value.copyTextureToBuffer(
      { texture: srcTexture },
      {
        buffer: cap.buffer,
        offset: 0,
        bytesPerRow: cap.bytesPerRow,
        rowsPerImage: cap.height,
      },
      { width: cap.width, height: cap.height, depthOrArrayLayers: 1 },
    );
    const cmdRes = encRes.value.finish();
    if (!cmdRes.ok) return;
    dev.queue.submit([cmdRes.value]);
    const recordFrameNumber = frameId;
    const textureIdentity = getStableTextureIdentity(srcTexture);
    const fmt = realTarget?.format ?? cap.expected?.format ?? 'rgba8unorm';
    const usage = realTarget?.usage ?? cap.expected?.usage ?? 0x11;
    const sample = realTarget?.sampleCount ?? 1;
    if (realTarget === undefined) {
      recordedGraphTargetSnapshots.set(cap.name, {
        name: cap.name,
        recordFrameNumber,
        graphGeneration,
        textureIdentity,
        descriptor: {
          format: fmt,
          width: cap.width,
          height: cap.height,
          size: { width: cap.width, height: cap.height },
          usage,
          sample,
        },
      });
    }
    lastGraphTargetCopy = Object.freeze({
      targetName: cap.name,
      recordFrameNumber,
      encoded: true,
      reason: undefined,
      ...(cap.expected?.identity === undefined ? {} : { expectedIdentity: cap.expected.identity }),
      actualIdentity: Object.freeze({
        graphGeneration,
        recordFrameNumber,
        textureIdentity,
      }),
    });
  };

  const captureGraphTargetReadbackFallback = (
    cap: NonNullable<typeof pendingGraphTargetCapture>,
    ticketId: number,
  ): void => {
    const recordFrameNumber = frameId;
    const resolvedTarget = resolveCompatGraphTarget(cap.name, recordFrameNumber);
    const compatBuf = isCompatKernelReadbackBuffer(cap.buffer) ? cap.buffer : undefined;
    const rbPromise = host.readbackTicket(ticketId).then((rbRes) => {
      if (!rbRes.ok || compatBuf === undefined || compatBuf.destroyed) return;
      const rb = rbRes.value;
      const bpp = compatFormatBytesPerTexel(rb.format);
      const srcRowBytes = rb.width * bpp;
      const copyRowBytes = Math.min(srcRowBytes, cap.bytesPerRow, cap.width * bpp);
      const copyRows = Math.min(rb.height, cap.height);
      for (let y = 0; y < copyRows; y += 1) {
        const srcOff = y * srcRowBytes;
        const dstOff = y * cap.bytesPerRow;
        if (
          dstOff + copyRowBytes <= compatBuf.bytes.byteLength &&
          srcOff + copyRowBytes <= rb.pixels.byteLength
        ) {
          compatBuf.bytes.set(rb.pixels.subarray(srcOff, srcOff + copyRowBytes), dstOff);
        }
      }
    });
    if (compatBuf !== undefined) compatBuf.setPendingRead(rbPromise);
    compatReadbackDevice.trackWork(rbPromise);
    const textureIdentity = resolvedTarget?.textureIdentity ?? 0;
    lastGraphTargetCopy = Object.freeze({
      targetName: cap.name,
      recordFrameNumber,
      encoded: true,
      reason: undefined,
      ...(cap.expected?.identity === undefined ? {} : { expectedIdentity: cap.expected.identity }),
      actualIdentity: Object.freeze({
        graphGeneration,
        recordFrameNumber,
        textureIdentity,
      }),
    });
  };

  const processPendingGraphTargetCapture = (kernelGraphCaptureTicketId: number): void => {
    lastGraphTargetCopy = undefined;
    if (pendingGraphTargetCapture === undefined) return;
    const cap = pendingGraphTargetCapture;
    pendingGraphTargetCapture = undefined;
    const dev = getOptionalHostRhiDevice(host);
    const realTarget = getOptionalHostGraphTarget(host, cap.name);
    const srcTexture = realTarget?.texture;
    if (dev !== undefined && srcTexture !== undefined) {
      captureGraphTargetDirect(cap, dev, realTarget, srcTexture);
    } else if (activeGraphTargetCaptureExecuted && kernelGraphCaptureTicketId !== 0) {
      captureGraphTargetReadbackFallback(cap, kernelGraphCaptureTicketId);
    } else if (kernelGraphCaptureTicketId !== 0) {
      host.discardReadbackTicket(kernelGraphCaptureTicketId);
    }
  };

  const buildForwardInlineSsrOption = (
    renderTargetWorld: World,
    forwardState: ReturnType<typeof resolveForwardAndGtaoState>,
    directCamera: EntityHandle | undefined,
  ) => {
    if (!forwardState.isForwardStandardPath) return undefined;
    const activeFwdSsr = readActiveDeferredSsr(renderTargetWorld, directCamera);
    if (activeFwdSsr === undefined) return undefined;
    const historyVersion = forwardState.useForwardInlineSsr
      ? resolveCameraHistoryVersion(renderTargetWorld, directCamera)
      : 0;
    return {
      enabled: true,
      maxDistance: activeFwdSsr.maxDistance ?? 12,
      thickness: activeFwdSsr.thickness ?? 0.2,
      maxRoughness: activeFwdSsr.maxRoughness ?? 0.65,
      historyVersion,
    };
  };

  const buildForwardFullDepthSsaoOption = (
    forwardState: ReturnType<typeof resolveForwardAndGtaoState>,
  ) => {
    if (!forwardState.useForwardFullDepthSsao || forwardState.forwardAoResolved === undefined) {
      return undefined;
    }
    return {
      enabled: true,
      radius: forwardState.forwardAoResolved.radius,
      bias: forwardState.forwardAoResolved.bias,
      intensity: forwardState.forwardAoResolved.intensity,
    };
  };

  const buildCompactGbufferOptions = (renderTargetWorld: World, isDeferred: boolean) => {
    if (!isDeferred || currentProfile.gbufferFormat !== 'default') return {};
    return {
      compactGbuffer: true,
      ...(detectCompactReceiverChannels(renderTargetWorld) === 'channels'
        ? { compactGbufferChannels: true }
        : {}),
    };
  };

  const buildSubmitRenderScaleOption = (
    activeDrsScale: number,
    width: number,
    height: number,
  ): { renderScale: number; fixedSceneScale?: true } => {
    const cap = currentProfile.quality?.sceneShortSide ?? options.maxRenderShortSide ?? 0;
    const effective = Math.min(
      activeDrsScale,
      currentProfile.quality?.resolutionScale ?? 1,
      cap > 0 ? cap / Math.min(width, height) : 1,
    );
    if (effective >= 0.999) return { renderScale: 1 };
    return cap > 0 && effective === cap / Math.min(width, height)
      ? { renderScale: effective, fixedSceneScale: true }
      : { renderScale: effective };
  };

  const buildSubmitWorldOptions = (opts: {
    readonly onCameraExtracted: (camera: KernelStandardCameraInput) => void;
    readonly renderTargetWorld: World;
    readonly width: number;
    readonly height: number;
    readonly dt: number;
    readonly sampleTime: number;
    readonly display: (ReturnType<typeof prepareAndSubmitDisplayViews> & {
      readonly ok: true;
    })['value'];
    readonly isDeferred: boolean;
    readonly sceneHdrFormat: 'rgba16float' | 'rg11b10ufloat' | undefined;
    readonly forwardState: ReturnType<typeof resolveForwardAndGtaoState>;
    readonly pointShadowsPublished: boolean;
    readonly geometryLane: 'automatic' | 'direct' | undefined;
    readonly ticketSet: ReceiptReadbackTicketSet | undefined;
    readonly targetFrame: PreparedCompatTargetFrame;
  }) => {
    const { renderTargetWorld, isDeferred, forwardState } = opts;
    const activeDrsScale = temporalTracker.resolveDrsScale(
      renderTargetWorld,
      resolveCameraAntialiasLabel(renderTargetWorld, undefined, effectiveDefaultAntialias()),
    );
    const deferredAo = buildDeferredAoSubmitOption(renderTargetWorld, isDeferred);
    const deferredSsr = isDeferred ? readActiveDeferredSsr(renderTargetWorld) : undefined;
    const forwardInlineSsr = buildForwardInlineSsrOption(
      renderTargetWorld,
      forwardState,
      opts.display.directCamera,
    );
    const forwardFullDepthSsao = buildForwardFullDepthSsaoOption(forwardState);
    const forwardScreenShadow = buildForwardScreenShadowOption(
      renderTargetWorld,
      forwardState,
      opts.pointShadowsPublished,
    );
    return {
      width: opts.width,
      height: opts.height,
      deviceGeneration,
      deltaSeconds: opts.dt,
      elapsedSeconds: opts.sampleTime,
      frameId: frameId + 1,
      onCameraExtracted: opts.onCameraExtracted,
      cameraEntity: opts.display.directCamera,
      displayCameraViews: opts.display.views,
      lightFunctionCameraPositions: opts.display.lightFunctionCameraPositions,
      renderPath: currentProfile.renderPath,
      ...(currentProfile.lightCount !== undefined
        ? { maxLocalLights: currentProfile.lightCount }
        : {}),
      ...(currentProfile.subsurfaceQuality !== undefined
        ? { subsurfaceQuality: currentProfile.subsurfaceQuality }
        : {}),
      ...(isDeferred && currentProfile.visibleSurface === true ? { visibleSurface: true } : {}),
      forwardPrepass: currentProfile.forwardPrepass,
      directOutput: currentProfile.directOutput,
      ...(opts.sceneHdrFormat !== undefined ? { sceneHdrFormat: opts.sceneHdrFormat } : {}),
      ...(forwardInlineSsr !== undefined ? { forwardInlineSsr } : {}),
      ...(forwardFullDepthSsao !== undefined ? { forwardFullDepthSsao } : {}),
      ...(opts.geometryLane !== undefined ? { geometryLane: opts.geometryLane } : {}),
      ...(deferredAo !== undefined ? { deferredAo } : {}),
      ...(deferredSsr !== undefined ? { deferredSsr } : {}),
      ibl: currentProfile.ibl,
      ...buildCompactGbufferOptions(renderTargetWorld, isDeferred),
      ...(currentProfile.visibilityBuffer === true ? { visibilityBuffer: true } : {}),
      ...(currentProfile.clusterLod !== undefined ? { clusterLod: currentProfile.clusterLod } : {}),
      virtualShadowMap: currentProfile.virtualShadowMap,
      ...(isDeferred && currentProfile.deferredDirectionalShadowReceiver === 'projected'
        ? { projectedDirectionalShadow: true }
        : {}),
      ...(forwardScreenShadow !== undefined ? { forwardScreenShadow } : {}),
      ...buildSubmitRenderScaleOption(activeDrsScale, opts.width, opts.height),
      readbackTicketId: opts.ticketSet?.displayTicketId,
      hdrReadbackTicketId: opts.ticketSet?.hdrTicketId,
      ldrReadbackTicketId: opts.ticketSet?.ldrTicketId,
      visibleSurfaceReadbackTicketId: opts.ticketSet?.visibleSurfaceTicketId,
      geometryRoutingReadbackTicketId: opts.ticketSet?.geometryRoutingTicketId,
      ...buildStandardOutputWorldOptions(
        standardOutputPolicy,
        currentProfile,
        outputColorSpaceReport.effective,
      ),
      contactShadows: currentProfile.contactShadows,
      snapshotCopies:
        opts.targetFrame.snapshotCopies.length > 0 ? opts.targetFrame.snapshotCopies : undefined,
      extraReadbacks:
        opts.targetFrame.extraReadbacks.length > 0 ? opts.targetFrame.extraReadbacks : undefined,
    };
  };

  const handleSubmitKernelWorldFailure = (
    submitRes: {
      readonly ok: false;
      readonly failureStage: Parameters<typeof volumetricTracker.onDrawFailed>[1];
      readonly error: RenderError;
    },
    batchStarted: boolean,
    resized: boolean,
    prevWidth: number,
    prevHeight: number,
    prevGraphGeneration: number,
  ): Result<SubmittedDisplayMapping | undefined, RenderError> => {
    clearOptionalPostRenderSurfaceHook(host);
    if (batchStarted) host.abortFrameBatch();
    if (resized) {
      kernelRenderer.resize(prevWidth, prevHeight);
      graphGeneration = prevGraphGeneration;
    }
    volumetricTracker.onDrawFailed(deviceGeneration, submitRes.failureStage);
    emit({ kind: 'error', error: submitRes.error });
    return err(submitRes.error);
  };

  const onDisplaySubmissionFailure = (error: RenderError): void => {
    volumetricTracker.onDrawFailed(deviceGeneration, 'submit-failed');
    emit({ kind: 'error', error });
  };

  const recordRenderedCamerasForDraw = (
    renderTargetWorld: World,
    directCamera: EntityHandle | undefined,
    width: number,
    height: number,
  ): void => {
    if (directCamera !== undefined) {
      targetRegistry.recordCameraRendered(
        renderTargetWorld,
        directCamera,
        width,
        height,
        frameId + 1,
      );
      return;
    }
  };

  const canQueueDisplayFrame = (
    publicationSucceeded: boolean,
    batchStarted: boolean,
    resized: boolean,
    ticketSet: ReceiptReadbackTicketSet | undefined,
    collectHits: boolean,
    kernelGraphCaptureTicketId: number,
  ): boolean => {
    return (
      kernelRenderer.backendKind === 'native-kernel' &&
      kernelRenderer.onSubmittedWorkDone === undefined &&
      host.renderer.kernel.enqueueFrame !== undefined &&
      publicationSucceeded &&
      !batchStarted &&
      !resized &&
      ticketSet === undefined &&
      !collectHits &&
      kernelGraphCaptureTicketId === 0
    );
  };

  const executeRenderTargetWorldDraw = (params: {
    readonly renderTargetWorld: World;
    readonly world: World | undefined;
    readonly width: number;
    readonly height: number;
    readonly prevWidth: number;
    readonly prevHeight: number;
    readonly prevGraphGeneration: number;
    readonly resized: boolean;
    readonly dt: number;
    readonly sampleTime: number;
    readonly cameraEntityKey: number | undefined;
    readonly ticketSet: ReceiptReadbackTicketSet | undefined;
    readonly targetFrame: PreparedCompatTargetFrame;
    readonly geometryLane?: 'automatic' | 'direct' | undefined;
  }): Result<SubmittedDisplayMapping | undefined, RenderError> => {
    let mapping: SubmittedDisplayMapping | undefined;
    const sceneValid = validateRenderTargetWorldScene(params.renderTargetWorld);
    if (!sceneValid.ok) return sceneValid;

    const pointShadowsPublished = hasPublishedPointShadowProgram(assets);
    const forwardState = resolveForwardAndGtaoState(
      params.renderTargetWorld,
      pointShadowsPublished,
    );
    dynamicGeometry.warmWorldMeshes(params.renderTargetWorld);
    const isDeferred = currentProfile.renderPath === 'deferred';
    const sceneHdrFormat = resolveSceneHdrFormat(
      params.renderTargetWorld,
      isDeferred,
      params.ticketSet,
    );

    let batchStarted = false;
    try {
      const display = prepareAndSubmitDisplayViews(
        params.renderTargetWorld,
        params.targetFrame,
        params.cameraEntityKey,
        params.width,
        params.height,
        params.dt,
        params.sampleTime,
        params.geometryLane,
        sceneHdrFormat,
      );
      if (!display.ok) return display;

      batchStarted = display.value.useMultiViewBatch;
      frameRetention.beforeDraw(host);
      const compileCountBefore = renderGraphCompileCount();
      const collectHits = options.pickViewportHit === undefined && viewportHitRequests.collecting;
      let hitCapture: ViewportHitCapture | undefined;
      const submitOptions = buildSubmitWorldOptions({
        onCameraExtracted(camera) {
          // Only the display submission owns this mapping. Offscreen views have their own cameras.
          if (params.world !== undefined) {
            mapping = freezeDisplayCamera(camera, params.width, params.height);
          }
          if (collectHits) hitCapture = beginDrawHitCapture(params.renderTargetWorld, mapping);
        },
        renderTargetWorld: params.renderTargetWorld,
        width: params.width,
        height: params.height,
        dt: params.dt,
        sampleTime: params.sampleTime,
        display: display.value,
        isDeferred,
        sceneHdrFormat,
        forwardState,
        pointShadowsPublished,
        geometryLane: params.geometryLane,
        ticketSet: params.ticketSet,
        targetFrame: params.targetFrame,
      });

      const kernelGraphCaptureTicketId = armGraphTargetCapture();
      let submitRes: ReturnType<typeof submitKernelWorldChecked>;
      try {
        const allowQueue = canQueueDisplayFrame(
          publicationSucceeded,
          batchStarted,
          params.resized,
          params.ticketSet,
          collectHits,
          kernelGraphCaptureTicketId,
        );
        submitRes = submitKernelWorldChecked(
          host,
          params.renderTargetWorld,
          submitOptions,
          allowQueue,
        );
        if (submitRes.ok && submitRes.submission) {
          displaySubmission = trackDisplaySubmission(
            submitRes.submission,
            onDisplaySubmissionFailure,
          );
        }
      } finally {
        activeGraphTargetCaptureMappedName = undefined;
        activeGraphTargetCaptureTicketId = 0;
        if (hitCapture !== undefined && gpuHitProxyFeeder === undefined)
          host.endViewportHitCapture();
      }

      finalizeDrawHitCapture(
        submitRes.ok,
        hitCapture,
        mapping,
        params.width,
        params.height,
        display.value.views?.length ?? 0,
      );
      if (!submitRes.ok) {
        return handleSubmitKernelWorldFailure(
          submitRes,
          batchStarted,
          params.resized,
          params.prevWidth,
          params.prevHeight,
          params.prevGraphGeneration,
        );
      }
      if (
        renderGraphCompileCount() > compileCountBefore &&
        graphGeneration === params.prevGraphGeneration
      ) {
        graphGeneration += 1;
        recordedGraphTargetSnapshots.clear();
      }
      checkUnresolvedVideos(params.renderTargetWorld);
      if (batchStarted) {
        const batchRes = host.endFrameBatch();
        if (!batchRes.ok) {
          volumetricTracker.onDrawFailed(deviceGeneration, 'submit-failed');
          const batchErr = makeKernelCompatError(batchRes.error.message);
          emit({ kind: 'error', error: batchErr });
          return err(batchErr);
        }
      }
      for (const mark of display.value.pendingRenderedMarks) {
        mark();
      }
      recordRenderedCamerasForDraw(
        params.renderTargetWorld,
        display.value.directCamera,
        params.width,
        params.height,
      );
      processPendingGraphTargetCapture(kernelGraphCaptureTicketId);
    } catch (e) {
      if (batchStarted) host.abortFrameBatch();
      throw e;
    }
    frameRetention.afterDraw(host, params.renderTargetWorld, assets);
    commitSubmittedWorldState(
      params.world,
      mapping,
      params.width,
      params.height,
      params.cameraEntityKey,
    );
    return ok(mapping);
  };

  const validateDeferredAntialiasForDraw = (
    world: World | undefined,
    cameraEntityKey: number | undefined,
  ): RenderError | undefined => {
    if (world === undefined || currentProfile.renderPath !== 'deferred') return undefined;
    const antialiasLabel = resolveCameraAntialiasLabel(
      world,
      cameraEntityKey,
      effectiveDefaultAntialias(),
    );
    if (antialiasLabel !== 'msaa' && antialiasLabel !== 'msaa-fxaa') return undefined;
    const error = makeKernelCompatError(
      `Deferred rendering does not support camera.antialias='${antialiasLabel}'`,
      'device-operation-failed',
      {
        cause: {
          code: 'resource-descriptor-invalid',
          detail: { field: 'camera.antialias', actual: antialiasLabel },
        },
      },
    );
    emit({ kind: 'error', error });
    return error;
  };

  const validateSurfaceDynamicInputForDraw = (
    renderTargetWorld: World | undefined,
  ): RenderError | undefined => {
    const dynInputFrame = host.getSurfaceDynamicInput();
    if (dynInputFrame === undefined || renderTargetWorld === undefined) return undefined;
    const pageSchema = dynInputFrame.page.schema;
    const pageFieldSig = `${pageSchema.name}|${pageSchema.fields.map((f) => `${f.name}:${f.type}`).join(',')}`;
    const worldAssets =
      (renderTargetWorld as unknown as { readonly assets?: AssetRegistry }).assets ?? assets;
    const mrQ = renderTargetWorld.query({ read: [MeshRenderer] });
    if (!mrQ.ok) return undefined;
    let schemaMismatch = false;
    mrQ.value.forEach((row) => {
      if (schemaMismatch) return;
      const handles: readonly unknown[] = row.get(MeshRenderer).materials ?? [];
      for (const handle of handles) {
        if (typeof handle !== 'number' || handle <= 0) continue;
        const matRes = worldAssets.read(handle as never);
        if (!matRes.ok) continue;
        const matRaw = matRes.value as { readonly kind?: unknown } | undefined;
        if (matRaw?.kind !== 'material') continue;
        const mat = matRaw as MaterialAsset;
        if (mat.surface?.model !== 'single-layer-medium') continue;
        let proj: ReturnType<NonNullable<AssetRegistry['getMaterialProjectionForPayload']>>;
        try {
          proj = worldAssets.getMaterialProjectionForPayload?.(mat);
        } catch {
          proj = undefined;
        }
        const expectedSchema = proj?.surface?.dynamicInput ?? mat.surface?.dynamicInput;
        if (expectedSchema === undefined) continue;
        const expectedSig = `${expectedSchema.name}|${expectedSchema.fields.map((f: { readonly name: string; readonly type: string }) => `${f.name}:${f.type}`).join(',')}`;
        if (expectedSig !== pageFieldSig) {
          schemaMismatch = true;
          return;
        }
      }
    });
    if (!schemaMismatch) return undefined;
    const error = makeKernelCompatError(
      'the submitted Surface dynamic page matches the cooked MaterialProgramAbi layout',
      'resource-descriptor-invalid',
    );
    emit({ kind: 'error', error });
    return error;
  };

  const applyGeometryLaneForDraw = (
    rawGeometryLane: string | undefined,
  ): 'automatic' | 'direct' | undefined => {
    const geometryLane: 'automatic' | 'direct' | undefined =
      rawGeometryLane === 'direct' || rawGeometryLane === 'automatic' ? rawGeometryLane : undefined;
    lastRequestedLane =
      rawGeometryLane === 'direct'
        ? 'direct'
        : rawGeometryLane === 'gpu-driven'
          ? 'gpu-driven'
          : 'automatic';
    host.setSceneVelocityGpuDriven(
      rawGeometryLane === 'automatic' || rawGeometryLane === 'gpu-driven',
    );
    return geometryLane;
  };

  const emitGtaoCandidatePreparationFault = (): FrameReceipt => {
    gtaoState.candidatePreparationFaultArmed = false;
    const faultError = makeKernelCompatError(
      'GTAO candidate preparation fault injected before graph promotion',
      'graph-build-failed',
      {
        cause: {
          code: 'gtao-candidate-preparation-fault-injected',
          detail: { phase: 'post-allocation-before-promotion' },
        },
      },
    );
    emit({ kind: 'error', error: faultError });
    frameId += 1;
    const faultReceipt: FrameReceipt = Object.freeze({
      frameId,
      deviceGeneration,
      graphGeneration,
      presentation: 'pending' as const,
      presentationPendingReason: 'graph-build-failed',
      draws: 0,
      completed: Promise.resolve(ok(undefined)),
    }) as unknown as FrameReceipt;
    lastPublishedReceipt = faultReceipt;
    return faultReceipt;
  };

  const encodeNativeSparseUiFrame = (
    ownedGpuDevice: NonNullable<typeof kernelRenderer.ownedGpuDevice>,
    presentationTexture: NonNullable<
      ReturnType<NonNullable<typeof kernelRenderer.getPresentationTexture>>
    >,
    width: number,
    height: number,
    wantsSparseUiDisplayReadback: boolean,
    skipSceneForPendingUi: boolean,
    renderTargetWorld: World | undefined,
  ): RenderError | undefined => {
    if (sparseUiCompositor === undefined) return undefined;
    const nextFrameId = frameId + 1;
    const rawEncoder = ownedGpuDevice.createCommandEncoder({
      label: 'forgeax::sparse-ui-frame',
    });
    const encoded = sparseUiCompositor.encode(
      nextFrameId,
      rawEncoder,
      presentationTexture,
      skipSceneForPendingUi || renderTargetWorld === undefined,
    );
    if (encoded.kind === 'failed') {
      const uiErrObj = makeKernelCompatError(encoded.detail, encoded.code);
      emit({ kind: 'error', error: uiErrObj });
      return uiErrObj;
    }
    if (wantsSparseUiDisplayReadback) {
      const capture = encodeNativeTextureReadback(
        ownedGpuDevice,
        rawEncoder,
        presentationTexture,
        width,
        height,
        kernelRenderer.outputFormat,
      );
      sparseUiDisplayReadbacks.set(nextFrameId, capture);
    }
    if (skipSceneForPendingUi || renderTargetWorld === undefined) {
      const fault = options.deviceFaults?.beforeSubmit?.();
      if (fault !== undefined) {
        const faultErr = makeKernelCompatError(
          fault.hint ?? 'GPU UI submission rejected by deviceFaults.beforeSubmit',
          fault.code ?? 'queue-submit-failed',
        );
        emit({ kind: 'error', error: faultErr });
        return faultErr;
      }
    }
    ownedGpuDevice.queue.submit([rawEncoder.finish()]);
    return undefined;
  };

  const createFrameCompletionPromise = (
    submittedDeviceGen: number,
  ): Promise<Result<void, RenderError>> =>
    new Promise<Result<void, RenderError>>((resolve) => {
      let settled = false;
      const finish = (result: Result<void, RenderError>): void => {
        if (settled) return;
        settled = true;
        pendingSubmissionAbort.delete(onLoss);
        targetRegistry.drainRetiringTemporalBytes();
        resolve(result);
      };
      const onLoss = (error: RenderError): void => {
        finish(err(error));
      };
      pendingSubmissionAbort.add(onLoss);
      const completed =
        displaySubmission?.completed ??
        createSubmissionCompletion(kernelRenderer.onSubmittedWorkDone);
      void completed.then((res) => {
        if (state !== 'alive' || deviceGeneration !== submittedDeviceGen) {
          finish(
            err(
              makeKernelCompatError(
                'Device lost before frame submission completed',
                'device-operation-failed',
              ),
            ),
          );
          return;
        }
        finish(res);
      });
    });

  const recordClusterWorkObservation = (
    renderTargetWorld: World | undefined,
    receipt: FrameReceipt,
    cameraEntityKey: number | undefined,
  ): void => {
    const isWebGl2Transport =
      kernelRenderer.kernelDeviceCaps?.backendKind === 'wgpu-webgl2' ||
      kernelRenderer.backendKind === 'wgpu-webgl2';
    const { trace, nextLocalLightFingerprint, nextClusterTransportGen } =
      buildClusterWorkObservationTrace({
        renderTargetWorld,
        receipt,
        cameraEntityKey,
        frameId,
        graphGeneration,
        isWebGl2Transport,
        host,
        lastLocalLightFingerprint,
        lastClusterTransportGen,
        lastGraphTargetCopy,
      });
    lastLocalLightFingerprint = nextLocalLightFingerprint;
    lastClusterTransportGen = nextClusterTransportGen;
    lastConformanceTrace = trace;
    conformanceTraceByFrame.set(receipt.frameId, trace);
    if (conformanceTraceByFrame.size > 32) {
      const oldest = conformanceTraceByFrame.keys().next().value;
      if (oldest !== undefined) conformanceTraceByFrame.delete(oldest);
    }
  };

  const executeSparseUiAndWorldDraw = (params: {
    readonly world: World | undefined;
    readonly renderTargetWorld: World | undefined;
    readonly width: number;
    readonly height: number;
    readonly prevWidth: number;
    readonly prevHeight: number;
    readonly prevGraphGeneration: number;
    readonly resized: boolean;
    readonly dt: number;
    readonly worldElapsedSeconds: number;
    readonly cameraEntityKey: number | undefined;
    readonly ticketSet: ReceiptReadbackTicketSet | undefined;
    readonly targetFrame: PreparedCompatTargetFrame;
    readonly geometryLane: 'automatic' | 'direct' | undefined;
  }): Result<SubmittedDisplayMapping | undefined, RenderError> => {
    const ownedGpuDevice = kernelRenderer.ownedGpuDevice;
    const presentationTexture =
      sparseUiCompositor !== undefined ? kernelRenderer.getPresentationTexture?.() : undefined;
    const useNativeSparseUi =
      sparseUiCompositor !== undefined &&
      ownedGpuDevice !== undefined &&
      presentationTexture !== undefined &&
      presentationTexture !== null;
    const wantsSparseUiDisplayReadback =
      useNativeSparseUi && params.ticketSet?.displayTicketId !== undefined;
    if (wantsSparseUiDisplayReadback && params.ticketSet !== undefined) {
      params.ticketSet.displayTicketId = undefined;
    }
    const skipSceneForPendingUi =
      useNativeSparseUi && (uiScenePipelinePending || !worldHasCamera(params.world));
    let mapping: SubmittedDisplayMapping | undefined;
    if (params.renderTargetWorld !== undefined && !skipSceneForPendingUi) {
      const execRes = executeRenderTargetWorldDraw({
        renderTargetWorld: params.renderTargetWorld,
        world: params.world,
        width: params.width,
        height: params.height,
        prevWidth: params.prevWidth,
        prevHeight: params.prevHeight,
        prevGraphGeneration: params.prevGraphGeneration,
        resized: params.resized,
        dt: params.dt,
        sampleTime: params.worldElapsedSeconds,
        cameraEntityKey: params.cameraEntityKey,
        ticketSet: params.ticketSet,
        targetFrame: params.targetFrame,
        geometryLane: params.geometryLane,
      });
      if (!execRes.ok) return execRes;
      mapping = execRes.value;
    }
    if (useNativeSparseUi && ownedGpuDevice !== undefined && presentationTexture != null) {
      const uiErr = encodeNativeSparseUiFrame(
        ownedGpuDevice,
        presentationTexture,
        params.width,
        params.height,
        wantsSparseUiDisplayReadback,
        skipSceneForPendingUi,
        params.renderTargetWorld,
      );
      if (uiErr !== undefined) return err(uiErr);
    }
    return ok(mapping);
  };

  const finalizeDrawnReceipt = (
    input: RenderFrameInput,
    world: World | undefined,
    renderTargetWorld: World | undefined,
    domains: readonly CompatObservationDomain[] | undefined,
    mapping: SubmittedDisplayMapping | undefined,
    ticketSet: ReceiptReadbackTicketSet | undefined,
    targetFrame: PreparedCompatTargetFrame,
    publication: RenderPublicationMessage | undefined,
    publishedFeatures: ReturnType<typeof preparePublishedFeaturesForDraw>,
    cameraEntityKey: number | undefined,
    width: number,
    height: number,
  ): FrameReceipt => {
    frameId += 1;
    const coldVolumePending = volumetricTracker.needsColdPreparation(world, deviceGeneration);
    const completed = createFrameCompletionPromise(deviceGeneration);
    const receipt = buildSubmittedFrameReceipt({
      world,
      domains,
      mapping,
      completed,
      coldVolumePending,
    });
    if (activeHitFrameState !== undefined) {
      const primaryState = activeHitFrameState;
      activeHitFrameState = undefined;
      viewportHitRequests.submit(
        receipt,
        primaryState,
        world?.identity,
        publicationReceiver?.lastAcceptedPacket()?.revision,
        frameId,
      );
    } else {
      viewportHitRequests.discardFrame();
    }
    if (clusterWorkObservationEnabled) {
      recordClusterWorkObservation(renderTargetWorld, receipt, cameraEntityKey);
    }
    finalizeFrameSubmissionTracking(
      world,
      renderTargetWorld,
      ticketSet,
      targetFrame,
      publication,
      receipt,
      completed,
      width,
      height,
    );
    notifyPublishedFeatureCallbacks(input, publishedFeatures, receipt);
    emit(
      Object.freeze({
        kind: 'frame-submitted',
        frameId: receipt.frameId,
        deviceGeneration: receipt.deviceGeneration,
        ...(receipt.graphGeneration === undefined
          ? {}
          : { graphGeneration: receipt.graphGeneration }),
        receipt,
      }),
    );
    return receipt;
  };

  const rendererAdapter = {
    state: () => state,
    currentDeviceGeneration: () => deviceGeneration,
    bounds(
      worldOrIdentity: World | { readonly source: string; readonly epoch: number },
      entity: number,
    ) {
      if (state === 'disposed') return undefined;
      if ('source' in worldOrIdentity) {
        return publicationReceiver?.bounds(worldOrIdentity, entity);
      }
      if (worldOrIdentity !== lastSubmittedWorld && worldOrIdentity !== attachedWorld) {
        return undefined;
      }
      return computeEntityWorldBounds(worldOrIdentity, entity as EntityHandle, assets);
    },
    attach(world: World) {
      if (state === 'disposed') {
        return err(
          makeKernelCompatError('KernelCompatRenderer is disposed', 'renderer-state-invalid'),
        );
      }
      if (attachedWorld !== undefined && attachedWorld !== world) {
        viewportHitRequests.detachWorld(attachedWorld.identity);
      }
      attachedWorld = world;
      const lease = {
        world,
        dispose() {
          if (attachedWorld === world) {
            attachedWorld = undefined;
            viewportHitRequests.detachWorld(world.identity);
          }
        },
      };
      leaseWorldMap.set(lease, world);
      return ok(lease as unknown as RenderWorldLease);
    },
    draw(input: RenderFrameInput) {
      if (state !== 'alive') {
        return err(
          makeKernelCompatError(
            `KernelCompatRenderer is ${state} and cannot draw`,
            'renderer-state-invalid',
          ),
        );
      }
      // A rendering error belongs to the preceding receipt's completed promise.
      // Joining here must not fail an unrelated successor a second time.
      if (displaySubmission !== undefined) drainDisplaySubmission();
      const extentRes = inspectCanvasExtentForDraw(
        canvas,
        kernelRenderer.width,
        kernelRenderer.height,
      );
      if (!extentRes.ok) {
        return err(extentRes.error as unknown as RenderError);
      }
      const [width, height] = resolveAblatedViewportSize(extentRes.width, extentRes.height);
      const prevWidth = kernelRenderer.width;
      const prevHeight = kernelRenderer.height;
      const prevGraphGeneration = graphGeneration;
      const resized = width !== prevWidth || height !== prevHeight;
      if (resized) {
        kernelRenderer.resize(width, height);
        graphGeneration += 1;
      }
      const [sampleTime, dt] = resolveDrawTimingStep(input.sampleTimeSeconds, lastSampleTime);
      lastSampleTime = sampleTime;

      const worldRes = resolveInputWorld(input);
      if (!worldRes.ok) return worldRes;
      const world = worldRes.value;
      if (world !== undefined && !dynamicGeometry.validateWorldForDraw(world)) {
        return err(
          makeKernelCompatError(
            'World has in-flight or unrecovered derived admission',
            'frame-input-invalid',
          ),
        );
      }
      const worldElapsedSeconds = resolveDrawWorldElapsed(input, world, sampleTime);
      const publication = (input as { readonly publication?: RenderPublicationMessage })
        .publication;
      const publishedFeatures = preparePublishedFeaturesForDraw(input, width, height);
      externalTextures.beginFrame();
      const overlayErr = syncOverlays(world, sampleTime, width, height);
      if (overlayErr !== undefined) return err(overlayErr);
      const domains = armedObservationDomains;
      armedObservationDomains = undefined;
      lastObservationDomains = domains ?? [];
      const ticketSet = allocateReadbackTicketSet(domains, () => nextReadbackTicket++);

      const cameraEntityKey = (input.camera as { readonly entityKey?: number } | undefined)
        ?.entityKey;
      const aaError = validateDeferredAntialiasForDraw(world, cameraEntityKey);
      if (aaError !== undefined) return err(aaError);

      const renderTargetWorld = resolveRenderTargetWorld(world);
      const dynInputError = validateSurfaceDynamicInputForDraw(renderTargetWorld);
      if (dynInputError !== undefined) return err(dynInputError);

      const rawGeometryLane = (input as unknown as { readonly geometryLane?: string }).geometryLane;
      const geometryLane = applyGeometryLaneForDraw(rawGeometryLane);
      const targetFrame = targetRegistry.prepareFrame(
        renderTargetWorld,
        width,
        height,
        () => nextReadbackTicket++,
        frameId + 1,
      );
      if (gtaoState.candidatePreparationFaultArmed) {
        return ok(emitGtaoCandidatePreparationFault());
      }

      const drawRes = executeSparseUiAndWorldDraw({
        world,
        renderTargetWorld,
        width,
        height,
        prevWidth,
        prevHeight,
        prevGraphGeneration,
        resized,
        dt,
        worldElapsedSeconds,
        cameraEntityKey,
        ticketSet,
        targetFrame,
        geometryLane,
      });
      if (!drawRes.ok) return drawRes;

      return ok(
        finalizeDrawnReceipt(
          input,
          world,
          renderTargetWorld,
          domains,
          drawRes.value,
          ticketSet,
          targetFrame,
          publication,
          publishedFeatures,
          cameraEntityKey,
          width,
          height,
        ),
      );
    },
    requestObservation(domains: readonly CompatObservationDomain[]) {
      if (state !== 'alive') {
        return err(
          makeKernelCompatError(
            `KernelCompatRenderer is ${state} and cannot request observation`,
            'renderer-state-invalid',
            { state },
          ),
        );
      }
      if (domains.includes('visible-surface')) {
        if (currentProfile.renderPath !== 'deferred' || currentProfile.visibleSurface !== true) {
          return err(
            makeKernelCompatError(
              'visible-surface observation requires deferred renderPath with visibleSurface enabled',
              'observation-unavailable',
            ),
          );
        }
        if (countUnreadVisibleSurfaceObservations() >= MAX_UNREAD_VISIBLE_SURFACE_OBSERVATIONS) {
          return err(
            makeKernelCompatError(
              `visible-surface observation queue reached ${MAX_UNREAD_VISIBLE_SURFACE_OBSERVATIONS} unread captures`,
              'observation-budget-exceeded',
            ),
          );
        }
      }
      armedObservationDomains = [...domains];
      return ok(undefined);
    },
    async observe(
      receipt: FrameReceipt,
      opts: {
        readonly include: readonly CompatObservationInclude[];
        readonly targetReadbacks?: readonly RenderTargetReadbackTicket[] | undefined;
        readonly framebufferSnapshots?: readonly FramebufferSnapshotTicket[] | undefined;
      },
    ): Promise<Result<FrameReceiptObservation, RenderError>> {
      const targetReadbackOnly =
        (opts.targetReadbacks?.length ?? 0) > 0 &&
        opts.include.length > 0 &&
        opts.include.every((inc) => inc === 'target-readbacks');
      const staleObserveError = (): RenderError =>
        targetReadbackOnly
          ? makeKernelCompatError(
              `RenderTarget readback receipt ${receipt.frameId} invalidated by device generation ${receipt.deviceGeneration} (active ${deviceGeneration})`,
              'render-target-state-invalid',
              { reason: 'generation-mismatch' },
            )
          : makeKernelCompatError(
              `Frame receipt ${receipt.frameId} belongs to stale device generation ${receipt.deviceGeneration} (active ${deviceGeneration})`,
              'frame-receipt-stale',
            );
      if (state !== 'alive' || receipt.deviceGeneration !== deviceGeneration) {
        return err(staleObserveError());
      }
      const budgetErr = checkFeatureTextureReadbackBudget(
        opts.include,
        options.featureTextureReadbackBudgetBytes,
        kernelRenderer.width,
        kernelRenderer.height,
      );
      if (budgetErr !== undefined) return err(budgetErr);
      let resolveAbort: ((res: Result<FrameReceiptObservation, RenderError>) => void) | undefined;
      const onAbort = (_reason: 'device-lost' | 'disposed'): void => {
        resolveAbort?.(err(staleObserveError()));
      };
      const abortPromise = new Promise<Result<FrameReceiptObservation, RenderError>>((resolve) => {
        resolveAbort = resolve;
      });
      pendingObservationAbort.add(onAbort);
      const runObserve = async (): Promise<Result<FrameReceiptObservation, RenderError>> => {
        const ticketSet = receiptReadbackTickets.get(receipt.frameId);
        const obsRes = await resolveObservedDomainBuffers(
          host,
          receipt.frameId,
          receipt.deviceGeneration,
          receipt.graphGeneration ?? graphGeneration,
          ticketSet,
          opts.include,
          installedFeatures[0]?.identity ?? 'kernel',
          outputColorSpaceReport.effective,
          observationStats,
        );
        if (state !== 'alive' || receipt.deviceGeneration !== deviceGeneration) {
          return err(staleObserveError());
        }
        if (!obsRes.ok) return obsRes;
        pruneEmptyReceiptTicketSet(receiptReadbackTickets, receipt.frameId, ticketSet);
        if (ticketSet === undefined || !receiptReadbackTickets.has(receipt.frameId)) {
          receiptTicketFootprints.delete(receipt.frameId);
        } else {
          const remCount = countTicketSetEntries(ticketSet);
          if (remCount === 0) receiptTicketFootprints.delete(receipt.frameId);
          else {
            receiptTicketFootprints.set(receipt.frameId, {
              count: remCount,
              bytes: estimateTicketSetBytes(ticketSet, kernelRenderer.width, kernelRenderer.height),
            });
          }
        }
        refreshLiveObservationStats();
        let observations = obsRes.value;
        const sparseUiCapture = sparseUiDisplayReadbacks.get(receipt.frameId);
        if (sparseUiCapture !== undefined && opts.include.includes('final-display')) {
          sparseUiDisplayReadbacks.delete(receipt.frameId);
          const pixels = await sparseUiCapture.readPixels();
          if (state !== 'alive' || receipt.deviceGeneration !== deviceGeneration) {
            return err(staleObserveError());
          }
          observations = [
            ...observations,
            {
              domain: 'final-display',
              colorSpace: outputColorSpaceReport.effective,
              bytes: pixels,
              metadata: {
                width: sparseUiCapture.width,
                height: sparseUiCapture.height,
                format: sparseUiCapture.format,
                bytesPerRow: sparseUiCapture.bytesPerRow,
                frameId: receipt.frameId,
                deviceGeneration: receipt.deviceGeneration,
                graphGeneration: receipt.graphGeneration ?? graphGeneration,
              },
            } as unknown as FrameDomainObservation,
          ];
        }
        if (
          opts.include.includes('visible-surface') &&
          !observations.some((item) => item.domain === 'visible-surface')
        ) {
          return err(
            makeKernelCompatError(
              `Frame receipt ${receipt.frameId} has no unread visible-surface observation`,
              'frame-receipt-stale',
            ),
          );
        }
        const timings = opts.include.includes('timings')
          ? await timingRetention.observeForReceipt(receipt)
          : undefined;
        const draws = opts.include.includes('draws')
          ? ({ status: 'unavailable', reason: 'unsupported-lane', draws: [] } as const)
          : undefined;
        const extrasRes = await resolveObservedTargetAndSnapshotExtras(
          targetRegistry,
          receipt,
          opts.targetReadbacks,
          opts.framebufferSnapshots,
        );
        if (!extrasRes.ok) return extrasRes;
        if (state !== 'alive' || receipt.deviceGeneration !== deviceGeneration) {
          return err(staleObserveError());
        }
        return ok({
          frameId: receipt.frameId,
          deviceGeneration: receipt.deviceGeneration,
          include: opts.include,
          ...(observations.length > 0 ? { observations } : {}),
          ...(timings === undefined ? {} : { timings }),
          ...(draws === undefined ? {} : { draws }),
          ...extrasRes.value,
        });
      };
      try {
        return await Promise.race([runObserve(), abortPromise]);
      } finally {
        pendingObservationAbort.delete(onAbort);
      }
    },
    async requestViewportHit(
      request: ViewportHitRequest,
      signal?: AbortSignal,
    ): Promise<ViewportHitResult> {
      if (signal?.aborted) {
        return { kind: 'stale', reason: 'cancelled' };
      }
      const req = request as ViewportHitRequest & {
        readonly afterFrameId?: number;
        readonly deviceGeneration?: number;
        readonly worldIdentity?: unknown;
      };
      if (
        state !== 'alive' ||
        (req.deviceGeneration !== undefined && req.deviceGeneration !== deviceGeneration)
      ) {
        return { kind: 'stale', reason: 'device-generation' };
      }
      const currentWorld = attachedWorld ?? lastSubmittedWorld;
      if (
        req.worldIdentity !== undefined &&
        (currentWorld === undefined || req.worldIdentity !== currentWorld.identity)
      ) {
        return { kind: 'stale', reason: 'world-or-request' };
      }
      if (options.pickViewportHit !== undefined) {
        if (lastSubmittedWorld === undefined || lastSubmittedMapping === undefined) {
          return { kind: 'unavailable', reason: 'no-ready-frame' };
        }
        const entity = options.pickViewportHit(lastSubmittedWorld, request, lastSubmittedMapping);
        return (
          entity === null
            ? { kind: 'miss', entity: null, frameId }
            : { kind: 'hit', entity, frameId }
        ) as ViewportHitResult;
      }
      return viewportHitRequests.request(request, signal);
    },
    getViewportOutput(): ViewportOutputInspection {
      return viewportOutput;
    },
    get clusterLodStreaming() {
      return host.ecsSource.clusterLodStreaming;
    },
    setViewportOutput(mode: ViewportOutputMode): Result<ViewportOutputInspection, RenderError> {
      if (!isViewportOutputMode(mode)) {
        return err(
          makeKernelCompatError(
            `Unknown viewport output mode '${String(mode)}'`,
            'viewport-output-unsupported',
          ),
        );
      }
      viewportOutputMode = mode;
      viewportOutput = host.setViewportOutputMode(mode);
      return ok(viewportOutput);
    },
    setProfile(profile?: RenderProfile) {
      if (profile !== undefined) {
        const nextProfile: RenderProfile = { ...DEFAULT_STANDARD_PROFILE, ...profile };
        const failure = validateRenderProfile(nextProfile);
        if (failure !== undefined) {
          return err(makeKernelCompatError(failure, 'render-profile-invalid'));
        }
        updateExplicitProfileAoState(
          gtaoState,
          profile.ambientOcclusion,
          currentProfile.ambientOcclusion,
        );
        currentProfile = nextProfile;
        applyRenderingProfile(true);
      }
      return ok(undefined);
    },
    setOutputColorSpace(space: OutputColorSpace): Result<OutputColorSpaceReport, RenderError> {
      if (state === 'disposed') {
        return err(
          makeKernelCompatError('KernelCompatRenderer is disposed', 'renderer-state-invalid'),
        );
      }
      if (!isOutputColorSpace(space)) {
        return err(
          makeKernelCompatError(
            `Unsupported output color space '${String(space)}'`,
            'output-color-space-invalid',
          ),
        );
      }
      const next = kernelRenderer.setOutputColorSpace?.(space);
      if (next === undefined) {
        outputColorSpaceReport = appliedOutputColorSpace('srgb');
        return ok(outputColorSpaceReport);
      }
      if (!next.ok) {
        return err(makeKernelCompatError(next.error.hint, next.error.code));
      }
      outputColorSpaceReport = next.value;
      graphGeneration += 1;
      return ok(outputColorSpaceReport);
    },
    releaseSurface(): Result<void, RenderError> {
      if (state === 'disposed') {
        return err(
          makeKernelCompatError('KernelCompatRenderer is disposed', 'renderer-state-invalid'),
        );
      }
      surfaceAvailable = false;
      return ok(undefined);
    },
    restoreSurface(): Result<void, RenderError> {
      if (state === 'disposed') {
        return err(
          makeKernelCompatError('KernelCompatRenderer is disposed', 'renderer-state-invalid'),
        );
      }
      surfaceAvailable = true;
      graphGeneration += 1;
      return ok(undefined);
    },
    recover(): Promise<Result<void, RenderError>> {
      const current =
        recovery ??
        rebuildAfterDeviceLoss().finally(() => {
          recovery = undefined;
        });
      recovery = current;
      return current;
    },
    nativeDevice() {
      if (state !== 'alive') {
        return err(
          makeKernelCompatError('KernelCompatRenderer is not alive', 'renderer-state-invalid'),
        );
      }
      return externalTextures.nativeDevice();
    },
    importTexture(input: Parameters<typeof externalTextures.importTexture>[0]) {
      if (state !== 'alive') {
        return Promise.resolve(
          err(makeKernelCompatError('KernelCompatRenderer is not alive', 'renderer-state-invalid')),
        );
      }
      return externalTextures.importTexture(input);
    },
    setSurfaceDynamicInput(frame: SurfaceDynamicInputFrame | undefined): void {
      host.setSurfaceDynamicInput(frame);
    },
    prepareDynamicGeometry: dynamicGeometry.prepareDynamicGeometry,
    prepareDynamicGeometryCandidates: dynamicGeometry.prepareDynamicGeometryCandidates,
    prepareDynamicGeometryPipelines: dynamicGeometry.prepareDynamicGeometryPipelines,
    acceptDynamicGeometry: dynamicGeometry.acceptDynamicGeometry,
    acceptDynamicGeometryCandidates: dynamicGeometry.acceptDynamicGeometryCandidates,
    dynamicGeometryReceipt: dynamicGeometry.dynamicGeometryReceipt,
    isDynamicGeometryCurrent: dynamicGeometry.isDynamicGeometryCurrent,
    cancelDynamicGeometry: dynamicGeometry.cancelDynamicGeometry,
    retireDynamicGeometry: dynamicGeometry.retireDynamicGeometry,
    retireSupersededDynamicGeometry: dynamicGeometry.retireSupersededDynamicGeometry,
    prepareEntityResidency(world: World, entity: EntityHandle): boolean {
      return (
        state === 'alive' && attachedWorld === world && host.prepareEntityResources(world, entity)
      );
    },
    prepareMeshResidency: dynamicGeometry.prepareMeshResidency,
    reservePublishedMeshTransfer: publishedMeshes.reservePublishedMeshTransfer,
    preparePublishedMeshResidency: publishedMeshes.preparePublishedMeshResidency,
    syncPublishedCanvasFrames(
      frames: Parameters<KernelRenderHost['syncPublishedCanvasFrames']>[0],
    ) {
      host.syncPublishedCanvasFrames(frames);
    },
    setPublishedFeatures(
      rows: readonly {
        readonly identity: string;
        readonly data: unknown;
        readonly failure?: unknown;
      }[],
    ): ReadonlySet<string> {
      const payloads = new Map<string, unknown>();
      const adapted = new Set<string>();
      for (const row of rows) {
        if (row.failure !== undefined) continue;
        if (host.hasAdaptedFeature(row.identity)) {
          payloads.set(row.identity, row.data);
          adapted.add(row.identity);
        }
      }
      bridgePublishedFeatures = payloads.size > 0 ? payloads : undefined;
      return adapted;
    },
    collectFeatureSourceFeedback() {
      return host.collectFeatureSourceFeedback();
    },
    syncPublishedVideoFrames(
      world: World,
      frames: readonly { readonly clip: number; readonly frame: unknown }[],
    ) {
      host.syncPublishedVideoFrames(world, frames);
    },
    clearPublishedVideoFrames() {
      host.clearPublishedVideoFrames();
    },
    syncPublishedEntityExtras(
      world: World,
      entity: EntityHandle,
      extras: Parameters<KernelRenderHost['syncPublishedEntityExtras']>[2],
    ) {
      host.syncPublishedEntityExtras(world, entity, extras);
    },
    syncPublishedCloudLayer(
      world: World,
      cloudLayer: Parameters<KernelRenderHost['syncPublishedCloudLayer']>[1],
    ) {
      host.syncPublishedCloudLayer(world, cloudLayer);
    },
    setPublishedEditorAssistance(
      source: unknown,
      resolveAsset?: (
        handle: number,
        revision?: number,
      ) => import('@forgeax/engine-types').MeshAsset | undefined,
    ) {
      host.setPublishedEditorAssistance(source, resolveAsset);
    },
    createRenderTarget(...args: Parameters<KernelCompatTargetRegistry['createRenderTarget']>) {
      return targetRegistry.createRenderTarget(...args);
    },
    resizeRenderTarget(...args: Parameters<KernelCompatTargetRegistry['resizeRenderTarget']>) {
      return targetRegistry.resizeRenderTarget(...args);
    },
    createRenderTargetTextureSource(
      ...args: Parameters<KernelCompatTargetRegistry['createRenderTargetTextureSource']>
    ) {
      return targetRegistry.createRenderTargetTextureSource(...args);
    },
    destroyRenderTarget(...args: Parameters<KernelCompatTargetRegistry['destroyRenderTarget']>) {
      return targetRegistry.destroyRenderTarget(...args);
    },
    requestTargetReadback(
      ...args: Parameters<KernelCompatTargetRegistry['requestTargetReadback']>
    ) {
      if (state !== 'alive') {
        return err(
          makeKernelCompatError(
            `KernelCompatRenderer is ${state} and cannot request RenderTarget readback`,
            'render-target-state-invalid',
            { reason: 'generation-mismatch' },
          ),
        );
      }
      return targetRegistry.requestTargetReadback(...args);
    },
    requestFramebufferSnapshot(
      ...args: Parameters<KernelCompatTargetRegistry['requestFramebufferSnapshot']>
    ) {
      return targetRegistry.requestFramebufferSnapshot(...args);
    },
    inspect(inspectOpts?: CompatInspectOptions) {
      return createCompatInspection({
        state,
        surfaceAvailable,
        frameId,
        deviceGeneration,
        graphGeneration,
        pendingCompletionCount: pendingSubmissionAbort.size,
        backendKind: kernelRenderer.backendKind,
        outputFormat: kernelRenderer.outputFormat,
        surfaceProfile: kernelRenderer.surfaceProfile,
        outputColorSpaceReport,
        deviceCaps: kernelRenderer.kernelDeviceCaps,
        deviceLimits: kernelRenderer.kernelDeviceCaps?.limits,
        viewportOutput,
        profile: currentProfile,
        features: installedFeatures.map((f) => f.identity),
        assets,
        sceneExtras: sceneExtrasTracker.snapshot(),
        host,
        world: lastSubmittedWorld ?? attachedWorld,
        width: kernelRenderer.width,
        height: kernelRenderer.height,
        staticShadowBudgetBytes,
        staticShadowInvalidationReason: lastStaticShadowInvalidationReason,
        ssrIdentity: options.ssrIdentity,
        ssrProbe,
        captureReflectionFallbackReadback,
        textureGeneration: textureGenerationTracker,
        inspectOpts,
        pipelineCollectionHolder,
        observationStats,
        frameRetention: frameRetention.snapshot(),
        lastObservationDomains,
        dynamicGeometryInspection: dynamicGeometry.inspect(),
        volumetricFog: volumetricTracker.inspect(),
        committedPerFramePassNames,
        committedCameraViews,
        targetRegistry,
        temporalSnapshot: temporalTracker.snapshot(),
        gtaoState,
        lastRequestedLane,
        staleLossEvents,
      });
    },
    subscribe(listener: (event: Record<string, unknown>) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onError(listener: (error: RenderError) => void) {
      const wrapped = (event: Record<string, unknown>): void => {
        if (event.kind === 'error') {
          listener(event.error as RenderError);
        }
      };
      listeners.add(wrapped);
      return () => {
        listeners.delete(wrapped);
      };
    },
    dispose(): Promise<Result<void, RenderError>> {
      if (disposeInFlight !== undefined) return disposeInFlight;
      if (state === 'disposed') return Promise.resolve(ok(undefined));
      drainDisplaySubmission();
      transitionState('disposed');
      const disposeAbortError = makeKernelCompatError(
        'Renderer disposed before frame submission completed',
        'renderer-state-invalid',
      );
      for (const abort of pendingSubmissionAbort) abort(disposeAbortError);
      pendingSubmissionAbort.clear();
      host.abortInFlightReadbacks();
      for (const abortObs of [...pendingObservationAbort]) abortObs('disposed');
      pendingObservationAbort.clear();
      viewportHitRequests.invalidate('renderer');
      activeHitFrameState = undefined;
      const runCleanup = (): Result<void, RenderError> => {
        const result = runCompatDisposeSteps([
          ['listeners.clear', () => listeners.clear()],
          ['receiptReadbackTickets.clear', () => clearAllObservationTicketState()],
          ['retainedTimings.clear', () => timingRetention.clearAll()],
          [
            'externalTextures.dispose',
            () => {
              host.setExternalTextureResolver(undefined);
              externalTextures.dispose();
            },
          ],
          ['dynamicGeometry.reset', () => dynamicGeometry.reset()],
          ['frameRetention.reset', () => frameRetention.reset()],
          ['volumetricTracker.reset', () => volumetricTracker.reset()],
          ['sceneExtrasTracker.reset', () => sceneExtrasTracker.reset()],
          ['publishedMeshes.reset', () => publishedMeshes.reset()],
          ['textureGeneration.dispose', () => textureGenerationTracker.dispose()],
          [
            'pipelineCollection.dispose',
            () => {
              pipelineCollectionHolder.handle?.dispose();
              pipelineCollectionHolder.handle = undefined;
            },
          ],
          [
            'publicationReceiver.dispose',
            () => {
              publicationReceiver?.dispose();
              publicationReceiver = undefined;
            },
          ],
          [
            'targetRegistry.dispose',
            () => {
              targetRegistry.dispose();
              renderTargetOwner.dispose();
            },
          ],
          ['host.clearSubmittedTerrainReceipts', () => host.clearSubmittedTerrainReceipts()],
          [
            'kernelRenderer.dispose',
            () => {
              attachedWorld = undefined;
              lastSubmittedWorld = undefined;
              lastSubmittedMapping = undefined;
              lastPublishedReceipt = undefined;
              committedPerFramePassNames = undefined;
              committedCameraViews = undefined;
              activeRecoveryAbort?.abort();
              activeRecoveryAbort = undefined;
              unsubscribeDeviceError?.();
              unsubscribeDeviceError = undefined;
              compatCaptureFeatureRegistered = false;
              compatReadbackDevice.drainAll();
              clearOptionalPostRenderSurfaceHook(host);
              gpuHitProxyFeeder?.dispose();
              gpuHitProxyFeeder = undefined;
              sparseUiCompositor?.dispose();
              sparseUiCompositor = undefined;
              kernelRenderer.dispose();
            },
          ],
          [
            'assets.dispose',
            () => {
              if (ownsAssets) assets.dispose();
            },
          ],
        ]);
        return result;
      };
      disposeInFlight = Promise.resolve()
        .then(runCleanup)
        .finally(() => {
          disposeInFlight = undefined;
        });
      return disposeInFlight;
    },
  } as unknown as Renderer;

  const debugDrawHost: KernelCompatDebugDrawHost & {
    readonly bindGroupCounts: {
      readonly createBindGroup: number;
      readonly cacheHits: number;
      readonly cacheMisses: number;
    };
    readonly frustumStats: { readonly total: number; readonly culled: number };
  } = {
    initialization,
    get device() {
      return getOptionalHostRhiDevice(host) ?? compatReadbackDevice.device;
    },
    onError(listener: (error: RenderError) => void) {
      return (
        rendererAdapter as unknown as { onError(cb: (error: RenderError) => void): () => void }
      ).onError(listener);
    },
    configureStandard(options?: Readonly<Record<string, unknown>>) {
      const requestedColorSpace = applyStandardCompatOutputPolicy(standardOutputPolicy, options);
      if (requestedColorSpace !== undefined) {
        rendererAdapter.setOutputColorSpace(requestedColorSpace);
      }
      forwardOptionalHostConfigureStandard(host, options);
    },
    detachScene(world?: World) {
      if (world === undefined || attachedWorld === world) attachedWorld = undefined;
      if (world === undefined || lastSubmittedWorld === world) lastSubmittedWorld = undefined;
    },
    health() {
      return Object.freeze({
        state,
        deviceGeneration,
        graphGeneration,
        frameId,
      });
    },
    get perFramePassNames() {
      return rendererAdapter.inspect().perFramePassNames;
    },
    renderFeatureDiagnostics() {
      return Object.freeze([]);
    },
    get perFrameGraphInfo() {
      const graph = host.inspectGraph();
      return Object.freeze({
        generation: graphGeneration,
        resources: Object.freeze([]),
        passes: Object.freeze(
          (graph?.passes ?? [])
            .filter((p) => !p.name.startsWith('__compat-capture.'))
            .map((p) => Object.freeze({ name: p.name })),
        ),
      });
    },
    getCurrentGraphTarget(name: string) {
      return resolveCompatGraphTarget(name);
    },
    requestGraphTargetCapture(request: unknown) {
      if (
        typeof request === 'object' &&
        request !== null &&
        typeof (request as { name?: unknown }).name === 'string' &&
        (request as { buffer?: unknown }).buffer !== undefined &&
        typeof (request as { bytesPerRow?: unknown }).bytesPerRow === 'number' &&
        typeof (request as { width?: unknown }).width === 'number' &&
        typeof (request as { height?: unknown }).height === 'number'
      ) {
        setCompatCaptureFeatureInstalled(true);
        pendingGraphTargetCapture = request as PendingGraphTargetCaptureRequest;
      }
    },
    cancelGraphTargetCapture(requestOrName: unknown) {
      if (pendingGraphTargetCapture === undefined) return;
      if (typeof requestOrName === 'string') {
        if (pendingGraphTargetCapture.name === requestOrName) pendingGraphTargetCapture = undefined;
      } else if (pendingGraphTargetCapture === requestOrName) {
        pendingGraphTargetCapture = undefined;
      }
    },
    setClusterWorkObservationForConformance(enabled: boolean) {
      clusterWorkObservationEnabled = enabled;
      setCompatCaptureFeatureInstalled(enabled);
      if (!enabled) {
        lastConformanceTrace = undefined;
        conformanceTraceByFrame.clear();
      }
    },
    clusterWorkObservationForConformance(requestedFrameId?: number) {
      if (!clusterWorkObservationEnabled) return undefined;
      const trace =
        requestedFrameId !== undefined
          ? conformanceTraceByFrame.get(requestedFrameId)
          : lastConformanceTrace;
      if (trace === undefined) {
        return Object.freeze({ status: 'unavailable' as const, reason: 'awaiting-write' as const });
      }
      return trace.clusterWork;
    },
    clusterWorkFrameTraceForConformance(requestedFrameId?: number) {
      if (!clusterWorkObservationEnabled) return undefined;
      if (requestedFrameId !== undefined) return conformanceTraceByFrame.get(requestedFrameId);
      return lastConformanceTrace;
    },
    setGtaoExecutionOverrideForConformance(execution: 'compute' | 'fragment' | undefined) {
      gtaoState.executionOverride = execution;
    },
    armGtaoCandidatePreparationFailureForConformance() {
      gtaoState.candidatePreparationFaultArmed = true;
    },
    observeCurrentFrame(req: { readonly semantic: string }) {
      const backendId =
        kernelRenderer.backendKind === 'wgpu-webgl2'
          ? ('wgpu-webgl2' as const)
          : ('webgpu' as const);
      return observeCurrentCompatFrame({
        state,
        semantic: req.semantic,
        world: resolveRenderTargetWorld(lastSubmittedWorld ?? attachedWorld),
        width: kernelRenderer.width,
        height: kernelRenderer.height,
        frameId,
        elapsedSeconds: lastSampleTime,
        backendId,
        allocateTicketId: () => nextReadbackTicket++,
        renderWithTicket: (world, ticket) =>
          host.renderWorld(world, {
            width: ticket.width,
            height: ticket.height,
            deltaSeconds: 0,
            elapsedSeconds: ticket.elapsedSeconds,
            ...(ticket.readbackTicketId === undefined
              ? {}
              : { readbackTicketId: ticket.readbackTicketId }),
            ...(ticket.hdrReadbackTicketId === undefined
              ? {}
              : { hdrReadbackTicketId: ticket.hdrReadbackTicketId }),
            ...(ticket.ldrReadbackTicketId === undefined
              ? {}
              : { ldrReadbackTicketId: ticket.ldrReadbackTicketId }),
          }),
        readbackTicket: (ticketId) => host.readbackTicket(ticketId),
      });
    },
    _internal_setRenderOverlay(source: DebugDrawSource | undefined) {
      host.bindOverlayLineSource(source ?? null);
    },
    get bindGroupCounts() {
      return Object.freeze({ createBindGroup: 0, cacheHits: 0, cacheMisses: 0 });
    },
    get frustumStats() {
      return Object.freeze({ total: host.stats().objectCount, culled: 0 });
    },
  };
  const featureHost: KernelCompatFeatureHost = {
    async installRenderFeature(feature: RenderFeature<unknown>) {
      const res = installWrappedFeature(feature);
      return res.ok ? ok(undefined) : err(makeKernelCompatError(res.error.message));
    },
    async uninstallRenderFeature(feature: RenderFeature<unknown>) {
      host.uninstallFeature(feature.identity);
      return ok(undefined);
    },
  };

  const optionalDevice = getOptionalHostRhiDevice(host);
  return ok({
    renderer: rendererAdapter,
    get host() {
      return host;
    },
    get kernelRenderer() {
      return kernelRenderer;
    },
    ...(optionalDevice === undefined ? {} : { device: optionalDevice }),
    assets,
    initialization,
    debugDrawHost,
    featureHost,
  });
}
