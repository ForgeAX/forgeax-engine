// `Renderer`-compatible adapter over `createKernelRenderer` / `KernelRenderHost`.
// Allows `createApp`, `tools/view` viewports/previews, and full-featured ECS apps (input,
// picking, debug-draw, Cordis plugins, observation readback) to run on the unified RenderKernel
// pipeline without touching legacy `packages/render/src/world/*` or `packages/render-graph`.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { DebugDrawSource } from '@forgeax/engine-debug-draw';
import { type EntityHandle, Time, type World } from '@forgeax/engine-ecs';
import {
  appliedOutputColorSpace,
  type BarrelDistortionMapping,
  Camera,
  DEFAULT_STANDARD_PROFILE,
  defaultViewportOutputInspection,
  type FramebufferSnapshotTicket,
  type FrameDomainObservation,
  type FrameReceipt,
  type FrameReceiptObservation,
  type GpuPassTimingObservation,
  type GpuPassTimingRef,
  isOutputColorSpace,
  isViewportOutputMode,
  MeshRenderer,
  type OutputColorSpace,
  type OutputColorSpaceReport,
  PointLight,
  type RenderAblation,
  type RenderError,
  type Renderer,
  type RendererOptions,
  type RenderFeature,
  type RenderFrameInput,
  type RenderProfile,
  type RenderPublicationMessage,
  RenderPublicationTargetOwner,
  type RenderTargetReadbackTicket,
  type RenderWorldLease,
  SpotLight,
  type SsrAdmissionIdentity,
  type SurfaceDynamicInputFrame,
  type ViewportHitRequest,
  type ViewportHitResult,
  type ViewportOutputInspection,
  type ViewportOutputMode,
  validateRenderProfile,
} from '@forgeax/engine-render';
import {
  createViewportHitCapture,
  createViewportHitRequests,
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
  KernelStandardPipelineFrame,
  TextureOrTempId,
} from '@forgeax/engine-render-kernel';
import type {
  RhiCanvasTarget,
  RhiCaps,
  RhiDevice,
  ShaderModule as RhiShaderModule,
  Texture as RhiTexture,
} from '@forgeax/engine-rhi';
import { Transform } from '@forgeax/engine-scene';
import { err, type MaterialAsset, ok, type Result } from '@forgeax/engine-types';
import { installDefaultAssetDecoders } from './asset-contributions';
import { stagePublicationAssets } from './asset-publication';
import {
  type CreateKernelRendererOptions,
  createKernelRenderer,
  type KernelRuntimeRenderer,
} from './createKernelRenderer';
import { createEngineMetrics } from './engine-metrics-internal';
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
  buildStandardOutputWorldOptions,
  CAPTURABLE_COMPAT_GRAPH_TEXTURES,
  type CompatObservationDomain,
  type CompatObservationInclude,
  checkFeatureTextureReadbackBudget,
  clearOptionalPostRenderSurfaceHook,
  collectExecutedCompatPassNames,
  collectWrittenBuilderTextureIds,
  compatFormatBytesPerTexel,
  createBlackUiBackdropWorld,
  createCompatGtaoState,
  createCompatInitialization,
  createCompatKernelReadbackDevice,
  createDebugLineSync,
  createStandardCompatOutputPolicy,
  createSubmissionCompletion,
  createTextureGenerationTracker,
  DEFAULT_STATIC_SHADOW_BUDGET_BYTES,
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
  LINEAR_READBACK_TICKETS,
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
  updateExplicitProfileAoState,
  validateCompatStartupBudgets,
  worldHasCamera,
  worldHasVideoSourceProvider,
  wrapCompatPreparedBufferFeature,
} from './kernel-compat-helpers';
import {
  buildCompatCapabilities,
  buildShadowWorkloadObservation,
  buildTimingObservationFromData,
  type CompatInspectOptions,
  collectShadowCastersMeta,
  combineTimingParts,
  countExplicitlyHiddenEntities,
  createCompatInspection,
  hasPublishedPointShadowProgram,
  inspectForwardScreenShadowEligibility,
  makeTimingUnavailable,
  type RetainedTimingCapture,
  type RetainedTimingPart,
  readActiveDeferredSsr,
  resolveCameraAntialiasLabel,
  resolveWorldShadowClippingSignature,
  type SsrFormatProbeState,
  validateCompatGpuPassTimingOptions,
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
  evaluatePublishedFeatures,
  extractSubmittedBarrelMapping,
  inspectCanvasExtentForDraw,
  type KernelCompatCurrentFrameObservation,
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
import { createKernelCompatVolumetricTracker } from './kernel-compat-volumetric';
import {
  createKernelGpuHitProxyFeeder,
  type KernelGpuHitProxyFeeder,
} from './kernel-gpu-hit-proxy';
import { createMaterialSourceCompiler } from './material-source-compiler';
import {
  encodeNativeTextureReadback,
  type NativeSurfaceReadbackCapture,
  wrapNativeCommandEncoder,
  wrapNativeGpuDeviceAsRhiDevice,
} from './native-gpu-rhi-bridge';
import { stagePublicationShaders } from './shader-publication';
export type KernelCompatViewportHitPicker = (
  world: World,
  request: ViewportHitRequest,
  mapping: BarrelDistortionMapping,
) => EntityHandle | null;

export interface CreateKernelCompatRendererOptions extends CreateKernelRendererOptions {
  /** Optional bundler/publication options (`shaderManifestUrl`, `importTransport`, etc.). */
  readonly bundler?: BundlerOptions | undefined;
  /** Optional CPU/geometry ray-pick resolver invoked by `renderer.requestViewportHit`. */
  readonly pickViewportHit?: KernelCompatViewportHitPicker | undefined;
  /** Optional initial `RenderFeature` list to adapt onto `KernelRenderHost`. */
  readonly features?: readonly RenderFeature<unknown>[] | undefined;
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
  /** Optional UI paint source (`rgba` or `sparse-strips`) composited over the frame. */
  readonly ui?: RendererOptions['ui'];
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
}

export interface KernelCompatDebugDrawHost {
  readonly initialization: Promise<Result<void, RenderError>>;
  readonly device?: RhiDevice | undefined;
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
  readonly device?: RhiDevice | undefined;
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
  if (
    effectiveAssets === undefined &&
    (options.bundler !== undefined || options.publicationSource !== undefined)
  ) {
    const shaderPub = stagePublicationShaders(options.bundler);
    const staged = stagePublicationAssets(options.bundler, { shaderPublication: shaderPub });
    staged.assets.setMaterialSourceCompiler(
      createMaterialSourceCompiler(staged.assets.shaderRegistry, undefined),
    );
    installDefaultAssetDecoders(staged.assets);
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
    ...(effectiveAssets === undefined ? {} : { assets: effectiveAssets }),
    ...(specularAaWgsl === undefined ? {} : { specularAaWgsl }),
    ...(environmentMultiScatteringWgsl === undefined ? {} : { environmentMultiScatteringWgsl }),
    ...(forwardPositionOnlyDepth === undefined ? {} : { forwardPositionOnlyDepth }),
  } as CreateKernelRendererOptions);
  if (!created.ok) return created;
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
  if (options.standardProfile !== undefined) {
    if (isExplicitProfileAoConfig(options.standardProfile.ambientOcclusion)) {
      gtaoState.explicitProfileAo = true;
    }
    applyStandardProfileOcclusion(host, currentProfile, occlusionState);
    applyStandardProfileGtao(host, currentProfile, gtaoState);
    host.setGiConfig(currentProfile.gi);
    host.setRoughRefractionEnabled(currentProfile.roughRefraction === true);
    host.setAtmosphereAerialQuality(
      currentProfile.atmosphere?.aerialPerspectiveQuality === 'fast' ? 'fast' : 'rgb',
    );
  } else {
    host.setRoughRefractionEnabled(currentProfile.roughRefraction === true);
  }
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
  let bridgedRhiDevice: RhiDevice | undefined =
    kernelRenderer.ownedGpuDevice !== undefined
      ? wrapNativeGpuDeviceAsRhiDevice(kernelRenderer.ownedGpuDevice)
      : undefined;
  let gpuHitProxyFeeder: KernelGpuHitProxyFeeder | undefined =
    kernelRenderer.ownedGpuDevice !== undefined && bridgedRhiDevice !== undefined
      ? createKernelGpuHitProxyFeeder(kernelRenderer.ownedGpuDevice, bridgedRhiDevice)
      : undefined;
  let sparseUiCompositor:
    | Awaited<ReturnType<KernelRenderHost['createSparseUiCompositor']>>
    | undefined;
  if (
    options.ui?.kind === 'sparse-strips' &&
    Object.values(options.ui.shaders).every((s) => typeof s === 'string' && s.trim().length > 0) &&
    bridgedRhiDevice !== undefined &&
    kernelRenderer.ownedGpuDevice !== undefined
  ) {
    const ownedDev = kernelRenderer.ownedGpuDevice;
    sparseUiCompositor = await host.createSparseUiCompositor({
      source: options.ui,
      device: bridgedRhiDevice,
      format: kernelRenderer.outputFormat,
      createShaderModule: async (_dev, code) =>
        ownedDev.createShaderModule({ code }) as unknown as RhiShaderModule,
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
  }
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
    let sigParts: string[] | undefined;
    mq.value.forEach((row) => {
      const mr = row.get(MeshRenderer);
      const handle = mr.materials?.[0];
      if (handle === undefined) return;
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

  const timingConfig = validateCompatGpuPassTimingOptions(options.gpuPassTiming);
  const retainedTimings = new Map<number, RetainedTimingCapture>();
  let latestKnownGoodTiming: GpuPassTimingRef | undefined;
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
    readonly buffer: import('@forgeax/engine-rhi').Buffer;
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
  let lastSubmittedMapping: BarrelDistortionMapping | undefined;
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
  const countTicketSetEntries = (ticketSet: ReceiptReadbackTicketSet): number => {
    let count = 0;
    if (ticketSet.displayTicketId !== undefined) count += 1;
    for (const [, key] of LINEAR_READBACK_TICKETS) {
      if (ticketSet[key] !== undefined) count += 1;
    }
    if (ticketSet.visibleSurfaceTicketId !== undefined) count += 1;
    return count;
  };
  const estimateTicketSetBytes = (
    ticketSet: ReceiptReadbackTicketSet,
    w: number,
    h: number,
  ): number => {
    const align256 = (n: number) => (n + 255) & ~255;
    let bytes = 0;
    if (ticketSet.displayTicketId !== undefined)
      bytes += align256(Math.max(1, w) * 4) * Math.max(1, h);
    for (const [domain, key] of LINEAR_READBACK_TICKETS) {
      if (ticketSet[key] === undefined) continue;
      const bpp = domain === 'linear-hdr' ? 8 : 4;
      bytes += align256(Math.max(1, w) * bpp) * Math.max(1, h);
    }
    if (ticketSet.visibleSurfaceTicketId !== undefined) {
      bytes += ticketSet.visibleSurfaceByteLength ?? align256(Math.max(1, w) * 16) * Math.max(1, h);
    }
    return bytes;
  };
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
  host.setExternalTextureResolver(externalTextures);
  host.setFallbackShaderRegistry(assets.shaderRegistry);
  host.setFeatureErrorListener((error) => emit({ kind: 'error', error }));
  const dynamicGeometry = createKernelDynamicGeometryController({
    getGeneration: () => deviceGeneration,
    getAttachedWorld: () => attachedWorld,
    getAssets: () => assets,
    getNativeDevice: () => {
      if (state !== 'alive') return undefined;
      const dev = externalTextures.nativeDevice();
      return dev.ok ? dev.value : undefined;
    },
    getRenderPath: () =>
      currentProfile.renderPath === 'auto' ? undefined : currentProfile.renderPath,
    maxMeshBytes: options.dynamicGeometryMeshBudgetBytes,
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
    kernelRenderer.dispose();
    const recreated = await createKernelRenderer(canvas, {
      ...options,
      deviceFaults: resolvedDeviceFaults,
      assets,
    });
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
    kernelRenderer = recreated.value;
    host = kernelRenderer.host;
    host.setDeviceGeneration(deviceGeneration + 2);
    outputColorSpaceReport =
      kernelRenderer.outputColorSpaceReport ?? appliedOutputColorSpace('srgb');
    gtaoState.installed = false;
    gtaoState.active = false;
    gtaoState.historyFrames = 0;
    occlusionState.installed = false;
    occlusionState.refused = false;
    applyStandardProfileOcclusion(host, currentProfile, occlusionState);
    applyStandardProfileGtao(host, currentProfile, gtaoState);
    host.setGiConfig(currentProfile.gi);
    host.setRoughRefractionEnabled(currentProfile.roughRefraction === true);
    host.setAtmosphereAerialQuality(
      currentProfile.atmosphere?.aerialPerspectiveQuality === 'fast' ? 'fast' : 'rgb',
    );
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
    clearRetainedTimings();
    clearAllObservationTicketState();
    targetRegistry.rebindHost(host);
    host.setRenderTargetResolver((w, ref) => targetRegistry.resolveTargetForHost(w, ref));
    externalTextures.recover();
    host.setExternalTextureResolver(externalTextures);
    host.setFallbackShaderRegistry(assets.shaderRegistry);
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
    bridgedRhiDevice =
      kernelRenderer.ownedGpuDevice !== undefined
        ? wrapNativeGpuDeviceAsRhiDevice(kernelRenderer.ownedGpuDevice)
        : undefined;
    gpuHitProxyFeeder =
      kernelRenderer.ownedGpuDevice !== undefined && bridgedRhiDevice !== undefined
        ? createKernelGpuHitProxyFeeder(kernelRenderer.ownedGpuDevice, bridgedRhiDevice)
        : undefined;
    warmedUiScenePipelines.clear();
    uiWarmShaderModule = undefined;
    uiWarmShaderDevice = undefined;
    if (sparseUiCompositor !== undefined && bridgedRhiDevice !== undefined) {
      await sparseUiCompositor.recover(bridgedRhiDevice);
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

  const pendingDisplayTimingParts: RetainedTimingPart[] = [];
  const clearPendingDisplayTimingParts = (): void => {
    for (const part of pendingDisplayTimingParts) {
      part.handle.release();
    }
    pendingDisplayTimingParts.length = 0;
  };

  const clearRetainedTimings = (): void => {
    clearPendingDisplayTimingParts();
    for (const entry of retainedTimings.values()) {
      entry.handle?.release();
      entry.handle = undefined;
    }
    retainedTimings.clear();
  };

  const resolveRetainedTimingEntry = (
    entry: RetainedTimingCapture,
  ): Promise<GpuPassTimingObservation> => {
    if (entry.resolved !== undefined) return Promise.resolve(entry.resolved);
    if (entry.resolving !== undefined) return entry.resolving;
    const handle = entry.handle;
    if (handle === undefined) {
      return Promise.resolve({
        status: 'failed',
        error: {
          code: 'timestamp-readback-failed',
          expected: 'GPU timing capture recorded for submitted frame',
          hint: 'verify the frame executed on a device with timestamp-query enabled',
          detail: { frameId: entry.frameId },
        },
        ...(latestKnownGoodTiming === undefined ? {} : { latestKnownGood: latestKnownGoodTiming }),
      });
    }
    const pending = handle.resolve().then((resolved) => {
      entry.resolving = undefined;
      entry.handle = undefined;
      if (!resolved.ok) {
        const failed: GpuPassTimingObservation = {
          status: 'failed',
          error: {
            code: 'timestamp-readback-failed',
            expected: 'GPU timing readback to succeed',
            hint: resolved.error.message,
            detail: { frameId: entry.frameId },
          },
          ...(latestKnownGoodTiming === undefined
            ? {}
            : { latestKnownGood: latestKnownGoodTiming }),
        };
        entry.resolved = failed;
        return failed;
      }
      const obs = buildTimingObservationFromData(entry, resolved.value);
      entry.resolved = obs;
      if (obs.status === 'complete' || obs.status === 'partial') {
        latestKnownGoodTiming = {
          frameId: entry.frameId,
          deviceGeneration: entry.deviceGeneration,
          graphGeneration: entry.graphGeneration,
        };
      }
      return obs;
    });
    entry.resolving = pending;
    return pending;
  };

  const retainFrameTiming = (
    submittedFrameId: number,
    completed: ReturnType<typeof createSubmissionCompletion>,
  ): void => {
    if (timingConfig === undefined || timingConfig.invalidReason !== undefined) {
      clearPendingDisplayTimingParts();
      return;
    }
    const finalHandle = kernelRenderer.consumeLastFrameTimingHandle?.();
    const finalPassNames = host.inspectGraph()?.passes.map((p) => p.name) ?? [];
    const parts: RetainedTimingPart[] = pendingDisplayTimingParts.splice(0);
    if (finalHandle !== undefined) {
      parts.push({ passNames: finalPassNames, handle: finalHandle });
    }
    const { passNames, handle } =
      parts.length > 0
        ? combineTimingParts(parts)
        : { passNames: finalPassNames, handle: undefined };
    const backendKind: RhiCaps['backendKind'] =
      kernelRenderer.backendKind === 'wgpu-webgl2' ? 'wgpu-webgl2' : 'webgpu';
    const capturedGeneration = deviceGeneration;
    const entry: RetainedTimingCapture = {
      frameId: submittedFrameId,
      deviceGeneration: capturedGeneration,
      graphGeneration,
      backendKind,
      passNames,
      handle,
    };
    retainedTimings.set(submittedFrameId, entry);
    if (handle !== undefined) {
      void completed.then((res) => {
        if (
          res.ok &&
          state === 'alive' &&
          deviceGeneration === capturedGeneration &&
          entry.handle !== undefined &&
          entry.resolved === undefined
        ) {
          void resolveRetainedTimingEntry(entry);
        }
      });
    }
    while (retainedTimings.size > timingConfig.retentionFrames) {
      const oldestKey = retainedTimings.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = retainedTimings.get(oldestKey);
      evicted?.handle?.release();
      retainedTimings.delete(oldestKey);
    }
    const maxActiveHandles = Math.max(1, timingConfig.maxFramesInFlight - 1);
    let activeHandles = 0;
    for (const candidate of retainedTimings.values()) {
      if (candidate.handle !== undefined && candidate.resolved === undefined) activeHandles += 1;
    }
    if (activeHandles > maxActiveHandles) {
      for (const candidate of retainedTimings.values()) {
        if (activeHandles <= maxActiveHandles) break;
        if (
          candidate.handle !== undefined &&
          candidate.resolved === undefined &&
          candidate.resolving === undefined
        ) {
          candidate.handle.release();
          candidate.handle = undefined;
          activeHandles -= 1;
        }
      }
    }
  };

  const observeTimingsForReceipt = async (
    receipt: FrameReceipt,
  ): Promise<GpuPassTimingObservation> => {
    const caps = kernelRenderer.kernelDeviceCaps;
    if (timingConfig === undefined) {
      return makeTimingUnavailable(
        'gpu-timing-not-enabled',
        'gpuPassTiming option enabled at renderer construction',
        'pass gpuPassTiming: {} when constructing the renderer',
        caps,
      );
    }
    if (timingConfig.invalidReason !== undefined) {
      return {
        status: 'unavailable',
        reason: timingConfig.invalidReason,
        capability: {
          timestampQuery: caps?.timestampQuery === true,
          timestampPeriodNanoseconds: caps?.timestampPeriodNanoseconds ?? null,
        },
      };
    }
    const period = caps?.timestampPeriodNanoseconds;
    if (
      caps?.timestampQuery !== true ||
      typeof period !== 'number' ||
      !Number.isFinite(period) ||
      period <= 0
    ) {
      return makeTimingUnavailable(
        'timestamp-query-unsupported',
        'the active device exposes timestamp-query',
        'use a backend that supports timestamp-query',
        caps,
      );
    }
    const entry = retainedTimings.get(receipt.frameId);
    if (receipt.deviceGeneration !== deviceGeneration) {
      return {
        status: 'failed',
        error: {
          code: 'timing-device-generation-stale',
          expected: 'receipt from the active deviceGeneration',
          hint: 'discard timing receipts from prior device generations after recovery',
          detail: { frameId: receipt.frameId, deviceGeneration: receipt.deviceGeneration },
        },
        ...(latestKnownGoodTiming === undefined ? {} : { latestKnownGood: latestKnownGoodTiming }),
      };
    }
    if (entry === undefined) {
      return {
        status: 'failed',
        error: {
          code: 'timing-retention-expired',
          expected: 'receipt within retentionFrames window and active deviceGeneration',
          hint: 'observe frame receipts before retentionFrames newer frames are submitted',
          detail: { frameId: receipt.frameId, deviceGeneration: receipt.deviceGeneration },
        },
        ...(latestKnownGoodTiming === undefined ? {} : { latestKnownGood: latestKnownGoodTiming }),
      };
    }
    if (entry.resolved !== undefined) return entry.resolved;
    return resolveRetainedTimingEntry(entry);
  };

  const pendingSubmissionAbort = new Set<(error: RenderError) => void>();
  const pendingObservationAbort = new Set<(reason: 'device-lost' | 'disposed') => void>();
  let activeHitFrameState: object | undefined;
  const viewportHitRequests = createViewportHitRequests({
    warmup: false,
    device: () =>
      getOptionalHostRhiDevice(host) ??
      bridgedRhiDevice ??
      ({ caps: { backendKind: 'null' } } as never),
    generation: () => deviceGeneration,
    shader: async (_dev, code) => {
      const gpuDev = kernelRenderer.ownedGpuDevice;
      if (gpuDev === undefined) {
        throw new Error('Backend does not provide createShaderModuleImmediate for Hit Proxy');
      }
      return gpuDev.createShaderModule({ code }) as unknown as RhiShaderModule;
    },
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
      if (state !== 'alive' || target !== kernelRenderer) return;
      const reason = String((info as { readonly reason?: unknown } | null)?.reason ?? 'unknown');
      clearRetainedTimings();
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
    if (renderTargetWorld !== undefined) retainFrameTiming(frameId, completed);
    lastPublishedReceipt = publication !== undefined ? receipt : undefined;
    if (publication !== undefined && publicationReceiver !== undefined) {
      publishedMeshes.recordFrame(frameId, publicationReceiver.drawnEntityMeshes());
    }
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
    mapping: BarrelDistortionMapping | undefined,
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
    const committedAntialias = resolveCameraAntialiasLabel(world, cameraEntityKey);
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
    readonly mapping: BarrelDistortionMapping | undefined;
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
      ...(params.mapping === undefined ? {} : { barrelDistortion: params.mapping }),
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
    clearPendingDisplayTimingParts();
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
        clearPendingDisplayTimingParts();
        if (useMultiViewBatch) host.abortFrameBatch();
        emit({ kind: 'error', error: result.error });
        return err(result.error);
      }
      if (timingConfig !== undefined && timingConfig.invalidReason === undefined) {
        const viewHandle = kernelRenderer.consumeLastFrameTimingHandle?.();
        if (viewHandle !== undefined) {
          pendingDisplayTimingParts.push({
            passNames: host.inspectGraph()?.passes.map((p) => p.name) ?? [],
            handle: viewHandle,
          });
        }
      }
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
  }): Result<BarrelDistortionMapping | undefined, RenderError> => {
    const mapping =
      params.world === undefined
        ? undefined
        : extractSubmittedBarrelMapping(
            params.world,
            params.width,
            params.height,
            params.cameraEntityKey,
          );
    const sssValid = validateDeferredSubsurfaceScene(
      params.renderTargetWorld,
      assets,
      currentProfile.renderPath,
    );
    if (!sssValid.ok) {
      emit({ kind: 'error', error: sssValid.error });
      return sssValid;
    }
    const compactValid = validateCompactGbufferScene(
      params.renderTargetWorld,
      assets,
      currentProfile.renderPath,
      currentProfile.gbufferFormat,
    );
    if (!compactValid.ok) {
      emit({ kind: 'error', error: compactValid.error });
      return compactValid;
    }
    const pointShadowsPublished = hasPublishedPointShadowProgram(assets);
    const forwardScreenEligibility = inspectForwardScreenShadowEligibility(
      params.renderTargetWorld,
      currentProfile,
      pointShadowsPublished,
    );
    const forwardAoActive =
      currentProfile.renderPath === 'forward' &&
      isAmbientOcclusionActive(params.renderTargetWorld, currentProfile, gtaoState);
    const forwardAoResolved = forwardAoActive
      ? readEffectiveAmbientOcclusion(params.renderTargetWorld, currentProfile)
      : undefined;
    const isWebGl2Backend =
      kernelRenderer.kernelDeviceCaps?.backendKind === 'wgpu-webgl2' ||
      kernelRenderer.backendKind === 'wgpu-webgl2';
    const forwardScreenShadowActive =
      forwardScreenEligibility.eligible &&
      !isWebGl2Backend &&
      !worldHasActiveSsr(params.renderTargetWorld);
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
      ? readActiveDeferredSsr(params.renderTargetWorld)
      : undefined;
    const useForwardInlineSsr = activeFwdSsrRaw !== undefined;
    const useForwardFullDepthSsao = isForwardStandardPath && forwardAoActive;
    const inlineForwardAoActive =
      forwardScreenShadowActive && forwardAoActive && forwardScreenEligibility.inlineAoPossible;
    if (inlineForwardAoActive || useForwardFullDepthSsao) {
      if (gtaoState.installed && gtaoState.active) {
        host.setFeatureEnabled('kernel.gtao', false);
        gtaoState.active = false;
      }
    } else {
      applyStandardProfileGtao(host, currentProfile, gtaoState, params.renderTargetWorld, true);
    }
    dynamicGeometry.warmWorldMeshes(params.renderTargetWorld);
    const isDeferred = currentProfile.renderPath === 'deferred';
    let worldUsesDstAlphaBlend = false;
    if (
      !isDeferred &&
      currentProfile.directOutput !== true &&
      options.surfaceAlphaMode !== 'premultiplied' &&
      kernelRenderer.kernelDeviceCaps?.rg11b10ufloatRenderable === true &&
      params.ticketSet?.hdrTicketId === undefined &&
      params.ticketSet?.ldrTicketId === undefined
    ) {
      const worldAssets =
        (params.renderTargetWorld as unknown as { readonly assets?: AssetRegistry }).assets ??
        assets;
      const mrQ = params.renderTargetWorld.query({ read: [MeshRenderer] });
      if (mrQ.ok) {
        mrQ.value.forEach((row) => {
          if (worldUsesDstAlphaBlend) return;
          const mr = row.get(MeshRenderer);
          const handles: readonly unknown[] = mr.materials ?? [];
          for (let i = 0; i < handles.length; i++) {
            const h = handles[i];
            if (typeof h !== 'number' || h <= 0) continue;
            const matRes = worldAssets?.read(h as never);
            if (!matRes?.ok) continue;
            const matRaw = matRes.value as { readonly kind?: unknown } | undefined;
            if (matRaw?.kind !== 'material') continue;
            interface BlendStateLike {
              readonly color?: { readonly srcFactor?: string; readonly dstFactor?: string };
              readonly alpha?: { readonly srcFactor?: string; readonly dstFactor?: string };
            }
            interface RenderStateLike {
              readonly blend?: BlendStateLike | null;
            }
            const matVal = matRaw as {
              readonly renderState?: RenderStateLike;
              readonly passes?: readonly {
                readonly renderState?: RenderStateLike;
              }[];
              readonly values?: Readonly<Record<string, unknown>>;
            };
            const blends = [
              matVal.renderState?.blend,
              ...(matVal.passes?.map((p) => p.renderState?.blend) ?? []),
            ];
            let hasBlend = false;
            for (const blend of blends) {
              if (blend === undefined || blend === null) continue;
              hasBlend = true;
              const factors = [
                blend.color?.srcFactor,
                blend.color?.dstFactor,
                blend.alpha?.srcFactor,
                blend.alpha?.dstFactor,
              ];
              if (factors.some((f) => f === 'dst-alpha' || f === 'one-minus-dst-alpha')) {
                worldUsesDstAlphaBlend = true;
                return;
              }
            }
            const alphaMode = matVal.values?.alphaMode;
            const alphaCutoff = matVal.values?.alphaCutoff;
            const isMasked =
              alphaMode === 1 ||
              (typeof alphaCutoff === 'number' && Number.isFinite(alphaCutoff) && alphaCutoff > 0);
            const baseColor = matVal.values?.baseColor;
            if (
              !hasBlend &&
              !isMasked &&
              Array.isArray(baseColor) &&
              baseColor.length >= 4 &&
              typeof baseColor[3] === 'number' &&
              Number.isFinite(baseColor[3]) &&
              baseColor[3] < 0.999
            ) {
              worldUsesDstAlphaBlend = true;
              return;
            }
          }
        });
      }
    }
    const hasActiveBarrel = mapping !== undefined && Math.abs(mapping.strength) > 1e-6;
    const sceneHdrFormat: 'rgba16float' | 'rg11b10ufloat' | undefined =
      !isDeferred && currentProfile.directOutput !== true
        ? options.surfaceAlphaMode !== 'premultiplied' &&
          kernelRenderer.kernelDeviceCaps?.rg11b10ufloatRenderable === true &&
          params.ticketSet?.hdrTicketId === undefined &&
          params.ticketSet?.ldrTicketId === undefined &&
          !hasActiveBarrel &&
          !worldUsesDstAlphaBlend
          ? 'rg11b10ufloat'
          : kernelRenderer.kernelDeviceCaps?.rgba16floatRenderable === true
            ? 'rgba16float'
            : undefined
        : undefined;
    let display: ReturnType<typeof prepareAndSubmitDisplayViews>;
    let batchStarted = false;
    try {
      display = prepareAndSubmitDisplayViews(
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
      if (!display.ok) {
        return display;
      }
      batchStarted = display.value.useMultiViewBatch;
      const { views: displayViews, lightFunctionCameraPositions } = display.value;
      frameRetention.beforeDraw(host);
      const activeDrsScale = temporalTracker.resolveDrsScale(
        params.renderTargetWorld,
        resolveCameraAntialiasLabel(params.renderTargetWorld),
      );
      const compileCountBefore = renderGraphCompileCount();
      const deferredAoActive =
        isDeferred && isAmbientOcclusionActive(params.renderTargetWorld, currentProfile, gtaoState);
      const deferredAoResolved = deferredAoActive
        ? readEffectiveAmbientOcclusion(params.renderTargetWorld, currentProfile)
        : undefined;
      const deferredAoRadius =
        deferredAoResolved === undefined
          ? undefined
          : deferredAoResolved.ecsAo !== undefined &&
              typeof deferredAoResolved.ecsAo.radius === 'number' &&
              Number.isFinite(deferredAoResolved.ecsAo.radius)
            ? deferredAoResolved.ecsAo.radius
            : typeof currentProfile.ambientOcclusion?.radius === 'number' &&
                Number.isFinite(currentProfile.ambientOcclusion.radius)
              ? currentProfile.ambientOcclusion.radius
              : 2.0;
      const deferredSsr = isDeferred ? readActiveDeferredSsr(params.renderTargetWorld) : undefined;
      let camHistoryVersion = 0;
      if (useForwardInlineSsr) {
        const camEnt = display.value.directCamera;
        if (camEnt !== undefined) {
          const camRes = params.renderTargetWorld.get(camEnt, Camera);
          if (camRes.ok) camHistoryVersion = camRes.value.historyVersion ?? 0;
        } else {
          const cq = params.renderTargetWorld.query({ read: [Camera] });
          if (cq.ok) {
            let foundCam = false;
            cq.value.forEach((row) => {
              if (foundCam) return;
              foundCam = true;
              camHistoryVersion = row.get(Camera).historyVersion ?? 0;
            });
          }
        }
      }
      const activeFwdSsr = isForwardStandardPath
        ? readActiveDeferredSsr(params.renderTargetWorld, display.value.directCamera)
        : undefined;
      const hitCollecting = options.pickViewportHit === undefined && viewportHitRequests.collecting;
      let hitCapture: ViewportHitCapture | undefined;
      if (hitCollecting) {
        hitCapture = createViewportHitCapture(
          (mapping?.camera ?? {}) as never,
          !viewportHitRequests.collectingDraws,
        );
        if (gpuHitProxyFeeder !== undefined) {
          gpuHitProxyFeeder.populate(params.renderTargetWorld, assets, mapping, hitCapture);
        } else {
          host.beginViewportHitCapture(hitCapture);
        }
      }
      let submitRes: ReturnType<typeof submitKernelWorldChecked>;
      let kernelGraphCaptureTicketId = 0;
      activeGraphTargetCaptureMappedName = undefined;
      activeGraphTargetCaptureCandidates = undefined;
      activeGraphTargetCaptureTicketId = 0;
      activeGraphTargetCaptureExecuted = false;
      if (pendingGraphTargetCapture !== undefined) {
        const mappedName = resolveCompatGraphTargetMappedName(pendingGraphTargetCapture.name);
        const candidates = resolveCompatGraphTargetCandidates(pendingGraphTargetCapture.name);
        const capturableCandidates = candidates.filter((c) =>
          CAPTURABLE_COMPAT_GRAPH_TEXTURES.has(c),
        );
        if (mappedName !== undefined || capturableCandidates.length > 0) {
          setCompatCaptureFeatureInstalled(true);
          kernelGraphCaptureTicketId = nextReadbackTicket++;
          activeGraphTargetCaptureMappedName = mappedName;
          activeGraphTargetCaptureCandidates =
            mappedName === undefined && capturableCandidates.length > 0
              ? new Set(capturableCandidates)
              : undefined;
          activeGraphTargetCaptureTicketId = kernelGraphCaptureTicketId;
          activeGraphTargetCaptureExecuted = false;
        }
      }
      try {
        submitRes = submitKernelWorldChecked(host, params.renderTargetWorld, {
          width: params.width,
          height: params.height,
          deviceGeneration,
          deltaSeconds: params.dt,
          elapsedSeconds: params.sampleTime,
          frameId: frameId + 1,
          cameraEntity: display.value.directCamera,
          displayCameraViews: displayViews,
          lightFunctionCameraPositions,
          renderPath: currentProfile.renderPath,
          ...(currentProfile.lightCount !== undefined
            ? { maxLocalLights: currentProfile.lightCount }
            : {}),
          ...(currentProfile.subsurfaceQuality !== undefined
            ? { subsurfaceQuality: currentProfile.subsurfaceQuality }
            : {}),
          ...(currentProfile.renderPath === 'deferred' && currentProfile.visibleSurface === true
            ? { visibleSurface: true }
            : {}),
          forwardPrepass: currentProfile.forwardPrepass,
          directOutput: currentProfile.directOutput,
          ...(sceneHdrFormat !== undefined ? { sceneHdrFormat } : {}),
          ...(activeFwdSsr !== undefined
            ? {
                forwardInlineSsr: {
                  enabled: true,
                  maxDistance: activeFwdSsr.maxDistance ?? 12,
                  thickness: activeFwdSsr.thickness ?? 0.2,
                  maxRoughness: activeFwdSsr.maxRoughness ?? 0.65,
                  historyVersion: camHistoryVersion,
                },
              }
            : {}),
          ...(useForwardFullDepthSsao && forwardAoResolved !== undefined
            ? {
                forwardFullDepthSsao: {
                  enabled: true,
                  radius: forwardAoResolved.radius,
                  bias: forwardAoResolved.bias,
                  intensity: forwardAoResolved.intensity,
                },
              }
            : {}),
          ...(params.geometryLane !== undefined ? { geometryLane: params.geometryLane } : {}),
          ...(deferredAoActive && deferredAoResolved !== undefined
            ? {
                deferredAo: {
                  enabled: true,
                  method: deferredAoResolved.method,
                  radius: deferredAoRadius,
                  intensity: deferredAoResolved.intensity,
                  spatialFilter: deferredAoResolved.spatialFilter,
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
                  qualityPermutation:
                    deferredAoResolved.quality <= 20
                      ? 0
                      : deferredAoResolved.quality <= 45
                        ? 1
                        : deferredAoResolved.quality <= 70
                          ? 2
                          : deferredAoResolved.quality <= 90
                            ? 3
                            : 4,
                },
              }
            : {}),
          ...(deferredSsr !== undefined ? { deferredSsr } : {}),
          ibl: currentProfile.ibl,
          ...(currentProfile.renderPath === 'deferred' && currentProfile.gbufferFormat === 'default'
            ? {
                compactGbuffer: true,
                ...(detectCompactReceiverChannels(params.renderTargetWorld) === 'channels'
                  ? { compactGbufferChannels: true }
                  : {}),
              }
            : {}),
          ...(currentProfile.renderPath === 'deferred' &&
          currentProfile.deferredDirectionalShadowReceiver === 'projected'
            ? { projectedDirectionalShadow: true }
            : {}),
          ...(forwardScreenEligibility.eligible && currentProfile.directOutput !== true
            ? {
                forwardScreenShadow: {
                  enabled: true,
                  ambientOcclusion: forwardAoActive,
                  aoRadius: forwardAoResolved?.radius ?? 0.5,
                  aoBias: forwardAoResolved?.bias,
                  aoIntensity: forwardAoResolved?.intensity ?? 1.0,
                  aoStrength: worldHasIndirectAmbientSource(params.renderTargetWorld) ? 1.0 : 0.0,
                  gatherSpot:
                    (currentProfile as { readonly forwardShadowSpotFilter?: string })
                      .forwardShadowSpotFilter === 'gather',
                  viewFade:
                    (currentProfile as { readonly forwardShadowViewFade?: boolean })
                      .forwardShadowViewFade === true,
                  pointShadowsPublished,
                },
              }
            : {}),
          ...(activeDrsScale < 0.999 ? { renderScale: activeDrsScale } : {}),
          readbackTicketId: params.ticketSet?.displayTicketId,
          hdrReadbackTicketId: params.ticketSet?.hdrTicketId,
          ldrReadbackTicketId: params.ticketSet?.ldrTicketId,
          visibleSurfaceReadbackTicketId: params.ticketSet?.visibleSurfaceTicketId,
          ...buildStandardOutputWorldOptions(
            standardOutputPolicy,
            currentProfile,
            outputColorSpaceReport.effective,
          ),
          contactShadows: currentProfile.contactShadows,
          snapshotCopies:
            params.targetFrame.snapshotCopies.length > 0
              ? params.targetFrame.snapshotCopies
              : undefined,
          extraReadbacks:
            params.targetFrame.extraReadbacks.length > 0
              ? params.targetFrame.extraReadbacks
              : undefined,
        });
      } finally {
        activeGraphTargetCaptureMappedName = undefined;
        activeGraphTargetCaptureTicketId = 0;
        if (hitCollecting && gpuHitProxyFeeder === undefined) host.endViewportHitCapture();
      }
      if (submitRes.ok && hitCapture !== undefined) {
        activeHitFrameState = {};
        viewportHitRequests.capture({
          state: activeHitFrameState,
          capture: hitCapture,
          mapping,
          width: params.width,
          height: params.height,
          gpuDriven: false,
          unsupportedView: (displayViews?.length ?? 0) > 1,
        });
      } else {
        activeHitFrameState = undefined;
        viewportHitRequests.discardFrame();
      }
      if (!submitRes.ok) {
        clearOptionalPostRenderSurfaceHook(host);
        if (batchStarted) host.abortFrameBatch();
        if (params.resized) {
          kernelRenderer.resize(params.prevWidth, params.prevHeight);
          graphGeneration = params.prevGraphGeneration;
        }
        volumetricTracker.onDrawFailed(deviceGeneration, submitRes.failureStage);
        emit({ kind: 'error', error: submitRes.error });
        return err(submitRes.error);
      }
      if (
        renderGraphCompileCount() > compileCountBefore &&
        graphGeneration === params.prevGraphGeneration
      ) {
        graphGeneration += 1;
        recordedGraphTargetSnapshots.clear();
      }
      const unresolvedVideos =
        (
          host.ecsSource as { consumeUnresolvedVideoErrorCount?: () => number }
        ).consumeUnresolvedVideoErrorCount?.() ?? 0;
      if (unresolvedVideos > 0 && !worldHasVideoSourceProvider(params.renderTargetWorld)) {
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
      if (display.value.directCamera !== undefined) {
        targetRegistry.recordCameraRendered(
          params.renderTargetWorld,
          display.value.directCamera,
          params.width,
          params.height,
          frameId + 1,
        );
      } else {
        targetRegistry.recordStereoCamerasRendered(
          params.renderTargetWorld,
          params.width,
          params.height,
          frameId + 1,
        );
      }
      lastGraphTargetCopy = undefined;
      if (pendingGraphTargetCapture !== undefined) {
        const cap = pendingGraphTargetCapture;
        pendingGraphTargetCapture = undefined;
        const dev = getOptionalHostRhiDevice(host);
        const realTarget = getOptionalHostGraphTarget(host, cap.name);
        const srcTexture = realTarget?.texture;
        if (dev !== undefined && srcTexture !== undefined) {
          const encRes = dev.createCommandEncoder({ label: 'compat-graph-target-capture' });
          if (encRes.ok) {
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
            if (cmdRes.ok) {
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
                ...(cap.expected?.identity === undefined
                  ? {}
                  : { expectedIdentity: cap.expected.identity }),
                actualIdentity: Object.freeze({
                  graphGeneration,
                  recordFrameNumber,
                  textureIdentity,
                }),
              });
            }
          }
        } else if (activeGraphTargetCaptureExecuted && kernelGraphCaptureTicketId !== 0) {
          const recordFrameNumber = frameId;
          const resolvedTarget = resolveCompatGraphTarget(cap.name, recordFrameNumber);
          const ticketId = kernelGraphCaptureTicketId;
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
            ...(cap.expected?.identity === undefined
              ? {}
              : { expectedIdentity: cap.expected.identity }),
            actualIdentity: Object.freeze({
              graphGeneration,
              recordFrameNumber,
              textureIdentity,
            }),
          });
        } else if (kernelGraphCaptureTicketId !== 0) {
          host.discardReadbackTicket(kernelGraphCaptureTicketId);
        }
      }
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

      let mapping: BarrelDistortionMapping | undefined;
      const cameraEntityKey = (input.camera as { readonly entityKey?: number } | undefined)
        ?.entityKey;
      if (world !== undefined && currentProfile.renderPath === 'deferred') {
        const antialiasLabel = resolveCameraAntialiasLabel(world, cameraEntityKey);
        if (antialiasLabel === 'msaa' || antialiasLabel === 'msaa-fxaa') {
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
          return err(error);
        }
      }
      const renderTargetWorld = resolveRenderTargetWorld(world);
      const dynInputFrame = host.getSurfaceDynamicInput();
      if (dynInputFrame !== undefined && renderTargetWorld !== undefined) {
        const pageSchema = dynInputFrame.page.schema;
        const pageFieldSig = `${pageSchema.name}|${pageSchema.fields.map((f) => `${f.name}:${f.type}`).join(',')}`;
        const worldAssets =
          (renderTargetWorld as unknown as { readonly assets?: AssetRegistry }).assets ?? assets;
        const mrQ = renderTargetWorld.query({ read: [MeshRenderer] });
        if (mrQ.ok) {
          let schemaMismatch = false;
          mrQ.value.forEach((row) => {
            if (schemaMismatch) return;
            const mr = row.get(MeshRenderer);
            const handles: readonly unknown[] = mr.materials ?? [];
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
          if (schemaMismatch) {
            const error = makeKernelCompatError(
              'the submitted Surface dynamic page matches the cooked MaterialProgramAbi layout',
              'resource-descriptor-invalid',
            );
            emit({ kind: 'error', error });
            return err(error);
          }
        }
      }
      const rawGeometryLane = (input as unknown as { readonly geometryLane?: string }).geometryLane;
      const geometryLane: 'automatic' | 'direct' | undefined =
        rawGeometryLane === 'direct' || rawGeometryLane === 'automatic'
          ? rawGeometryLane
          : undefined;
      lastRequestedLane =
        rawGeometryLane === 'direct'
          ? 'direct'
          : rawGeometryLane === 'gpu-driven'
            ? 'gpu-driven'
            : 'automatic';
      host.setSceneVelocityGpuDriven(
        rawGeometryLane === 'automatic' || rawGeometryLane === 'gpu-driven',
      );
      const targetFrame = targetRegistry.prepareFrame(
        renderTargetWorld,
        width,
        height,
        () => nextReadbackTicket++,
        frameId + 1,
      );
      if (gtaoState.candidatePreparationFaultArmed) {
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
        return ok(faultReceipt);
      }
      const ownedGpuDevice = kernelRenderer.ownedGpuDevice;
      const presentationTexture =
        sparseUiCompositor !== undefined ? kernelRenderer.getPresentationTexture?.() : undefined;
      const useNativeSparseUi =
        sparseUiCompositor !== undefined &&
        ownedGpuDevice !== undefined &&
        presentationTexture !== undefined &&
        presentationTexture !== null;
      const wantsSparseUiDisplayReadback =
        useNativeSparseUi && ticketSet?.displayTicketId !== undefined;
      if (wantsSparseUiDisplayReadback && ticketSet !== undefined) {
        ticketSet.displayTicketId = undefined;
      }
      const skipSceneForPendingUi =
        useNativeSparseUi && (uiScenePipelinePending || !worldHasCamera(world));
      if (renderTargetWorld !== undefined && !skipSceneForPendingUi) {
        const execRes = executeRenderTargetWorldDraw({
          renderTargetWorld,
          world,
          width,
          height,
          prevWidth,
          prevHeight,
          prevGraphGeneration,
          resized,
          dt,
          sampleTime: worldElapsedSeconds,
          cameraEntityKey,
          ticketSet,
          targetFrame,
          geometryLane,
        });
        if (!execRes.ok) return execRes;
        mapping = execRes.value;
      }
      if (
        useNativeSparseUi &&
        sparseUiCompositor !== undefined &&
        ownedGpuDevice !== undefined &&
        presentationTexture !== undefined &&
        presentationTexture !== null
      ) {
        const nextFrameId = frameId + 1;
        const rawEncoder = ownedGpuDevice.createCommandEncoder({
          label: 'forgeax::sparse-ui-frame',
        });
        const rhiEncoder = wrapNativeCommandEncoder(rawEncoder);
        const encoded = sparseUiCompositor.encode(
          nextFrameId,
          rhiEncoder,
          presentationTexture as unknown as RhiTexture,
          skipSceneForPendingUi || renderTargetWorld === undefined,
        );
        if (encoded.kind === 'failed') {
          const uiErrObj = makeKernelCompatError(encoded.detail, encoded.code);
          emit({ kind: 'error', error: uiErrObj });
          return err(uiErrObj);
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
            return err(faultErr);
          }
        }
        ownedGpuDevice.queue.submit([rawEncoder.finish()]);
      }

      frameId += 1;
      const coldVolumePending = volumetricTracker.needsColdPreparation(world, deviceGeneration);
      const submittedDeviceGen = deviceGeneration;
      const completed = new Promise<Result<void, RenderError>>((resolve) => {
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
        void createSubmissionCompletion(kernelRenderer.onSubmittedWorkDone).then((res) => {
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
        let localLightCount = 0;
        const lightParts: string[] = [];
        if (renderTargetWorld !== undefined) {
          const pq = renderTargetWorld.query({ read: [PointLight], optional: [Transform] });
          if (pq.ok) {
            pq.value.forEach((row) => {
              const p = row.get(PointLight);
              const t = row.get(Transform);
              if ((p.intensity ?? 0) <= 0 || (p.range ?? 0) <= 0) return;
              localLightCount += 1;
              lightParts.push(
                `p:${t?.pos?.[0] ?? 0},${t?.pos?.[1] ?? 0},${t?.pos?.[2] ?? 0}:${p.intensity}:${p.range}:${p.color?.[0] ?? 1},${p.color?.[1] ?? 1},${p.color?.[2] ?? 1}`,
              );
            });
          }
          const sq = renderTargetWorld.query({ read: [SpotLight], optional: [Transform] });
          if (sq.ok) {
            sq.value.forEach((row) => {
              const s = row.get(SpotLight);
              const t = row.get(Transform);
              if ((s.intensity ?? 0) <= 0 || (s.range ?? 0) <= 0) return;
              localLightCount += 1;
              lightParts.push(
                `s:${t?.pos?.[0] ?? 0},${t?.pos?.[1] ?? 0},${t?.pos?.[2] ?? 0}:${s.intensity}:${s.range}`,
              );
            });
          }
        }
        const lightFingerprint = `${localLightCount}|${lightParts.join(';')}`;
        const changed = lightFingerprint !== lastLocalLightFingerprint;
        const acceptedWriteBytes = changed && localLightCount > 0 ? localLightCount * 64 : 0;
        if (changed) {
          lastLocalLightFingerprint = lightFingerprint;
          lastClusterTransportGen += 1;
        }
        const isWebGl2Transport =
          kernelRenderer.kernelDeviceCaps?.backendKind === 'wgpu-webgl2' ||
          kernelRenderer.backendKind === 'wgpu-webgl2';
        const fallbackUpload = isWebGl2Transport ? host.getLastClusterFallbackUpload() : undefined;
        const clusterTransportGen =
          fallbackUpload !== undefined && fallbackUpload.generation > 0
            ? fallbackUpload.generation
            : Math.max(1, lastClusterTransportGen);
        const clusterUsedRows =
          fallbackUpload !== undefined
            ? fallbackUpload.rows
            : localLightCount > 0
              ? Math.max(1, localLightCount)
              : 0;
        const clusterRowBytes =
          fallbackUpload !== undefined
            ? fallbackUpload.rowBytes
            : isWebGl2Transport
              ? 1024 * 16
              : 0;
        const effectiveWriteBytes =
          fallbackUpload !== undefined ? fallbackUpload.writeBytes : acceptedWriteBytes;
        const effectivePackedSlots =
          fallbackUpload !== undefined
            ? fallbackUpload.writeBytes > 0
              ? localLightCount
              : 0
            : changed
              ? localLightCount
              : 0;
        const trace = Object.freeze({
          recordFrameNumber: Math.max(0, frameId - 1),
          recordStatus: 'submitted',
          observationFrameId: receipt.frameId,
          deviceGeneration: receipt.deviceGeneration,
          graphGeneration,
          viewEntityKey: cameraEntityKey ?? 0,
          clusterTransportGeneration: clusterTransportGen,
          clusterWork: Object.freeze({
            status: 'captured' as const,
            frameNumber: Math.max(0, frameId - 1),
            deviceGeneration: receipt.deviceGeneration,
            graphGeneration,
            viewEntityKey: cameraEntityKey ?? 0,
            clusterTransportGeneration: clusterTransportGen,
            ...(isWebGl2Transport ? { clusterUsedRows, clusterRowBytes } : {}),
            transport: isWebGl2Transport ? ('cpu-texture' as const) : ('storage-buffer' as const),
            scope: isWebGl2Transport
              ? ('cluster-texture-host-regions' as const)
              : ('light-data-buffer' as const),
            invocations: 1,
            packedLightSlots: effectivePackedSlots,
            acceptedWriteBytes: effectiveWriteBytes,
            writeSucceeded: true,
          }),
          receipt: Object.freeze({
            publicReceiptFrameId: receipt.frameId,
            deviceGeneration: receipt.deviceGeneration,
            presentation: receipt.presentation,
            completion: 'completed',
          }),
          ...(lastGraphTargetCopy === undefined ? {} : { graphTargetCopy: lastGraphTargetCopy }),
        });
        lastConformanceTrace = trace;
        conformanceTraceByFrame.set(receipt.frameId, trace);
        if (conformanceTraceByFrame.size > 32) {
          const oldest = conformanceTraceByFrame.keys().next().value;
          if (oldest !== undefined) conformanceTraceByFrame.delete(oldest);
        }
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
      return ok(receipt);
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
          ? await observeTimingsForReceipt(receipt)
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
        applyStandardProfileOcclusion(host, currentProfile, occlusionState);
        applyStandardProfileGtao(host, currentProfile, gtaoState);
        host.setGiConfig(currentProfile.gi);
        host.setRoughRefractionEnabled(currentProfile.roughRefraction === true);
        host.setAtmosphereAerialQuality(
          currentProfile.atmosphere?.aerialPerspectiveQuality === 'fast' ? 'fast' : 'rgb',
        );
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
        outputColorSpaceReport,
        lastSubmittedMapping,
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
          ['retainedTimings.clear', () => clearRetainedTimings()],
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
              unsubscribeDeviceError?.();
              unsubscribeDeviceError = undefined;
              compatCaptureFeatureRegistered = false;
              compatReadbackDevice.drainAll();
              clearOptionalPostRenderSurfaceHook(host);
              gpuHitProxyFeeder?.dispose();
              gpuHitProxyFeeder = undefined;
              sparseUiCompositor?.dispose();
              sparseUiCompositor = undefined;
              bridgedRhiDevice = undefined;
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
    host,
    kernelRenderer,
    ...(optionalDevice === undefined ? {} : { device: optionalDevice }),
    assets,
    initialization,
    debugDrawHost,
    featureHost,
  });
}
