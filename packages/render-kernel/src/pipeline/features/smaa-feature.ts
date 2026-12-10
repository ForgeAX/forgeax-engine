// SMAA 1x Medium KernelRenderFeature (Luma/Color Edge Detection with Stencil Write ->
// Stencil-Masked Area/Search LUT Weight Calculation -> Neighborhood Blending).
// Publishes `targets.extras['smaa-weights']` on the linear-LDR seam so `standard-graph.ts`
// can fuse final `smaa-blend` into `standard-output-v2.wgsl` `fs_smaa_encode` (preserving
// Display-P3, grain, UNORM8 dither, and premultiplied alpha), while retaining a safe
// standalone blend fallback when invoked without the `standard-output-v2` blend hook.

import {
  SMAA_BLEND_ENCODE_WGSL,
  SMAA_BLEND_PASS_WGSL,
  SMAA_EDGES_WGSL,
  SMAA_WEIGHTS_WGSL,
} from '@forgeax/engine-shader';
import { COLOR_DOMAIN_LINEAR_LDR } from '../../command-stream.js';
import type { KernelAssetApi } from '../../contract.js';
import { TEXTURE_FORMAT_R8_UNORM, TEXTURE_FORMAT_RG8_UNORM } from '../../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../../graph/types.js';
import type { BindingSetId, SamplerId, ShaderProgramId, TextureId } from '../../handles.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import {
  buildSmaaLookupData,
  SMAA_AREA_HEIGHT,
  SMAA_AREA_WIDTH,
  SMAA_SEARCH_HEIGHT,
  SMAA_SEARCH_WIDTH,
} from './smaa-lut.js';

const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_COPY_DST = 0x02;

const SMAA_EDGES_LABEL = 'smaa-edges';

export { SMAA_EDGES_LABEL as SMAA_EDGES_PASS };

const SMAA_WEIGHTS_LABEL = 'smaa-weights';

export { SMAA_WEIGHTS_LABEL as SMAA_WEIGHTS_PASS };

const SMAA_BLEND_LABEL = 'smaa-blend';

export { SMAA_BLEND_LABEL as SMAA_BLEND_PASS };

/** Frozen cross-stream extras key published by SMAA on the linear-LDR seam for `fs_smaa_encode`. */
const SMAA_WEIGHTS_EXTRA_SLOT = 'smaa-weights';

export { SMAA_WEIGHTS_EXTRA_SLOT as SMAA_WEIGHTS_EXTRA_KEY };

/** Extras signal set by `standard-graph.ts` when `standard-output-v2` owns `smaa-blend`. */
const SMAA_DEFER_BLEND_EXTRA_SLOT = 'smaa-defer-blend';

export { SMAA_DEFER_BLEND_EXTRA_SLOT as SMAA_DEFER_BLEND_EXTRA_KEY };

/** Extras signal set by `standard-output-v2` when barrel-distortion or LDR readback requires inline `smaa-blend`. */
const SMAA_FORCE_INLINE_BLEND_EXTRA_SLOT = 'smaa-force-inline-blend';

export { SMAA_FORCE_INLINE_BLEND_EXTRA_SLOT as SMAA_FORCE_INLINE_BLEND_EXTRA_KEY };

export interface SmaaGpuResources {
  readonly areaTexture: TextureId;
  readonly searchTexture: TextureId;
  readonly linearSampler: SamplerId;
  readonly edgesShader: ShaderProgramId;
  readonly weightsShader: ShaderProgramId;
  readonly blendShader: ShaderProgramId;
  readonly linearBlendShader: ShaderProgramId;
  readonly encodeBlendShader: ShaderProgramId;
  readonly outputFormat: GPUTextureFormat;
  readonly linearLdrFormat: GPUTextureFormat;
  ensureBlendShader(): Result<ShaderProgramId, KernelError>;
  ensureLinearBlendShader(): Result<ShaderProgramId, KernelError>;
  ensureEncodeBlendShader(): Result<ShaderProgramId, KernelError>;
  dispose(): void;
}

export interface SmaaGpuResourcesOptions {
  /** When `true`, skips eager standalone blend shader compilation (compiles lazily only if needed). */
  readonly deferBlend?: boolean | undefined;
}

/**
 * Allocates persistent SMAA 1x Medium LUT textures (Area 80x80 RG8, Search 66x33 R8),
 * linear clamp sampler, and stencil-aware fullscreen shader programs.
 */
export function createSmaaGpuResources(
  assets: KernelAssetApi,
  outputFormat: GPUTextureFormat = 'rgba8unorm',
  linearLdrFormat: GPUTextureFormat = 'rgba16float',
  options: SmaaGpuResourcesOptions = {},
): Result<SmaaGpuResources, KernelError> {
  const lut = buildSmaaLookupData();
  const createdShaders: ShaderProgramId[] = [];
  let areaTexture: TextureId | undefined;
  let searchTexture: TextureId | undefined;
  let linearSampler: SamplerId | undefined;

  const cleanup = (): void => {
    for (const sid of createdShaders) assets.destroyShaderProgram(sid);
    createdShaders.length = 0;
    if (linearSampler !== undefined) assets.destroySampler(linearSampler);
    if (searchTexture !== undefined) assets.destroyTexture(searchTexture);
    if (areaTexture !== undefined) assets.destroyTexture(areaTexture);
  };

  const registerShader = (
    desc: Parameters<KernelAssetApi['registerShaderProgram']>[0],
  ): Result<ShaderProgramId, KernelError> => {
    const res = assets.registerShaderProgram(desc);
    if (res.ok) createdShaders.push(res.value);
    else cleanup();
    return res;
  };

  const areaRes = assets.createTexture(
    {
      width: SMAA_AREA_WIDTH,
      height: SMAA_AREA_HEIGHT,
      format: TEXTURE_FORMAT_RG8_UNORM,
      mipLevelCount: 1,
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
      label: 'kernel.smaa.area',
    },
    lut.area,
  );
  if (!areaRes.ok) return areaRes;
  areaTexture = areaRes.value;

  const searchRes = assets.createTexture(
    {
      width: SMAA_SEARCH_WIDTH,
      height: SMAA_SEARCH_HEIGHT,
      format: TEXTURE_FORMAT_R8_UNORM,
      mipLevelCount: 1,
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
      label: 'kernel.smaa.search',
    },
    lut.search,
  );
  if (!searchRes.ok) {
    cleanup();
    return searchRes;
  }
  searchTexture = searchRes.value;

  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: 'kernel.smaa.sampler',
  });
  if (!samplerRes.ok) {
    cleanup();
    return samplerRes;
  }
  linearSampler = samplerRes.value;

  const edgesRes = registerShader({
    code: SMAA_EDGES_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rg8unorm'],
    depthStencil: {
      format: 'depth24plus-stencil8',
      depthWriteEnabled: false,
      depthCompare: 'always',
      stencilFront: { compare: 'always', passOp: 'replace' },
      stencilBack: { compare: 'always', passOp: 'replace' },
    },
    label: 'kernel.smaa.edges',
  });
  if (!edgesRes.ok) return edgesRes;

  const weightsRes = registerShader({
    code: SMAA_WEIGHTS_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba8unorm'],
    depthStencil: {
      format: 'depth24plus-stencil8',
      depthWriteEnabled: false,
      depthCompare: 'always',
      stencilFront: { compare: 'equal', passOp: 'keep' },
      stencilBack: { compare: 'equal', passOp: 'keep' },
    },
    label: 'kernel.smaa.weights',
  });
  if (!weightsRes.ok) return weightsRes;

  const registerLazyShader = (
    desc: Parameters<KernelAssetApi['registerShaderProgram']>[0],
  ): Result<ShaderProgramId, KernelError> => {
    const res = assets.registerShaderProgram(desc);
    if (res.ok) createdShaders.push(res.value);
    return res;
  };

  let blendShaderId: ShaderProgramId | undefined;
  let linearBlendShaderId: ShaderProgramId | undefined;
  let encodeBlendShaderId: ShaderProgramId | undefined;

  const ensureBlendShader = (): Result<ShaderProgramId, KernelError> => {
    if (blendShaderId !== undefined) return ok(blendShaderId);
    const res = registerLazyShader({
      code: SMAA_BLEND_PASS_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [outputFormat],
      label: 'kernel.smaa.blend',
    });
    if (res.ok) blendShaderId = res.value;
    return res;
  };

  const ensureLinearBlendShader = (): Result<ShaderProgramId, KernelError> => {
    if (linearBlendShaderId !== undefined) return ok(linearBlendShaderId);
    const res = registerLazyShader({
      code: SMAA_BLEND_PASS_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [linearLdrFormat],
      label: 'kernel.smaa.blend-linear',
    });
    if (res.ok) linearBlendShaderId = res.value;
    return res;
  };

  const ensureEncodeBlendShader = (): Result<ShaderProgramId, KernelError> => {
    if (encodeBlendShaderId !== undefined) return ok(encodeBlendShaderId);
    const res = registerLazyShader({
      code: SMAA_BLEND_ENCODE_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_smaa_encode',
      layoutFamilyId: 0,
      colorFormats: [outputFormat],
      label: 'kernel.smaa.blend-encode',
    });
    if (res.ok) encodeBlendShaderId = res.value;
    return res;
  };

  if (options.deferBlend !== true) {
    const blendRes = ensureBlendShader();
    if (!blendRes.ok) {
      cleanup();
      return blendRes;
    }
    const linearBlendRes = ensureLinearBlendShader();
    if (!linearBlendRes.ok) {
      cleanup();
      return linearBlendRes;
    }
  }

  let disposed = false;
  return ok({
    areaTexture,
    searchTexture,
    linearSampler,
    edgesShader: edgesRes.value,
    weightsShader: weightsRes.value,
    get blendShader(): ShaderProgramId {
      const res = ensureBlendShader();
      return res.ok ? res.value : (0 as ShaderProgramId);
    },
    get linearBlendShader(): ShaderProgramId {
      const res = ensureLinearBlendShader();
      return res.ok ? res.value : (0 as ShaderProgramId);
    },
    get encodeBlendShader(): ShaderProgramId {
      const res = ensureEncodeBlendShader();
      return res.ok ? res.value : (0 as ShaderProgramId);
    },
    outputFormat,
    linearLdrFormat,
    ensureBlendShader,
    ensureLinearBlendShader,
    ensureEncodeBlendShader,
    dispose() {
      if (disposed) return;
      disposed = true;
      cleanup();
    },
  });
}

function smaaPassNames(prefix: string): {
  readonly edgesPass: string;
  readonly weightsPass: string;
  readonly blendPass: string;
  readonly edgesTex: string;
  readonly stencilTex: string;
  readonly weightsTex: string;
} {
  if (prefix === 'kernel.smaa') {
    return {
      edgesPass: SMAA_EDGES_LABEL,
      weightsPass: SMAA_WEIGHTS_LABEL,
      blendPass: SMAA_BLEND_LABEL,
      edgesTex: 'smaa-edges',
      stencilTex: 'smaa-stencil',
      weightsTex: 'smaa-weights',
    };
  }
  return {
    edgesPass: `${prefix}.edges-pass`,
    weightsPass: `${prefix}.weights-pass`,
    blendPass: `${prefix}.blend-pass`,
    edgesTex: `${prefix}.edges`,
    stencilTex: `${prefix}.stencil`,
    weightsTex: `${prefix}.weights`,
  };
}

export interface InstallSmaaWeightsOptions {
  readonly prefix: string;
  readonly edgeSource: KernelGraphTextureHandle;
  readonly resources: SmaaGpuResources;
  readonly scale?: number | undefined;
}

/**
 * Installs ONLY the SMAA edge-detection and blend-weight calculation passes (`smaa-edges` +
 * `smaa-weights`) and returns the `rgba8unorm` weights texture handle for downstream consumers
 * such as `standard-output-v2.wgsl` `fs_smaa_encode`.
 */
export function installSmaaWeightsPasses<TFrame>(
  builder: KernelRenderGraphBuilderLike<TFrame>,
  options: InstallSmaaWeightsOptions,
): Result<KernelGraphTextureHandle, KernelError> {
  const { prefix, edgeSource, resources, scale } = options;
  const names = smaaPassNames(prefix);
  const scaleOpt = scale !== undefined && scale !== 1 ? { scale } : {};

  const edgesTexRes = builder.createTexture(names.edgesTex, {
    format: 'rg8unorm',
    ...scaleOpt,
  });
  if (!edgesTexRes.ok) return edgesTexRes;
  const edgesTex = edgesTexRes.value;

  const stencilTexRes = builder.createTexture(names.stencilTex, {
    format: 'depth24plus-stencil8',
    ...scaleOpt,
  });
  if (!stencilTexRes.ok) return stencilTexRes;
  const stencilTex = stencilTexRes.value;

  const weightsTexRes = builder.createTexture(names.weightsTex, {
    format: 'rgba8unorm',
    ...scaleOpt,
  });
  if (!weightsTexRes.ok) return weightsTexRes;
  const weightsTex = weightsTexRes.value;

  let edgesBg = 0;
  const edgesPass = builder.addRasterPass(names.edgesPass, {
    reads: [edgeSource],
    colorAttachments: [
      { target: edgesTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    depthAttachment: {
      target: stencilTex,
      loadOp: 'clear',
      storeOp: 'store',
      clearDepth: 1,
      stencilLoadOp: 'clear',
      stencilStoreOp: 'store',
      clearStencil: 0,
    },
    prepare: (_frame, res) => {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, edgeSource);
      edgesBg = b.finish();
    },
    encode: (pass) => {
      pass.setStencilReference(1);
      pass.drawFullscreen(resources.edgesShader, edgesBg as BindingSetId);
    },
  });
  if (!edgesPass.ok) return edgesPass;

  let weightsBg = 0;
  const weightsPass = builder.addRasterPass(names.weightsPass, {
    reads: [edgesTex],
    colorAttachments: [
      { target: weightsTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    depthAttachment: {
      target: stencilTex,
      readOnly: true,
      stencilReadOnly: true,
    },
    prepare: (_frame, res) => {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, edgesTex);
      b.bindSampler(1, resources.linearSampler);
      b.bindTexture(2, resources.areaTexture);
      b.bindTexture(3, resources.searchTexture);
      weightsBg = b.finish();
    },
    encode: (pass) => {
      pass.setStencilReference(1);
      pass.drawFullscreen(resources.weightsShader, weightsBg as BindingSetId);
    },
  });
  if (!weightsPass.ok) return weightsPass;

  return ok(weightsTex);
}

export interface InstallSmaaBlendOptions {
  readonly prefix: string;
  readonly source: KernelGraphTextureHandle;
  readonly weights: KernelGraphTextureHandle;
  readonly destination: KernelGraphTextureHandle;
  readonly shader: ShaderProgramId;
}

/** Installs the standalone SMAA neighborhood blend pass from a precomputed weights texture. */
export function installSmaaBlendPass<TFrame>(
  builder: KernelRenderGraphBuilderLike<TFrame>,
  options: InstallSmaaBlendOptions,
): Result<void, KernelError> {
  const names = smaaPassNames(options.prefix);
  let blendBg = 0;
  return builder.addRasterPass(names.blendPass, {
    reads: [options.source, options.weights],
    colorAttachments: [
      { target: options.destination, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare: (_frame, res) => {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, options.source);
      res.bindTexture(b, 1, options.weights);
      blendBg = b.finish();
    },
    encode: (pass) => {
      pass.drawFullscreen(options.shader, blendBg as BindingSetId);
    },
  });
}

export interface InstallSmaaPassesOptions {
  readonly prefix: string;
  readonly source: KernelGraphTextureHandle;
  /** Optional pre-tonemap HDR source for edge detection (defaults to `source`). */
  readonly edgeSource?: KernelGraphTextureHandle | undefined;
  readonly destination: KernelGraphTextureHandle;
  readonly resources: SmaaGpuResources;
  readonly blendShaderOverride?: ShaderProgramId | undefined;
  readonly scale?: number | undefined;
}

/**
 * Installs the 3 SMAA 1x Medium passes (`edges` with stencil write -> `weights` with stencil test
 * -> `blend`) into any `KernelRenderGraphBuilderLike`.
 */
export function installSmaaPasses<TFrame>(
  builder: KernelRenderGraphBuilderLike<TFrame>,
  options: InstallSmaaPassesOptions,
): Result<void, KernelError> {
  const weightsRes = installSmaaWeightsPasses(builder, {
    prefix: options.prefix,
    edgeSource: options.edgeSource ?? options.source,
    resources: options.resources,
    scale: options.scale,
  });
  if (!weightsRes.ok) return weightsRes;
  return installSmaaBlendPass(builder, {
    prefix: options.prefix,
    source: options.source,
    weights: weightsRes.value,
    destination: options.destination,
    shader: options.blendShaderOverride ?? options.resources.blendShader,
  });
}

export interface SmaaKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly outputFormat?: GPUTextureFormat | undefined;
  readonly linearLdrFormat?: GPUTextureFormat | undefined;
  /** Whether `rgba16float` color attachments are renderable (default `true`). */
  readonly rgba16floatRenderable?: boolean | undefined;
  /**
   * When `true`, emit ONLY `smaa-edges` + `smaa-weights` and publish `targets.extras['smaa-weights']`
   * so `standard-graph.ts` owns final `smaa-blend` via `standard-output-v2.wgsl` `fs_smaa_encode`.
   */
  readonly deferBlendToStandardOutput?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}

export interface SmaaKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  dispose(): void;
}

/**
 * Creates a self-contained SMAA 1x Medium `KernelRenderFeature` for `KernelStandardSceneRenderer`.
 * Installs on the linear-LDR seam (`after-tonemap`), publishes `targets.extras['smaa-weights']`,
 * and either hands off final `smaa-blend` to `standard-output-v2.wgsl` (`fs_smaa_encode`) or
 * runs the standalone blend fallback when invoked outside the `standard-output-v2` seam.
 */
export function createSmaaKernelFeature(
  assets: KernelAssetApi,
  options: SmaaKernelFeatureOptions = {},
): Result<SmaaKernelFeatureHandle, KernelError> {
  const outputFormat = options.outputFormat ?? 'rgba8unorm';
  const defaultLinearFormat: GPUTextureFormat =
    options.rgba16floatRenderable === false ? 'rgba8unorm' : 'rgba16float';
  const linearLdrFormat = options.linearLdrFormat ?? defaultLinearFormat;
  const gpuRes = createSmaaGpuResources(assets, outputFormat, linearLdrFormat, {
    deferBlend: options.deferBlendToStandardOutput === true,
  });
  if (!gpuRes.ok) return gpuRes;
  const resources = gpuRes.value;
  const prefix = options.name ?? 'kernel.smaa';

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: prefix,
    stage: options.stage ?? 'after-tonemap',
    before: ['kernel.editor-assistance', 'kernel.stereo-composite'],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const seamSrc =
        targets.extras?.['standard-ldr-linear'] ?? targets.currentColor ?? targets.sceneColor;
      const src = targets.currentColor ?? seamSrc;
      const edgeSrc = targets.extras?.['smaa-edge-source'] ?? src;

      const weightsRes = installSmaaWeightsPasses(builder, {
        prefix,
        edgeSource: edgeSrc,
        resources,
      });
      if (!weightsRes.ok) return weightsRes;
      const weightsTex = weightsRes.value;
      targets.setExtra?.(SMAA_WEIGHTS_EXTRA_SLOT, weightsTex);

      const forceInlineBlend = targets.extras?.[SMAA_FORCE_INLINE_BLEND_EXTRA_SLOT] !== undefined;
      const deferBlend =
        !forceInlineBlend &&
        (options.deferBlendToStandardOutput === true ||
          targets.extras?.[SMAA_DEFER_BLEND_EXTRA_SLOT] !== undefined);
      if (deferBlend) {
        return ok(undefined);
      }

      const directDst = targets.extras?.['smaa-direct-output'];
      if (directDst !== undefined) {
        const encodeShaderRes = resources.ensureEncodeBlendShader();
        if (!encodeShaderRes.ok) return encodeShaderRes;
        const blendRes = installSmaaBlendPass(builder, {
          prefix,
          source: src,
          weights: weightsTex,
          destination: directDst,
          shader: encodeShaderRes.value,
        });
        if (!blendRes.ok) return blendRes;
        targets.setCurrentColor?.(directDst);
        return ok(undefined);
      }

      const linearMode =
        targets.extras?.['smaa-linear-ldr'] !== undefined ||
        targets.extras?.['standard-ldr-linear'] !== undefined;
      const outRes = builder.createTexture(
        prefix === 'kernel.smaa' ? 'smaa-color' : `${prefix}.output`,
        {
          format: linearMode ? linearLdrFormat : outputFormat,
          ...(linearMode ? { colorDomain: COLOR_DOMAIN_LINEAR_LDR } : {}),
        },
      );
      if (!outRes.ok) return outRes;
      const blendShaderRes = linearMode
        ? resources.ensureLinearBlendShader()
        : resources.ensureBlendShader();
      if (!blendShaderRes.ok) return blendShaderRes;
      const blendRes = installSmaaBlendPass(builder, {
        prefix,
        source: src,
        weights: weightsTex,
        destination: outRes.value,
        shader: blendShaderRes.value,
      });
      if (!blendRes.ok) return blendRes;
      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    dispose() {
      resources.dispose();
    },
  });
}
