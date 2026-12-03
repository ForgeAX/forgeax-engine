// Thin Direct-to-RenderKernel host owning a RenderKernelExecutionTarget + KernelStandardSceneRenderer.
// Runs pure Three.js scenes directly on RenderKernel (Native Metal/DX12/Vulkan, Dawn WebGPU, or WebGL2 WASM)
// with zero ECS World and zero packages/render round-trip, supporting MRT RenderTargets, depthTexture,
// partial clears, custom GLSL ShaderMaterial/RawShaderMaterial/onBeforeCompile, EffectComposer ShaderPass,
// cross-pass shadow map caching, real texture formats/samplers, and Points/Line/Sprite primitives.

import {
  type BindingSetId,
  type CompiledKernelGraphInfo,
  createRenderKernel,
  type FrameSubmitReceipt,
  gpuTextureFormatToCode,
  type KernelAssetApi,
  type KernelCreateShaderModuleImmediate,
  type KernelReadbackResult,
  type KernelRenderFeature,
  type KernelStandardCameraInput,
  type KernelStandardCustomDraw,
  type KernelStandardCustomShadowDraw,
  type KernelStandardFogInput,
  type KernelStandardPipelineFrame,
  KernelStandardSceneRenderer,
  type KernelStandardSceneStats,
  type KernelStandardShadowAtlasState,
  ok,
  type RenderKernel,
  type RenderKernelExecutionTarget,
  type ShaderProgramId,
  type SurfaceId,
  type TextureId,
  type TextureOrTempId,
} from '@forgeax/engine-render-kernel';
import type { RecorderAttachment } from '@forgeax/engine-rhi-debug';
import {
  type BufferGeometry,
  type Camera,
  type Color,
  CubeTexture,
  type DepthTexture,
  FloatType,
  HalfFloatType,
  LinearMipmapLinearFilter,
  LinearMipmapNearestFilter,
  type Material,
  type Mesh,
  NearestMipmapLinearFilter,
  NearestMipmapNearestFilter,
  type Object3D,
  RedFormat,
  type RenderTarget,
  RGFormat,
  SRGBColorSpace,
  type Texture,
  type ToneMapping,
} from 'three/src/Three.Core.js';
import { ThreeCompatibilityError } from '../compatibility-error';
import type { ThreeFullscreenEntry } from '../fullscreen-pass';
import type { RhiAdapterInfoSnapshot } from '../host/internal';
import type { ThreeVolumetricFogOptions } from '../volumetric-fog-validate';
import { ThreeDirectAssetCache } from './direct-asset-cache';
import {
  extractDirectBackgroundTexture,
  extractDirectCameraInput,
  extractDirectEnvironmentTexture,
  extractDirectFogInput,
} from './direct-camera-env';
import { ThreeDirectGlslBridge } from './direct-glsl-bridge';
import { type DirectSceneSyncOutput, ThreeDirectSceneSink } from './direct-scene-sink';
import { DirectVolumetricFogController } from './direct-volumetric-fog';

type DirectRhiDevice = Parameters<typeof createRenderKernel>[0]['device'];
type DirectRhiInstance = RecorderAttachment['backend']['rhi'];
type DirectRhiCanvasTarget = Parameters<NonNullable<DirectRhiInstance['acquireCanvasContext']>>[0];
type DirectRhiCanvasContext =
  ReturnType<NonNullable<DirectRhiInstance['acquireCanvasContext']>> extends infer R
    ? R extends { readonly ok: true; readonly value: infer V }
      ? V
      : never
    : never;

const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

export interface DirectKernelHostOptions {
  /** Optional pre-created execution target (e.g., NativeRenderKernel, WasmRenderKernel, WasmWgpuRenderKernel). */
  readonly kernel?: RenderKernelExecutionTarget | undefined;
  /** Direct RHI instance used to bootstrap a WebGPU/Dawn RenderKernel without recorder overhead. */
  readonly rhi?: DirectRhiInstance | undefined;
  /** Optional recorder attachment used when RHI debug recording is explicitly opted in. */
  readonly recorder?: RecorderAttachment | undefined;
  readonly canvas?: HTMLCanvasElement | OffscreenCanvas | undefined;
  readonly alpha?: boolean | undefined;
  readonly headless?: boolean | undefined;
  readonly outputFormat?: GPUTextureFormat | undefined;
  readonly shadowMapSize?: number | undefined;
  readonly features?: readonly KernelRenderFeature<KernelStandardPipelineFrame>[] | undefined;
}

export interface DirectKernelRenderOptions {
  readonly width: number;
  readonly height: number;
  readonly clearColor: Color;
  readonly clearAlpha: number;
  readonly clearColorOp?: 'clear' | 'load' | undefined;
  readonly clearDepthOp?: 'clear' | 'load' | undefined;
  readonly viewport?: readonly [number, number, number, number] | undefined;
  readonly scissor?: readonly [number, number, number, number] | undefined;
  readonly clippingPlane?: readonly [number, number, number, number] | undefined;
  readonly toneMapping: ToneMapping;
  readonly toneMappingExposure: number;
  readonly shadowMapEnabled: boolean;
  readonly shadowMapAutoUpdate?: boolean | undefined;
  readonly updateMatrices: boolean;
  readonly renderTarget: RenderTarget | null;
  readonly activeCubeFace?: number | undefined;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly ao?: KernelStandardCameraInput['ao'] | undefined;
  readonly bloom?: KernelStandardCameraInput['bloom'] | undefined;
  readonly fxaa?: boolean | undefined;
  readonly outputEffects?: KernelStandardCameraInput['outputEffects'] | undefined;
  readonly volumetricFog?: readonly ThreeVolumetricFogOptions[] | undefined;
  readonly fullscreenPasses?: readonly ThreeFullscreenEntry[] | undefined;
  readonly readbackTicketId?: number | undefined;
  readonly userData?: unknown;
}

export interface DirectKernelFrameSummary {
  readonly receipt: FrameSubmitReceipt;
  readonly syncStats: DirectSceneSyncOutput['stats'];
}

export interface DirectKernelInspectResult {
  readonly mode: 'direct-kernel';
  readonly supportsScene4Bgl: boolean;
  readonly renderer: KernelStandardSceneStats;
  readonly graph: CompiledKernelGraphInfo | undefined;
  readonly lastSync: DirectSceneSyncOutput['stats'] | undefined;
}

interface DirectRenderTargetEntry {
  readonly textureIds: readonly TextureId[];
  readonly textures: readonly Texture[];
  readonly gpuFormats: readonly GPUTextureFormat[];
  readonly mipLevelCounts: readonly number[];
  readonly mipGenTextureIds: readonly TextureId[];
  readonly depthTextureId: TextureId | undefined;
  readonly depthTextureRef: DepthTexture | null;
  readonly isCube: boolean;
  readonly width: number;
  readonly height: number;
}

interface PreparedFullscreenStep {
  readonly shaderId: ShaderProgramId;
  readonly textureBinding: number;
  readonly samplerBinding: number | undefined;
  readonly uniformBinding: number | undefined;
  readonly uniformBytes: Uint8Array | undefined;
}

function resolveDirectTextureFormat(texture: Texture): GPUTextureFormat {
  const { format, type, colorSpace } = texture;
  if (format === RedFormat) {
    if (type === FloatType) return 'r32float';
    if (type === HalfFloatType) return 'r16float';
    return 'r8unorm';
  }
  if (format === RGFormat) {
    if (type === FloatType) return 'rg32float';
    if (type === HalfFloatType) return 'rg16float';
    return 'rg8unorm';
  }
  if (type === FloatType) return 'rgba32float';
  if (type === HalfFloatType) return 'rgba16float';
  return colorSpace === SRGBColorSpace ? 'rgba8unorm-srgb' : 'rgba8unorm';
}

function isCubeRenderTarget(target: RenderTarget): boolean {
  if ((target as { readonly isWebGLCubeRenderTarget?: boolean }).isWebGLCubeRenderTarget === true) {
    return true;
  }
  const tex = target.texture;
  return (
    tex instanceof CubeTexture ||
    (tex as { readonly isCubeTexture?: boolean } | undefined)?.isCubeTexture === true
  );
}

function textureUsesMipmapFilter(texture: Texture): boolean {
  const f = texture.minFilter;
  return (
    f === LinearMipmapLinearFilter ||
    f === LinearMipmapNearestFilter ||
    f === NearestMipmapLinearFilter ||
    f === NearestMipmapNearestFilter
  );
}

function resolveRenderTargetMipCount(
  texture: Texture,
  format: GPUTextureFormat,
  width: number,
  height: number,
): number {
  if (texture.generateMipmaps !== true && !textureUsesMipmapFilter(texture)) return 1;
  if (width <= 1 && height <= 1) return 1;
  if (format === 'rgba32float' || format === 'rg32float' || format === 'r32float') return 1;
  return Math.floor(Math.log2(Math.max(width, height))) + 1;
}

function renderTargetMatchesEntry(
  entry: DirectRenderTargetEntry,
  target: RenderTarget,
  w: number,
  h: number,
  textures: readonly Texture[],
  isCube: boolean,
): boolean {
  if (entry.width !== w || entry.height !== h || entry.isCube !== isCube) return false;
  if (entry.textures.length !== textures.length) return false;
  if (entry.depthTextureRef !== target.depthTexture) return false;
  const wantDepth = target.depthBuffer !== false || target.depthTexture !== null;
  if ((entry.depthTextureId !== undefined) !== wantDepth) return false;
  for (let i = 0; i < textures.length; i++) {
    const texture = textures[i] as Texture;
    const fmt = resolveDirectTextureFormat(texture);
    const neededMips = resolveRenderTargetMipCount(texture, fmt, w, h);
    if (
      entry.textures[i] !== texture ||
      entry.gpuFormats[i] !== fmt ||
      (entry.mipLevelCounts[i] ?? 1) < neededMips
    ) {
      return false;
    }
  }
  return true;
}

function createFullscreenPostFeature(
  name: string,
  stage: 'before-post' | 'after-tonemap',
  format: GPUTextureFormat,
  getSteps: () => readonly PreparedFullscreenStep[],
): KernelRenderFeature<KernelStandardPipelineFrame> {
  return {
    name,
    stage,
    enabled: false,
    install(builder, targets) {
      const steps = getSteps();
      let current = targets.currentColor;
      if (steps.length === 0 || current === undefined) return ok(undefined);
      for (let i = 0; i < steps.length; i++) {
        const idx = i;
        const dstRes = builder.createTexture(`${name}-dst-${idx}`, { format });
        if (!dstRes.ok) return dstRes;
        const dst = dstRes.value;
        const src = current;
        let bgId = 0;
        const passRes = builder.addRasterPass(`${name}-pass-${idx}`, {
          reads: [src],
          colorAttachments: [
            { target: dst, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          prepare(frame, res) {
            const step = getSteps()[idx];
            if (step === undefined) {
              bgId = 0;
              return;
            }
            const b = res.beginBindingSet();
            res.bindTexture(b, step.textureBinding, src);
            if (step.samplerBinding !== undefined) {
              b.bindSampler(step.samplerBinding, frame.postSampler);
            }
            if (
              step.uniformBinding !== undefined &&
              step.uniformBytes !== undefined &&
              step.uniformBytes.byteLength > 0
            ) {
              const slice = res.writeUniform(step.uniformBytes);
              b.bindUniformSlice(step.uniformBinding, slice.offset, slice.length);
            }
            bgId = b.finish();
          },
          encode(pass) {
            const step = getSteps()[idx];
            if (step === undefined || bgId === 0) return;
            pass.drawFullscreen(step.shaderId, bgId as BindingSetId);
          },
        });
        if (!passRes.ok) return passRes;
        current = dst;
      }
      targets.setCurrentColor?.(current);
      return ok(undefined);
    },
  };
}

const EMPTY_DIRECT_RECEIPT_U32 = new Uint32Array(0);

function extractDirectShaderMesh(scene: Object3D):
  | {
      readonly mesh: Mesh;
      readonly material: Material;
      readonly geometry: BufferGeometry;
    }
  | undefined {
  if (!scene.visible) return undefined;
  let candidate: Object3D | undefined;
  if ((scene as { readonly isMesh?: boolean }).isMesh === true) {
    if (scene.children.length !== 0) return undefined;
    candidate = scene;
  } else if (scene.children.length === 1) {
    const overrideMat = (scene as { readonly overrideMaterial?: unknown }).overrideMaterial;
    if (overrideMat !== null && overrideMat !== undefined) return undefined;
    const child = scene.children[0];
    if (
      child === undefined ||
      !child.visible ||
      child.children.length !== 0 ||
      (child as { readonly isMesh?: boolean }).isMesh !== true
    ) {
      return undefined;
    }
    candidate = child;
  } else {
    return undefined;
  }
  const mesh = candidate as Mesh & {
    readonly isSkinnedMesh?: boolean;
    readonly isInstancedMesh?: boolean;
  };
  if (mesh.isSkinnedMesh === true || mesh.isInstancedMesh === true) return undefined;
  if (mesh.morphTargetInfluences !== undefined && mesh.morphTargetInfluences.length > 0) {
    return undefined;
  }
  const geometry = mesh.geometry as BufferGeometry | undefined;
  const mat = mesh.material;
  if (geometry === undefined || mat === undefined || Array.isArray(mat)) return undefined;
  const matFlags = mat as {
    readonly isShaderMaterial?: boolean;
    readonly isRawShaderMaterial?: boolean;
  };
  if (matFlags.isShaderMaterial !== true && matFlags.isRawShaderMaterial !== true) return undefined;
  return { mesh, material: mat, geometry };
}

function isDirectShaderQuadEligible(options: DirectKernelRenderOptions): boolean {
  return (
    options.readbackTicketId === undefined &&
    (options.renderTarget === null || !isCubeRenderTarget(options.renderTarget)) &&
    options.sampleCount !== 4 &&
    options.ao?.enabled !== true &&
    options.bloom?.enabled !== true &&
    options.fxaa !== true &&
    options.outputEffects === undefined &&
    (options.volumetricFog === undefined || options.volumetricFog.length === 0) &&
    options.clippingPlane === undefined &&
    (options.fullscreenPasses === undefined || options.fullscreenPasses.length === 0)
  );
}

function buildDirectQuadSummary(
  draw: KernelStandardCustomDraw | undefined,
  frameId: number,
  sceneRevision: number,
): DirectKernelFrameSummary {
  const count = draw === undefined ? 0 : draw.indexCount > 0 ? draw.indexCount : draw.vertexCount;
  const syncStats: DirectSceneSyncOutput['stats'] = {
    objectCount: 1,
    triangleCount: Math.floor(count / 3),
    upserts: 0,
    dirtyTransforms: 0,
    removed: 0,
    sceneRevision,
  };
  const receipt: FrameSubmitReceipt = {
    frameId,
    sceneRevision,
    status: draw === undefined ? 'pending-pipelines' : 'ready',
    submittedPassCount: 1,
    mergedPassCount: 0,
    submittedDrawCount: draw === undefined ? 0 : 1,
    submittedIndirectCount: 0,
    pendingPipelineCount: draw === undefined ? 1 : 0,
    firstMissingObjectId: 0,
    firstMissingSubmesh: 0,
    poolTextureCount: 0,
    poolAllocations: 0,
    poolReuses: 0,
    resolvedPhysicalCommands: EMPTY_DIRECT_RECEIPT_U32,
    submittedBitmap: EMPTY_DIRECT_RECEIPT_U32,
  };
  return { receipt, syncStats };
}

function updateSingleMeshMatrix(mesh: Mesh): void {
  if (mesh.matrixAutoUpdate) mesh.updateMatrix();
  const parent = mesh.parent;
  if (parent === null) {
    mesh.matrixWorld.copy(mesh.matrix);
    return;
  }
  if (parent.matrixAutoUpdate) parent.updateMatrix();
  if (parent.parent === null) {
    parent.matrixWorld.copy(parent.matrix);
  }
  mesh.matrixWorld.multiplyMatrices(parent.matrixWorld, mesh.matrix);
}

export class ThreeDirectKernelHost {
  private kernel: RenderKernelExecutionTarget | undefined;
  private ownedKernel: RenderKernel | undefined;
  private ownedDevice: DirectRhiDevice | undefined;
  private canvasContext: DirectRhiCanvasContext | undefined;
  private canvasSurfaceId: SurfaceId | undefined;
  private standardRenderer: KernelStandardSceneRenderer | undefined;
  private assetCache: ThreeDirectAssetCache | undefined;
  private sceneSink: ThreeDirectSceneSink | undefined;
  private glslBridge: ThreeDirectGlslBridge | undefined;
  private volumetricFog: DirectVolumetricFogController | undefined;
  private hdrFormat: GPUTextureFormat = 'rgba16float';
  private outputFormat: GPUTextureFormat = 'rgba8unorm';
  private headless = true;
  private activeBeforeOutputSteps: PreparedFullscreenStep[] = [];
  private activeAfterOutputSteps: PreparedFullscreenStep[] = [];
  private beforeOutputFeatureEnabled = false;
  private afterOutputFeatureEnabled = false;
  private beforeOutputStepCount = 0;
  private afterOutputStepCount = 0;
  private readonly targetTextures = new WeakMap<RenderTarget, DirectRenderTargetEntry>();
  private readonly liveTargetTextureIds = new Set<TextureId>();
  private readonly viewProjScratch = new Float32Array(16);
  private lastSyncStats: DirectSceneSyncOutput['stats'] | undefined;
  private nativeCompressionCaps:
    | {
        readonly bc: boolean;
        readonly etc2: boolean;
        readonly astc: boolean;
      }
    | undefined;
  private nextReadbackTicket = 1;
  private adapterInfo: RhiAdapterInfoSnapshot | undefined;
  private backendKind: 'webgpu' | 'wgpu-native' | 'wgpu-webgl2' | 'null' | undefined;
  private disposed = false;

  private readonly options: DirectKernelHostOptions;

  constructor(options: DirectKernelHostOptions) {
    this.options = options;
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

  async init(): Promise<void> {
    if (this.disposed) {
      throw new ThreeCompatibilityError(
        'renderer-disposed',
        'ThreeDirectKernelHost',
        'Create a new renderer.',
      );
    }
    if (this.standardRenderer !== undefined) return;

    let target = this.options.kernel;
    let headless = this.options.headless ?? target === undefined;
    let outputFormat = this.options.outputFormat ?? 'rgba8unorm';

    if (target === undefined) {
      const boot = await this.bootstrapRhiKernel(headless, outputFormat);
      target = boot.target;
      headless = boot.headless;
      outputFormat = boot.outputFormat;
    } else {
      const statsFn = (
        target as {
          getThreadStats?: () => {
            ok: boolean;
            value?: {
              surfaceFormat?: string;
              textureCompressionBc?: boolean;
              textureCompressionEtc2?: boolean;
              textureCompressionAstc?: boolean;
            };
          };
        }
      ).getThreadStats;
      const statsRes = statsFn?.call(target);
      if (statsRes?.ok && statsRes.value) {
        if (!headless && this.options.outputFormat === undefined && statsRes.value.surfaceFormat) {
          outputFormat = statsRes.value.surfaceFormat as GPUTextureFormat;
        }
        this.nativeCompressionCaps = {
          bc: Boolean(statsRes.value.textureCompressionBc),
          etc2: Boolean(statsRes.value.textureCompressionEtc2),
          astc: Boolean(statsRes.value.textureCompressionAstc),
        };
      }
    }

    const rendererRes = KernelStandardSceneRenderer.create(target, {
      headless,
      outputFormat,
      shadowMapSize: this.options.shadowMapSize,
    });
    if (!rendererRes.ok) throw rendererRes.error;

    this.headless = headless;
    this.outputFormat = outputFormat;
    this.hdrFormat = rendererRes.value.supportsScene4Bgl ? 'rgba16float' : 'rgba8unorm';

    const assetsApi = target.assets as KernelAssetApi;
    this.registerBuiltInFeatures(rendererRes.value, assetsApi);

    const assetCache = new ThreeDirectAssetCache(rendererRes.value);
    const sceneSink = new ThreeDirectSceneSink(target, rendererRes.value, assetCache);
    this.glslBridge = new ThreeDirectGlslBridge(
      assetsApi,
      assetCache,
      rendererRes.value.defaultWhiteTexture,
      rendererRes.value.postSampler,
    );
    this.kernel = target;
    this.standardRenderer = rendererRes.value;
    this.assetCache = assetCache;
    this.sceneSink = sceneSink;
  }

  private registerBuiltInFeatures(
    renderer: KernelStandardSceneRenderer,
    assetsApi: KernelAssetApi,
  ): void {
    for (const feature of this.options.features ?? []) {
      const regRes = renderer.registerFeature(feature);
      if (!regRes.ok) throw regRes.error;
    }
    const beforeFeat = createFullscreenPostFeature(
      'three.direct.fullscreen-before-output',
      'before-post',
      this.hdrFormat,
      () => this.activeBeforeOutputSteps,
    );
    const afterFeat = createFullscreenPostFeature(
      'three.direct.fullscreen-after-output',
      'after-tonemap',
      this.outputFormat,
      () => this.activeAfterOutputSteps,
    );
    const bReg = renderer.registerFeature(beforeFeat);
    if (!bReg.ok) throw bReg.error;
    const aReg = renderer.registerFeature(afterFeat);
    if (!aReg.ok) throw aReg.error;
    const volFog = DirectVolumetricFogController.create(assetsApi, this.hdrFormat);
    if (volFog !== undefined) {
      const vReg = renderer.registerFeature(volFog.feature);
      if (!vReg.ok) throw vReg.error;
      this.volumetricFog = volFog;
    }
  }

  private syncVolumetricFogFeature(
    renderer: KernelStandardSceneRenderer,
    activeMedia: readonly ThreeVolumetricFogOptions[] | undefined,
  ): void {
    if (this.volumetricFog === undefined) return;
    if (this.volumetricFog.setActiveMedia(activeMedia)) {
      renderer.setFeatureEnabled(
        this.volumetricFog.featureName,
        activeMedia !== undefined && activeMedia.length > 0,
      );
    }
  }

  private async bootstrapRhiKernel(
    requestedHeadless: boolean,
    requestedFormat: GPUTextureFormat,
  ): Promise<{
    readonly target: RenderKernelExecutionTarget;
    readonly headless: boolean;
    readonly outputFormat: GPUTextureFormat;
  }> {
    const rhi = this.options.rhi ?? this.options.recorder?.backend.rhi;
    if (rhi === undefined) {
      throw new ThreeCompatibilityError(
        'renderer-not-ready',
        'ThreeDirectKernelHost.init',
        'Provide forgeax.kernel or a valid WebGPU backend.',
      );
    }
    const adapterRes = await rhi.requestAdapter({});
    if (!adapterRes.ok) throw adapterRes.error;
    const deviceRes = await adapterRes.value.requestDevice({});
    if (!deviceRes.ok) throw deviceRes.error;
    const device = deviceRes.value;
    this.ownedDevice = device;
    this.adapterInfo = adapterRes.value.info ?? device.adapterInfo;
    this.backendKind = device.caps.backendKind;

    const rhiWithImmediate = rhi as typeof rhi & {
      readonly createShaderModuleImmediate?: KernelCreateShaderModuleImmediate;
      readonly getPreferredCanvasFormat?: () => GPUTextureFormat;
    };
    const createShaderModuleImmediate = rhiWithImmediate.createShaderModuleImmediate?.bind(rhi);
    const kernelRes = await createRenderKernel({
      device,
      ...(createShaderModuleImmediate === undefined ? {} : { createShaderModuleImmediate }),
      backend: 'auto',
    });
    if (!kernelRes.ok) throw kernelRes.error;
    this.ownedKernel = kernelRes.value;

    let headless = requestedHeadless;
    let outputFormat = requestedFormat;
    if (this.options.canvas !== undefined && !headless && rhi.acquireCanvasContext !== undefined) {
      const ctxRes = rhi.acquireCanvasContext(
        this.options.canvas as unknown as DirectRhiCanvasTarget,
      );
      if (ctxRes.ok) {
        const pref = rhiWithImmediate.getPreferredCanvasFormat?.() ?? 'bgra8unorm';
        const cfgRes = ctxRes.value.configure({
          device,
          format: pref,
          alphaMode: this.options.alpha === false ? 'opaque' : 'premultiplied',
          usage: GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST,
        });
        if (cfgRes.ok) {
          this.canvasContext = ctxRes.value;
          outputFormat = pref;
          headless = false;
        } else {
          headless = true;
        }
      } else {
        headless = true;
      }
    }
    return { target: kernelRes.value, headless, outputFormat };
  }

  registerFeature(feature: KernelRenderFeature<KernelStandardPipelineFrame>): void {
    const renderer = this.requireRenderer();
    const res = renderer.registerFeature(feature);
    if (!res.ok) throw res.error;
  }

  unregisterFeature(name: string): boolean {
    return this.requireRenderer().unregisterFeature(name);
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
      const texObj = entry.textures[i];
      if (texObj !== undefined) this.assetCache?.unbindRenderTargetTexture(texObj);
      const texId = entry.textureIds[i] as TextureId;
      assets.destroyTexture(texId);
      this.liveTargetTextureIds.delete(texId);
    }
    if (entry.depthTextureId !== undefined) {
      if (entry.depthTextureRef !== null) {
        this.assetCache?.unbindRenderTargetTexture(entry.depthTextureRef);
      }
      assets.destroyTexture(entry.depthTextureId);
      this.liveTargetTextureIds.delete(entry.depthTextureId);
    }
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

  private ensureRenderTargetTexture(target: RenderTarget): DirectRenderTargetEntry {
    const existing = this.targetTextures.get(target);
    const w = Math.max(1, Math.floor(target.width));
    const h = Math.max(1, Math.floor(target.height));
    const targetTextures = target.textures.length > 0 ? target.textures : [target.texture];
    const isCube = isCubeRenderTarget(target);
    if (
      existing !== undefined &&
      renderTargetMatchesEntry(existing, target, w, h, targetTextures, isCube)
    ) {
      return existing;
    }

    const assets = this.getAssets();
    if (existing !== undefined) {
      this.targetTextures.delete(target);
      this.destroyRenderTargetEntry(existing);
    }

    const gpuFormats = targetTextures.map(resolveDirectTextureFormat);
    const mipLevelCounts = targetTextures.map((tex, idx) =>
      resolveRenderTargetMipCount(tex, gpuFormats[idx] as GPUTextureFormat, w, h),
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
    return entry;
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
            const surf = this.acquireCanvasSurfaceId(width, height);
            return surf === undefined ? [] : [surf];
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
              clearDepth: 1.0,
            },
          }
        : {}),
    });
    rec.endRenderPass();
    const subRes = kernel.submitFrame(rec);
    if (!subRes.ok) throw subRes.error;
  }

  lastFrameCounts(): { readonly calls: number; readonly triangles: number } {
    return {
      calls: this.lastSyncStats?.objectCount ?? 0,
      triangles: this.lastSyncStats?.triangleCount ?? 0,
    };
  }

  private acquireCanvasSurfaceId(width: number, height: number): TextureOrTempId | undefined {
    if (
      this.canvasContext === undefined ||
      this.ownedDevice === undefined ||
      this.ownedKernel === undefined
    ) {
      return undefined;
    }
    const texRes = this.canvasContext.getCurrentTexture();
    if (!texRes.ok) return undefined;
    const viewRes = this.ownedDevice.createTextureView(texRes.value, {});
    if (!viewRes.ok) return undefined;
    if (
      this.canvasSurfaceId !== undefined &&
      this.ownedKernel.assets.updateExternalSurface !== undefined
    ) {
      this.ownedKernel.assets.updateExternalSurface(
        this.canvasSurfaceId,
        texRes.value,
        viewRes.value,
        width,
        height,
      );
      return this.canvasSurfaceId;
    }
    this.canvasSurfaceId = this.ownedKernel.assets.registerExternalSurface(
      texRes.value,
      viewRes.value,
      width,
      height,
    );
    return this.canvasSurfaceId;
  }

  private syncFullscreenPostFeatures(
    renderer: KernelStandardSceneRenderer,
    passes: readonly ThreeFullscreenEntry[] | undefined,
    renderHeight: number,
  ): void {
    const bridge = this.glslBridge;
    this.activeBeforeOutputSteps.length = 0;
    this.activeAfterOutputSteps.length = 0;
    if (bridge !== undefined && passes !== undefined && passes.length > 0) {
      for (const entry of passes) {
        const format: GPUTextureFormat =
          entry.stage === 'before-output' ? this.hdrFormat : this.outputFormat;
        const compiled = bridge.ensureFullscreenProgram(entry, format);
        if (compiled === undefined) continue;
        const uniformBytes = bridge.packFullscreenUniforms(
          compiled,
          entry.pass.material,
          renderHeight,
        );
        const step: PreparedFullscreenStep = {
          shaderId: compiled.shaderId,
          textureBinding: compiled.textureBinding,
          samplerBinding: compiled.samplerBinding,
          uniformBinding: compiled.uniformBinding,
          uniformBytes,
        };
        if (entry.stage === 'before-output') this.activeBeforeOutputSteps.push(step);
        else this.activeAfterOutputSteps.push(step);
      }
    }

    const wantBefore = this.activeBeforeOutputSteps.length > 0;
    if (
      wantBefore !== this.beforeOutputFeatureEnabled ||
      this.activeBeforeOutputSteps.length !== this.beforeOutputStepCount
    ) {
      this.beforeOutputFeatureEnabled = wantBefore;
      this.beforeOutputStepCount = this.activeBeforeOutputSteps.length;
      renderer.setFeatureEnabled('three.direct.fullscreen-before-output', wantBefore);
    }

    const wantAfter = this.activeAfterOutputSteps.length > 0;
    if (
      wantAfter !== this.afterOutputFeatureEnabled ||
      this.activeAfterOutputSteps.length !== this.afterOutputStepCount
    ) {
      this.afterOutputFeatureEnabled = wantAfter;
      this.afterOutputStepCount = this.activeAfterOutputSteps.length;
      renderer.setFeatureEnabled('three.direct.fullscreen-after-output', wantAfter);
    }
  }

  private readonly customOpaqueScratch: KernelStandardCustomDraw[] = [];
  private readonly customTransparentScratch: KernelStandardCustomDraw[] = [];
  private readonly customShadowScratch: KernelStandardCustomShadowDraw[] = [];
  private readonly customTransparentPairs: { order: number; draw: KernelStandardCustomDraw }[] = [];
  private readonly customAmbientScratch: [number, number, number] = [0.25, 0.27, 0.3];
  private readonly customDrawsOut: {
    opaque: readonly KernelStandardCustomDraw[];
    transparent: readonly KernelStandardCustomDraw[];
    shadow: readonly KernelStandardCustomShadowDraw[];
  } = { opaque: [], transparent: [], shadow: [] };

  private pushTransparentDrawPair(
    pairCount: number,
    order: number,
    draw: KernelStandardCustomDraw,
  ): number {
    const pairs = this.customTransparentPairs;
    let pair = pairs[pairCount];
    if (pair === undefined) {
      pair = { order, draw };
      pairs[pairCount] = pair;
    } else {
      pair.order = order;
      pair.draw = draw;
    }
    return pairCount + 1;
  }

  private finalizeCustomDrawLists(pairCount: number, hasNonZeroOpaqueOrder: boolean): void {
    const opaque = this.customOpaqueScratch;
    const transparent = this.customTransparentScratch;
    const pairs = this.customTransparentPairs;
    if (hasNonZeroOpaqueOrder && opaque.length > 1) {
      opaque.sort((a, b) => (a.renderOrder ?? 0) - (b.renderOrder ?? 0));
    }
    if (pairCount > 0) {
      pairs.length = pairCount;
      if (pairCount > 1) pairs.sort((a, b) => a.order - b.order);
      for (let i = 0; i < pairCount; i++) {
        transparent.push((pairs[i] as { order: number; draw: KernelStandardCustomDraw }).draw);
      }
    }
    this.customDrawsOut.opaque = opaque;
    this.customDrawsOut.transparent = transparent;
    this.customDrawsOut.shadow = this.customShadowScratch;
  }

  private buildCustomDrawsForSync(
    sync: DirectSceneSyncOutput,
    camera: Camera,
    width: number,
    height: number,
    activeColorFormats: readonly GPUTextureFormat[],
    hasDepth: boolean,
    includeShadows: boolean,
    shadowAtlas?: KernelStandardShadowAtlasState,
    fog?: KernelStandardFogInput,
    envCube?: {
      readonly envCubeTextureId?: TextureId;
      readonly envCubeIntensity?: number;
      readonly envCubeMipCount?: number;
    },
  ): {
    readonly opaque: readonly KernelStandardCustomDraw[];
    readonly transparent: readonly KernelStandardCustomDraw[];
    readonly shadow: readonly KernelStandardCustomShadowDraw[];
  } {
    const bridge = this.glslBridge;
    const opaque = this.customOpaqueScratch;
    const transparent = this.customTransparentScratch;
    const shadow = this.customShadowScratch;
    opaque.length = 0;
    transparent.length = 0;
    shadow.length = 0;
    if (bridge === undefined || sync.customGlslDraws.length === 0) {
      this.finalizeCustomDrawLists(0, false);
      return this.customDrawsOut;
    }
    const sky = sync.skylight;
    const skyIntensity = sky.intensity ?? 1;
    const ambientRgb = this.customAmbientScratch;
    ambientRgb[0] = Math.max(0.15, sky.skyColor[0] * skyIntensity);
    ambientRgb[1] = Math.max(0.15, sky.skyColor[1] * skyIntensity);
    ambientRgb[2] = Math.max(0.15, sky.skyColor[2] * skyIntensity);
    bridge.setSceneLighting(sync.lights, sky, camera, 1.0, shadowAtlas, fog, envCube);
    let pairCount = 0;
    let hasNonZeroOpaqueOrder = false;
    for (let i = 0; i < sync.customGlslDraws.length; i++) {
      const cand = sync.customGlslDraws[i] as DirectSceneSyncOutput['customGlslDraws'][number];
      const instanced =
        cand.instancedMesh !== undefined
          ? bridge.ensureInstancedBuffer(cand.instancedMesh)
          : undefined;
      if (cand.instancedMesh !== undefined && instanced === undefined) continue;
      if (cand.castCustomShadow === true && includeShadows) {
        const shDraw = bridge.buildCustomShadowDraw(
          cand.mesh as Mesh,
          cand.material,
          cand.meshEntry,
          cand.submeshIndex,
          cand.worldMatrix,
          cand.customLayout,
          instanced,
        );
        if (shDraw !== undefined) shadow.push(shDraw);
      }
      if (!cand.mesh.layers.test(camera.layers)) continue;
      const draw = bridge.buildCustomMeshDraw(
        cand.material,
        cand.meshEntry,
        cand.submeshIndex,
        cand.worldMatrix,
        camera,
        width,
        height,
        activeColorFormats,
        hasDepth,
        ambientRgb,
        cand.pointsMesh,
        cand.customLayout,
        instanced,
      );
      if (draw === undefined) continue;
      const order = cand.mesh.renderOrder ?? 0;
      (draw as { renderOrder?: number }).renderOrder = order;
      if (cand.transparent) {
        pairCount = this.pushTransparentDrawPair(pairCount, order, draw);
      } else {
        if (order !== 0) hasNonZeroOpaqueOrder = true;
        opaque.push(draw);
      }
    }
    this.finalizeCustomDrawLists(pairCount, hasNonZeroOpaqueOrder);
    return this.customDrawsOut;
  }

  private resolveFrameOutputTargets(options: DirectKernelRenderOptions): {
    readonly rtEntry: DirectRenderTargetEntry | undefined;
    readonly width: number;
    readonly height: number;
    readonly outputTextureIds: readonly TextureId[] | undefined;
    readonly activeColorFormats: readonly GPUTextureFormat[];
  } {
    const rtEntry =
      options.renderTarget !== null
        ? this.ensureRenderTargetTexture(options.renderTarget)
        : undefined;
    const width = rtEntry !== undefined ? rtEntry.width : Math.max(1, Math.floor(options.width));
    const height = rtEntry !== undefined ? rtEntry.height : Math.max(1, Math.floor(options.height));
    const outputTextureIds: readonly TextureId[] | undefined =
      rtEntry !== undefined
        ? rtEntry.textureIds
        : (() => {
            const surf = this.acquireCanvasSurfaceId(width, height);
            return surf === undefined ? undefined : [surf as TextureId];
          })();
    const isSwapchainLoad =
      rtEntry === undefined &&
      !this.headless &&
      options.clearColorOp === 'load' &&
      options.sampleCount !== 4 &&
      options.ao?.enabled !== true &&
      options.bloom?.enabled !== true &&
      options.fxaa !== true &&
      options.outputEffects === undefined &&
      (options.volumetricFog === undefined || options.volumetricFog.length === 0);
    const activeColorFormats: readonly GPUTextureFormat[] =
      rtEntry !== undefined
        ? rtEntry.gpuFormats
        : isSwapchainLoad
          ? [this.outputFormat]
          : [this.hdrFormat];
    return { rtEntry, width, height, outputTextureIds, activeColorFormats };
  }

  private buildOutputTargetFields(
    target: {
      readonly rtEntry: DirectRenderTargetEntry | undefined;
      readonly outputTextureIds: readonly TextureOrTempId[] | undefined;
    },
    activeCubeFace?: number,
  ): {
    readonly outputTextureId?: TextureOrTempId;
    readonly outputTextureIds?: readonly TextureOrTempId[];
    readonly outputTextureFormats?: readonly GPUTextureFormat[];
    readonly outputColorLayer?: number;
    readonly outputDepthTextureId?: TextureId;
    readonly postMipGenTextureIds?: readonly TextureId[];
  } {
    const firstId = target.outputTextureIds?.[0];
    if (target.outputTextureIds === undefined || firstId === undefined) return {};
    if (target.rtEntry === undefined) {
      return { outputTextureId: firstId };
    }
    const activeMipGen: TextureId[] = [];
    for (let i = 0; i < target.rtEntry.textureIds.length; i++) {
      if (
        (target.rtEntry.mipLevelCounts[i] ?? 1) > 1 &&
        target.rtEntry.textures[i]?.generateMipmaps === true
      ) {
        activeMipGen.push(target.rtEntry.textureIds[i] as TextureId);
      }
    }
    const cubeLayer = target.rtEntry.isCube
      ? Math.max(0, Math.min(5, Math.floor(activeCubeFace ?? 0)))
      : undefined;
    return {
      outputTextureId: firstId,
      outputTextureIds: target.outputTextureIds,
      outputTextureFormats: target.rtEntry.gpuFormats,
      ...(cubeLayer === undefined ? {} : { outputColorLayer: cubeLayer }),
      ...(target.rtEntry.depthTextureId === undefined
        ? {}
        : { outputDepthTextureId: target.rtEntry.depthTextureId }),
      ...(activeMipGen.length === 0 ? {} : { postMipGenTextureIds: activeMipGen }),
    };
  }

  private resolveEnvironmentCube(scene: Object3D): {
    readonly envCubeTextureId?: TextureId;
    readonly envCubeIntensity?: number;
    readonly envCubeMipCount?: number;
  } {
    const envInfo = extractDirectEnvironmentTexture(scene);
    if (envInfo.texture === undefined || envInfo.intensity <= 0) return {};
    const envCube = this.assetCache?.ensureEnvironmentCubemap(envInfo.texture);
    if (envCube === undefined) return {};
    return {
      envCubeTextureId: envCube.textureId,
      envCubeIntensity: envInfo.intensity,
      envCubeMipCount: envCube.mipCount,
    };
  }

  get framesSubmitted(): number {
    return this.standardRenderer?.stats().framesSubmitted ?? 0;
  }

  private resolveDirectQuadTarget(options: DirectKernelRenderOptions):
    | {
        readonly rtEntry: DirectRenderTargetEntry | undefined;
        readonly width: number;
        readonly height: number;
        readonly colorTargets: readonly TextureOrTempId[];
      }
    | undefined {
    if (options.renderTarget === null && this.headless) return undefined;
    if (options.renderTarget !== null && options.renderTarget.samples > 1) return undefined;
    const rtEntry =
      options.renderTarget !== null
        ? this.ensureRenderTargetTexture(options.renderTarget)
        : undefined;
    const width = rtEntry !== undefined ? rtEntry.width : Math.max(1, Math.floor(options.width));
    const height = rtEntry !== undefined ? rtEntry.height : Math.max(1, Math.floor(options.height));
    if (rtEntry !== undefined) {
      return rtEntry.textureIds.length === 0
        ? undefined
        : { rtEntry, width, height, colorTargets: rtEntry.textureIds };
    }
    const surf = this.acquireCanvasSurfaceId(width, height);
    return surf === undefined
      ? undefined
      : { rtEntry: undefined, width, height, colorTargets: [surf] };
  }

  private tryRenderDirectShaderQuad(
    scene: Object3D,
    camera: Camera,
    options: DirectKernelRenderOptions,
  ): DirectKernelFrameSummary | undefined {
    const kernel = this.kernel;
    const bridge = this.glslBridge;
    const cache = this.assetCache;
    if (
      kernel?.executeDirectCustomDraw === undefined ||
      bridge === undefined ||
      cache === undefined ||
      !isDirectShaderQuadEligible(options)
    ) {
      return undefined;
    }
    const extracted = extractDirectShaderMesh(scene);
    if (extracted === undefined) return undefined;
    const target = this.resolveDirectQuadTarget(options);
    if (target === undefined) return undefined;

    if (camera.parent === null) camera.updateMatrixWorld();
    if (options.updateMatrices) updateSingleMeshMatrix(extracted.mesh);

    const meshEntry = cache.ensureMesh(extracted.geometry, false, false);
    if (meshEntry === undefined) return undefined;
    const { rtEntry, width, height, colorTargets } = target;
    const activeColorFormats: readonly GPUTextureFormat[] =
      rtEntry !== undefined ? rtEntry.gpuFormats : [this.outputFormat];
    const draw = bridge.buildCustomMeshDraw(
      extracted.material,
      meshEntry,
      0,
      extracted.mesh.matrixWorld.elements,
      camera,
      width,
      height,
      activeColorFormats,
      rtEntry?.depthTextureId !== undefined,
    );
    const flush = rtEntry === undefined;
    if (draw === undefined) {
      if (flush) kernel.flushDeferredCommands?.();
    } else {
      const execRes = kernel.executeDirectCustomDraw({
        colorTargets,
        depthTarget: rtEntry?.depthTextureId,
        clearColorOp: options.clearColorOp ?? 'clear',
        clearDepthOp: options.clearDepthOp ?? 'clear',
        clearColor: [
          options.clearColor.r,
          options.clearColor.g,
          options.clearColor.b,
          options.clearAlpha,
        ],
        viewport: options.viewport,
        scissor: options.scissor,
        shaderId: draw.shader,
        meshId: draw.meshId,
        indexCount: draw.indexCount,
        vertexCount: draw.vertexCount,
        isUint32Index: draw.isUint32Index,
        firstIndex: draw.firstIndex,
        baseVertex: draw.baseVertex,
        firstVertex: draw.firstVertex,
        uniformSlot: draw.uniformSlot,
        uniformBytes: draw.uniformBytes,
        textures: draw.textures ?? [],
        ...(rtEntry !== undefined && rtEntry.mipGenTextureIds.length > 0
          ? { generateMips: true }
          : {}),
        flush,
      });
      if (!execRes.ok) throw execRes.error;
    }

    const summary = buildDirectQuadSummary(
      draw,
      this.framesSubmitted,
      this.lastSyncStats?.sceneRevision ?? 0,
    );
    this.lastSyncStats = summary.syncStats;
    return summary;
  }

  private buildExternalSceneFrameInput(
    target: ReturnType<ThreeDirectKernelHost['resolveFrameOutputTargets']>,
    finalCamInput: KernelStandardCameraInput,
    sync: DirectSceneSyncOutput,
    fogInput: KernelStandardFogInput | undefined,
    backgroundTextureId: TextureId | undefined,
    envFields: ReturnType<ThreeDirectKernelHost['resolveEnvironmentCube']>,
    customDraws: ReturnType<ThreeDirectKernelHost['buildCustomDrawsForSync']>,
    options: DirectKernelRenderOptions,
  ) {
    const outputFields = this.buildOutputTargetFields(target, options.activeCubeFace);
    return {
      width: target.width,
      height: target.height,
      camera: finalCamInput,
      skylight: sync.skylight,
      ...(fogInput === undefined ? {} : { fog: fogInput }),
      ...(backgroundTextureId === undefined ? {} : { backgroundTextureId }),
      ...envFields,
      ...(sync.skipScene4BglDraw ? { skipScene4BglDraw: true } : {}),
      lights: sync.lights,
      hasTransparent: sync.hasTransparent,
      skinnedObjectCount: sync.skinnedObjectCount,
      shadowCastersRevision: sync.shadowCastersRevision,
      ...(options.shadowMapAutoUpdate === false ? { skipShadowRender: true } : {}),
      ...(sync.overrideMode === undefined ? {} : { overrideMode: sync.overrideMode }),
      ...(customDraws.opaque.length === 0 ? {} : { customOpaqueDraws: customDraws.opaque }),
      ...(customDraws.transparent.length === 0
        ? {}
        : { customTransparentDraws: customDraws.transparent }),
      ...(customDraws.shadow.length === 0 ? {} : { customShadowDraws: customDraws.shadow }),
      fallbackDraws: sync.fallbackDraws,
      ...outputFields,
      ...(options.readbackTicketId === undefined
        ? {}
        : { readbackTicketId: options.readbackTicketId }),
      userData: options.userData,
    };
  }

  render(
    scene: Object3D,
    camera: Camera,
    options: DirectKernelRenderOptions,
  ): DirectKernelFrameSummary {
    const renderer = this.requireRenderer();
    const sink = this.sceneSink as ThreeDirectSceneSink;
    this.assetCache?.setFrameTime(renderer.stats().framesSubmitted * 0.016);
    this.glslBridge?.beginFrame();

    const fastQuad = this.tryRenderDirectShaderQuad(scene, camera, options);
    if (fastQuad !== undefined) return fastQuad;

    const target = this.resolveFrameOutputTargets(options);
    if (camera.parent === null) {
      camera.updateMatrixWorld();
    }
    const camInput = extractDirectCameraInput(camera, scene, this.viewProjScratch, {
      clearColor: options.clearColor,
      clearAlpha: options.clearAlpha,
      clearColorOp: options.clearColorOp,
      clearDepthOp: options.clearDepthOp,
      viewport: options.viewport,
      scissor: options.scissor,
      clippingPlane: options.clippingPlane,
      toneMapping: options.toneMapping,
      toneMappingExposure: options.toneMappingExposure,
      sampleCount: target.rtEntry?.isCube === true ? 1 : options.sampleCount,
      ao: options.ao,
      bloom: options.bloom,
      fxaa: options.fxaa,
      outputEffects: options.outputEffects,
      isRenderTarget: target.rtEntry !== undefined,
    });

    const syncRes = sink.syncScene(scene, {
      shadowMapEnabled: options.shadowMapEnabled,
      shadowMapAutoUpdate: options.shadowMapAutoUpdate,
      updateMatrices: options.updateMatrices,
      cameraMatrixWorld: camera.matrixWorld.elements,
      cameraLayerMask: camera.layers.mask >>> 0,
    });
    if (!syncRes.ok) throw syncRes.error;
    const sync = syncRes.value;

    const effectiveClipPlane = options.clippingPlane ?? sync.clippingPlane;
    const finalCamInput =
      effectiveClipPlane !== undefined && camInput.clippingPlane === undefined
        ? { ...camInput, clippingPlane: effectiveClipPlane }
        : camInput;

    const fogInput = extractDirectFogInput(scene);
    const envFields = this.resolveEnvironmentCube(scene);
    const shadowAtlas =
      sync.customGlslDraws.length > 0
        ? renderer.prepareShadowAtlas(finalCamInput, sync.lights)
        : undefined;
    // standard-forward-opaque always attaches a depth32float depth buffer (external or transient).
    const includeCustomShadows = options.shadowMapEnabled && options.shadowMapAutoUpdate !== false;
    const customDraws = this.buildCustomDrawsForSync(
      sync,
      camera,
      target.width,
      target.height,
      target.activeColorFormats,
      true,
      includeCustomShadows,
      shadowAtlas,
      fogInput,
      envFields,
    );
    const bgTex = extractDirectBackgroundTexture(scene);
    const backgroundTextureId =
      bgTex !== undefined ? this.assetCache?.ensureTexture(bgTex)?.textureId : undefined;

    this.syncFullscreenPostFeatures(
      renderer,
      target.rtEntry !== undefined ? undefined : options.fullscreenPasses,
      target.height,
    );
    this.syncVolumetricFogFeature(
      renderer,
      target.rtEntry !== undefined ? undefined : options.volumetricFog,
    );

    const submitRes = renderer.renderExternalSceneFrame(
      this.buildExternalSceneFrameInput(
        target,
        finalCamInput,
        sync,
        fogInput,
        backgroundTextureId,
        envFields,
        customDraws,
        options,
      ),
    );
    if (!submitRes.ok) throw submitRes.error;

    this.lastSyncStats = sync.stats;
    return { receipt: submitRes.value, syncStats: sync.stats };
  }

  get hasPendingShaders(): boolean {
    return this.glslBridge?.hasPendingCompilations ?? false;
  }

  /** Waits for any in-flight async GLSL shader compilations started by prior render() calls. */
  async waitForPendingShaders(): Promise<void> {
    await this.glslBridge?.waitForPending();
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
    return rbRes.value;
  }

  registerEnvironmentCubemap(source: Texture, faceSize: number, rgba16fBytes: Uint8Array): void {
    this.assetCache?.registerEnvironmentCubemap(source, faceSize, rgba16fBytes);
  }

  async readRenderTargetPixelsAsync(
    target: RenderTarget,
    x: number,
    y: number,
    width: number,
    height: number,
    textureIndex = 0,
  ): Promise<Uint8Array | Uint16Array | Float32Array> {
    const renderer = this.requireRenderer();
    const kernel = this.kernel as RenderKernelExecutionTarget;
    const rtEntry = this.ensureRenderTargetTexture(target);
    if (textureIndex < 0 || textureIndex >= rtEntry.textureIds.length) {
      throw new ThreeCompatibilityError(
        'three-invalid-value',
        `RenderTarget MRT attachment index ${textureIndex} out of bounds`,
        'Use a textureIndex within target.textures.length.',
      );
    }
    if (x !== 0 || y !== 0 || width !== rtEntry.width || height !== rtEntry.height) {
      throw new ThreeCompatibilityError(
        'three-unsupported',
        'RenderTarget readback currently requires the complete mip-0 extent',
        'Read the full render target width and height starting at (0, 0).',
      );
    }
    const texId = rtEntry.textureIds[textureIndex] as TextureId;
    const texObj = rtEntry.textures[textureIndex] as Texture;
    kernel.flushDeferredCommands?.();
    const ticketId = this.nextReadbackTicket++;
    const frameId = renderer.stats().framesSubmitted + 1;
    const recRes = kernel.beginFrame(frameId, rtEntry.width, rtEntry.height);
    if (!recRes.ok) throw recRes.error;
    recRes.value.requestReadback(texId, ticketId, 0, 0);
    const subRes = kernel.submitFrame(recRes.value);
    if (!subRes.ok) throw subRes.error;
    const rbRes = await renderer.readbackTicket(ticketId);
    if (!rbRes.ok) throw rbRes.error;
    const pixels = rbRes.value.pixels;
    if (texObj.type === FloatType && pixels.byteLength % 4 === 0) {
      return new Float32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4);
    }
    if (texObj.type === HalfFloatType && pixels.byteLength % 2 === 0) {
      return new Uint16Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 2);
    }
    return pixels;
  }

  async waitForGPU(): Promise<void> {
    this.kernel?.flushDeferredCommands?.();
    await this.waitForPendingShaders();
    if (this.ownedDevice !== undefined) {
      await this.ownedDevice.queue.onSubmittedWorkDone();
    }
  }

  hasFeature(name: string): boolean {
    if (this.nativeCompressionCaps !== undefined) {
      if (name === 'texture-compression-bc') return this.nativeCompressionCaps.bc;
      if (name === 'texture-compression-etc2') return this.nativeCompressionCaps.etc2;
      if (name === 'texture-compression-astc') return this.nativeCompressionCaps.astc;
    }
    return this.ownedDevice?.features?.has(name as GPUFeatureName) ?? false;
  }

  inspect(): DirectKernelInspectResult {
    const renderer = this.requireRenderer();
    return {
      mode: 'direct-kernel',
      supportsScene4Bgl: renderer.supportsScene4Bgl,
      renderer: renderer.stats(),
      graph: renderer.inspectGraph(),
      lastSync: this.lastSyncStats,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.glslBridge?.dispose();
    const assets = this.kernel?.assets as KernelAssetApi | undefined;
    if (assets !== undefined) {
      for (const texId of this.liveTargetTextureIds) assets.destroyTexture(texId);
    }
    this.liveTargetTextureIds.clear();
    this.glslBridge = undefined;
    this.volumetricFog = undefined;
    this.sceneSink?.dispose();
    this.standardRenderer?.dispose();
    this.ownedKernel?.dispose();
    this.canvasContext?.unconfigure();
    this.sceneSink = undefined;
    this.assetCache = undefined;
    this.standardRenderer = undefined;
    this.ownedKernel = undefined;
    this.canvasContext = undefined;
    this.ownedDevice = undefined;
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
