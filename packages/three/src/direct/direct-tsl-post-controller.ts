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
import type { CompiledWgslFullscreenPass, WgslFlatBinding } from './direct-tsl-wgsl-host';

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
  readonly smaaResources?: SmaaGpuResources | undefined;
  readonly gtaoResources?: GtaoGpuResources | undefined;
  readonly sceneDraws?: readonly CompiledTslSceneDraw[] | undefined;
}

interface CompiledTslPostProgram {
  readonly plan: DirectTslPostGraphPlan;
  readonly passes: readonly CompiledTslPostPass[];
  readonly usesZero: boolean;
  readonly usesDepth: boolean;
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
  private readonly programCache = new Map<string, CompiledTslPostProgram>();
  private readonly smaaResourcesByFormat = new Map<GPUTextureFormat, SmaaGpuResources>();
  private readonly gtaoResourcesByFormat = new Map<GPUTextureFormat, GtaoGpuResources>();
  private readonly ownedInstBuffers: BufferId[] = [];
  private activeProgram: CompiledTslPostProgram | undefined;
  private installedKey: string | undefined;
  private zeroTextureId: TextureId | undefined;
  private zeroDepthTextureId: TextureId | undefined;
  private comparisonSamplerId: SamplerId | undefined;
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
    this.feature = {
      name: TSL_POST_FEATURE_NAME,
      stage: 'post',
      enabled: false,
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
      compare: 'less',
      label: 'three.direct.tsl-post.cmp-sampler',
    });
    if (!created.ok) return 0 as SamplerId;
    this.comparisonSamplerId = created.value;
    return created.value;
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

  private compileProgram(plan: DirectTslPostGraphPlan): CompiledTslPostProgram | undefined {
    const cached = this.programCache.get(plan.key);
    if (cached !== undefined && cached.plan === plan) return cached;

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
      if (p.kind === 'scene-pass') {
        const sceneDraws = this.compileScenePassDraws(p, gpuFormat);
        if (sceneDraws === undefined) return undefined;
        compiledPasses.push({
          plan: p,
          gpuFormat,
          shaderId: 0 as ShaderProgramId,
          sceneDraws,
        });
        continue;
      }
      if (p.kind === 'builtin-smaa') {
        const smaaResources = this.ensureSmaaResources(gpuFormat);
        if (smaaResources === undefined) return undefined;
        compiledPasses.push({
          plan: p,
          gpuFormat,
          shaderId: 0 as ShaderProgramId,
          smaaResources,
        });
        continue;
      }
      if (p.kind === 'builtin-gtao') {
        const gtaoResources = this.ensureGtaoResources(gpuFormat);
        if (gtaoResources === undefined) return undefined;
        compiledPasses.push({
          plan: p,
          gpuFormat,
          shaderId: 0 as ShaderProgramId,
          gtaoResources,
        });
        continue;
      }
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

      compiledPasses.push({
        plan: p,
        gpuFormat,
        shaderId: reg.value,
        ...(shaderMsaaId === undefined ? {} : { shaderMsaaId }),
      });
    }
    const program: CompiledTslPostProgram = {
      plan,
      passes: compiledPasses,
      usesZero,
      usesDepth,
    };
    this.programCache.set(plan.key, program);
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
      return { enabled: false, topologyChanged: changed };
    }
    const program = this.compileProgram(plan);
    if (program === undefined) {
      const changed = this.installedKey !== undefined;
      this.activeProgram = undefined;
      this.installedKey = undefined;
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
      const ext = this.resolveExternalTexture?.(src.texture);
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
    compiled: CompiledWgslFullscreenPass,
    textureBindings: readonly TslPostTextureBinding[],
    scale: number,
    destination: KernelGraphTextureHandle,
    frame: KernelStandardPipelineFrame,
    res: KernelGraphFrameResources,
    gt: TslPostGraphTargets,
  ): number {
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
    if (this.liveCamera !== undefined) {
      compiled.frame.camera = this.liveCamera as never;
    }
    compiled.frame.frameId += 1;
    compiled.frame.renderId += 1;
    for (let i = 0; i < compiled.updateNodes.length; i++) {
      compiled.frame.updateNode(compiled.updateNodes[i] as never);
    }

    const b = res.beginBindingSet();
    let texCursor = 0;
    for (let i = 0; i < compiled.bindings.length; i++) {
      const bind = compiled.bindings[i] as WgslFlatBinding;
      if (bind.kind === 'sampler') {
        b.bindSampler(bind.flatBinding, frame.postSampler);
        continue;
      }
      if (bind.kind === 'comparison-sampler') {
        b.bindSampler(bind.flatBinding, this.ensureComparisonSampler());
        continue;
      }
      if (bind.kind === 'uniforms-group' || bind.kind === 'uniform-buffer') {
        bind.raw.update?.();
        const bytes = bind.bytes;
        if (bytes !== undefined && bytes.byteLength > 0) {
          const slice = res.writeUniform(bytes);
          b.bindUniformSlice(bind.flatBinding, slice.offset, slice.length);
        }
        continue;
      }
      const tb = textureBindings[texCursor++];
      this.bindPostTextureSlot(bind, tb?.source, b, res, gt);
    }
    return b.finish();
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
      this.ownedInstBuffers.push(created.value);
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

  private bindSceneDrawResources(
    compiled: CompiledWgslSceneDraw,
    texBinds: readonly TslPostTextureBinding[],
    instBufId: BufferId | undefined,
    frame: KernelStandardPipelineFrame,
    res: KernelGraphFrameResources,
    gt: TslPostGraphTargets,
  ): BindingSetId {
    const b = res.beginBindingSet();
    let texCursor = 0;
    for (let i = 0; i < compiled.bindings.length; i++) {
      const bind = compiled.bindings[i] as WgslFlatBinding;
      if (bind.kind === 'sampler') {
        b.bindSampler(bind.flatBinding, frame.postSampler);
      } else if (bind.kind === 'comparison-sampler') {
        b.bindSampler(bind.flatBinding, this.ensureComparisonSampler());
      } else if (bind.kind === 'uniforms-group' || bind.kind === 'uniform-buffer') {
        bind.raw.update?.();
        const bytes = bind.bytes;
        if (bytes !== undefined && bytes.byteLength > 0) {
          const slice = res.writeUniform(bytes);
          b.bindUniformSlice(bind.flatBinding, slice.offset, slice.length);
        }
      } else {
        const tb = texBinds[texCursor++];
        this.bindPostTextureSlot(bind, tb?.source, b, res, gt);
      }
    }
    if (compiled.instancedStorageBinding >= 0 && instBufId !== undefined) {
      b.bindBuffer(compiled.instancedStorageBinding, instBufId);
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
    compiled.frame.camera = activeCam as never;
    compiled.frame.scene = plan.scene as never;
    compiled.frame.object = compiled.mesh as never;
    compiled.frame.material = compiled.material as never;
    compiled.frame.frameId += 1;
    compiled.frame.renderId += 1;
    for (let i = 0; i < compiled.updateBeforeNodes.length; i++) {
      compiled.frame.updateBeforeNode(compiled.updateBeforeNodes[i] as never);
    }
    for (let i = 0; i < compiled.updateNodes.length; i++) {
      compiled.frame.updateNode(compiled.updateNodes[i] as never);
    }
    const bgId = this.bindSceneDrawResources(compiled, texBinds, instBufId, frame, res, gt);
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
        },
        getProjection: (frame) => frame.camera.proj,
        getScreenSize: (frame) => [frame.width, frame.height],
        isMsaaDepth: (frame) =>
          frame.camera.sampleCount === 4 && frame.outputTextureIds === undefined,
      });
    }
    return undefined;
  }

  private installPasses(
    builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
    targets: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[1],
  ): ReturnType<KernelRenderFeature<KernelStandardPipelineFrame>['install']> {
    const prog = this.activeProgram;
    const sceneColor = targets.sceneColor;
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
      const preparedSceneDraws: PreparedTslSceneDraw[] = [];
      const clearColor: readonly [number, number, number, number] =
        compiledPass.plan.kind === 'scene-pass' ? [0, 0, 0, 0] : [0, 0, 0, 1];
      const passName =
        compiledPass.plan.kind === 'builtin-fxaa'
          ? `three.direct.tsl-post.fxaa-${idx}`
          : `three.direct.tsl-post.pass-${idx}`;
      const passRes = builder.addRasterPass(passName, {
        reads: readHandles,
        colorAttachments: [{ target: dst, loadOp: 'clear', storeOp: 'store', clearColor }],
        prepare: (frame, res) => {
          const live = this.activeProgram?.passes[idx];
          if (live === undefined) {
            bgId = 0;
            preparedSceneDraws.length = 0;
            return;
          }
          const isMsaa = frame.camera.sampleCount === 4 && frame.outputTextureIds === undefined;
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
            bgId = this.prepareWgslBuilderPass(
              targetCompiled,
              targetTexBinds,
              plan.scale,
              dst,
              frame,
              res,
              gt,
            );
            return;
          }
          const b = res.beginBindingSet();
          if (plan.kind === 'builtin-fxaa') {
            b.bindSampler(0, frame.postSampler);
            const h = resolveGraphTextureHandle(plan.input, gt);
            res.bindTexture(b, 2, h ?? sceneColor);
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
          const isMsaa =
            live.shaderMsaaId !== undefined &&
            frame.camera.sampleCount === 4 &&
            frame.outputTextureIds === undefined;
          pass.drawFullscreen(isMsaa ? live.shaderMsaaId : live.shaderId, bgId as BindingSetId);
        },
      });
      if (!passRes.ok) return passRes;
    }

    targets.setCurrentColor?.(outputTarget);
    return ok(undefined);
  }

  dispose(): void {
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
    for (let i = 0; i < this.ownedInstBuffers.length; i++) {
      this.assets.destroyBuffer(this.ownedInstBuffers[i] as BufferId);
    }
    this.ownedInstBuffers.length = 0;
    for (const smaa of this.smaaResourcesByFormat.values()) {
      smaa.dispose();
    }
    this.smaaResourcesByFormat.clear();
    for (const gtao of this.gtaoResourcesByFormat.values()) {
      gtao.dispose();
    }
    this.gtaoResourcesByFormat.clear();
    this.programCache.clear();
    this.activeProgram = undefined;
    this.installedKey = undefined;
  }
}
