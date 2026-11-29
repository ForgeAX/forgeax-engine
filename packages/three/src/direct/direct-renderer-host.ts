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
  type KernelAssetApi,
  type KernelCreateShaderModuleImmediate,
  type KernelReadbackResult,
  type KernelRenderFeature,
  type KernelStandardCameraInput,
  type KernelStandardCustomDraw,
  type KernelStandardFogInput,
  type KernelStandardPipelineFrame,
  KernelStandardSceneRenderer,
  type KernelStandardSceneStats,
  type KernelStandardShadowAtlasState,
  ok,
  type RenderKernel,
  type RenderKernelExecutionTarget,
  type SamplerId,
  type ShaderProgramId,
  type SurfaceId,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_R8_UNORM,
  TEXTURE_FORMAT_R16_FLOAT,
  TEXTURE_FORMAT_R32_FLOAT,
  TEXTURE_FORMAT_RG8_UNORM,
  TEXTURE_FORMAT_RG16_FLOAT,
  TEXTURE_FORMAT_RG32_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TextureFormatCode,
  type TextureId,
  type TextureOrTempId,
} from '@forgeax/engine-render-kernel';
import type { RecorderAttachment } from '@forgeax/engine-rhi-debug';
import {
  type BufferGeometry,
  type Camera,
  type Color,
  type DepthTexture,
  FloatType,
  HalfFloatType,
  type Material,
  type Mesh,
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
import { ThreeDirectAssetCache } from './direct-asset-cache';
import {
  extractDirectBackgroundTexture,
  extractDirectCameraInput,
  extractDirectEnvironmentTexture,
  extractDirectFogInput,
} from './direct-camera-env';
import { ThreeDirectGlslBridge } from './direct-glsl-bridge';
import { type DirectSceneSyncOutput, ThreeDirectSceneSink } from './direct-scene-sink';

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
  /** Recorder attachment used to bootstrap a WebGPU/Dawn RenderKernel when `kernel` is omitted. */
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
  readonly updateMatrices: boolean;
  readonly renderTarget: RenderTarget | null;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly ao?: KernelStandardCameraInput['ao'] | undefined;
  readonly bloom?: KernelStandardCameraInput['bloom'] | undefined;
  readonly fxaa?: boolean | undefined;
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
  readonly formats: readonly TextureFormatCode[];
  readonly gpuFormats: readonly GPUTextureFormat[];
  readonly depthTextureId: TextureId | undefined;
  readonly depthTextureRef: DepthTexture | null;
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

function resolveDirectTextureFormat(texture: Texture): TextureFormatCode {
  const { format, type, colorSpace } = texture;
  if (format === RedFormat) {
    if (type === FloatType) return TEXTURE_FORMAT_R32_FLOAT;
    if (type === HalfFloatType) return TEXTURE_FORMAT_R16_FLOAT;
    return TEXTURE_FORMAT_R8_UNORM;
  }
  if (format === RGFormat) {
    if (type === FloatType) return TEXTURE_FORMAT_RG32_FLOAT;
    if (type === HalfFloatType) return TEXTURE_FORMAT_RG16_FLOAT;
    return TEXTURE_FORMAT_RG8_UNORM;
  }
  if (type === FloatType) return TEXTURE_FORMAT_RGBA32_FLOAT;
  if (type === HalfFloatType) return TEXTURE_FORMAT_RGBA16_FLOAT;
  return colorSpace === SRGBColorSpace
    ? TEXTURE_FORMAT_RGBA8_UNORM_SRGB
    : TEXTURE_FORMAT_RGBA8_UNORM;
}

function textureFormatCodeToGpuFormat(code: TextureFormatCode): GPUTextureFormat {
  switch (code) {
    case TEXTURE_FORMAT_R8_UNORM:
      return 'r8unorm';
    case TEXTURE_FORMAT_RG8_UNORM:
      return 'rg8unorm';
    case TEXTURE_FORMAT_RGBA8_UNORM_SRGB:
      return 'rgba8unorm-srgb';
    case TEXTURE_FORMAT_R16_FLOAT:
      return 'r16float';
    case TEXTURE_FORMAT_RG16_FLOAT:
      return 'rg16float';
    case TEXTURE_FORMAT_RGBA16_FLOAT:
      return 'rgba16float';
    case TEXTURE_FORMAT_R32_FLOAT:
      return 'r32float';
    case TEXTURE_FORMAT_RG32_FLOAT:
      return 'rg32float';
    case TEXTURE_FORMAT_RGBA32_FLOAT:
      return 'rgba32float';
    default:
      return 'rgba8unorm';
  }
}

function renderTargetMatchesEntry(
  entry: DirectRenderTargetEntry,
  target: RenderTarget,
  w: number,
  h: number,
  formats: readonly TextureFormatCode[],
): boolean {
  if (entry.width !== w || entry.height !== h) return false;
  if (entry.formats.length !== formats.length) return false;
  if (entry.depthTextureRef !== target.depthTexture) return false;
  const wantDepth = target.depthBuffer !== false || target.depthTexture !== null;
  if ((entry.depthTextureId !== undefined) !== wantDepth) return false;
  for (let i = 0; i < formats.length; i++) {
    if (entry.formats[i] !== formats[i] || entry.textures[i] !== target.textures[i]) {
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
    options.sampleCount !== 4 &&
    options.ao?.enabled !== true &&
    options.bloom?.enabled !== true &&
    options.fxaa !== true &&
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
  private bridgeDefaultTexId: TextureId | undefined;
  private bridgeDefaultSmpId: SamplerId | undefined;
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
  private disposed = false;

  private readonly options: DirectKernelHostOptions;

  constructor(options: DirectKernelHostOptions) {
    this.options = options;
  }

  get isReady(): boolean {
    return this.standardRenderer !== undefined && !this.disposed;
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

    for (const feature of this.options.features ?? []) {
      const regRes = rendererRes.value.registerFeature(feature);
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
    const bReg = rendererRes.value.registerFeature(beforeFeat);
    if (!bReg.ok) throw bReg.error;
    const aReg = rendererRes.value.registerFeature(afterFeat);
    if (!aReg.ok) throw aReg.error;

    const assetCache = new ThreeDirectAssetCache(rendererRes.value);
    const sceneSink = new ThreeDirectSceneSink(target, rendererRes.value, assetCache);
    const assetsApi = target.assets as KernelAssetApi;
    const defTex = assetsApi.createTexture(
      { width: 1, height: 1, format: TEXTURE_FORMAT_RGBA8_UNORM, label: 'three.direct.glsl-white' },
      new Uint8Array([255, 255, 255, 255]),
    );
    if (!defTex.ok) throw defTex.error;
    const defSmp = assetsApi.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      label: 'three.direct.glsl-default-smp',
    });
    if (!defSmp.ok) throw defSmp.error;

    this.bridgeDefaultTexId = defTex.value;
    this.bridgeDefaultSmpId = defSmp.value;
    this.glslBridge = new ThreeDirectGlslBridge(assetsApi, assetCache, defTex.value, defSmp.value);
    this.kernel = target;
    this.standardRenderer = rendererRes.value;
    this.assetCache = assetCache;
    this.sceneSink = sceneSink;
  }

  private async bootstrapRhiKernel(
    requestedHeadless: boolean,
    requestedFormat: GPUTextureFormat,
  ): Promise<{
    readonly target: RenderKernelExecutionTarget;
    readonly headless: boolean;
    readonly outputFormat: GPUTextureFormat;
  }> {
    const recorder = this.options.recorder;
    if (recorder === undefined) {
      throw new ThreeCompatibilityError(
        'renderer-not-ready',
        'ThreeDirectKernelHost.init',
        'Provide forgeax.kernel or a valid WebGPU backend.',
      );
    }
    const rhi = recorder.backend.rhi;
    const adapterRes = await rhi.requestAdapter({});
    if (!adapterRes.ok) throw adapterRes.error;
    const deviceRes = await adapterRes.value.requestDevice({});
    if (!deviceRes.ok) throw deviceRes.error;
    const device = deviceRes.value;
    this.ownedDevice = device;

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

  private ensureRenderTargetTexture(target: RenderTarget): DirectRenderTargetEntry {
    const existing = this.targetTextures.get(target);
    const w = Math.max(1, Math.floor(target.width));
    const h = Math.max(1, Math.floor(target.height));
    const targetTextures = target.textures.length > 0 ? target.textures : [target.texture];
    const formats = targetTextures.map(resolveDirectTextureFormat);
    if (existing !== undefined && renderTargetMatchesEntry(existing, target, w, h, formats)) {
      return existing;
    }

    const assets = this.getAssets();
    if (existing !== undefined) {
      this.destroyRenderTargetEntry(existing);
    }

    const textureIds: TextureId[] = [];
    const gpuFormats: GPUTextureFormat[] = [];
    for (let i = 0; i < targetTextures.length; i++) {
      const fmt = formats[i] as TextureFormatCode;
      const texRes = assets.createTexture({
        width: w,
        height: h,
        format: fmt,
        usage:
          GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST,
        label: `three.direct.rt.${w}x${h}.c${i}`,
      });
      if (!texRes.ok) throw texRes.error;
      textureIds.push(texRes.value);
      gpuFormats.push(textureFormatCodeToGpuFormat(fmt));
      this.liveTargetTextureIds.add(texRes.value);
      this.assetCache?.bindRenderTargetTexture(targetTextures[i] as Texture, texRes.value, false);
    }

    let depthTextureId: TextureId | undefined;
    const wantDepth = target.depthBuffer !== false || target.depthTexture !== null;
    if (wantDepth) {
      const dRes = assets.createTexture({
        width: w,
        height: h,
        format: TEXTURE_FORMAT_DEPTH32_FLOAT,
        usage: GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_SRC,
        label: `three.direct.rt.${w}x${h}.depth`,
      });
      if (!dRes.ok) throw dRes.error;
      depthTextureId = dRes.value;
      this.liveTargetTextureIds.add(depthTextureId);
      if (target.depthTexture !== null) {
        this.assetCache?.bindRenderTargetTexture(target.depthTexture, depthTextureId, true);
      }
    }

    const entry: DirectRenderTargetEntry = {
      textureIds,
      textures: [...targetTextures],
      formats,
      gpuFormats,
      depthTextureId,
      depthTextureRef: target.depthTexture,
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

  private buildCustomDrawsForSync(
    sync: DirectSceneSyncOutput,
    camera: Camera,
    height: number,
    activeColorFormats: readonly GPUTextureFormat[],
    hasDepth: boolean,
    shadowAtlas?: KernelStandardShadowAtlasState,
    fog?: KernelStandardFogInput,
  ): {
    readonly opaque: readonly KernelStandardCustomDraw[];
    readonly transparent: readonly KernelStandardCustomDraw[];
  } {
    const bridge = this.glslBridge;
    if (bridge === undefined || sync.customGlslDraws.length === 0) {
      return { opaque: [], transparent: [] };
    }
    const opaque: KernelStandardCustomDraw[] = [];
    const transparent: KernelStandardCustomDraw[] = [];
    const sky = sync.skylight;
    const skyIntensity = sky.intensity ?? 1;
    const ambientRgb: readonly [number, number, number] = [
      Math.max(0.15, sky.skyColor[0] * skyIntensity),
      Math.max(0.15, sky.skyColor[1] * skyIntensity),
      Math.max(0.15, sky.skyColor[2] * skyIntensity),
    ];
    bridge.setSceneLighting(sync.lights, sky, camera, 1.0, shadowAtlas, fog);
    for (let i = 0; i < sync.customGlslDraws.length; i++) {
      const cand = sync.customGlslDraws[i] as DirectSceneSyncOutput['customGlslDraws'][number];
      const draw = bridge.buildCustomMeshDraw(
        cand.material,
        cand.meshEntry,
        cand.submeshIndex,
        cand.worldMatrix,
        camera,
        height,
        activeColorFormats,
        hasDepth,
        ambientRgb,
      );
      if (draw === undefined) continue;
      if (cand.transparent) transparent.push(draw);
      else opaque.push(draw);
    }
    return { opaque, transparent };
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
      options.fxaa !== true;
    const activeColorFormats: readonly GPUTextureFormat[] =
      rtEntry !== undefined
        ? rtEntry.gpuFormats
        : isSwapchainLoad
          ? [this.outputFormat]
          : [this.hdrFormat];
    return { rtEntry, width, height, outputTextureIds, activeColorFormats };
  }

  private buildOutputTargetFields(target: {
    readonly rtEntry: DirectRenderTargetEntry | undefined;
    readonly outputTextureIds: readonly TextureOrTempId[] | undefined;
  }): {
    readonly outputTextureId?: TextureOrTempId;
    readonly outputTextureIds?: readonly TextureOrTempId[];
    readonly outputTextureFormats?: readonly GPUTextureFormat[];
    readonly outputDepthTextureId?: TextureId;
  } {
    const firstId = target.outputTextureIds?.[0];
    if (target.outputTextureIds === undefined || firstId === undefined) return {};
    if (target.rtEntry === undefined) {
      return { outputTextureId: firstId };
    }
    return {
      outputTextureId: firstId,
      outputTextureIds: target.outputTextureIds,
      outputTextureFormats: target.rtEntry.gpuFormats,
      ...(target.rtEntry.depthTextureId === undefined
        ? {}
        : { outputDepthTextureId: target.rtEntry.depthTextureId }),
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
        readonly height: number;
        readonly colorTargets: readonly TextureOrTempId[];
      }
    | undefined {
    if (options.renderTarget === null && this.headless) return undefined;
    const rtEntry =
      options.renderTarget !== null
        ? this.ensureRenderTargetTexture(options.renderTarget)
        : undefined;
    const width = rtEntry !== undefined ? rtEntry.width : Math.max(1, Math.floor(options.width));
    const height = rtEntry !== undefined ? rtEntry.height : Math.max(1, Math.floor(options.height));
    if (rtEntry !== undefined) {
      return rtEntry.textureIds.length === 0
        ? undefined
        : { rtEntry, height, colorTargets: rtEntry.textureIds };
    }
    const surf = this.acquireCanvasSurfaceId(width, height);
    return surf === undefined ? undefined : { rtEntry: undefined, height, colorTargets: [surf] };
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
    const { rtEntry, height, colorTargets } = target;
    const activeColorFormats: readonly GPUTextureFormat[] =
      rtEntry !== undefined ? rtEntry.gpuFormats : [this.outputFormat];
    const draw = bridge.buildCustomMeshDraw(
      extracted.material,
      meshEntry,
      0,
      extracted.mesh.matrixWorld.elements,
      camera,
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

  render(
    scene: Object3D,
    camera: Camera,
    options: DirectKernelRenderOptions,
  ): DirectKernelFrameSummary {
    const renderer = this.requireRenderer();
    const sink = this.sceneSink as ThreeDirectSceneSink;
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
      sampleCount: options.sampleCount,
      ao: options.ao,
      bloom: options.bloom,
      fxaa: options.fxaa,
      isRenderTarget: target.rtEntry !== undefined,
    });

    const syncRes = sink.syncScene(scene, {
      shadowMapEnabled: options.shadowMapEnabled,
      updateMatrices: options.updateMatrices,
      cameraMatrixWorld: camera.matrixWorld.elements,
    });
    if (!syncRes.ok) throw syncRes.error;
    const sync = syncRes.value;

    const effectiveClipPlane = options.clippingPlane ?? sync.clippingPlane;
    const finalCamInput =
      effectiveClipPlane !== undefined && camInput.clippingPlane === undefined
        ? { ...camInput, clippingPlane: effectiveClipPlane }
        : camInput;

    const fogInput = extractDirectFogInput(scene);
    const shadowAtlas =
      sync.customGlslDraws.length > 0
        ? renderer.prepareShadowAtlas(finalCamInput, sync.lights)
        : undefined;
    // standard-forward-opaque always attaches a depth32float depth buffer (external or transient).
    const customDraws = this.buildCustomDrawsForSync(
      sync,
      camera,
      target.height,
      target.activeColorFormats,
      true,
      shadowAtlas,
      fogInput,
    );
    const bgTex = extractDirectBackgroundTexture(scene);
    const backgroundTextureId =
      bgTex !== undefined ? this.assetCache?.ensureTexture(bgTex)?.textureId : undefined;
    const envFields = this.resolveEnvironmentCube(scene);

    this.syncFullscreenPostFeatures(
      renderer,
      target.rtEntry !== undefined ? undefined : options.fullscreenPasses,
      target.height,
    );

    const outputFields = this.buildOutputTargetFields(target);

    const submitRes = renderer.renderExternalSceneFrame({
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
      ...(sync.overrideMode === undefined ? {} : { overrideMode: sync.overrideMode }),
      ...(customDraws.opaque.length === 0 ? {} : { customOpaqueDraws: customDraws.opaque }),
      ...(customDraws.transparent.length === 0
        ? {}
        : { customTransparentDraws: customDraws.transparent }),
      fallbackDraws: sync.fallbackDraws,
      ...outputFields,
      ...(options.readbackTicketId === undefined
        ? {}
        : { readbackTicketId: options.readbackTicketId }),
      userData: options.userData,
    });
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
      if (this.bridgeDefaultTexId !== undefined) assets.destroyTexture(this.bridgeDefaultTexId);
      if (this.bridgeDefaultSmpId !== undefined) assets.destroySampler(this.bridgeDefaultSmpId);
    }
    this.liveTargetTextureIds.clear();
    this.bridgeDefaultTexId = undefined;
    this.bridgeDefaultSmpId = undefined;
    this.glslBridge = undefined;
    this.sceneSink?.dispose();
    this.assetCache?.dispose();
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
