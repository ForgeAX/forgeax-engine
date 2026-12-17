// Runtime KernelRenderFeature controller for compiled Three.js r187 RenderPipeline TSL DAGs.
// Executes WGSLNodeBuilder-compiled fullscreen passes inside RenderKernel's RenderGraph across
// WebGPU, Metal, DX12, Vulkan, OpenGL ES 3.2, and WebGL2 WASM with zero per-frame allocations.

import {
  type BindingSetBuilder,
  type BindingSetId,
  type BufferId,
  createGtaoGpuResources,
  createSmaaGpuResources,
  type GtaoGpuResources,
  installGtaoPasses,
  installSmaaPasses,
  KERNEL_VERTEX_LAYOUT_STANDARD,
  type KernelAssetApi,
  type KernelGraphFrameResources,
  type KernelGraphTextureHandle,
  type KernelGraphTextureRef,
  type KernelRenderFeature,
  type KernelStandardPipelineFrame,
  type MeshId,
  ok,
  type RenderKernelExecutionTarget,
  type SamplerId,
  type ShaderProgramId,
  type SmaaGpuResources,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  ACESFilmicToneMapping,
  type BufferGeometry,
  type Camera,
  NoToneMapping,
  type Texture,
  type ToneMapping,
} from 'three/src/Three.Core.js';
import {
  createTslBloomGpuResources,
  installTslBloomPasses,
  type TslBloomGpuResources,
} from './direct-tsl-bloom';
import type {
  DirectTslPostGraphPlan,
  TslPostPassPlan,
  TslPostSceneDrawPlan,
  TslPostTextureBinding,
  TslPostTextureSource,
} from './direct-tsl-post-compiler';
import {
  type CompiledWgslSceneDraw,
  getInstancedMeshCount,
  packSceneDrawInstancedData,
} from './direct-tsl-scene-pass';
import {
  bindWgslUniform,
  type CompiledWgslFullscreenPass,
  resolveFlattenedDepthVarNames,
  restoreStandardZInWgsl,
  updateWgslFrame,
  type WgslFlatBinding,
} from './direct-tsl-wgsl-host';

export const TSL_POST_FEATURE_NAME = 'three.direct.tsl-post';

const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;
const GPU_BUF_STORAGE = 0x80;
const GPU_BUF_COPY_DST = 0x08;

export interface DirectTslPostMeshInfo {
  readonly meshId: MeshId;
  readonly indexCount: number;
  readonly vertexCount: number;
  readonly isUint32Index: boolean;
}

export interface DirectTslPostExternalTexture {
  readonly textureId: TextureId;
  readonly isDepthTexture: boolean;
  readonly isReverseZDepth?: boolean | undefined;
}

interface CompiledTslSceneDraw {
  readonly plan: TslPostSceneDrawPlan;
  readonly shaderId: ShaderProgramId;
  readonly shaderMsaaId?: ShaderProgramId | undefined;
  instBufferId?: BufferId | undefined;
  instCapacityBytes: number;
  instScratch?: Float32Array | undefined;
  instCount: number;
  instVersions: number[];
}

interface PreparedTslSceneDraw {
  readonly shaderId: ShaderProgramId;
  readonly bgId: BindingSetId;
  readonly renderStateBits: number;
  readonly mesh: DirectTslPostMeshInfo;
  readonly instanceCount: number;
}

interface CompiledTslPostPass {
  readonly plan: TslPostPassPlan;
  readonly gpuFormat: GPUTextureFormat;
  readonly shaderId: ShaderProgramId;
  readonly shaderMsaaId?: ShaderProgramId | undefined;
  reverseZShaderCache?: Map<string, ShaderProgramId> | undefined;
  readonly smaaResources?: SmaaGpuResources | undefined;
  readonly gtaoResources?: GtaoGpuResources | undefined;
  readonly bloomResources?: TslBloomGpuResources | undefined;
  readonly sceneDraws?: readonly CompiledTslSceneDraw[] | undefined;
}

interface TslPostProgramGpuHandles {
  readonly shaderIds: ShaderProgramId[];
  readonly instBuffers: Set<BufferId>;
}

interface CompiledTslPostProgram {
  readonly id: number;
  readonly plan: DirectTslPostGraphPlan;
  readonly passes: readonly CompiledTslPostPass[];
  readonly usesZero: boolean;
  readonly usesDepth: boolean;
  readonly handles: TslPostProgramGpuHandles;
}

interface TslPostGraphTargets {
  readonly sceneColor: KernelGraphTextureHandle;
  readonly depthView: KernelGraphTextureRef | undefined;
  readonly passHandles: readonly KernelGraphTextureHandle[];
  readonly zeroHandle: KernelGraphTextureHandle | undefined;
  readonly gbufNormal: KernelGraphTextureHandle | undefined;
  readonly gbufDiffuse: KernelGraphTextureHandle | undefined;
  readonly gbufMetalRough: KernelGraphTextureHandle | undefined;
  readonly gbufRoughness: KernelGraphTextureHandle | undefined;
}

function resolveGraphTextureHandle(
  source: TslPostTextureSource,
  gt: TslPostGraphTargets,
): KernelGraphTextureRef | undefined {
  if (source.kind === 'scene-color') return gt.sceneColor;
  if (source.kind === 'scene-depth') return gt.depthView ?? gt.sceneColor;
  if (source.kind === 'gbuf-normal') return gt.gbufNormal ?? gt.zeroHandle ?? gt.sceneColor;
  if (source.kind === 'gbuf-diffuse') return gt.gbufDiffuse ?? gt.zeroHandle ?? gt.sceneColor;
  if (source.kind === 'gbuf-metalrough') return gt.gbufMetalRough ?? gt.zeroHandle ?? gt.sceneColor;
  if (source.kind === 'gbuf-roughness') return gt.gbufRoughness ?? gt.zeroHandle ?? gt.sceneColor;
  if (source.kind === 'rtt') return gt.passHandles[source.passIndex] ?? gt.sceneColor;
  if (source.kind === 'zero') return gt.zeroHandle ?? gt.sceneColor;
  return undefined;
}

export class DirectTslPostController {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  private readonly assets: KernelAssetApi;
  private readonly hdrFormat: GPUTextureFormat;
  private readonly outputFormat: GPUTextureFormat;
  private readonly kernel: RenderKernelExecutionTarget;
  private readonly resolveExternalTexture?:
    | ((texture: Texture) => DirectTslPostExternalTexture | undefined)
    | undefined;
  private readonly resolveExternalMesh?:
    | ((geometry: BufferGeometry) => DirectTslPostMeshInfo | undefined)
    | undefined;
  private readonly programCache = new WeakMap<DirectTslPostGraphPlan, CompiledTslPostProgram>();
  private readonly liveProgramHandles = new Map<number, TslPostProgramGpuHandles>();
  private readonly gcTokens = new WeakMap<DirectTslPostGraphPlan, object>();
  private readonly gcRegistry: FinalizationRegistry<number> | undefined;
  private nextProgramId = 1;
  private disposed = false;
  private readonly smaaResourcesByFormat = new Map<GPUTextureFormat, SmaaGpuResources>();
  private readonly gtaoResourcesByFormat = new Map<GPUTextureFormat, GtaoGpuResources>();
  private readonly bloomResourcesByFormat = new Map<GPUTextureFormat, TslBloomGpuResources>();
  private activeProgram: CompiledTslPostProgram | undefined;
  private installedKey: string | undefined;
  private zeroTextureId: TextureId | undefined;
  private zeroDepthTextureId: TextureId | undefined;
  private comparisonSamplerId: SamplerId | undefined;
  private comparisonSamplerReverseZId: SamplerId | undefined;
  private liveCamera: Camera | undefined;
  private toneMapping: ToneMapping = ACESFilmicToneMapping;
  private exposure = 1.0;

  constructor(
    assets: KernelAssetApi,
    hdrFormat: GPUTextureFormat,
    outputFormat: GPUTextureFormat,
    kernel: RenderKernelExecutionTarget,
    resolveExternalTexture?: (texture: Texture) => DirectTslPostExternalTexture | undefined,
    resolveExternalMesh?: (geometry: BufferGeometry) => DirectTslPostMeshInfo | undefined,
  ) {
    this.assets = assets;
    this.hdrFormat = hdrFormat;
    this.outputFormat = outputFormat;
    this.kernel = kernel;
    this.resolveExternalTexture = resolveExternalTexture;
    this.resolveExternalMesh = resolveExternalMesh;
    this.gcRegistry =
      typeof FinalizationRegistry === 'function'
        ? new FinalizationRegistry<number>((programId) => {
            if (this.disposed) return;
            this.destroyProgramHandles(programId);
          })
        : undefined;
    this.feature = {
      name: TSL_POST_FEATURE_NAME,
      stage: 'post',
      enabled: false,
      replacesTonemap: true,
      install: (builder, targets) => this.installPasses(builder, targets),
    };
  }

  private ensureZeroTexture(): TextureId {
    if (this.zeroTextureId !== undefined) return this.zeroTextureId;
    const created = this.assets.createTexture(
      {
        width: 1,
        height: 1,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        mipLevelCount: 1,
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
        label: 'three.direct.tsl-post.zero',
      },
      new Uint8Array([0, 0, 0, 0]),
    );
    if (!created.ok) return 0 as TextureId;
    this.zeroTextureId = created.value;
    return created.value;
  }

  private ensureZeroDepthTexture(): TextureId {
    if (this.zeroDepthTextureId !== undefined) return this.zeroDepthTextureId;
    const created = this.assets.createTexture({
      width: 1,
      height: 1,
      format: TEXTURE_FORMAT_DEPTH32_FLOAT,
      mipLevelCount: 1,
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT,
      label: 'three.direct.tsl-post.zero-depth',
    });
    if (!created.ok) return 0 as TextureId;
    this.zeroDepthTextureId = created.value;
    return created.value;
  }

  private ensureComparisonSampler(): SamplerId {
    if (this.comparisonSamplerId !== undefined) return this.comparisonSamplerId;
    const created = this.assets.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      compare: 'less-equal',
      label: 'three.direct.tsl-post.cmp-sampler',
    });
    if (!created.ok) return 0 as SamplerId;
    this.comparisonSamplerId = created.value;
    return created.value;
  }

  private ensureComparisonSamplerReverseZ(): SamplerId {
    if (this.comparisonSamplerReverseZId !== undefined) return this.comparisonSamplerReverseZId;
    const created = this.assets.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      compare: 'greater-equal',
      label: 'three.direct.tsl-post.cmp-sampler-revz',
    });
    if (!created.ok) return 0 as SamplerId;
    this.comparisonSamplerReverseZId = created.value;
    return created.value;
  }

  private collectReverseZExternalFlatBindings(
    textures: readonly TslPostTextureBinding[],
  ): Set<number> | undefined {
    let out: Set<number> | undefined;
    for (let i = 0; i < textures.length; i++) {
      const tb = textures[i] as TslPostTextureBinding;
      if (tb.source.kind !== 'external-texture') continue;
      const liveTex = tb.source.textureNode?.value ?? tb.source.texture;
      const ext = this.resolveExternalTexture?.(liveTex);
      if (ext?.isDepthTexture === true && ext.isReverseZDepth === true) {
        if (out === undefined) out = new Set<number>();
        out.add(tb.flatBinding);
      }
    }
    return out;
  }

  private resolveReverseZPostShader(
    live: CompiledTslPostPass,
    useMsaa: boolean,
    revFlatBindings: ReadonlySet<number>,
  ): ShaderProgramId | undefined {
    if (live.plan.kind !== 'wgsl-builder') return undefined;
    const sortedKey = Array.from(revFlatBindings)
      .sort((a, b) => a - b)
      .join(',');
    const cacheKey = `${useMsaa ? 'm' : 'b'}:${sortedKey}`;
    const existing = live.reverseZShaderCache?.get(cacheKey);
    if (existing !== undefined) return existing;

    const baseWgsl = useMsaa ? live.plan.wgslMsaa : live.plan.wgsl;
    const baseShaderId = useMsaa ? live.shaderMsaaId : live.shaderId;
    if (baseWgsl === undefined || baseShaderId === undefined) return undefined;

    const extDepthVars = resolveFlattenedDepthVarNames(baseWgsl, revFlatBindings);
    const fixedWgsl = restoreStandardZInWgsl(baseWgsl, {
      depthValueVars: extDepthVars,
      shadowCompareVars: extDepthVars,
    });
    let resolvedId = baseShaderId;
    if (fixedWgsl !== baseWgsl) {
      const reg = this.assets.registerShaderProgram({
        code: fixedWgsl,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [live.gpuFormat],
        label: `${live.plan.name}.${useMsaa ? 'msaa.' : ''}revz`,
      });
      if (!reg.ok) return undefined;
      resolvedId = reg.value;
      this.activeProgram?.handles.shaderIds.push(resolvedId);
    }
    if (live.reverseZShaderCache === undefined) {
      live.reverseZShaderCache = new Map();
    }
    live.reverseZShaderCache.set(cacheKey, resolvedId);
    return resolvedId;
  }

  private ensureSmaaResources(gpuFormat: GPUTextureFormat): SmaaGpuResources | undefined {
    const existing = this.smaaResourcesByFormat.get(gpuFormat);
    if (existing !== undefined) return existing;
    const created = createSmaaGpuResources(this.assets, gpuFormat);
    if (!created.ok) return undefined;
    this.smaaResourcesByFormat.set(gpuFormat, created.value);
    return created.value;
  }

  private ensureGtaoResources(gpuFormat: GPUTextureFormat): GtaoGpuResources | undefined {
    const existing = this.gtaoResourcesByFormat.get(gpuFormat);
    if (existing !== undefined) return existing;
    const created = createGtaoGpuResources(this.assets, gpuFormat, this.hdrFormat);
    if (!created.ok) return undefined;
    this.gtaoResourcesByFormat.set(gpuFormat, created.value);
    return created.value;
  }

  private ensureBloomResources(gpuFormat: GPUTextureFormat): TslBloomGpuResources | undefined {
    const existing = this.bloomResourcesByFormat.get(gpuFormat);
    if (existing !== undefined) return existing;
    const created = createTslBloomGpuResources(this.assets, gpuFormat);
    if (!created.ok) return undefined;
    this.bloomResourcesByFormat.set(gpuFormat, created.value);
    return created.value;
  }

  private resolveGpuFormat(fmt: TslPostPassPlan['format']): GPUTextureFormat {
    if (fmt === 'output') return this.outputFormat;
    if (fmt === 'ldr') return 'rgba8unorm';
    return this.hdrFormat;
  }

  private compileScenePassDraws(
    plan: Extract<TslPostPassPlan, { readonly kind: 'scene-pass' }>,
    gpuFormat: GPUTextureFormat,
  ): readonly CompiledTslSceneDraw[] | undefined {
    const out: CompiledTslSceneDraw[] = [];
    for (let d = 0; d < plan.draws.length; d++) {
      const drawPlan = plan.draws[d] as TslPostSceneDrawPlan;
      const reg = this.assets.registerShaderProgram({
        code: drawPlan.compiled.wgsl,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
        colorFormats: [gpuFormat],
        label: `${plan.name}.draw-${d}`,
      });
      if (!reg.ok) return undefined;
      let shaderMsaaId: ShaderProgramId | undefined;
      if (drawPlan.compiledMsaa !== undefined) {
        const regMsaa = this.assets.registerShaderProgram({
          code: drawPlan.compiledMsaa.wgsl,
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_main',
          layoutFamilyId: 0,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
          colorFormats: [gpuFormat],
          label: `${plan.name}.draw-${d}.msaa`,
        });
        if (!regMsaa.ok) return undefined;
        shaderMsaaId = regMsaa.value;
      }
      out.push({
        plan: drawPlan,
        shaderId: reg.value,
        ...(shaderMsaaId === undefined ? {} : { shaderMsaaId }),
        instCapacityBytes: 0,
        instCount: -1,
        instVersions: [],
      });
    }
    return out;
  }

  private compileWgslPostPass(
    p: Exclude<
      TslPostPassPlan,
      { readonly kind: 'scene-pass' | 'builtin-smaa' | 'builtin-gtao' | 'builtin-bloom' }
    >,
    gpuFormat: GPUTextureFormat,
  ): CompiledTslPostPass | undefined {
    const reg = this.assets.registerShaderProgram({
      code: p.wgsl,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [gpuFormat],
      label: p.name,
    });
    if (!reg.ok) return undefined;

    let shaderMsaaId: ShaderProgramId | undefined;
    const wgslMsaa = p.kind === 'builtin-fxaa' ? undefined : p.wgslMsaa;
    if (wgslMsaa !== undefined) {
      const regMsaa = this.assets.registerShaderProgram({
        code: wgslMsaa,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [gpuFormat],
        label: `${p.name}.msaa`,
      });
      if (!regMsaa.ok) return undefined;
      shaderMsaaId = regMsaa.value;
    }

    return {
      plan: p,
      gpuFormat,
      shaderId: reg.value,
      ...(shaderMsaaId === undefined ? {} : { shaderMsaaId }),
    };
  }

  private compilePostPass(
    p: TslPostPassPlan,
    gpuFormat: GPUTextureFormat,
  ): CompiledTslPostPass | undefined {
    if (p.kind === 'scene-pass') {
      const sceneDraws = this.compileScenePassDraws(p, gpuFormat);
      if (sceneDraws === undefined) return undefined;
      return { plan: p, gpuFormat, shaderId: 0 as ShaderProgramId, sceneDraws };
    }
    if (p.kind === 'builtin-smaa') {
      const smaaResources = this.ensureSmaaResources(gpuFormat);
      if (smaaResources === undefined) return undefined;
      return { plan: p, gpuFormat, shaderId: 0 as ShaderProgramId, smaaResources };
    }
    if (p.kind === 'builtin-gtao') {
      const gtaoResources = this.ensureGtaoResources(gpuFormat);
      if (gtaoResources === undefined) return undefined;
      return { plan: p, gpuFormat, shaderId: 0 as ShaderProgramId, gtaoResources };
    }
    if (p.kind === 'builtin-bloom') {
      const bloomResources = this.ensureBloomResources(gpuFormat);
      if (bloomResources === undefined) return undefined;
      return { plan: p, gpuFormat, shaderId: 0 as ShaderProgramId, bloomResources };
    }
    return this.compileWgslPostPass(p, gpuFormat);
  }

  private destroyProgramHandles(programId: number): void {
    const handles = this.liveProgramHandles.get(programId);
    if (handles === undefined) return;
    this.liveProgramHandles.delete(programId);
    for (let i = 0; i < handles.shaderIds.length; i++) {
      this.assets.destroyShaderProgram(handles.shaderIds[i] as ShaderProgramId);
    }
    for (const bufId of handles.instBuffers) {
      this.assets.destroyBuffer(bufId);
    }
    handles.shaderIds.length = 0;
    handles.instBuffers.clear();
  }

  /** Number of currently live compiled TSL post-processing programs owning GPU shaders/buffers. */
  get liveProgramCount(): number {
    return this.liveProgramHandles.size;
  }

  /**
   * Immediately evicts a `RenderPipeline` plan and destroys its GPU shaders & instance buffers.
   * Returns `true` when the evicted plan was currently active (caller should invalidate RenderGraph).
   */
  evictPlan(plan: DirectTslPostGraphPlan): boolean {
    if (this.disposed) return false;
    const token = this.gcTokens.get(plan);
    if (token !== undefined) {
      this.gcRegistry?.unregister(token);
      this.gcTokens.delete(plan);
    }
    const program = this.programCache.get(plan);
    this.programCache.delete(plan);
    let wasActive = false;
    if (this.activeProgram !== undefined && this.activeProgram.plan === plan) {
      this.activeProgram = undefined;
      this.installedKey = undefined;
      this.liveCamera = undefined;
      wasActive = true;
    }
    if (program !== undefined) {
      this.destroyProgramHandles(program.id);
    }
    return wasActive;
  }

  private collectPassShaderIds(passes: readonly CompiledTslPostPass[]): ShaderProgramId[] {
    const ids: ShaderProgramId[] = [];
    for (let i = 0; i < passes.length; i++) {
      const p = passes[i] as CompiledTslPostPass;
      if ((p.shaderId as number) !== 0) ids.push(p.shaderId);
      if (p.shaderMsaaId !== undefined && (p.shaderMsaaId as number) !== 0) {
        ids.push(p.shaderMsaaId);
      }
      if (p.sceneDraws !== undefined) {
        for (let d = 0; d < p.sceneDraws.length; d++) {
          const draw = p.sceneDraws[d] as CompiledTslSceneDraw;
          if ((draw.shaderId as number) !== 0) ids.push(draw.shaderId);
          if (draw.shaderMsaaId !== undefined && (draw.shaderMsaaId as number) !== 0) {
            ids.push(draw.shaderMsaaId);
          }
        }
      }
    }
    return ids;
  }

  private compileProgram(plan: DirectTslPostGraphPlan): CompiledTslPostProgram | undefined {
    const cached = this.programCache.get(plan);
    if (cached !== undefined) return cached;

    const compiledPasses: CompiledTslPostPass[] = [];
    let usesZero = false;
    let usesDepth = false;
    for (let i = 0; i < plan.passes.length; i++) {
      const p = plan.passes[i] as TslPostPassPlan;
      const gpuFormat = this.resolveGpuFormat(p.format);
      for (let k = 0; k < p.inputs.length; k++) {
        const src = p.inputs[k] as TslPostTextureSource;
        if (src.kind === 'zero' || src.kind === 'external-texture') usesZero = true;
        if (src.kind === 'scene-depth') usesDepth = true;
      }
      const compiled = this.compilePostPass(p, gpuFormat);
      if (compiled === undefined) {
        for (const id of this.collectPassShaderIds(compiledPasses)) {
          this.assets.destroyShaderProgram(id);
        }
        return undefined;
      }
      compiledPasses.push(compiled);
    }
    const id = this.nextProgramId++;
    const handles: TslPostProgramGpuHandles = {
      shaderIds: this.collectPassShaderIds(compiledPasses),
      instBuffers: new Set<BufferId>(),
    };
    const program: CompiledTslPostProgram = {
      id,
      plan,
      passes: compiledPasses,
      usesZero,
      usesDepth,
      handles,
    };
    this.programCache.set(plan, program);
    this.liveProgramHandles.set(id, handles);
    if (this.gcRegistry !== undefined) {
      const token = {};
      this.gcTokens.set(plan, token);
      this.gcRegistry.register(plan, id, token);
    }
    return program;
  }

  /**
   * Updates live post-processing graph state before frame submission.
   * Returns `{ enabled, topologyChanged }` so the host invalidates the RenderGraph only on change.
   */
  sync(
    plan: DirectTslPostGraphPlan | undefined,
    camera: Camera,
    toneMapping: ToneMapping,
    exposure: number,
  ): { readonly enabled: boolean; readonly topologyChanged: boolean } {
    if (plan === undefined) {
      const changed = this.installedKey !== undefined;
      this.activeProgram = undefined;
      this.installedKey = undefined;
      this.liveCamera = undefined;
      return { enabled: false, topologyChanged: changed };
    }
    const program = this.compileProgram(plan);
    if (program === undefined) {
      const changed = this.installedKey !== undefined;
      this.activeProgram = undefined;
      this.installedKey = undefined;
      this.liveCamera = undefined;
      return { enabled: false, topologyChanged: changed };
    }
    this.liveCamera = camera;
    this.toneMapping = toneMapping;
    this.exposure = Number.isFinite(exposure) ? exposure : 1.0;

    const topologyChanged = this.installedKey !== plan.key || this.activeProgram !== program;
    this.activeProgram = program;
    this.installedKey = plan.key;
    return { enabled: true, topologyChanged };
  }

  private bindPostTextureSlot(
    bind: WgslFlatBinding,
    src: TslPostTextureSource | undefined,
    b: BindingSetBuilder,
    res: KernelGraphFrameResources,
    gt: TslPostGraphTargets,
  ): void {
    if (src !== undefined && src.kind === 'external-texture') {
      const liveTex = src.textureNode?.value ?? src.texture;
      const ext = this.resolveExternalTexture?.(liveTex);
      if (bind.isDepthTexture === true) {
        const depthId =
          ext !== undefined && ext.isDepthTexture === true
            ? ext.textureId
            : this.ensureZeroDepthTexture();
        b.bindTextureView(bind.flatBinding, depthId, { aspect: 'depth-only' });
        return;
      }
      if (ext !== undefined) {
        b.bindTexture(bind.flatBinding, ext.textureId);
        return;
      }
    }
    if (bind.isDepthTexture === true) {
      const depthHandle = src !== undefined ? resolveGraphTextureHandle(src, gt) : undefined;
      if (depthHandle !== undefined && depthHandle === gt.depthView) {
        res.bindTexture(b, bind.flatBinding, depthHandle);
        return;
      }
      b.bindTextureView(bind.flatBinding, this.ensureZeroDepthTexture(), { aspect: 'depth-only' });
      return;
    }
    const handle =
      src !== undefined ? resolveGraphTextureHandle(src, gt) : (gt.zeroHandle ?? gt.sceneColor);
    res.bindTexture(b, bind.flatBinding, handle ?? gt.zeroHandle ?? gt.sceneColor);
  }

  private prepareWgslBuilderPass(
    live: CompiledTslPostPass,
    compiled: CompiledWgslFullscreenPass,
    textureBindings: readonly TslPostTextureBinding[],
    scale: number,
    useMsaa: boolean,
    destination: KernelGraphTextureHandle,
    frame: KernelStandardPipelineFrame,
    res: KernelGraphFrameResources,
    gt: TslPostGraphTargets,
  ): { readonly bgId: number; readonly shaderOverrideId?: ShaderProgramId | undefined } {
    // Fragment position is measured in destination pixels, even when the scene
    // and intermediate post textures render at a lower resolution.
    const surface =
      destination.origin === 'surface' ? this.kernel.getWindowPhysicalSize?.() : undefined;
    const width = surface?.ok ? surface.value[0] : 0;
    const height = surface?.ok ? surface.value[1] : 0;
    if (width > 0 && height > 0) {
      compiled.host.setViewport(width, height);
    } else {
      compiled.host.setViewport(
        Math.max(1, Math.round(frame.width * scale)),
        Math.max(1, Math.round(frame.height * scale)),
      );
    }
    compiled.host.setToneMapping(this.toneMapping, this.exposure);
    updateWgslFrame(compiled, this.liveCamera);
    const revFlatBindings = this.collectReverseZExternalFlatBindings(textureBindings);
    const shaderOverrideId =
      revFlatBindings !== undefined
        ? this.resolveReverseZPostShader(live, useMsaa, revFlatBindings)
        : undefined;
    const bgId = this.bindPostResources(
      compiled.bindings,
      textureBindings,
      frame,
      res,
      gt,
      -1,
      undefined,
      revFlatBindings !== undefined,
    );
    return { bgId, shaderOverrideId };
  }

  private ensureSceneDrawInstBuffer(
    entry: CompiledTslSceneDraw,
    compiled: CompiledWgslSceneDraw,
    instanceCount: number,
  ): BufferId | undefined {
    const slots = compiled.instancedSlots;
    if (slots.length === 0 || compiled.instancedStorageBinding < 0) return undefined;
    let dirty = entry.instBufferId === undefined || entry.instCount !== instanceCount;
    if (!dirty) {
      for (let s = 0; s < slots.length; s++) {
        const attr = slots[s]?.attr;
        const ver = attr?.data?.version ?? attr?.version ?? 0;
        if (entry.instVersions[s] !== ver) {
          dirty = true;
          break;
        }
      }
    }
    if (!dirty && entry.instBufferId !== undefined) return entry.instBufferId;
    const packed = packSceneDrawInstancedData(compiled, instanceCount, entry.instScratch);
    entry.instScratch = packed;
    const neededBytes = Math.max(16, instanceCount * slots.length * 16);
    const bytes = new Uint8Array(packed.buffer, packed.byteOffset, neededBytes);
    if (entry.instBufferId === undefined || entry.instCapacityBytes < neededBytes) {
      if (entry.instBufferId !== undefined) {
        this.activeProgram?.handles.instBuffers.delete(entry.instBufferId);
        this.assets.destroyBuffer(entry.instBufferId);
      }
      const created = this.assets.createBuffer(
        {
          size: neededBytes,
          usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
          label: 'three.direct.tsl-post.scene-inst',
        },
        bytes,
      );
      if (!created.ok) return undefined;
      entry.instBufferId = created.value;
      entry.instCapacityBytes = neededBytes;
      this.activeProgram?.handles.instBuffers.add(created.value);
    } else {
      const upd = this.assets.writeBuffer(entry.instBufferId, 0, bytes);
      if (!upd.ok) return undefined;
    }
    entry.instCount = instanceCount;
    entry.instVersions.length = slots.length;
    for (let s = 0; s < slots.length; s++) {
      const attr = slots[s]?.attr;
      entry.instVersions[s] = attr?.data?.version ?? attr?.version ?? 0;
    }
    return entry.instBufferId;
  }

  private bindPostResources(
    bindings: readonly WgslFlatBinding[],
    textures: readonly TslPostTextureBinding[],
    frame: KernelStandardPipelineFrame,
    res: KernelGraphFrameResources,
    gt: TslPostGraphTargets,
    instancedStorageBinding = -1,
    instBufId?: BufferId,
    useReverseZCmp = false,
  ): BindingSetId {
    const b = res.beginBindingSet();
    let texCursor = 0;
    for (let i = 0; i < bindings.length; i++) {
      const bind = bindings[i] as WgslFlatBinding;
      if (bind.kind === 'sampler') {
        b.bindSampler(bind.flatBinding, frame.postSampler);
      } else if (bind.kind === 'comparison-sampler') {
        b.bindSampler(
          bind.flatBinding,
          useReverseZCmp ? this.ensureComparisonSamplerReverseZ() : this.ensureComparisonSampler(),
        );
      } else if (bind.kind === 'uniforms-group' || bind.kind === 'uniform-buffer') {
        bindWgslUniform(bind, b, res);
      } else {
        this.bindPostTextureSlot(bind, textures[texCursor++]?.source, b, res, gt);
      }
    }
    if (instancedStorageBinding >= 0 && instBufId !== undefined) {
      b.bindBuffer(instancedStorageBinding, instBufId);
    }
    return b.finish();
  }

  private prepareSingleSceneDraw(
    plan: Extract<TslPostPassPlan, { readonly kind: 'scene-pass' }>,
    entry: CompiledTslSceneDraw,
    activeCam: Camera,
    passW: number,
    passH: number,
    isMsaa: boolean,
    frame: KernelStandardPipelineFrame,
    res: KernelGraphFrameResources,
    gt: TslPostGraphTargets,
  ): PreparedTslSceneDraw | undefined {
    const useMsaa =
      isMsaa && entry.shaderMsaaId !== undefined && entry.plan.compiledMsaa !== undefined;
    const compiled = useMsaa
      ? (entry.plan.compiledMsaa as CompiledWgslSceneDraw)
      : entry.plan.compiled;
    const texBinds = useMsaa
      ? (entry.plan.textureBindingsMsaa ?? entry.plan.textureBindings)
      : entry.plan.textureBindings;
    if (!compiled.mesh.visible) return undefined;
    const instanceCount = getInstancedMeshCount(compiled.mesh, compiled.isInstanced);
    if (instanceCount <= 0) return undefined;
    const meshInfo = this.resolveExternalMesh?.(compiled.geometry);
    if (meshInfo === undefined) return undefined;
    const instBufId = this.ensureSceneDrawInstBuffer(entry, compiled, instanceCount);
    if (compiled.instancedStorageBinding >= 0 && instBufId === undefined) return undefined;

    compiled.mesh.modelViewMatrix.multiplyMatrices(
      activeCam.matrixWorldInverse,
      compiled.mesh.matrixWorld,
    );
    compiled.host.setViewport(passW, passH);
    compiled.host.setToneMapping(NoToneMapping, 1.0);
    compiled.frame.scene = plan.scene as never;
    compiled.frame.object = compiled.mesh as never;
    compiled.frame.material = compiled.material as never;
    updateWgslFrame(compiled, activeCam, compiled.updateBeforeNodes);
    const bgId = this.bindPostResources(
      compiled.bindings,
      texBinds,
      frame,
      res,
      gt,
      compiled.instancedStorageBinding,
      instBufId,
    );
    return {
      shaderId: useMsaa ? (entry.shaderMsaaId as ShaderProgramId) : entry.shaderId,
      bgId,
      renderStateBits: compiled.renderStateBits,
      mesh: meshInfo,
      instanceCount,
    };
  }

  private prepareScenePassDraws(
    plan: Extract<TslPostPassPlan, { readonly kind: 'scene-pass' }>,
    sceneDraws: readonly CompiledTslSceneDraw[],
    isMsaa: boolean,
    frame: KernelStandardPipelineFrame,
    res: KernelGraphFrameResources,
    gt: TslPostGraphTargets,
    out: PreparedTslSceneDraw[],
  ): void {
    out.length = 0;
    const passW =
      plan.scale === 1 ? frame.width : Math.max(1, Math.round(frame.width * plan.scale));
    const passH =
      plan.scale === 1 ? frame.height : Math.max(1, Math.round(frame.height * plan.scale));
    const activeCam = this.liveCamera ?? plan.camera;
    if (activeCam.parent === null) {
      activeCam.updateMatrixWorld();
    }
    activeCam.matrixWorldInverse.copy(activeCam.matrixWorld).invert();
    plan.scene.updateMatrixWorld();
    for (let d = 0; d < sceneDraws.length; d++) {
      const prepared = this.prepareSingleSceneDraw(
        plan,
        sceneDraws[d] as CompiledTslSceneDraw,
        activeCam,
        passW,
        passH,
        isMsaa,
        frame,
        res,
        gt,
      );
      if (prepared !== undefined) out.push(prepared);
    }
  }

  private tryInstallBuiltinFeaturePass(
    builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
    compiledPass: CompiledTslPostPass,
    idx: number,
    dst: KernelGraphTextureHandle,
    gt: TslPostGraphTargets,
  ): ReturnType<KernelRenderFeature<KernelStandardPipelineFrame>['install']> | undefined {
    if (compiledPass.plan.kind === 'builtin-smaa' && compiledPass.smaaResources !== undefined) {
      const srcRef = resolveGraphTextureHandle(compiledPass.plan.input, gt);
      const srcHandle =
        srcRef !== undefined && srcRef.kind === 'graph-texture' ? srcRef : gt.sceneColor;
      return installSmaaPasses(builder, {
        prefix: `three.direct.tsl-post.smaa-${idx}`,
        source: srcHandle,
        destination: dst,
        resources: compiledPass.smaaResources,
        scale: compiledPass.plan.scale,
      });
    }
    if (compiledPass.plan.kind === 'builtin-gtao' && compiledPass.gtaoResources !== undefined) {
      const gtaoPlan = compiledPass.plan;
      return installGtaoPasses<KernelStandardPipelineFrame>(builder, {
        prefix: `three.direct.tsl-post.gtao-${idx}`,
        depthView: gt.depthView ?? gt.sceneColor,
        normalTexture: gt.gbufNormal,
        fallbackTexture: gt.sceneColor,
        destination: dst,
        resources: compiledPass.gtaoResources,
        config: {
          radius: gtaoPlan.radius,
          thickness: gtaoPlan.thickness,
          intensity: gtaoPlan.intensity,
          scale: gtaoPlan.scale,
          normalEncoding: this.activeProgram?.plan.gbufferNormalMode,
        },
        getProjection: (frame) => frame.camera.proj,
        getView: (frame) => frame.camera.view,
        getScreenSize: (frame) => [frame.width, frame.height],
        isMsaaDepth: (frame) => frame.sampleCount === 4,
      });
    }
    if (compiledPass.plan.kind === 'builtin-bloom' && compiledPass.bloomResources !== undefined) {
      const bloomPlan = compiledPass.plan;
      const srcRef = resolveGraphTextureHandle(bloomPlan.input, gt);
      const srcHandle =
        srcRef !== undefined && srcRef.kind === 'graph-texture' ? srcRef : gt.sceneColor;
      return installTslBloomPasses(builder, {
        prefix: `three.direct.tsl-post.bloom-${idx}`,
        source: srcHandle,
        destination: dst,
        resources: compiledPass.bloomResources,
        bloomNode: bloomPlan.bloomNode,
        scale: bloomPlan.scale,
      });
    }
    return undefined;
  }

  private formatPostPassName(plan: CompiledTslPostPass['plan'], idx: number): string {
    const tag = plan.debugLabel ? `(${plan.debugLabel})` : '';
    if (plan.kind === 'builtin-fxaa') return `three.direct.tsl-post.fxaa-${idx}${tag}`;
    if (plan.kind === 'builtin-mrt-remap') return `three.direct.tsl-post.mrt-remap-${idx}${tag}`;
    if (plan.kind === 'scene-pass') return `three.direct.tsl-post.scene-${idx}${tag}`;
    return `three.direct.tsl-post.pass-${idx}${tag}`;
  }

  private installPasses(
    builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
    targets: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[1],
  ): ReturnType<KernelRenderFeature<KernelStandardPipelineFrame>['install']> {
    const prog = this.activeProgram;
    // Read `targets.currentColor` so `'after-transparent'` features (e.g. `scene.fogNode` and
    // volumetric fog) feed directly into TSL `RenderPipeline` `scenePass` color output.
    const sceneColor = targets.currentColor ?? targets.sceneColor;
    const outputTarget = targets.outputTarget;
    if (prog === undefined || sceneColor === undefined || outputTarget === undefined) {
      return ok(undefined);
    }
    const depthView =
      prog.usesDepth && targets.sceneDepth !== undefined
        ? builder.view(targets.sceneDepth, { aspect: 'depth-only' })
        : undefined;
    let zeroHandle: KernelGraphTextureHandle | undefined;
    if (prog.usesZero) {
      const zRes = builder.importTexture(
        'three.direct.tsl-post.zero',
        { format: 'rgba8unorm', width: 1, height: 1 },
        () => this.ensureZeroTexture(),
      );
      if (!zRes.ok) return zRes;
      zeroHandle = zRes.value;
    }

    const passHandles: KernelGraphTextureHandle[] = [];
    const gt: TslPostGraphTargets = {
      sceneColor,
      depthView,
      passHandles,
      zeroHandle,
      gbufNormal: targets.extras?.gbufNormal,
      gbufDiffuse: targets.extras?.gbufDiffuse,
      gbufMetalRough: targets.extras?.gbufMetalRough,
      gbufRoughness: targets.extras?.gbufRoughness,
    };
    const lastIdx = prog.passes.length - 1;
    for (let i = 0; i < prog.passes.length; i++) {
      const idx = i;
      const compiledPass = prog.passes[idx] as CompiledTslPostPass;
      let dst: KernelGraphTextureHandle;
      if (idx === lastIdx) {
        dst = outputTarget;
      } else {
        const texRes = builder.createTexture(`three.direct.tsl-post.rt-${idx}`, {
          format: compiledPass.gpuFormat,
          ...(compiledPass.plan.scale !== 1 ? { scale: compiledPass.plan.scale } : {}),
        });
        if (!texRes.ok) return texRes;
        dst = texRes.value;
      }
      passHandles.push(dst);

      const builtinRes = this.tryInstallBuiltinFeaturePass(builder, compiledPass, idx, dst, gt);
      if (builtinRes !== undefined) {
        if (!builtinRes.ok) return builtinRes;
        continue;
      }

      const readHandles: KernelGraphTextureRef[] = [];
      for (let k = 0; k < compiledPass.plan.inputs.length; k++) {
        const h = resolveGraphTextureHandle(
          compiledPass.plan.inputs[k] as TslPostTextureSource,
          gt,
        );
        if (h !== undefined && !readHandles.includes(h)) readHandles.push(h);
      }

      let bgId = 0;
      let shaderOverrideId: ShaderProgramId | undefined;
      const preparedSceneDraws: PreparedTslSceneDraw[] = [];
      const clearColor: readonly [number, number, number, number] =
        compiledPass.plan.kind === 'scene-pass' ? [0, 0, 0, 0] : [0, 0, 0, 1];
      const passName = this.formatPostPassName(compiledPass.plan, idx);
      const passRes = builder.addRasterPass(passName, {
        reads: readHandles,
        colorAttachments: [{ target: dst, loadOp: 'clear', storeOp: 'store', clearColor }],
        prepare: (frame, res) => {
          const live = this.activeProgram?.passes[idx];
          if (live === undefined) {
            bgId = 0;
            shaderOverrideId = undefined;
            preparedSceneDraws.length = 0;
            return;
          }
          shaderOverrideId = undefined;
          const isMsaa = frame.sampleCount === 4;
          const plan = live.plan;
          if (plan.kind === 'scene-pass') {
            this.prepareScenePassDraws(
              plan,
              live.sceneDraws ?? [],
              isMsaa,
              frame,
              res,
              gt,
              preparedSceneDraws,
            );
            return;
          }
          const useMsaa = live.shaderMsaaId !== undefined && isMsaa;
          if (plan.kind === 'wgsl-builder') {
            const targetCompiled =
              useMsaa && plan.compiledMsaa !== undefined ? plan.compiledMsaa : plan.compiled;
            const targetTexBinds =
              useMsaa && plan.textureBindingsMsaa !== undefined
                ? plan.textureBindingsMsaa
                : plan.textureBindings;
            const prepared = this.prepareWgslBuilderPass(
              live,
              targetCompiled,
              targetTexBinds,
              plan.scale,
              useMsaa,
              dst,
              frame,
              res,
              gt,
            );
            bgId = prepared.bgId;
            shaderOverrideId = prepared.shaderOverrideId;
            return;
          }
          const b = res.beginBindingSet();
          if (plan.kind === 'builtin-fxaa') {
            b.bindSampler(0, frame.postSampler);
            const h = resolveGraphTextureHandle(plan.input, gt);
            res.bindTexture(b, 2, h ?? sceneColor);
          } else if (plan.kind === 'builtin-mrt-remap') {
            res.bindTexture(b, 0, gt.gbufMetalRough ?? gt.zeroHandle ?? sceneColor);
            if (plan.usesDepth) {
              if (gt.depthView !== undefined) {
                res.bindTexture(b, 1, gt.depthView);
              } else {
                b.bindTextureView(1, this.ensureZeroDepthTexture(), { aspect: 'depth-only' });
              }
            }
          }
          bgId = b.finish();
        },
        encode: (pass, frame) => {
          const live = this.activeProgram?.passes[idx];
          if (live === undefined) return;
          if (live.plan.kind === 'scene-pass') {
            for (let d = 0; d < preparedSceneDraws.length; d++) {
              const draw = preparedSceneDraws[d] as PreparedTslSceneDraw;
              pass.setShaderPipeline(draw.shaderId, draw.renderStateBits, 1, 1);
              pass.setBindGroup(0, draw.bgId);
              pass.setVertexBuffer(0, draw.mesh.meshId);
              if (draw.mesh.indexCount > 0) {
                pass.setIndexBuffer(draw.mesh.meshId, draw.mesh.isUint32Index);
                pass.drawIndexed(draw.mesh.indexCount, draw.instanceCount, 0, 0, 0);
              } else {
                pass.draw(draw.mesh.vertexCount, draw.instanceCount, 0, 0);
              }
            }
            return;
          }
          if (bgId === 0) return;
          const isMsaa = live.shaderMsaaId !== undefined && frame.sampleCount === 4;
          const targetShaderId = shaderOverrideId ?? (isMsaa ? live.shaderMsaaId : live.shaderId);
          pass.drawFullscreen(targetShaderId, bgId as BindingSetId);
        },
      });
      if (!passRes.ok) return passRes;
    }

    targets.setCurrentColor?.(outputTarget);
    return ok(undefined);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.zeroTextureId !== undefined) {
      this.assets.destroyTexture(this.zeroTextureId);
      this.zeroTextureId = undefined;
    }
    if (this.zeroDepthTextureId !== undefined) {
      this.assets.destroyTexture(this.zeroDepthTextureId);
      this.zeroDepthTextureId = undefined;
    }
    if (this.comparisonSamplerId !== undefined) {
      this.assets.destroySampler(this.comparisonSamplerId);
      this.comparisonSamplerId = undefined;
    }
    if (this.comparisonSamplerReverseZId !== undefined) {
      this.assets.destroySampler(this.comparisonSamplerReverseZId);
      this.comparisonSamplerReverseZId = undefined;
    }
    for (const programId of Array.from(this.liveProgramHandles.keys())) {
      this.destroyProgramHandles(programId);
    }
    this.liveProgramHandles.clear();
    for (const smaa of this.smaaResourcesByFormat.values()) {
      smaa.dispose();
    }
    this.smaaResourcesByFormat.clear();
    for (const gtao of this.gtaoResourcesByFormat.values()) {
      gtao.dispose();
    }
    this.gtaoResourcesByFormat.clear();
    for (const bloom of this.bloomResourcesByFormat.values()) {
      bloom.dispose();
    }
    this.bloomResourcesByFormat.clear();
    this.activeProgram = undefined;
    this.installedKey = undefined;
    this.liveCamera = undefined;
  }
}
