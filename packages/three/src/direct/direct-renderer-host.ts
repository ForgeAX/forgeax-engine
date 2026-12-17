// Thin Direct-to-RenderKernel host owning a RenderKernelExecutionTarget + KernelStandardSceneRenderer.
// Runs pure Three.js scenes directly on RenderKernel (Native Metal/DX12/Vulkan, Dawn WebGPU, or WebGL2 WASM)
// with zero ECS World and zero packages/render round-trip, supporting MRT RenderTargets, depthTexture,
// partial clears, TSL NodeMaterial & RenderPipeline, cross-pass shadow map caching, real texture
// formats/samplers, and Points/Line/Sprite primitives.

import {
  applyTsrJitterToCamera,
  type BindingSetId,
  type CompiledKernelGraphInfo,
  commitTemporalViewHistory,
  createTemporalViewHistorySnapshot,
  createTsrCameraJitterScratch,
  evaluateTemporalViewResetReason,
  type FrameSubmitReceipt,
  gpuTextureFormatToCode,
  type KernelAssetApi,
  type KernelGpuDeviceObserver,
  type KernelOwnedAssetApi,
  type KernelReadbackResult,
  type KernelRenderFeature,
  type KernelStandardCameraInput,
  type KernelStandardFogInput,
  type KernelStandardPipelineFrame,
  type KernelStandardPlanarCaptureInput,
  KernelStandardSceneRenderer,
  type KernelStandardSceneStats,
  type RenderKernelExecutionTarget,
  resolveRenderScaledExtent,
  type SamplerId,
  type SceneVelocityKernelFeatureHandle,
  type ShaderProgramId,
  SURFACE_SWAPCHAIN_TARGET,
  type SurfaceId,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TemporalViewEvaluationInput,
  type TemporalViewResetReason,
  type TextureId,
  type TextureOrTempId,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';
import {
  type BufferGeometry,
  type Camera,
  type Color,
  DepthTexture,
  type DirectionalLight,
  FloatType,
  HalfFloatType,
  LessEqualCompare,
  LinearFilter,
  type Material,
  type Object3D,
  RenderTarget,
  type Scene,
  type Texture,
  type ToneMapping,
} from 'three/src/Three.Core.js';
import { ThreeCompatibilityError } from '../compatibility-error';
import type { RhiAdapterInfoSnapshot } from '../host/internal';
import type { ThreeVolumetricFogOptions } from '../volumetric-fog-validate';
import { ThreeDirectAssetCache } from './direct-asset-cache';
import {
  clearPendingShadowUpdates,
  type EnvRotationMatrix3Rows,
  extractDirectBackgroundInfo,
  extractDirectCameraInput,
  extractDirectEnvironmentTexture,
  extractDirectFogInput,
} from './direct-camera-env';
import { DirectCompatibilityLedger, type DirectCompatibilityReport } from './direct-compat-ledger';
import { DirectComposerAoController } from './direct-composer-ao';
import { DirectFogNodeController } from './direct-fog-node';
import {
  type DirectReflectorBaseLike,
  flushDirectTslTemplateDiskCache,
} from './direct-node-surface';
import {
  buildDirectPassOutputFields,
  cropReadbackPixels,
  type DirectCanvasFrame,
  type DirectKernelRenderOptions,
  type DirectPlanarCaptureSpec,
  type DirectRenderPassContext,
  type DirectRenderTargetEntry,
  hasNonAlphaOutputEffects,
  isCubeRenderTarget,
  isDirectSwapchainLdrOptionsEligible,
  renderTargetMatchesEntry,
  resolveDirectPassContext,
  resolveDirectTextureFormat,
  resolveRenderTargetMipCount,
  validateReadbackRect,
} from './direct-pass-context';
import {
  DIRECT_REFLECTOR_RECEIVER_LAYER_BIT,
  type DirectSceneSyncOutput,
  ThreeDirectSceneSink,
} from './direct-scene-sink';
import { DirectSceneVelocityController } from './direct-scene-velocity';
import type { DirectTslPostGraphPlan } from './direct-tsl-post-compiler';
import { DirectTslPostController, TSL_POST_FEATURE_NAME } from './direct-tsl-post-controller';
import { setSharedWgslBuilderDeviceFeatures } from './direct-tsl-wgsl-host';
import { DirectVolumetricFogController } from './direct-volumetric-fog';

export type {
  DirectCanvasFrame,
  DirectKernelRenderOptions,
  DirectPassKind,
  DirectPlanarCaptureSpec,
  DirectRenderPassContext,
} from './direct-pass-context';

const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

const WGSL_ENV_CUBE_ROTATE = /* wgsl */ `
struct EnvRotUniform {
  row0: vec4<f32>,
  row1: vec4<f32>,
  row2: vec4<f32>,
  face_mip: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@group(0) @binding(0) var<uniform> u_rot: EnvRotUniform;
@group(0) @binding(1) var t_cube: texture_cube<f32>;
@group(0) @binding(2) var s_cube: sampler;

fn cube_face_dir(face: u32, u: f32, v: f32) -> vec3<f32> {
  switch (face) {
    case 0u: { return vec3<f32>(1.0, -v, -u); }
    case 1u: { return vec3<f32>(-1.0, -v, u); }
    case 2u: { return vec3<f32>(u, 1.0, v); }
    case 3u: { return vec3<f32>(u, -1.0, -v); }
    case 4u: { return vec3<f32>(u, -v, 1.0); }
    default: { return vec3<f32>(-u, -v, -1.0); }
  }
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let u = in.uv.x * 2.0 - 1.0;
  let v = in.uv.y * 2.0 - 1.0;
  let face = u32(u_rot.face_mip.x + 0.5);
  let d = normalize(cube_face_dir(face, u, v));
  let rot_d = vec3<f32>(
    dot(u_rot.row0.xyz, d),
    dot(u_rot.row1.xyz, d),
    dot(u_rot.row2.xyz, d),
  );
  return textureSampleLevel(t_cube, s_cube, normalize(rot_d), u_rot.face_mip.y);
}
`;

interface RotatedEnvCubeCache {
  srcTextureId: TextureId;
  srcVersion: number;
  rotationKey: string;
  readonly faceSize: number;
  readonly mipCount: number;
  readonly textureId: TextureId;
}

interface DirectRenderTargetGcHandles {
  readonly textureIds: readonly TextureId[];
  readonly depthTextureId: TextureId | undefined;
}

function resolveEnvCubeFaceSize(texture: Texture, mipCount: number, prefiltered: boolean): number {
  if (!prefiltered) {
    const img = texture.image as
      | readonly { readonly width?: number }[]
      | { readonly width?: number }
      | undefined;
    const rawW = Array.isArray(img)
      ? (img[0] as { readonly width?: number } | undefined)?.width
      : (img as { readonly width?: number } | undefined)?.width;
    if (typeof rawW === 'number' && Number.isFinite(rawW) && rawW >= 4) {
      return Math.max(4, Math.min(1024, Math.floor(rawW)));
    }
    return Math.max(16, Math.min(512, 1 << Math.max(0, mipCount - 1)));
  }
  const shift = mipCount >= 3 ? mipCount + 1 : Math.max(0, mipCount - 1);
  return Math.max(16, Math.min(512, 1 << shift));
}

export interface DirectCanvasTarget {
  readonly kernel: RenderKernelExecutionTarget;
  presentCanvas(frame: DirectCanvasFrame | null): void;
  dispose(): void;
}

export interface DirectKernelHostOptions {
  /** Allocates an isolated kernel and presentation binding owned by this renderer. */
  readonly createCanvasTarget?: (() => DirectCanvasTarget) | undefined;
  readonly presentCanvas?: ((frame: DirectCanvasFrame | null) => void) | undefined;
  /** Optional pre-created execution target (e.g., NativeRenderKernel, WasmWgpuRenderKernel). */
  readonly kernel?: RenderKernelExecutionTarget | undefined;
  /**
   * Bootstraps a kernel that creates its own device on `backend` and presents to `canvas`
   * itself. Takes precedence over `rhi` and `recorder`.
   */
  readonly owningKernel?:
    | {
        readonly module: WasmWgpuKernelModule;
        readonly backend: 'webgpu' | 'webgl2';
        readonly gpuDeviceObserver?: KernelGpuDeviceObserver | undefined;
      }
    | undefined;
  readonly canvas?: HTMLCanvasElement | OffscreenCanvas | undefined;
  readonly alpha?: boolean | undefined;
  readonly headless?: boolean | undefined;
  /** Flip V when sampling external RenderTarget baseColor textures (WebGLRenderer bottom-left FBO convention). */
  readonly flipYRenderTargetBaseColor?: boolean | undefined;
  readonly outputFormat?: GPUTextureFormat | undefined;
  /** Returns the physical swapchain pixel dimensions when the host surface size may differ from the 3D render target size. */
  readonly getSurfaceSize?: (() => { readonly width: number; readonly height: number }) | undefined;
  readonly shadowMapSize?: number | undefined;
  readonly features?: readonly KernelRenderFeature<KernelStandardPipelineFrame>[] | undefined;
  readonly onDeviceLost?:
    | ((info: {
        readonly api: 'WebGPU';
        readonly reason: string;
        readonly message: string;
        readonly originalEvent: GPUDeviceLostInfo;
      }) => void)
    | undefined;
  readonly onError?:
    | ((info: {
        readonly api: 'WebGPU';
        readonly type: string;
        readonly message: string;
        readonly originalEvent: GPUUncapturedErrorEvent;
      }) => void)
    | undefined;
}

export interface DirectKernelFrameSummary {
  readonly receipt: FrameSubmitReceipt;
  readonly syncStats: DirectSceneSyncOutput['stats'];
}

export interface DirectKernelInspectResult {
  readonly mode: 'direct-kernel';
  readonly state: 'ready' | 'device-lost' | 'disposed';
  readonly supportsScene4Bgl: boolean;
  readonly renderer: KernelStandardSceneStats;
  readonly graph: CompiledKernelGraphInfo | undefined;
  readonly lastSync: DirectSceneSyncOutput['stats'] | undefined;
  readonly compatibility: DirectCompatibilityReport;
}

export class ThreeDirectKernelHost {
  private kernel: RenderKernelExecutionTarget | undefined;
  private canvasTarget: DirectCanvasTarget | undefined;
  /** The kernel this host created on a device the kernel owns. */
  private owningKernel: WasmWgpuRenderKernel | undefined;
  /** The WebGPU device behind `owningKernel`; absent on WebGL2. */
  private gpuDevice: GPUDevice | undefined;
  private ownedDeviceFeatures: ReadonlySet<string> = new Set();
  private canvasFrame: DirectCanvasFrame | undefined;
  private envRotateShaderId: ShaderProgramId | undefined;
  private envRotateSamplerId: SamplerId | undefined;
  private rotatedEnvCube: RotatedEnvCubeCache | undefined;
  private readonly envRotateUboF32 = new Float32Array(16);
  private readonly envRotateUboBytes = new Uint8Array(this.envRotateUboF32.buffer);
  private readonly planarCamPool: {
    readonly viewProj: Float32Array;
    readonly view: Float32Array;
    readonly proj: Float32Array;
  }[] = [];
  private standardRenderer: KernelStandardSceneRenderer | undefined;
  private assetCache: ThreeDirectAssetCache | undefined;
  private sceneSink: ThreeDirectSceneSink | undefined;
  private volumetricFog: DirectVolumetricFogController | undefined;
  private sceneVelocity: DirectSceneVelocityController | undefined;
  private fogNodeCtrl: DirectFogNodeController | undefined;
  private fogNodeEnabled = false;
  private composerAoCtrl: DirectComposerAoController | undefined;
  private composerAoEnabled = false;
  private tslPost: DirectTslPostController | undefined;
  private tslPostFeatureEnabled = false;
  private readonly externalFeatures = new Map<
    string,
    KernelRenderFeature<KernelStandardPipelineFrame>
  >();
  private hdrFormat: GPUTextureFormat = 'rgba16float';
  private outputFormat: GPUTextureFormat = 'rgba8unorm';
  private headless = true;
  private readonly targetTextures = new WeakMap<RenderTarget, DirectRenderTargetEntry>();
  private readonly cubeCapturedFaces = new WeakMap<
    RenderTarget,
    { readonly size: number; readonly faces: readonly Uint16Array[] }
  >();
  private readonly disposeBoundTargets = new WeakSet<RenderTarget>();
  private readonly rtGcTokens = new WeakMap<RenderTarget, object>();
  private readonly rtGcRegistry: FinalizationRegistry<DirectRenderTargetGcHandles> | undefined;
  private liveRenderTargetCount = 0;
  private deviceLostFlag = false;
  private deviceLostNotified = false;
  private uncapturedErrorCleanup: (() => void) | undefined;
  private readonly liveTargetTextureIds = new Set<TextureId>();
  private readonly viewProjScratch = new Float32Array(16);
  private readonly temporalJitterScratch = createTsrCameraJitterScratch();
  private readonly temporalHistory = createTemporalViewHistorySnapshot();
  private temporalJitterFrame = 0;
  private temporalHistoryVersion = 0;
  private temporalRenderScale = 1.0;
  private lastTemporalResetReason: TemporalViewResetReason | undefined;
  private lastSyncStats: DirectSceneSyncOutput['stats'] | undefined;
  private lastFrameRenderCounts: { readonly calls: number; readonly triangles: number } = {
    calls: 0,
    triangles: 0,
  };
  private lastSubmitWasAsync = false;
  private lastSubmittedAsyncFrameId = -1;
  private cachedAsyncCountsFrameId = -1;
  private cachedAsyncRenderCounts: { readonly calls: number; readonly triangles: number } = {
    calls: 0,
    triangles: 0,
  };
  private nativeBackendNameValue: string | undefined;
  private nativeCompressionCaps:
    | {
        readonly bc: boolean;
        readonly etc2: boolean;
        readonly astc: boolean;
      }
    | undefined;
  private nativeMaxTextureArrayLayersValue: number | undefined;
  private nextReadbackTicket = 1;
  private lastDisplayTarget:
    | { readonly id: TextureId | SurfaceId; readonly width: number; readonly height: number }
    | undefined;
  private adapterInfo: RhiAdapterInfoSnapshot | undefined;
  private backendKind: 'webgpu' | 'wgpu-native' | 'wgpu-webgl2' | 'null' | undefined;
  private disposed = false;

  private readonly options: DirectKernelHostOptions;

  private readonly compatLedger = new DirectCompatibilityLedger();
  private primaryShadowProxy:
    | {
        readonly light: DirectionalLight;
        readonly rt: RenderTarget;
        readonly depthTex: DepthTexture;
        boundTextureId: TextureId;
      }
    | undefined;
  private activePassWidth = 0;
  private activePassHeight = 0;

  constructor(options: DirectKernelHostOptions) {
    this.options = options;
    this.rtGcRegistry =
      typeof FinalizationRegistry === 'function'
        ? new FinalizationRegistry<DirectRenderTargetGcHandles>((handles) => {
            this.handleRenderTargetGcCleanup(handles);
          })
        : undefined;
  }

  private handleRenderTargetGcCleanup(handles: DirectRenderTargetGcHandles): void {
    if (this.disposed) return;
    const assets = this.kernel?.assets as KernelAssetApi | undefined;
    if (assets === undefined) return;
    for (let i = 0; i < handles.textureIds.length; i++) {
      const id = handles.textureIds[i] as TextureId;
      if (this.liveTargetTextureIds.delete(id)) assets.destroyTexture(id);
    }
    if (
      handles.depthTextureId !== undefined &&
      this.liveTargetTextureIds.delete(handles.depthTextureId)
    ) {
      assets.destroyTexture(handles.depthTextureId);
    }
    if (this.liveRenderTargetCount > 0) this.liveRenderTargetCount -= 1;
  }

  /** Releases regenerable host-owned transient GPU/CPU caches during `trimPoolTextures()`. */
  trimTransientResources(): void {
    if (this.disposed) return;
    this.sceneSink?.clearRetainedScene();
    const assets = this.kernel?.assets as KernelAssetApi | undefined;
    if (assets !== undefined && this.rotatedEnvCube !== undefined) {
      assets.destroyTexture(this.rotatedEnvCube.textureId);
      this.rotatedEnvCube = undefined;
    }
    this.assetCache?.trimScratchBuffers();
    this.assetCache?.clearViewportDepthBindings();
    this.fogNodeCtrl?.clearLiveRefs();
    this.clearPrimaryShadowProxy();
    try {
      const purgeLazy = (globalThis as { readonly __forgeaxPurgeLazyImageCache?: () => unknown })
        .__forgeaxPurgeLazyImageCache;
      if (typeof purgeLazy === 'function') purgeLazy();
    } catch {
      // ignore
    }
  }

  private ensureOpaqueDepthSnapshotForActivePass(): TextureId | undefined {
    const renderer = this.standardRenderer;
    if (renderer === undefined) {
      return undefined;
    }
    const w = this.activePassWidth > 0 ? this.activePassWidth : 1;
    const h = this.activePassHeight > 0 ? this.activePassHeight : 1;
    const res = renderer.ensureOpaqueDepthSnapshotTexture?.(w, h);
    return res?.ok ? res.value : undefined;
  }

  private ensureOpaqueColorSnapshotForActivePass(): TextureId | undefined {
    const renderer = this.standardRenderer;
    if (renderer === undefined) {
      return undefined;
    }
    const w = this.activePassWidth > 0 ? this.activePassWidth : 1;
    const h = this.activePassHeight > 0 ? this.activePassHeight : 1;
    const res = renderer.ensureOpaqueColorSnapshotTexture?.(w, h);
    return res?.ok ? res.value : undefined;
  }

  private clearPrimaryShadowProxy(): void {
    const proxy = this.primaryShadowProxy;
    if (proxy === undefined) return;
    this.primaryShadowProxy = undefined;
    this.assetCache?.unbindRenderTargetTexture(proxy.depthTex);
    if (proxy.light.shadow.map === proxy.rt) {
      proxy.light.shadow.map = null;
    }
  }

  private syncPrimaryDirectionalShadowMap(light: DirectionalLight | undefined): void {
    const shadowInfo = this.standardRenderer?.getPrimaryDirShadowTexture?.();
    if (light === undefined || !light.castShadow || shadowInfo === undefined) {
      return;
    }
    const existing = this.primaryShadowProxy;
    if (existing !== undefined && existing.light === light && light.shadow.map === existing.rt) {
      if (
        existing.boundTextureId !== shadowInfo.textureId ||
        existing.rt.width !== shadowInfo.width ||
        existing.rt.height !== shadowInfo.height
      ) {
        existing.rt.width = shadowInfo.width;
        existing.rt.height = shadowInfo.height;
        existing.depthTex.image = { width: shadowInfo.width, height: shadowInfo.height, depth: 1 };
        this.assetCache?.bindRenderTargetTexture(
          existing.depthTex,
          shadowInfo.textureId,
          true,
          1,
          true,
        );
        existing.boundTextureId = shadowInfo.textureId;
      }
      return;
    }
    if (existing !== undefined) {
      this.clearPrimaryShadowProxy();
    }
    const depthTex = new DepthTexture(shadowInfo.width, shadowInfo.height);
    depthTex.compareFunction = LessEqualCompare;
    depthTex.minFilter = LinearFilter;
    depthTex.magFilter = LinearFilter;
    const rt = new RenderTarget(shadowInfo.width, shadowInfo.height, {
      depthBuffer: true,
      depthTexture: depthTex,
    });
    this.assetCache?.bindRenderTargetTexture(depthTex, shadowInfo.textureId, true, 1, true);
    light.shadow.map = rt;
    this.primaryShadowProxy = {
      light,
      rt,
      depthTex,
      boundTextureId: shadowInfo.textureId,
    };
  }

  /** Evicts a disposed `RenderPipeline`'s compiled TSL post-processing plan and GPU resources. */
  evictTslPostPlan(plan: DirectTslPostGraphPlan): void {
    if (this.disposed || this.tslPost === undefined) return;
    const wasActive = this.tslPost.evictPlan(plan);
    if (wasActive) {
      this.tslPostFeatureEnabled = false;
      this.standardRenderer?.setFeatureEnabled(TSL_POST_FEATURE_NAME, false);
    }
  }

  /** Returns live GPU resource counts for `renderer.info.memory`. */
  memoryStats(): {
    readonly geometries: number;
    readonly textures: number;
    readonly programs: number;
    readonly renderTargets: number;
    readonly total: number;
  } {
    if (this.disposed || this.standardRenderer === undefined) {
      return { geometries: 0, textures: 0, programs: 0, renderTargets: 0, total: 0 };
    }
    const stats = this.standardRenderer.stats();
    const geometries = stats.meshCount;
    const textures = stats.textureCount + this.liveTargetTextureIds.size;
    const programs =
      (stats.customShaderCount ?? 0) +
      (this.tslPost?.liveProgramCount ?? 0) +
      (this.fogNodeCtrl?.liveProgramCount ?? 0);
    const renderTargets = this.liveRenderTargetCount;
    return {
      geometries,
      textures,
      programs,
      renderTargets,
      total: geometries + textures + programs + renderTargets,
    };
  }

  get compatibilityLedger(): DirectCompatibilityLedger {
    return this.compatLedger;
  }

  clearCompatibilityDiagnostics(): void {
    this.compatLedger.clear();
  }

  get isReady(): boolean {
    return this.standardRenderer !== undefined && !this.disposed;
  }

  get gpuAdapterInfo(): RhiAdapterInfoSnapshot | undefined {
    return this.adapterInfo;
  }

  get gpuBackendKind(): 'webgpu' | 'wgpu-native' | 'wgpu-webgl2' | 'null' | undefined {
    return this.backendKind;
  }

  get executionTarget(): RenderKernelExecutionTarget | undefined {
    return this.kernel;
  }

  get pipelineRenderer(): KernelStandardSceneRenderer | undefined {
    return this.standardRenderer;
  }

  get nativeBackendName(): string | undefined {
    return this.nativeBackendNameValue;
  }

  private applyNativeTargetStats(
    target: RenderKernelExecutionTarget,
    headless: boolean,
    outputFormat: GPUTextureFormat,
  ): GPUTextureFormat {
    const statsFn = (
      target as {
        getThreadStats?: () => {
          ok: boolean;
          value?: {
            backendName?: string;
            surfaceFormat?: string;
            textureCompressionBc?: boolean;
            textureCompressionEtc2?: boolean;
            textureCompressionAstc?: boolean;
            maxTextureArrayLayers?: number;
          };
        };
      }
    ).getThreadStats;
    const statsRes = statsFn?.call(target);
    if (!statsRes?.ok || !statsRes.value) return outputFormat;
    const stats = statsRes.value;
    if (typeof stats.backendName === 'string' && stats.backendName.length > 0) {
      this.nativeBackendNameValue = stats.backendName;
    }
    let resolvedFormat = outputFormat;
    if (!headless && this.options.outputFormat === undefined && stats.surfaceFormat) {
      resolvedFormat = stats.surfaceFormat as GPUTextureFormat;
    }
    this.nativeCompressionCaps = {
      bc: Boolean(stats.textureCompressionBc),
      etc2: Boolean(stats.textureCompressionEtc2),
      astc: Boolean(stats.textureCompressionAstc),
    };
    if (typeof stats.maxTextureArrayLayers === 'number' && stats.maxTextureArrayLayers > 0) {
      this.nativeMaxTextureArrayLayersValue = stats.maxTextureArrayLayers;
    }
    return resolvedFormat;
  }

  async init(): Promise<void> {
    if (this.disposed) {
      throw new ThreeCompatibilityError(
        'renderer-disposed',
        'ThreeDirectKernelHost',
        'Create a new renderer.',
      );
    }
    if (this.standardRenderer !== undefined) return;

    this.canvasTarget = this.options.createCanvasTarget?.();
    let target = this.canvasTarget?.kernel ?? this.options.kernel;
    let headless = this.options.headless ?? target === undefined;
    let outputFormat = this.options.outputFormat ?? 'rgba8unorm';

    if (target === undefined) {
      const boot = await this.bootstrapOwningKernel(
        this.requireOwningKernelOptions(),
        headless,
        outputFormat,
      );
      target = boot.target;
      headless = boot.headless;
      outputFormat = boot.outputFormat;
    } else {
      outputFormat = this.applyNativeTargetStats(target, headless, outputFormat);
      const extDev = (target.assets as KernelAssetApi | undefined)?.nativeGpuDevice?.();
      if (extDev !== undefined) {
        this.ownedDeviceFeatures = new Set(extDev.features as ReadonlySet<string>);
        setSharedWgslBuilderDeviceFeatures(this.ownedDeviceFeatures);
      } else {
        setSharedWgslBuilderDeviceFeatures(this.ownedDeviceFeatures);
      }
    }

    const isNativeTarget =
      typeof (target as { getThreadStats?: unknown }).getThreadStats === 'function';
    // A kernel that owns its device reports whether it renders and filters half-float colour;
    // WebGL2 with the half-float extensions keeps the linear intermediate out of 8 bits.
    const requestedHdrFormat: GPUTextureFormat | undefined =
      isNativeTarget || this.owningKernel?.supportsHdrColorTargets() === true
        ? 'rgba16float'
        : undefined;
    const rendererRes = KernelStandardSceneRenderer.create(target, {
      headless,
      outputFormat,
      ...(requestedHdrFormat === undefined ? {} : { hdrFormat: requestedHdrFormat }),
      shadowMapSize: this.options.shadowMapSize,
    });
    if (!rendererRes.ok) throw rendererRes.error;

    this.headless = headless;
    this.outputFormat = outputFormat;
    this.hdrFormat =
      requestedHdrFormat ?? (rendererRes.value.supportsScene4Bgl ? 'rgba16float' : 'rgba8unorm');

    const assetsApi = target.assets as KernelAssetApi;
    try {
      this.registerBuiltInFeatures(rendererRes.value, assetsApi);
      const assetCache = new ThreeDirectAssetCache(rendererRes.value, this.compatLedger, assetsApi);
      if (this.options.flipYRenderTargetBaseColor === true) {
        assetCache.setFlipYRenderTargetBaseColor(true);
      }
      const sceneSink = new ThreeDirectSceneSink(
        target,
        rendererRes.value,
        assetCache,
        this.compatLedger,
      );
      this.kernel = target;
      this.standardRenderer = rendererRes.value;
      this.standardRenderer.setTrimHook(() => this.trimTransientResources());
      assetCache.setOpaqueDepthSnapshotProvider(() =>
        this.ensureOpaqueDepthSnapshotForActivePass(),
      );
      assetCache.setOpaqueColorSnapshotProvider(() =>
        this.ensureOpaqueColorSnapshotForActivePass(),
      );
      this.assetCache = assetCache;
      this.sceneSink = sceneSink;
    } catch (error) {
      this.sceneVelocity?.dispose();
      this.sceneVelocity = undefined;
      this.volumetricFog = undefined;
      this.fogNodeCtrl?.dispose();
      this.fogNodeCtrl = undefined;
      this.fogNodeEnabled = false;
      this.composerAoCtrl?.dispose();
      this.composerAoCtrl = undefined;
      this.composerAoEnabled = false;
      this.tslPost?.dispose();
      this.tslPost = undefined;
      this.tslPostFeatureEnabled = false;
      rendererRes.value.dispose();
      throw error;
    }
  }

  private registerBuiltInFeatures(
    renderer: KernelStandardSceneRenderer,
    assetsApi: KernelAssetApi,
  ): void {
    for (const feature of this.options.features ?? []) {
      const regRes = renderer.registerFeature(feature);
      if (!regRes.ok) throw regRes.error;
      this.externalFeatures.set(feature.name, feature);
    }
    if (renderer.supportsScene4Bgl) {
      const velCtrl = DirectSceneVelocityController.create(assetsApi, renderer.supportsCompute);
      if (velCtrl !== undefined) {
        const velReg = renderer.registerFeature(velCtrl.feature);
        if (!velReg.ok) throw velReg.error;
        renderer.setFeatureEnabled(velCtrl.featureName, false);
        renderer.setMotionBlurVelocityViewProvider(() => velCtrl.getVelocityViewBytes());
        this.sceneVelocity = velCtrl;
      }
    }
    const volFog = DirectVolumetricFogController.create(
      assetsApi,
      this.hdrFormat,
      renderer.historyPool,
    );
    if (volFog !== undefined) {
      const vReg = renderer.registerFeature(volFog.feature);
      if (!vReg.ok) throw vReg.error;
      this.volumetricFog = volFog;
    }
    const fogNodeCtrl = new DirectFogNodeController(assetsApi, this.hdrFormat, (tex) => {
      const entry = this.assetCache?.ensureTexture(tex);
      return entry === undefined
        ? undefined
        : { textureId: entry.textureId, isDepthTexture: entry.isDepthTexture };
    });
    const fnReg = renderer.registerFeature(fogNodeCtrl.feature);
    if (!fnReg.ok) throw fnReg.error;
    this.fogNodeCtrl = fogNodeCtrl;
    this.fogNodeEnabled = false;
    const composerAoCtrl = new DirectComposerAoController(
      assetsApi,
      this.hdrFormat,
      renderer.supportsScene4Bgl,
    );
    const aoReg = renderer.registerFeature(composerAoCtrl.feature);
    if (!aoReg.ok) throw aoReg.error;
    renderer.setFeatureEnabled(composerAoCtrl.featureName, false);
    this.composerAoCtrl = composerAoCtrl;
    this.composerAoEnabled = false;
    const tslPost = new DirectTslPostController(
      assetsApi,
      this.hdrFormat,
      this.outputFormat,
      renderer.kernel,
      (tex) => {
        const entry = this.assetCache?.ensureTexture(tex);
        return entry === undefined
          ? undefined
          : {
              textureId: entry.textureId,
              isDepthTexture: entry.isDepthTexture,
              ...(entry.isReverseZDepth === true ? { isReverseZDepth: true } : {}),
            };
      },
      (geo) => {
        const entry = this.assetCache?.ensureMesh(geo, false, false);
        return entry === undefined
          ? undefined
          : {
              meshId: entry.record.meshId,
              indexCount: entry.record.indexCount,
              vertexCount: entry.record.vertexCount,
              isUint32Index: entry.record.isUint32Index,
            };
      },
    );
    const tReg = renderer.registerFeature(tslPost.feature);
    if (!tReg.ok) throw tReg.error;
    this.tslPost = tslPost;
  }

  private syncTslPostFeature(
    renderer: KernelStandardSceneRenderer,
    plan: DirectTslPostGraphPlan | undefined,
    camera: Camera,
    toneMapping: ToneMapping,
    exposure: number,
  ): boolean {
    const ctrl = this.tslPost;
    if (ctrl === undefined) return false;
    const state = ctrl.sync(plan, camera, toneMapping, exposure);
    if (state.enabled !== this.tslPostFeatureEnabled) {
      this.tslPostFeatureEnabled = state.enabled;
      renderer.setFeatureEnabled(TSL_POST_FEATURE_NAME, state.enabled);
    }
    if (state.topologyChanged) {
      renderer.invalidateFeatureGraph();
    }
    return state.enabled;
  }

  private syncComposerAoFeature(
    renderer: KernelStandardSceneRenderer,
    ao: KernelStandardCameraInput['ao'] | undefined,
    tslPostActive: boolean,
    allowPostEffects: boolean,
  ): void {
    const ctrl = this.composerAoCtrl;
    if (ctrl === undefined) return;
    const state = ctrl.sync(!tslPostActive && allowPostEffects ? ao : undefined);
    if (state.enabled !== this.composerAoEnabled || state.changed) {
      this.composerAoEnabled = state.enabled;
      renderer.setFeatureEnabled(ctrl.featureName, state.enabled);
    }
  }

  private syncVolumetricFogFeature(
    renderer: KernelStandardSceneRenderer,
    activeMedia: readonly ThreeVolumetricFogOptions[] | undefined,
    width: number,
    height: number,
  ): void {
    if (this.volumetricFog === undefined) return;
    const extentChanged = this.volumetricFog.configureExtent(width, height);
    const activeChanged = this.volumetricFog.setActiveMedia(activeMedia);
    const enabled = activeMedia !== undefined && activeMedia.length > 0;
    if (activeChanged || (extentChanged && enabled)) {
      renderer.setFeatureEnabled(this.volumetricFog.featureName, enabled);
    }
  }

  private syncFogNodeFeature(
    renderer: KernelStandardSceneRenderer,
    scene: Object3D,
    camera: Camera,
    allowPostEffects: boolean,
  ): boolean {
    const ctrl = this.fogNodeCtrl;
    if (ctrl === undefined) return false;
    const rawScene = scene as { readonly fog?: unknown; readonly fogNode?: object | null };
    // Three.js WebGPU precedence: `scene.fogNode` overrides `scene.fog` whenever both are set.
    const activeFogNode = allowPostEffects ? (rawScene.fogNode ?? undefined) : undefined;
    const state = ctrl.sync(activeFogNode, scene, camera);
    if (state.enabled !== this.fogNodeEnabled || state.changed) {
      this.fogNodeEnabled = state.enabled;
      renderer.setFeatureEnabled(ctrl.featureName, state.enabled);
    }
    return state.enabled;
  }

  private requireOwningKernelOptions(): NonNullable<DirectKernelHostOptions['owningKernel']> {
    const owning = this.options.owningKernel;
    if (owning === undefined) {
      throw new ThreeCompatibilityError(
        'renderer-not-ready',
        'ThreeDirectKernelHost.init',
        'Provide forgeax.kernel, forgeax.createCanvasTarget, or let the renderer create its kernel.',
      );
    }
    return owning;
  }

  private async bootstrapOwningKernel(
    owning: NonNullable<DirectKernelHostOptions['owningKernel']>,
    requestedHeadless: boolean,
    requestedFormat: GPUTextureFormat,
  ): Promise<{
    readonly target: RenderKernelExecutionTarget;
    readonly headless: boolean;
    readonly outputFormat: GPUTextureFormat;
  }> {
    const canvas = requestedHeadless ? null : (this.options.canvas ?? null);
    const kernel = await WasmWgpuRenderKernel.createForCanvas(
      owning.module,
      canvas,
      owning.backend,
      {
        surfaceAlphaMode: this.options.alpha === false ? 'opaque' : 'premultiplied',
        ...(owning.gpuDeviceObserver === undefined
          ? {}
          : { gpuDeviceObserver: owning.gpuDeviceObserver }),
      },
    );
    this.owningKernel = kernel;
    this.backendKind = owning.backend === 'webgpu' ? 'webgpu' : 'wgpu-webgl2';
    const device = (kernel.assets as KernelAssetApi).nativeGpuDevice?.();
    this.gpuDevice = device;
    if (device === undefined) {
      this.ownedDeviceFeatures = new Set();
      setSharedWgslBuilderDeviceFeatures(undefined);
      // WebGL2 has no device object; the kernel reports the context's loss.
      void kernel.deviceLost?.then((info) => {
        this.deviceLostFlag = true;
        if (this.deviceLostNotified || this.disposed) return;
        this.deviceLostNotified = true;
        this.options.onDeviceLost?.({
          api: 'WebGPU',
          reason: info.reason,
          message: info.message,
          originalEvent: info as unknown as GPUDeviceLostInfo,
        });
      });
    } else {
      this.ownedDeviceFeatures = new Set(device.features as ReadonlySet<string>);
      setSharedWgslBuilderDeviceFeatures(this.ownedDeviceFeatures);
      const info = (device as GPUDevice & { readonly adapterInfo?: GPUAdapterInfo }).adapterInfo;
      if (info !== undefined) {
        this.adapterInfo = {
          vendor: info.vendor,
          architecture: info.architecture,
          device: info.device,
          description: info.description,
          isFallbackAdapter:
            (info as GPUAdapterInfo & { readonly isFallbackAdapter?: boolean })
              .isFallbackAdapter === true,
        };
      }
      this.forwardDeviceEvents(device);
    }
    return {
      target: kernel,
      headless: canvas === null,
      outputFormat: canvas === null ? requestedFormat : (kernel.surfaceFormat() ?? requestedFormat),
    };
  }

  registerFeature(feature: KernelRenderFeature<KernelStandardPipelineFrame>): void {
    const renderer = this.requireRenderer();
    const res = renderer.registerFeature(feature);
    if (!res.ok) throw res.error;
    this.externalFeatures.set(feature.name, feature);
  }

  unregisterFeature(name: string): boolean {
    this.externalFeatures.delete(name);
    return this.requireRenderer().unregisterFeature(name);
  }

  /** Sets internal render scale (`[0.5, 1.0]`) used for TSR/TAA temporal camera jitter in direct mode. */
  setTemporalRenderScale(scale: number): void {
    const clamped = Math.max(0.5, Math.min(1.0, Number.isFinite(scale) ? scale : 1.0));
    if (Math.abs(clamped - this.temporalRenderScale) > 1e-4) {
      this.temporalRenderScale = clamped;
    }
  }

  /** Invalidates accumulated temporal camera history and resets the Halton jitter phase. */
  resetTemporalHistory(): void {
    this.temporalHistoryVersion += 1;
    this.temporalHistory.hasSubmitted = false;
    this.temporalJitterFrame = 0;
    this.lastTemporalResetReason = 'discontinuity';
    this.sceneVelocity?.resetHistory();
  }

  getSceneVelocityHandle(): SceneVelocityKernelFeatureHandle | undefined {
    return this.sceneVelocity?.handle;
  }

  /** Returns the most recently evaluated `TemporalViewResetReason` for direct-mode temporal rendering. */
  getLastTemporalResetReason(): TemporalViewResetReason | undefined {
    return this.lastTemporalResetReason;
  }

  /** Inspects active direct-mode temporal jitter & previous-frame unjittered view-projection state. */
  getTemporalJitterState(): {
    readonly mode: 'off' | 'taa' | 'tsr';
    readonly frameIndex: number;
    readonly renderScale: number;
    readonly lastResetReason: TemporalViewResetReason | undefined;
    readonly prevUnjitteredViewProj: Float32Array;
    readonly hasSubmitted: boolean;
  } {
    const mode =
      this.standardRenderer !== undefined
        ? this.detectActiveTemporalMode(this.standardRenderer)
        : 'off';
    return {
      mode,
      frameIndex: this.temporalJitterFrame,
      renderScale: this.temporalRenderScale,
      lastResetReason: this.lastTemporalResetReason,
      prevUnjitteredViewProj: this.temporalHistory.prevUnjitteredViewProj,
      hasSubmitted: this.temporalHistory.hasSubmitted,
    };
  }

  private syncDirectSceneVelocity(
    renderer: KernelStandardSceneRenderer,
    sink: ThreeDirectSceneSink,
    passCtx: DirectRenderPassContext,
    temporalMode: 'off' | 'taa' | 'tsr',
    renderScale: number | undefined,
    tslPostActive: boolean,
    camInput: KernelStandardCameraInput,
    userData: unknown,
  ): void {
    if (this.sceneVelocity === undefined) return;
    const forceVel =
      (userData as { readonly forceSceneVelocity?: boolean } | undefined)?.forceSceneVelocity ===
      true;
    const wantActive =
      passCtx.kind === 'main' &&
      passCtx.allowPostEffects &&
      !tslPostActive &&
      (temporalMode !== 'off' || camInput.motionBlur !== undefined || forceVel);
    this.sceneVelocity.sync(
      renderer,
      wantActive,
      temporalMode === 'tsr' && (renderScale ?? 1) < 0.999,
      (out) => sink.collectVelocityCandidates?.(out),
    );
  }

  private detectActiveTemporalMode(renderer: KernelStandardSceneRenderer): 'off' | 'taa' | 'tsr' {
    if (this.externalFeatures.size === 0) return 'off';
    if (typeof (renderer as { listFeatures?: unknown }).listFeatures !== 'function') {
      return 'off';
    }
    const features = renderer.listFeatures();
    let taaEnabled = false;
    for (let i = 0; i < features.length; i++) {
      const f = features[i];
      if (f === undefined || !f.enabled) continue;
      if (
        f.name === 'kernel.tsr' ||
        (f.name.startsWith('kernel.tsr.') && !f.name.endsWith('.opaque'))
      ) {
        return 'tsr';
      }
      if (f.name === 'kernel.taa' || f.name.startsWith('kernel.taa.')) {
        taaEnabled = true;
      }
    }
    return taaEnabled ? 'taa' : 'off';
  }

  private applyDirectTemporalJitter(
    camInput: KernelStandardCameraInput,
    camera: Camera,
    passCtx: DirectRenderPassContext,
    temporalMode: 'off' | 'taa' | 'tsr',
    tslPostActive: boolean,
  ): {
    readonly camera: KernelStandardCameraInput;
    readonly evalInput: TemporalViewEvaluationInput | undefined;
    readonly unjitteredViewProj: Float32Array | undefined;
    readonly renderScale: number | undefined;
  } {
    if (
      temporalMode === 'off' ||
      tslPostActive ||
      !passCtx.allowPostEffects ||
      passCtx.kind !== 'main'
    ) {
      return {
        camera: camInput,
        evalInput: undefined,
        unjitteredViewProj: undefined,
        renderScale: undefined,
      };
    }
    const scale = temporalMode === 'tsr' ? this.temporalRenderScale : 1.0;
    const { width: internalW, height: internalH } = resolveRenderScaledExtent(
      passCtx.width,
      passCtx.height,
      scale,
    );
    const camMeta = camera as Camera & {
      readonly isOrthographicCamera?: boolean;
      readonly near?: number;
      readonly far?: number;
    };
    const isOrtho = camMeta.isOrthographicCamera === true;
    const near =
      typeof camMeta.near === 'number' && Number.isFinite(camMeta.near) ? camMeta.near : 0.1;
    const far = typeof camMeta.far === 'number' ? camMeta.far : 1000;
    const evalInput: TemporalViewEvaluationInput = {
      viewId: camera.uuid || 'three-direct-default',
      historyVersion: this.temporalHistoryVersion,
      projection: isOrtho ? 'orthographic' : 'perspective',
      near,
      far,
      width: internalW,
      height: internalH,
    };
    this.lastTemporalResetReason = evaluateTemporalViewResetReason(evalInput, this.temporalHistory);
    const jittered = applyTsrJitterToCamera(
      camInput,
      this.temporalJitterFrame,
      internalW,
      internalH,
      scale,
      temporalMode === 'tsr',
      this.temporalJitterScratch,
    );
    // Attach camera temporal metadata in-place on the reusable scratch record (zero extra allocation).
    const mutableOut = this.temporalJitterScratch.cameraOut;
    mutableOut.viewHistoryKey = evalInput.viewId;
    mutableOut.historyVersion = evalInput.historyVersion;
    mutableOut.projection = evalInput.projection;
    mutableOut.near = evalInput.near;
    mutableOut.far = evalInput.far;
    return {
      camera: jittered,
      evalInput,
      unjitteredViewProj: this.temporalJitterScratch.unjitteredViewProj,
      renderScale: scale < 0.999 ? scale : undefined,
    };
  }

  private getAssets(): KernelAssetApi {
    const assets = this.kernel?.assets as KernelAssetApi | undefined;
    if (assets === undefined) {
      throw new ThreeCompatibilityError(
        'renderer-not-ready',
        'ThreeDirectKernelHost.getAssets',
        'Kernel assets API is unavailable.',
      );
    }
    return assets;
  }

  private destroyRenderTargetEntry(entry: DirectRenderTargetEntry): void {
    const assets = this.getAssets();
    for (let i = 0; i < entry.textureIds.length; i++) {
      this.releaseRenderTargetTexture(assets, entry.textureIds[i] as TextureId, entry.textures[i]);
    }
    if (entry.depthTextureId !== undefined) {
      this.releaseRenderTargetTexture(assets, entry.depthTextureId, entry.depthTextureRef);
    }
    if (this.liveRenderTargetCount > 0) this.liveRenderTargetCount -= 1;
  }

  private trackRenderTargetGc(
    target: RenderTarget,
    textureIds: readonly TextureId[],
    depthTextureId: TextureId | undefined,
  ): void {
    const registry = this.rtGcRegistry;
    if (registry === undefined) return;
    const prev = this.rtGcTokens.get(target);
    if (prev !== undefined) registry.unregister(prev);
    const token = {};
    this.rtGcTokens.set(target, token);
    registry.register(target, { textureIds: [...textureIds], depthTextureId }, token);
  }

  private untrackRenderTargetGc(target: RenderTarget): void {
    const prev = this.rtGcTokens.get(target);
    if (prev !== undefined) {
      this.rtGcRegistry?.unregister(prev);
      this.rtGcTokens.delete(target);
    }
  }

  private releaseRenderTargetTexture(
    assets: KernelAssetApi,
    id: TextureId,
    texture: Texture | null | undefined,
  ): void {
    if (texture != null) this.assetCache?.unbindRenderTargetTexture(texture);
    assets.destroyTexture(id);
    this.liveTargetTextureIds.delete(id);
  }

  private allocateRenderTargetTextures(
    assets: KernelAssetApi,
    w: number,
    h: number,
    gpuFormats: readonly GPUTextureFormat[],
    mipLevelCounts: readonly number[],
    wantDepth: boolean,
    isCube: boolean,
  ): { readonly textureIds: TextureId[]; readonly depthTextureId: TextureId | undefined } {
    const textureIds: TextureId[] = [];
    const attachmentCount = gpuFormats.length + Number(wantDepth);
    for (let i = 0; i < attachmentCount; i++) {
      const depth = i === gpuFormats.length;
      const allocation = assets.createTexture({
        width: w,
        height: h,
        format: gpuTextureFormatToCode(gpuFormats[i] ?? 'depth32float'),
        arrayLayerCount: depth ? 1 : isCube ? 6 : 1,
        mipLevelCount: depth ? 1 : (mipLevelCounts[i] ?? 1),
        usage:
          GPU_TEX_RENDER_ATTACHMENT |
          GPU_TEX_TEXTURE_BINDING |
          GPU_TEX_COPY_SRC |
          (depth ? 0 : GPU_TEX_COPY_DST),
        label: `three.direct.rt.${w}x${h}.${depth ? 'depth' : isCube ? `cube${i}` : `c${i}`}`,
      });
      if (!allocation.ok) {
        for (const acquired of textureIds) assets.destroyTexture(acquired);
        throw allocation.error;
      }
      textureIds.push(allocation.value);
    }
    for (const id of textureIds) this.liveTargetTextureIds.add(id);
    const depthTextureId = wantDepth ? textureIds.pop() : undefined;
    return { textureIds, depthTextureId };
  }

  private ensureRenderTargetTexture(
    target: RenderTarget,
    minMipLevel = 0,
  ): DirectRenderTargetEntry {
    const existing = this.targetTextures.get(target);
    const w = Math.max(1, Math.floor(target.width));
    const h = Math.max(1, Math.floor(target.height));
    const maxMips = Math.floor(Math.log2(Math.max(1, w, h))) + 1;
    const minMipCount = Math.min(maxMips, Math.max(1, Math.floor(minMipLevel) + 1));
    const targetTextures = target.textures.length > 0 ? target.textures : [target.texture];
    const isCube = isCubeRenderTarget(target);
    if (
      existing !== undefined &&
      renderTargetMatchesEntry(existing, target, w, h, targetTextures, isCube, minMipCount)
    ) {
      return existing;
    }

    const assets = this.getAssets();
    if (existing !== undefined) {
      this.untrackRenderTargetGc(target);
      this.targetTextures.delete(target);
      this.destroyRenderTargetEntry(existing);
    }

    const gpuFormats = targetTextures.map(resolveDirectTextureFormat);
    const mipLevelCounts = targetTextures.map((tex, idx) =>
      Math.max(
        resolveRenderTargetMipCount(tex, gpuFormats[idx] as GPUTextureFormat, w, h),
        minMipCount,
      ),
    );
    const wantDepth = target.depthBuffer !== false || target.depthTexture !== null;
    const { textureIds, depthTextureId } = this.allocateRenderTargetTextures(
      assets,
      w,
      h,
      gpuFormats,
      mipLevelCounts,
      wantDepth,
      isCube,
    );

    const mipGenTextureIds: TextureId[] = [];
    for (let i = 0; i < textureIds.length; i++) {
      const texId = textureIds[i] as TextureId;
      const mips = mipLevelCounts[i] ?? 1;
      this.assetCache?.bindRenderTargetTexture(targetTextures[i] as Texture, texId, false, mips);
      if (mips > 1) mipGenTextureIds.push(texId);
    }
    if (depthTextureId !== undefined && target.depthTexture !== null) {
      this.assetCache?.bindRenderTargetTexture(target.depthTexture, depthTextureId, true, 1);
    }

    const entry: DirectRenderTargetEntry = {
      textureIds,
      textures: [...targetTextures],
      gpuFormats,
      mipLevelCounts,
      mipGenTextureIds,
      depthTextureId,
      depthTextureRef: target.depthTexture,
      isCube,
      width: w,
      height: h,
    };
    this.targetTextures.set(target, entry);
    this.liveRenderTargetCount += 1;
    this.trackRenderTargetGc(target, textureIds, depthTextureId);
    this.bindRenderTargetDispose(target);
    return entry;
  }

  private bindRenderTargetDispose(target: RenderTarget): void {
    if (this.disposeBoundTargets.has(target) || typeof target.addEventListener !== 'function')
      return;
    this.disposeBoundTargets.add(target);
    const onDispose = (): void => {
      target.removeEventListener('dispose', onDispose);
      this.disposeBoundTargets.delete(target);
      if (this.disposed) return;
      this.untrackRenderTargetGc(target);
      const entry = this.targetTextures.get(target);
      if (entry === undefined) return;
      this.targetTextures.delete(target);
      this.destroyRenderTargetEntry(entry);
    };
    target.addEventListener('dispose', onDispose);
  }

  /** Clears the active surface or render target (supports independent color/depth partial clears). */
  clear(options: {
    readonly width: number;
    readonly height: number;
    readonly clearColor: Color;
    readonly clearAlpha: number;
    readonly color?: boolean | undefined;
    readonly depth?: boolean | undefined;
    readonly stencil?: boolean | undefined;
    readonly renderTarget: RenderTarget | null;
  }): void {
    const renderer = this.requireRenderer();
    const fl = renderer.flushStagedSceneDelta();
    if (!fl.ok) throw fl.error;
    const kernel = this.kernel as RenderKernelExecutionTarget;
    const clearColor = options.color !== false;
    const clearDepth = options.depth !== false;
    const rtEntry =
      options.renderTarget !== null
        ? this.ensureRenderTargetTexture(options.renderTarget)
        : undefined;
    const width = rtEntry !== undefined ? rtEntry.width : Math.max(1, Math.floor(options.width));
    const height = rtEntry !== undefined ? rtEntry.height : Math.max(1, Math.floor(options.height));

    const colorTargets: TextureOrTempId[] =
      rtEntry !== undefined
        ? [...rtEntry.textureIds]
        : (() => {
            // A kernel that owns its device clears its own surface.
            if (this.owningKernel !== undefined) {
              return this.headless ? [] : [SURFACE_SWAPCHAIN_TARGET];
            }
            return [];
          })();
    if (colorTargets.length === 0) return;

    if (kernel.executeDirectClear !== undefined) {
      const clrRes = kernel.executeDirectClear({
        colorTargets,
        depthTarget: rtEntry?.depthTextureId,
        clearColor,
        clearDepth,
        clearValue: [
          options.clearColor.r,
          options.clearColor.g,
          options.clearColor.b,
          options.clearAlpha,
        ],
        flush: rtEntry === undefined,
      });
      if (!clrRes.ok) throw clrRes.error;
      return;
    }

    const frameId = renderer.stats().framesSubmitted + 1;
    const recRes = kernel.beginFrame(frameId, width, height);
    if (!recRes.ok) throw recRes.error;
    const rec = recRes.value;
    rec.beginRenderPass({
      colorAttachments: colorTargets.map((texture) => ({
        texture,
        loadOp: clearColor ? 'clear' : 'load',
        storeOp: 'store',
        clearColor: [
          options.clearColor.r,
          options.clearColor.g,
          options.clearColor.b,
          options.clearAlpha,
        ],
        isSurface: rtEntry === undefined,
      })),
      ...(rtEntry?.depthTextureId !== undefined
        ? {
            depthAttachment: {
              texture: rtEntry.depthTextureId,
              loadOp: clearDepth ? 'clear' : 'load',
              storeOp: 'store',
              // Scene rendering uses Reverse-Z (near = 1.0, far = 0.0, greater-equal compare).
              clearDepth: 0.0,
            },
          }
        : {}),
    });
    rec.endRenderPass();
    const subRes = kernel.submitFrame(rec);
    if (!subRes.ok) throw subRes.error;
  }

  lastFrameCounts(): { readonly calls: number; readonly triangles: number } {
    if (this.lastSubmitWasAsync) {
      if (this.cachedAsyncCountsFrameId !== this.lastSubmittedAsyncFrameId) {
        const statsRes = (
          this.kernel as
            | {
                getThreadStats?: () => {
                  ok: boolean;
                  value?: {
                    lastCompletedFrameId?: number;
                    lastSceneDrawCount?: number;
                    lastTriangleCount?: number;
                  };
                };
              }
            | undefined
        )?.getThreadStats?.();
        if (
          statsRes?.ok &&
          statsRes.value?.lastCompletedFrameId === this.lastSubmittedAsyncFrameId &&
          statsRes.value.lastSceneDrawCount !== undefined
        ) {
          this.cachedAsyncRenderCounts = {
            calls: statsRes.value.lastSceneDrawCount,
            triangles: statsRes.value.lastTriangleCount ?? 0,
          };
          this.cachedAsyncCountsFrameId = this.lastSubmittedAsyncFrameId;
        } else {
          return this.lastFrameRenderCounts;
        }
      }
      return this.cachedAsyncRenderCounts;
    }
    return this.lastFrameRenderCounts;
  }

  private ensureCanvasFrame(width: number, height: number): DirectCanvasFrame {
    const previous = this.canvasFrame;
    if (previous?.width === width && previous.height === height) return previous;
    const assets = this.getAssets();
    if (previous !== undefined) {
      this.canvasFrame = undefined;
      assets.destroyTexture(previous.id);
    }
    const created = assets.createTexture({
      width,
      height,
      format: gpuTextureFormatToCode(this.outputFormat),
      usage: GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_SRC,
      label: 'three.direct.canvas',
    });
    if (!created.ok) throw created.error;
    this.canvasFrame = { id: created.value, width, height };
    return this.canvasFrame;
  }

  private resolvePassContext(options: DirectKernelRenderOptions): DirectRenderPassContext {
    const rtEntry =
      options.renderTarget !== null
        ? this.ensureRenderTargetTexture(options.renderTarget, options.activeMipmapLevel ?? 0)
        : undefined;
    const width = rtEntry !== undefined ? rtEntry.width : Math.max(1, Math.floor(options.width));
    const height = rtEntry !== undefined ? rtEntry.height : Math.max(1, Math.floor(options.height));
    const canvasFrame =
      rtEntry === undefined &&
      (this.canvasTarget !== undefined || this.options.presentCanvas !== undefined)
        ? this.ensureCanvasFrame(width, height)
        : undefined;
    const surfaceId = undefined;
    return resolveDirectPassContext(
      options,
      rtEntry,
      surfaceId,
      this.headless,
      this.outputFormat,
      this.hdrFormat,
      canvasFrame,
    );
  }

  private ensureEnvRotateResources():
    | {
        readonly shaderId: ShaderProgramId;
        readonly samplerId: SamplerId;
      }
    | undefined {
    const assets = this.kernel?.assets as (KernelAssetApi & KernelOwnedAssetApi) | undefined;
    if (assets === undefined) return undefined;
    if (this.envRotateShaderId === undefined) {
      const sh = assets.registerShaderProgram({
        code: WGSL_ENV_CUBE_ROTATE,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: ['rgba16float'],
        label: 'three.direct.env-cube-rotate',
      });
      if (!sh.ok) return undefined;
      this.envRotateShaderId = sh.value;
    }
    if (this.envRotateSamplerId === undefined) {
      const sp = assets.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
        addressModeW: 'clamp-to-edge',
        label: 'three.direct.env-cube-rotate.sampler',
      });
      if (!sp.ok) return undefined;
      this.envRotateSamplerId = sp.value;
    }
    return { shaderId: this.envRotateShaderId, samplerId: this.envRotateSamplerId };
  }

  private ensureRotatedEnvCubeTexture(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    faceSize: number,
    mipCount: number,
  ): TextureId | undefined {
    const cached = this.rotatedEnvCube;
    if (cached !== undefined && cached.faceSize === faceSize && cached.mipCount === mipCount) {
      return cached.textureId;
    }
    if (cached !== undefined) {
      assets.destroyTexture(cached.textureId);
      this.rotatedEnvCube = undefined;
    }
    const created = assets.createTexture({
      width: faceSize,
      height: faceSize,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      usage: GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_SRC,
      mipLevelCount: mipCount,
      arrayLayerCount: 6,
      label: 'three.direct.env-cube-rotated',
    });
    return created.ok ? created.value : undefined;
  }

  private rotateEnvironmentCubemap(
    srcTextureId: TextureId,
    srcVersion: number,
    faceSize: number,
    mipCount: number,
    rotationRows: EnvRotationMatrix3Rows,
    rotationKey: string,
  ): TextureId | undefined {
    const cached = this.rotatedEnvCube;
    if (
      cached !== undefined &&
      cached.srcTextureId === srcTextureId &&
      cached.srcVersion === srcVersion &&
      cached.rotationKey === rotationKey &&
      cached.faceSize === faceSize &&
      cached.mipCount === mipCount
    ) {
      return cached.textureId;
    }
    const kernel = this.kernel;
    const assets = kernel?.assets as (KernelAssetApi & KernelOwnedAssetApi) | undefined;
    if (kernel === undefined || assets === undefined) return undefined;
    const res = this.ensureEnvRotateResources();
    if (res === undefined) return undefined;

    const dstTexId = this.ensureRotatedEnvCubeTexture(assets, faceSize, mipCount);
    if (dstTexId === undefined) return undefined;

    kernel.flushDeferredCommands?.();
    const frameId = (this.standardRenderer?.stats().framesSubmitted ?? 0) + 1;
    const recRes = kernel.beginFrame(frameId, faceSize, faceSize);
    if (!recRes.ok) return undefined;
    const rec = recRes.value;
    this.envRotateUboF32.set([
      rotationRows[0],
      rotationRows[1],
      rotationRows[2],
      0,
      rotationRows[3],
      rotationRows[4],
      rotationRows[5],
      0,
      rotationRows[6],
      rotationRows[7],
      rotationRows[8],
      0,
    ]);
    for (let mip = 0; mip < mipCount; mip++) {
      const mipDim = Math.max(1, faceSize >> mip);
      for (let face = 0; face < 6; face++) {
        this.envRotateUboF32[12] = face;
        this.envRotateUboF32[13] = mip;
        this.envRotateUboF32[14] = 0;
        this.envRotateUboF32[15] = 0;
        const slice = rec.writeUniform(this.envRotateUboBytes);
        const b = rec.beginBindingSet();
        b.bindUniformSlice(0, slice.offset, slice.length);
        b.bindTextureView(1, srcTextureId, { dimension: 'cube' });
        b.bindSampler(2, res.samplerId);
        const bgId = b.finish() as BindingSetId;
        rec.beginRenderPass({
          colorAttachments: [
            {
              texture: dstTexId,
              arrayLayer: face,
              mipLevel: mip,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 1],
            },
          ],
        });
        rec.setViewport(0, 0, mipDim, mipDim, 0, 1);
        rec.drawFullscreen(res.shaderId, bgId);
        rec.endRenderPass();
      }
    }
    const sub = kernel.submitFrame(rec);
    if (!sub.ok) return undefined;
    this.rotatedEnvCube = {
      srcTextureId,
      srcVersion,
      rotationKey,
      faceSize,
      mipCount,
      textureId: dstTexId,
    };
    return dstTexId;
  }

  private resolveEnvironmentCube(scene: Object3D): {
    readonly envCubeTextureId?: TextureId;
    readonly envCubeIntensity?: number;
    readonly envCubeMipCount?: number;
    readonly envCubePrefiltered?: boolean;
  } {
    const envInfo = extractDirectEnvironmentTexture(scene);
    if (envInfo.texture === undefined || envInfo.intensity <= 0) return {};
    const envCube = this.assetCache?.ensureEnvironmentCubemap(envInfo.texture);
    if (envCube === undefined) return {};
    let textureId = envCube.textureId;
    if (envInfo.rotationRows !== undefined && envInfo.rotationKey !== undefined) {
      const faceSize =
        envCube.faceSize ??
        resolveEnvCubeFaceSize(envInfo.texture, envCube.mipCount, envCube.prefiltered);
      const rotated = this.rotateEnvironmentCubemap(
        envCube.textureId,
        envInfo.texture.version,
        faceSize,
        envCube.mipCount,
        envInfo.rotationRows,
        envInfo.rotationKey,
      );
      if (rotated !== undefined) {
        textureId = rotated;
      }
    }
    return {
      envCubeTextureId: textureId,
      envCubeIntensity: envInfo.intensity,
      envCubeMipCount: envCube.mipCount,
      envCubePrefiltered: envCube.prefiltered,
    };
  }

  get framesSubmitted(): number {
    return this.standardRenderer?.stats().framesSubmitted ?? 0;
  }

  resolveSceneReflectors(scene: Object3D): ReadonlyMap<DirectReflectorBaseLike, Material> {
    if (this.sceneSink === undefined) return new Map();
    return this.sceneSink.resolveReflectors(scene);
  }

  canQueueSameFramePlanarCapture(target: RenderTarget, activeMipmapLevel = 0): boolean {
    if (this.disposed || this.standardRenderer?.supportsScene4Bgl !== true) return false;
    if (target.samples > 1 || target.depthTexture !== null) return false;
    if (target.textures.length > 1 || isCubeRenderTarget(target)) return false;
    return Math.floor(activeMipmapLevel) === 0;
  }

  preparePlanarCapture(
    scene: Object3D,
    camera: Camera,
    options: DirectKernelRenderOptions,
    slotIndex: number,
  ): DirectPlanarCaptureSpec | undefined {
    const rt = options.renderTarget;
    if (rt === null || !this.canQueueSameFramePlanarCapture(rt, options.activeMipmapLevel)) {
      return undefined;
    }
    const rtEntry = this.ensureRenderTargetTexture(rt, 0);
    const outTexId = rtEntry.textureIds[0];
    const outFmt = rtEntry.gpuFormats[0];
    if (outTexId === undefined || outFmt === undefined) return undefined;
    let slot = this.planarCamPool[slotIndex];
    if (slot === undefined) {
      slot = {
        viewProj: new Float32Array(16),
        view: new Float32Array(16),
        proj: new Float32Array(16),
      };
      this.planarCamPool[slotIndex] = slot;
    }
    const extracted = extractDirectCameraInput(camera, scene, slot.viewProj, {
      clearColor: options.clearColor,
      clearAlpha: options.clearAlpha,
      clearColorOp: options.clearColorOp,
      clearDepthOp: options.clearDepthOp,
      clippingPlane: options.clippingPlane,
      toneMapping: options.toneMapping,
      toneMappingExposure: options.toneMappingExposure,
      ...(options.honorMaterialToneMapped === true ? { honorMaterialToneMapped: true } : {}),
      sampleCount: 1,
      isRenderTarget: true,
    });
    if (extracted.view !== undefined) slot.view.set(extracted.view.subarray(0, 16), 0);
    if (extracted.proj !== undefined) slot.proj.set(extracted.proj.subarray(0, 16), 0);
    const rawLayerMask = camera.layers.mask >>> 0;
    const planarCullMask = (rawLayerMask & ~DIRECT_REFLECTOR_RECEIVER_LAYER_BIT) >>> 0;
    const generateMipmaps =
      (rtEntry.mipLevelCounts[0] ?? 1) > 1 && rtEntry.textures[0]?.generateMipmaps === true;
    const capture: KernelStandardPlanarCaptureInput = {
      width: rtEntry.width,
      height: rtEntry.height,
      outputTextureId: outTexId,
      outputFormat: outFmt,
      camera: {
        ...extracted,
        view: slot.view,
        proj: slot.proj,
        cullMask: planarCullMask,
      },
      clearColor: extracted.clearColor,
      clearColorOp: options.clearColorOp,
      clearDepthOp: options.clearDepthOp,
      generateMipmaps,
    };
    return { capture, rawLayerMask };
  }

  private isPostTonemapOverlayFeature(feature: {
    readonly stage?: string | undefined;
    readonly needsOutputDepth?: boolean | undefined;
  }): boolean {
    if (feature.needsOutputDepth === true) return false;
    return (
      feature.stage === 'before-present' ||
      feature.stage === 'after-tonemap' ||
      feature.stage === 'after-post'
    );
  }

  private hasDepthConsumingExternalFeature(): boolean {
    if (this.externalFeatures.size === 0) return false;
    const renderer = this.standardRenderer;
    if (
      renderer !== undefined &&
      typeof (renderer as { listFeatures?: unknown }).listFeatures === 'function'
    ) {
      const features = renderer.listFeatures();
      for (let i = 0; i < features.length; i++) {
        const f = features[i];
        if (!f?.enabled) continue;
        const external = this.externalFeatures.get(f.name);
        if (external === undefined) continue;
        const stage = external.stage ?? f.stage;
        if (
          !this.isPostTonemapOverlayFeature({
            stage,
            needsOutputDepth: external.needsOutputDepth,
          })
        ) {
          return true;
        }
      }
      return false;
    }
    for (const f of this.externalFeatures.values()) {
      if (f.enabled !== false && !this.isPostTonemapOverlayFeature(f)) {
        return true;
      }
    }
    return false;
  }

  private resolveForwardPrepassOverride(
    passCtx: DirectRenderPassContext,
    finalCamInput: KernelStandardCameraInput,
    options: DirectKernelRenderOptions,
  ): { readonly forwardPrepass?: false } {
    const isMsaa = (passCtx.effectiveSampleCount ?? 1) > 1;
    const hasVolFog =
      passCtx.allowPostEffects &&
      options.volumetricFog !== undefined &&
      options.volumetricFog.length > 0;
    const tslPost = passCtx.allowPostEffects ? options.tslPostGraph : undefined;
    // On single-sample Forward (`sampleCount === 1`), `standard-forward-opaque` already writes the
    // full `mainDepth` before `standard-opaque-depth-snapshot` copies it for transparent
    // `viewportDepthTexture` consumers, and before `fogNode`/`volumetricFog` (`after-transparent`)
    // and `tslPost` (`before-post`). Enabling a separate Depth Prepass (`standard-scene-surface-data`)
    // on 1x Forward doubles opaque draw calls on mobile TBDR GPUs without providing new depth data.
    // MRT passes still need the depth seed for their separate G-Buffer draw.
    const needed =
      tslPost?.usesGBuffer === true ||
      this.hasDepthConsumingExternalFeature() ||
      this.sceneVelocity?.isEnabled === true ||
      this.composerAoEnabled ||
      finalCamInput.ao?.enabled === true ||
      finalCamInput.motionBlur !== undefined ||
      (isMsaa &&
        (this.assetCache?.usedViewportDepthThisFrame === true ||
          tslPost !== undefined ||
          this.fogNodeEnabled ||
          hasVolFog));
    return needed ? {} : { forwardPrepass: false };
  }

  private isPresentOverlayFeature(feature: {
    readonly stage?: string | undefined;
    readonly needsOutputDepth?: boolean | undefined;
  }): boolean {
    if (feature.needsOutputDepth === true) return false;
    return feature.stage === 'before-present' || feature.stage === 'after-post';
  }

  private hasNonPresentOverlayExternalFeature(): boolean {
    if (this.externalFeatures.size === 0) return false;
    const renderer = this.standardRenderer;
    if (
      renderer !== undefined &&
      typeof (renderer as { listFeatures?: unknown }).listFeatures === 'function'
    ) {
      const features = renderer.listFeatures();
      for (let i = 0; i < features.length; i++) {
        const f = features[i];
        if (!f?.enabled) continue;
        const external = this.externalFeatures.get(f.name);
        if (external === undefined) continue;
        const stage = external.stage ?? f.stage;
        if (
          !this.isPresentOverlayFeature({
            stage,
            needsOutputDepth: external.needsOutputDepth,
          })
        ) {
          return true;
        }
      }
      return false;
    }
    for (const f of this.externalFeatures.values()) {
      if (f.enabled !== false && !this.isPresentOverlayFeature(f)) {
        return true;
      }
    }
    return false;
  }

  private resolveSurfaceMatchesFrame(passCtx: DirectRenderPassContext): boolean {
    if (this.headless) return true;
    const getSurf = this.options.getSurfaceSize;
    if (getSurf !== undefined) {
      const surf = getSurf();
      return (
        Number.isFinite(surf.width) &&
        Number.isFinite(surf.height) &&
        Math.floor(surf.width) === passCtx.width &&
        Math.floor(surf.height) === passCtx.height
      );
    }
    const win = (
      globalThis as {
        readonly window?: {
          readonly innerWidth?: number;
          readonly innerHeight?: number;
          readonly devicePixelRatio?: number;
        };
      }
    ).window;
    if (
      win !== undefined &&
      typeof win.innerWidth === 'number' &&
      typeof win.innerHeight === 'number' &&
      typeof win.devicePixelRatio === 'number' &&
      win.innerWidth > 0 &&
      win.innerHeight > 0 &&
      win.devicePixelRatio > 0
    ) {
      const physW = Math.round(win.innerWidth * win.devicePixelRatio);
      const physH = Math.round(win.innerHeight * win.devicePixelRatio);
      return physW === passCtx.width && physH === passCtx.height;
    }
    return true;
  }

  private cameraNeedsIntermediateOutput(
    camera: KernelStandardCameraInput,
    usesTransmission: boolean,
  ): boolean {
    return (
      camera.ao?.enabled === true ||
      camera.bloom?.enabled === true ||
      camera.fxaa === true ||
      camera.motionBlur !== undefined ||
      camera.colorLutTextureId !== undefined ||
      camera.hasTransmission === true ||
      usesTransmission ||
      hasNonAlphaOutputEffects(camera.outputEffects)
    );
  }

  private resolveDirectOutputOverride(
    passCtx: DirectRenderPassContext,
    finalCamInput: KernelStandardCameraInput,
    options: DirectKernelRenderOptions,
    sync: DirectSceneSyncOutput,
    renderScale?: number | undefined,
  ): { readonly directOutput?: true; readonly directNeedsPresentBlit?: true } {
    if (passCtx.isOffscreen || passCtx.canvasFrame !== undefined) return {};
    if ((passCtx.effectiveSampleCount ?? 1) > 1) return {};
    if (!isDirectSwapchainLdrOptionsEligible(options, passCtx.isOffscreen)) return {};
    if (renderScale !== undefined && renderScale < 0.999) return {};
    if (this.fogNodeEnabled) return {};
    if (this.hasNonPresentOverlayExternalFeature()) return {};
    if (this.sceneVelocity?.isEnabled === true) return {};
    if (this.composerAoEnabled) return {};
    if (this.cameraNeedsIntermediateOutput(finalCamInput, sync.hasTransmission === true)) return {};
    if (this.assetCache?.usedViewportColorThisFrame === true) return {};
    return this.resolveSurfaceMatchesFrame(passCtx)
      ? { directOutput: true }
      : { directOutput: true, directNeedsPresentBlit: true };
  }

  private buildExternalSceneFrameInput(
    passCtx: DirectRenderPassContext,
    finalCamInput: KernelStandardCameraInput,
    sync: DirectSceneSyncOutput,
    fogInput: KernelStandardFogInput | undefined,
    bgFields: ReturnType<ThreeDirectKernelHost['resolveSceneBackground']>,
    envFields: ReturnType<ThreeDirectKernelHost['resolveEnvironmentCube']>,
    options: DirectKernelRenderOptions,
    skipShadowRender: boolean,
    renderScale?: number | undefined,
    elapsedSeconds?: number | undefined,
  ) {
    const outputFields = buildDirectPassOutputFields(passCtx);
    const tslPost = passCtx.allowPostEffects ? options.tslPostGraph : undefined;
    const mrtGBuffer = tslPost?.usesGBuffer === true;
    const forwardPrepass = this.resolveForwardPrepassOverride(passCtx, finalCamInput, options);
    const directOutput = this.resolveDirectOutputOverride(
      passCtx,
      finalCamInput,
      options,
      sync,
      renderScale,
    );
    return {
      width: passCtx.width,
      ...forwardPrepass,
      ...directOutput,
      height: passCtx.height,
      ...(renderScale === undefined ? {} : { renderScale }),
      ...(elapsedSeconds === undefined ? {} : { elapsedSeconds }),
      camera: finalCamInput,
      skylight: sync.skylight,
      ...(fogInput === undefined ? {} : { fog: fogInput }),
      ...bgFields,
      ...(sync.stencilRef === undefined ? {} : { stencilRef: sync.stencilRef }),
      ...envFields,
      ...(sync.skipScene4BglDraw ? { skipScene4BglDraw: true } : {}),
      lights: sync.lights,
      hasTransparent: sync.hasTransparent,
      unfoggedOpaque: sync.hasUnfoggedOpaque,
      skinnedObjectCount: sync.skinnedObjectCount,
      shadowCastersRevision: sync.shadowCastersRevision,
      ...(skipShadowRender ? { skipShadowRender: true } : {}),
      ...(sync.overrideMode === undefined ? {} : { overrideMode: sync.overrideMode }),
      ...(mrtGBuffer
        ? {
            mrtGBuffer: true,
            ...(tslPost.gbufferNormalMode === undefined
              ? {}
              : { gbufferNormalMode: tslPost.gbufferNormalMode }),
          }
        : {}),
      fallbackDraws: sync.fallbackDraws,
      ...outputFields,
      ...(options.planarCaptures !== undefined && options.planarCaptures.length > 0
        ? { planarCaptures: options.planarCaptures.map((p) => p.capture) }
        : {}),
      ...(options.readbackTicketId === undefined
        ? {}
        : { readbackTicketId: options.readbackTicketId }),
      ...(this.assetCache?.usedViewportDepthThisFrame ? { needOpaqueDepthSnapshot: true } : {}),
      ...(this.assetCache?.usedViewportColorThisFrame ? { needOpaqueColorSnapshot: true } : {}),
      userData: options.userData,
    };
  }

  private buildFrameCameraInput(
    scene: Object3D,
    camera: Camera,
    options: DirectKernelRenderOptions,
    passCtx: DirectRenderPassContext,
    tslPostActive: boolean,
  ): KernelStandardCameraInput {
    return extractDirectCameraInput(camera, scene, this.viewProjScratch, {
      clearColor: options.clearColor,
      clearAlpha: options.clearAlpha,
      clearColorOp: options.clearColorOp,
      clearDepthOp: options.clearDepthOp,
      viewport: passCtx.explicitViewport,
      scissor: options.scissor,
      clippingPlane: options.clippingPlane,
      toneMapping: options.toneMapping,
      toneMappingExposure: options.toneMappingExposure,
      ...(options.honorMaterialToneMapped === true ? { honorMaterialToneMapped: true } : {}),
      sampleCount: passCtx.effectiveSampleCount,
      ao: undefined,
      bloom: tslPostActive ? undefined : options.bloom,
      fxaa: tslPostActive ? false : options.fxaa,
      outputEffects: tslPostActive ? undefined : options.outputEffects,
      motionBlur: tslPostActive ? undefined : options.motionBlur,
      isRenderTarget: passCtx.isOffscreen,
    });
  }

  private applySyncClippingPlane(
    camInput: KernelStandardCameraInput,
    overridePlane: readonly [number, number, number, number] | undefined,
    syncPlane: readonly [number, number, number, number] | undefined,
    syncPlane1?: readonly [number, number, number, number] | undefined,
    clipIntersection?: boolean | undefined,
  ): KernelStandardCameraInput {
    const effective = overridePlane ?? syncPlane;
    if (effective !== undefined && camInput.clippingPlane === undefined) {
      return {
        ...camInput,
        clippingPlane: effective,
        ...(syncPlane1 === undefined ? {} : { clippingPlane1: syncPlane1 }),
        ...(clipIntersection === true ? { clipIntersection: true } : {}),
      };
    }
    return camInput;
  }

  private applyCanvasOutputPolicy(
    camInput: KernelStandardCameraInput,
    isOffscreen: boolean,
    hasCustomBlend: boolean | undefined,
    hasAlphaReducingBlend: boolean | undefined,
  ): KernelStandardCameraInput {
    const outputDither = camInput.outputDither ?? false;
    if (isOffscreen || this.options.alpha === false) {
      return camInput.outputDither === outputDither ? camInput : { ...camInput, outputDither };
    }
    const clearAlpha = camInput.clearColor?.[3] ?? 1.0;
    const premul = clearAlpha < 0.999 || hasAlphaReducingBlend === true;
    const propagate = premul || hasCustomBlend === true;
    return {
      ...camInput,
      outputDither,
      ...(premul ? { premultipliedAlpha: true } : {}),
      ...(propagate ? { outputEffects: { ...camInput.outputEffects, propagateAlpha: true } } : {}),
    };
  }

  private applySyncCameraBuckets(
    camInput: KernelStandardCameraInput,
    options: DirectKernelRenderOptions,
    sync: DirectSceneSyncOutput,
  ): KernelStandardCameraInput {
    const clippedCamInput = this.applySyncClippingPlane(
      camInput,
      options.clippingPlane,
      sync.clippingPlane,
      sync.clippingPlane1,
      sync.clipIntersection,
    );
    if (
      sync.transparentQueueCount === undefined ||
      (sync.transparentQueueCount <= 1 && sync.hasTransmission !== true)
    ) {
      return clippedCamInput;
    }
    return {
      ...clippedCamInput,
      transparentQueueCount: sync.transparentQueueCount,
      ...(sync.hasTransmission === true
        ? {
            hasTransmission: true,
            transmissionPreEnd: sync.transmissionPreEnd ?? 0,
            transmissionBackEnd: sync.transmissionBackEnd ?? 0,
          }
        : {}),
    };
  }

  private resolveSceneBackground(scene: Object3D): {
    readonly backgroundTextureId?: TextureId | undefined;
    readonly backgroundCubeTextureId?: TextureId | undefined;
    readonly backgroundRotationRows?: EnvRotationMatrix3Rows | undefined;
    readonly backgroundBlurriness?: number | undefined;
    readonly backgroundCubeMipCount?: number | undefined;
    readonly backgroundCubePrefiltered?: boolean | undefined;
    readonly backgroundIntensity?: number | undefined;
  } {
    const bgInfo = extractDirectBackgroundInfo(scene, this.compatLedger);
    if (bgInfo.texture === undefined) return {};
    if (bgInfo.isEnvironment) {
      const envCube = this.assetCache?.ensureEnvironmentCubemap(bgInfo.texture);
      if (envCube !== undefined) {
        return {
          backgroundCubeTextureId: envCube.textureId,
          backgroundCubeMipCount: envCube.mipCount,
          backgroundCubePrefiltered: envCube.prefiltered,
          backgroundIntensity: bgInfo.intensity,
          ...(bgInfo.blurriness > 0 ? { backgroundBlurriness: bgInfo.blurriness } : {}),
          ...(bgInfo.rotationRows === undefined
            ? {}
            : { backgroundRotationRows: bgInfo.rotationRows }),
        };
      }
    }
    const backgroundTextureId = this.assetCache?.ensureTexture(bgInfo.texture)?.textureId;
    if (backgroundTextureId === undefined) return {};
    return {
      backgroundTextureId,
      backgroundIntensity: bgInfo.intensity,
    };
  }

  private computeExtraSyncLayerMask(
    planarCaptures: readonly DirectPlanarCaptureSpec[] | undefined,
  ): number {
    if (planarCaptures === undefined) return 0;
    let mask = 0;
    for (let i = 0; i < planarCaptures.length; i++) {
      mask = (mask | (planarCaptures[i] as DirectPlanarCaptureSpec).rawLayerMask) >>> 0;
    }
    return mask;
  }

  private withReflectorReceiverCullMask(
    camInput: KernelStandardCameraInput,
    supportsScene4Bgl: boolean,
    passKind: string,
    camera: Camera,
  ): KernelStandardCameraInput {
    if (!supportsScene4Bgl || passKind === 'reflector') return camInput;
    return {
      ...camInput,
      cullMask:
        ((camInput.cullMask ?? camera.layers.mask >>> 0) | DIRECT_REFLECTOR_RECEIVER_LAYER_BIT) >>>
        0,
    };
  }

  private resolveSceneFogInput(
    renderer: KernelStandardSceneRenderer,
    scene: Object3D,
    camera: Camera,
    passCtx: DirectRenderPassContext,
  ): KernelStandardFogInput | undefined {
    const fogNodeActive = this.syncFogNodeFeature(
      renderer,
      scene,
      camera,
      passCtx.allowPostEffects,
    );
    const rawSceneFogNode = (scene as { readonly fog?: unknown; readonly fogNode?: unknown })
      .fogNode;
    const suppressOffscreenFogNodeDiag = !passCtx.allowPostEffects && rawSceneFogNode != null;
    return fogNodeActive
      ? undefined
      : extractDirectFogInput(scene, suppressOffscreenFogNodeDiag ? undefined : this.compatLedger);
  }

  render(
    scene: Object3D,
    camera: Camera,
    options: DirectKernelRenderOptions,
  ): DirectKernelFrameSummary {
    const renderer = this.requireRenderer();
    const sink = this.sceneSink as ThreeDirectSceneSink;

    const passCtx = this.resolvePassContext(options);
    this.activePassWidth = passCtx.width;
    this.activePassHeight = passCtx.height;
    const frameElapsedSeconds = renderer.stats().framesSubmitted * 0.016;
    this.assetCache?.setFrameTime(
      frameElapsedSeconds,
      camera,
      passCtx.width,
      passCtx.height,
      passCtx.viewport,
    );
    if (camera.parent === null && camera.matrixWorldAutoUpdate === true) {
      camera.updateMatrixWorld();
    }
    const tslPostActive = this.syncTslPostFeature(
      renderer,
      passCtx.allowPostEffects ? options.tslPostGraph : undefined,
      camera,
      options.toneMapping,
      options.toneMappingExposure,
    );
    const camInput = this.buildFrameCameraInput(scene, camera, options, passCtx, tslPostActive);
    const envFields = this.resolveEnvironmentCube(scene);
    const usePipelinedAsync =
      passCtx.canvasFrame === undefined &&
      options.readbackTicketId === undefined &&
      renderer.supportsPipelinedAsync;
    const extraSyncLayerMask = this.computeExtraSyncLayerMask(options.planarCaptures);
    const syncRes = sink.syncScene(scene, {
      shadowMapEnabled: passCtx.shadowEnabled,
      shadowMapAutoUpdate: passCtx.shadowAutoUpdate,
      shadowMapType: passCtx.shadowMapType,
      updateMatrices: options.updateMatrices,
      cameraMatrixWorld: camera.matrixWorld.elements,
      cameraProjectionMatrix: camera.projectionMatrix.elements,
      viewportWidth: passCtx.viewport[2],
      viewportHeight: passCtx.viewport[3],
      pixelRatio: options.pixelRatio ?? 1,
      cameraIsOrthographic:
        (camera as Camera & { readonly isOrthographicCamera?: boolean }).isOrthographicCamera ===
        true,
      cameraViewProj: camInput.viewProj,
      sortObjects: options.sortObjects,
      transparentSort: options.transparentSort,
      preserveReflectors: passCtx.kind === 'reflector',
      preserveOpaqueAlpha: !passCtx.isOffscreen && !tslPostActive && this.options.alpha === false,
      cameraLayerMask: camera.layers.mask >>> 0,
      ...(extraSyncLayerMask !== 0 ? { extraSyncLayerMask } : {}),
      skipEnvIrradianceFallback:
        envFields.envCubeTextureId !== undefined && renderer.supportsScene4Bgl,
      deferCommitDelta: usePipelinedAsync,
    });
    if (!syncRes.ok) throw syncRes.error;
    const sync = syncRes.value;
    let receipt: FrameSubmitReceipt;
    try {
      const baseCamInput = this.applyCanvasOutputPolicy(
        this.applySyncCameraBuckets(camInput, options, sync),
        passCtx.isOffscreen,
        sync.hasCustomBlend,
        sync.hasAlphaReducingBlend,
      );
      const unjitteredFinalCam = this.withReflectorReceiverCullMask(
        baseCamInput,
        renderer.supportsScene4Bgl,
        passCtx.kind,
        camera,
      );
      const temporalMode = this.detectActiveTemporalMode(renderer);
      const temporalPlan = this.applyDirectTemporalJitter(
        unjitteredFinalCam,
        camera,
        passCtx,
        temporalMode,
        tslPostActive,
      );
      const finalCamInput = temporalPlan.camera;
      this.syncDirectSceneVelocity(
        renderer,
        sink,
        passCtx,
        temporalMode,
        temporalPlan.renderScale,
        tslPostActive,
        finalCamInput,
        options.userData,
      );

      const fogInput = this.resolveSceneFogInput(renderer, scene, camera, passCtx);
      const bgFields = this.resolveSceneBackground(scene);
      this.syncComposerAoFeature(renderer, options.ao, tslPostActive, passCtx.allowPostEffects);
      this.syncVolumetricFogFeature(
        renderer,
        passCtx.allowPostEffects ? options.volumetricFog : undefined,
        passCtx.width,
        passCtx.height,
      );

      const skipShadowRender = passCtx.shadowAutoUpdate === false || sync.skipShadowRender;
      const frameInput = this.buildExternalSceneFrameInput(
        passCtx,
        finalCamInput,
        sync,
        fogInput,
        bgFields,
        envFields,
        options,
        skipShadowRender,
        temporalPlan.renderScale,
        frameElapsedSeconds,
      );
      const submitRes = usePipelinedAsync
        ? renderer.submitExternalSceneFrameAsync(frameInput)
        : renderer.renderExternalSceneFrame(frameInput);
      if (!submitRes.ok) throw submitRes.error;
      receipt = submitRes.value;
      this.commitDirectTemporalPlan(temporalPlan);
      this.finalizeShadowUpdates(skipShadowRender, sync);
    } catch (err) {
      if (usePipelinedAsync) renderer.flushStagedSceneDelta();
      throw err;
    }
    this.recordSubmittedDisplay(passCtx, receipt.status);
    this.recordFrameRenderCounts(sync, receipt, usePipelinedAsync, renderer.supportsScene4Bgl);
    return { receipt, syncStats: sync.stats };
  }

  private recordFrameRenderCounts(
    sync: DirectSceneSyncOutput,
    receipt: FrameSubmitReceipt,
    pipelined: boolean,
    supportsScene4Bgl: boolean,
  ): void {
    this.lastSyncStats = sync.stats;
    if (pipelined) {
      this.lastSubmitWasAsync = true;
      this.lastSubmittedAsyncFrameId = receipt.frameId;
      this.lastFrameRenderCounts = {
        calls: receipt.submittedSceneDrawCount ?? 0,
        triangles: receipt.submittedTriangleCount ?? 0,
      };
    } else {
      this.lastSubmitWasAsync = false;
      this.lastFrameRenderCounts = {
        calls:
          (receipt.submittedSceneDrawCount ?? receipt.submittedDrawCount) +
          (supportsScene4Bgl ? 0 : sync.fallbackDraws.length),
        triangles:
          receipt.submittedTriangleCount ?? (supportsScene4Bgl ? 0 : sync.stats.triangleCount),
      };
    }
  }

  private commitDirectTemporalPlan(temporalPlan: {
    readonly evalInput: TemporalViewEvaluationInput | undefined;
    readonly unjitteredViewProj: Float32Array | undefined;
  }): void {
    if (temporalPlan.evalInput === undefined || temporalPlan.unjitteredViewProj === undefined) {
      return;
    }
    commitTemporalViewHistory(
      this.temporalHistory,
      temporalPlan.evalInput,
      temporalPlan.unjitteredViewProj,
    );
    this.temporalJitterFrame += 1;
  }

  private recordSubmittedDisplay(passCtx: DirectRenderPassContext, status: string): void {
    if (passCtx.canvasFrame !== undefined && status === 'ready') {
      if (this.canvasTarget !== undefined) {
        this.canvasTarget.presentCanvas(passCtx.canvasFrame);
      } else {
        this.options.presentCanvas?.(passCtx.canvasFrame);
      }
    }
    if (passCtx.kind === 'main') {
      const displayId = passCtx.canvasFrame?.id;
      if (displayId !== undefined) {
        this.lastDisplayTarget = { id: displayId, width: passCtx.width, height: passCtx.height };
      }
    }
  }

  private finalizeShadowUpdates(skipShadowRender: boolean, sync: DirectSceneSyncOutput): void {
    if (!sync.skipScene4BglDraw) {
      this.syncPrimaryDirectionalShadowMap(sync.primaryShadowLight);
    }
    if (skipShadowRender || sync.skipScene4BglDraw || sync.pendingShadowLights.length === 0) return;
    clearPendingShadowUpdates(sync.pendingShadowLights);
  }

  get hasPendingShaders(): boolean {
    return false;
  }

  async waitForPendingShaders(): Promise<void> {}

  /** Reads back the most recently rendered display canvas surface via RenderKernel. */
  async readbackLastDisplay(): Promise<KernelReadbackResult | undefined> {
    const target = this.lastDisplayTarget;
    if (target === undefined || this.disposed) return undefined;
    const renderer = this.requireRenderer();
    const fl = renderer.flushStagedSceneDelta();
    if (!fl.ok) throw fl.error;
    const kernel = this.kernel as RenderKernelExecutionTarget;
    kernel.flushDeferredCommands?.();
    const ticketId = this.nextReadbackTicket++;
    const frameId = renderer.stats().framesSubmitted + 1;
    const recRes = kernel.beginFrame(frameId, target.width, target.height);
    if (!recRes.ok) throw recRes.error;
    recRes.value.requestReadback(target.id, ticketId, 0, 0);
    const subRes = kernel.submitFrame(recRes.value);
    if (!subRes.ok) throw subRes.error;
    const rbRes = await renderer.readbackTicket(ticketId);
    if (!rbRes.ok) throw rbRes.error;
    return rbRes.value;
  }

  /** Renders a frame and returns GPU readback RGBA8 pixels directly from RenderKernel. */
  async renderAndReadback(
    scene: Object3D,
    camera: Camera,
    options: Omit<DirectKernelRenderOptions, 'readbackTicketId'>,
  ): Promise<KernelReadbackResult> {
    const renderer = this.requireRenderer();
    const ticketId = this.nextReadbackTicket++;
    this.render(scene, camera, { ...options, readbackTicketId: ticketId });
    const rbRes = await renderer.readbackTicket(ticketId);
    if (!rbRes.ok) throw rbRes.error;
    const rb = rbRes.value;
    if (rb.format === 'bgra8unorm' || rb.format === 'bgra8unorm-srgb') {
      const px = rb.pixels;
      for (let i = 0; i + 3 < px.length; i += 4) {
        const b = px[i] as number;
        px[i] = px[i + 2] as number;
        px[i + 2] = b;
      }
      return {
        ...rb,
        format: rb.format === 'bgra8unorm-srgb' ? 'rgba8unorm-srgb' : 'rgba8unorm',
      };
    }
    return rb;
  }

  get supportsNativeEnvPrefilter(): boolean {
    return this.standardRenderer?.supportsNativeEnvPrefilter === true;
  }

  registerEnvironmentCubemap(
    source: Texture,
    faceSize: number,
    rgba16fBytes: Uint8Array,
    blurSigma = 0,
  ): void {
    this.assetCache?.registerEnvironmentCubemap(source, faceSize, rgba16fBytes, blurSigma);
  }

  registerCubeRenderTargetFaces(
    target: RenderTarget,
    size: number,
    faces: readonly Uint16Array[],
  ): void {
    this.cubeCapturedFaces.set(target, { size, faces });
  }

  hasUploadedTexture(texture: Texture | null | undefined): boolean {
    return this.assetCache?.hasUploadedTexture(texture) ?? false;
  }

  hasUploadedGeometry(geometry: BufferGeometry | null | undefined): boolean {
    return this.assetCache?.hasUploadedGeometry(geometry) ?? false;
  }

  private forwardDeviceEvents(nativeDev: GPUDevice): void {
    const notifyLost = (originalEvent: GPUDeviceLostInfo) => {
      this.deviceLostFlag = true;
      if (this.deviceLostNotified || this.disposed) return;
      this.deviceLostNotified = true;
      this.options.onDeviceLost?.({
        api: 'WebGPU',
        reason: originalEvent.reason ?? 'unknown',
        message: originalEvent.message ?? '',
        originalEvent,
      });
    };
    void nativeDev.lost.then(notifyLost, () => undefined);
    const onUncaptured = (event: Event) => {
      if (this.disposed) return;
      const errEvent = event as GPUUncapturedErrorEvent;
      const err = errEvent.error;
      this.options.onError?.({
        api: 'WebGPU',
        type: err?.constructor?.name ?? 'GPUError',
        message: err?.message ?? String(err),
        originalEvent: errEvent,
      });
    };
    if (typeof nativeDev.addEventListener === 'function') {
      nativeDev.addEventListener('uncapturederror', onUncaptured);
      this.uncapturedErrorCleanup = () => {
        nativeDev.removeEventListener('uncapturederror', onUncaptured);
      };
    }
  }

  async initTextureAsync(texture: Texture): Promise<void> {
    if (this.disposed || this.assetCache === undefined) return;
    const ext = texture as Texture & {
      readonly isExternalTexture?: boolean;
      readonly sourceTexture?: GPUTexture;
    };
    if (ext.isExternalTexture !== true || ext.sourceTexture === undefined) {
      this.assetCache.ensureTexture(texture);
      return;
    }
    const nativeDev = this.gpuDevice;
    if (nativeDev === undefined) return;
    const gpuTex = ext.sourceTexture;
    const width = Math.max(1, gpuTex.width | 0);
    const height = Math.max(1, gpuTex.height | 0);
    const unpaddedRow = width * 4;
    const paddedRow = (unpaddedRow + 255) & ~255;
    const staging = nativeDev.createBuffer({
      size: Math.max(4, paddedRow * height),
      usage: 0x0008 | 0x0001,
    });
    try {
      const enc = nativeDev.createCommandEncoder();
      enc.copyTextureToBuffer(
        { texture: gpuTex },
        { buffer: staging, bytesPerRow: paddedRow, rowsPerImage: height },
        { width, height, depthOrArrayLayers: 1 },
      );
      nativeDev.queue.submit([enc.finish()]);
      await staging.mapAsync(1);
      const src = new Uint8Array(staging.getMappedRange());
      const out = new Uint8Array(unpaddedRow * height);
      for (let y = 0; y < height; y++) {
        out.set(src.subarray(y * paddedRow, y * paddedRow + unpaddedRow), y * unpaddedRow);
      }
      staging.unmap();
      this.assetCache.uploadExternalTexturePixels(
        texture,
        width,
        height,
        out,
        texture.colorSpace === 'srgb' || gpuTex.format === 'rgba8unorm-srgb',
      );
    } finally {
      staging.destroy();
    }
  }

  async readRenderTargetPixelsAsync(
    target: RenderTarget,
    x: number,
    y: number,
    width: number,
    height: number,
    textureIndex = 0,
    activeCubeFace = 0,
    mipLevel = 0,
  ): Promise<Uint8Array | Uint16Array | Float32Array> {
    const capturedCube = this.cubeCapturedFaces.get(target);
    if (capturedCube !== undefined && textureIndex === 0 && mipLevel === 0) {
      const faceData = capturedCube.faces[activeCubeFace];
      if (faceData !== undefined) {
        validateReadbackRect(x, y, width, height, capturedCube.size, capturedCube.size);
        const out = new Uint16Array(width * height * 4);
        for (let row = 0; row < height; row++) {
          const srcOff = ((y + row) * capturedCube.size + x) * 4;
          out.set(faceData.subarray(srcOff, srcOff + width * 4), row * width * 4);
        }
        return out;
      }
    }
    const renderer = this.requireRenderer();
    const kernel = this.kernel as RenderKernelExecutionTarget;
    const mip = Math.max(0, Math.floor(mipLevel));
    const rtEntry = this.ensureRenderTargetTexture(target, mip);
    if (textureIndex < 0 || textureIndex >= rtEntry.textureIds.length) {
      throw new ThreeCompatibilityError(
        'three-invalid-value',
        `RenderTarget MRT attachment index ${textureIndex} out of bounds`,
        'Use a textureIndex within target.textures.length.',
      );
    }
    const mipW = Math.max(1, rtEntry.width >>> mip);
    const mipH = Math.max(1, rtEntry.height >>> mip);
    validateReadbackRect(x, y, width, height, mipW, mipH);
    const texId = rtEntry.textureIds[textureIndex] as TextureId;
    const texObj = rtEntry.textures[textureIndex] as Texture;
    const fl = renderer.flushStagedSceneDelta();
    if (!fl.ok) throw fl.error;
    kernel.flushDeferredCommands?.();
    const ticketId = this.nextReadbackTicket++;
    const frameId = renderer.stats().framesSubmitted + 1;
    const recRes = kernel.beginFrame(frameId, mipW, mipH);
    if (!recRes.ok) throw recRes.error;
    recRes.value.requestReadback(texId, ticketId, mip, activeCubeFace);
    const subRes = kernel.submitFrame(recRes.value);
    if (!subRes.ok) throw subRes.error;
    const rbRes = await renderer.readbackTicket(ticketId);
    if (!rbRes.ok) throw rbRes.error;
    const pixels = cropReadbackPixels(
      rbRes.value.pixels,
      mipW,
      mipH,
      x,
      y,
      width,
      height,
      texObj.type,
    );
    if (texObj.type === FloatType && pixels.byteLength % 4 === 0) {
      return new Float32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4);
    }
    if (texObj.type === HalfFloatType && pixels.byteLength % 2 === 0) {
      return new Uint16Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 2);
    }
    return pixels;
  }

  /**
   * Compile/prewarm either a full `Scene` (syncing its retained objects into the kernel so
   * off-frustum PSOs prewarm on the subsequent `waitForGPU()`/`Flush`) or a detached subtree
   * (`targetScene != null && scene !== targetScene`, non-`Scene` root, or a root differing from
   * the currently retained main scene) by warming geometry/material assets non-destructively
   * without evicting retained scene objects or stalling the pipelined GPU queue.
   *
   * @returns `true` when a full-scene kernel sync ran (caller `compileAsync` should flush GPU),
   *   `false` when only subtree assets were warmed.
   */
  compileScene(
    scene: Object3D,
    camera: Camera,
    width = 1280,
    height = 720,
    targetScene?: Scene | null,
  ): boolean {
    const sink = this.sceneSink;
    const renderer = this.standardRenderer;
    if (sink === undefined || renderer === undefined) return false;
    const retainedRoot = sink.getRetainedSceneRoot?.();
    const isSceneObj = (scene as { readonly isScene?: boolean }).isScene === true;
    const isSubtree =
      !isSceneObj ||
      (targetScene != null && scene !== targetScene) ||
      (retainedRoot !== undefined && scene !== retainedRoot);
    if (isSubtree) {
      sink.warmSubtreeAssets?.(scene);
      return false;
    }
    if (camera.parent === null && camera.matrixWorldAutoUpdate === true) {
      camera.updateMatrixWorld();
    }
    this.activePassWidth = Math.max(1, Math.floor(width));
    this.activePassHeight = Math.max(1, Math.floor(height));
    const syncRes = sink.syncScene(scene, {
      shadowMapEnabled: false,
      shadowMapAutoUpdate: false,
      updateMatrices: true,
      cameraMatrixWorld: camera.matrixWorld.elements,
      cameraProjectionMatrix: camera.projectionMatrix.elements,
      viewportWidth: Math.max(1, Math.floor(width)),
      viewportHeight: Math.max(1, Math.floor(height)),
      pixelRatio: 1,
      cameraLayerMask: camera.layers.mask >>> 0,
      deferCommitDelta: false,
    });
    if (!syncRes.ok) throw syncRes.error;
    flushDirectTslTemplateDiskCache();
    return true;
  }

  async waitForGPU(): Promise<void> {
    const scene = this.standardRenderer?.flushStagedSceneDelta();
    if (scene && !scene.ok) throw scene.error;
    const commands = this.kernel?.flushDeferredCommands?.();
    if (commands && !commands.ok) throw commands.error;
    await this.waitForPendingShaders();
    flushDirectTslTemplateDiskCache();
    if (this.gpuDevice !== undefined) {
      await this.gpuDevice.queue.onSubmittedWorkDone();
    } else {
      const native = this.kernel?.flush?.();
      if (native && !native.ok) throw native.error;
    }
  }

  get gpuDeviceLimits(): { readonly maxTextureArrayLayers: number } | undefined {
    if (this.nativeMaxTextureArrayLayersValue !== undefined) {
      return { maxTextureArrayLayers: this.nativeMaxTextureArrayLayersValue };
    }
    const layers = this.gpuDevice?.limits.maxTextureArrayLayers;
    if (layers !== undefined && layers > 0) return { maxTextureArrayLayers: layers };
    return undefined;
  }

  hasFeature(name: string): boolean {
    if (this.nativeCompressionCaps !== undefined) {
      if (name === 'texture-compression-bc') return this.nativeCompressionCaps.bc;
      if (name === 'texture-compression-etc2') return this.nativeCompressionCaps.etc2;
      if (name === 'texture-compression-astc') return this.nativeCompressionCaps.astc;
    }
    return this.ownedDeviceFeatures.has(name);
  }

  inspect(): DirectKernelInspectResult {
    const renderer = this.requireRenderer();
    return {
      mode: 'direct-kernel',
      state: this.disposed ? 'disposed' : this.deviceLostFlag ? 'device-lost' : 'ready',
      supportsScene4Bgl: renderer.supportsScene4Bgl,
      renderer: renderer.stats(),
      graph: renderer.inspectGraph(),
      lastSync: this.lastSyncStats,
      compatibility: this.compatLedger.snapshot(),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.uncapturedErrorCleanup?.();
    this.uncapturedErrorCleanup = undefined;
    this.compatLedger.clear();
    this.tslPost?.dispose();
    const assets = this.kernel?.assets as KernelAssetApi | undefined;
    if (assets !== undefined) {
      if (this.canvasFrame !== undefined) {
        this.options.presentCanvas?.(null);
        assets.destroyTexture(this.canvasFrame.id);
        this.canvasFrame = undefined;
      }
      if (this.rotatedEnvCube !== undefined) {
        assets.destroyTexture(this.rotatedEnvCube.textureId);
        this.rotatedEnvCube = undefined;
      }
      if (this.envRotateShaderId !== undefined) {
        assets.destroyShaderProgram(this.envRotateShaderId);
        this.envRotateShaderId = undefined;
      }
      if (this.envRotateSamplerId !== undefined) {
        assets.destroySampler(this.envRotateSamplerId);
        this.envRotateSamplerId = undefined;
      }
      for (const texId of this.liveTargetTextureIds) assets.destroyTexture(texId);
    }
    this.liveTargetTextureIds.clear();
    this.liveRenderTargetCount = 0;
    this.temporalHistory.hasSubmitted = false;
    this.temporalJitterFrame = 0;
    this.lastTemporalResetReason = undefined;
    this.sceneVelocity?.dispose();
    this.sceneVelocity = undefined;
    this.volumetricFog = undefined;
    this.fogNodeCtrl?.dispose();
    this.fogNodeCtrl = undefined;
    this.fogNodeEnabled = false;
    this.composerAoCtrl?.dispose();
    this.composerAoCtrl = undefined;
    this.composerAoEnabled = false;
    this.clearPrimaryShadowProxy();
    this.tslPost = undefined;
    this.tslPostFeatureEnabled = false;
    this.externalFeatures.clear();
    this.sceneSink?.dispose();
    this.assetCache?.dispose();
    this.standardRenderer?.dispose();
    this.canvasTarget?.dispose();
    this.canvasTarget = undefined;
    this.owningKernel?.dispose();
    this.owningKernel = undefined;
    this.gpuDevice = undefined;
    this.sceneSink = undefined;
    this.assetCache = undefined;
    this.standardRenderer = undefined;
    this.kernel = undefined;
  }

  private requireRenderer(): KernelStandardSceneRenderer {
    if (this.disposed) {
      throw new ThreeCompatibilityError(
        'renderer-disposed',
        'ThreeDirectKernelHost',
        'Create a new renderer.',
      );
    }
    if (this.standardRenderer === undefined) {
      throw new ThreeCompatibilityError(
        'renderer-not-ready',
        'ThreeDirectKernelHost',
        'Await renderer.init() before rendering.',
      );
    }
    return this.standardRenderer;
  }
}
