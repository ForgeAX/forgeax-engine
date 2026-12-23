// UE 5.9 Subpixel Morphological Antialiasing (SMAA) 3-pass KernelRenderFeature:
//   1. `kernel.smaa.edges-pass`   (Color/Luminance Edge Detection + Stencil write ref=1)
//   2. `kernel.smaa.weights-pass` (Stencil-masked Orthogonal + Diagonal + Corner Blend Weights via 160x560 AreaTex & 64x16 SearchTex)
//   3. `kernel.smaa.blend-pass`   (Bilinear Neighborhood Blending)
//
// Supports all 4 UE 5.9 quality presets (0=Low, 1=Medium, 2=High [default], 3=Ultra) and
// both UE 5.9 edge modes (0=Color [default], 1=Luminance) through a single 64-byte UBO.

import { SMAA_BLEND_PASS_WGSL, SMAA_EDGES_WGSL, SMAA_WEIGHTS_WGSL } from '@forgeax/engine-shader';
import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-srp';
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
import {
  buildSmaaLookupData,
  SMAA_AREA_HEIGHT,
  SMAA_AREA_WIDTH,
  SMAA_SEARCH_HEIGHT,
  SMAA_SEARCH_WIDTH,
} from './smaa-lut.js';

const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_COPY_DST = 0x02;

export const SMAA_EDGES_PASS = 'kernel.smaa.edges-pass';
export const SMAA_WEIGHTS_PASS = 'kernel.smaa.weights-pass';
export const SMAA_BLEND_PASS = 'kernel.smaa.blend-pass';

/** UE 5.9 `r.SMAA.Quality`: 0 = Low, 1 = Medium, 2 = High (default), 3 = Ultra. */
export type SmaaQualityLevel = 0 | 1 | 2 | 3;
export type SmaaQuality = SmaaQualityLevel | 'low' | 'medium' | 'high' | 'ultra';

/** UE 5.9 `r.SMAA.EdgeMode`: 0 = Color (default), 1 = Luminance. */
export type SmaaEdgeModeLevel = 0 | 1;
export type SmaaEdgeMode = SmaaEdgeModeLevel | 'color' | 'luminance';

export interface SmaaPresetConfig {
  readonly quality: SmaaQualityLevel;
  readonly threshold: number;
  readonly maxSearchSteps: number;
  readonly maxSearchStepsDiag: number;
  readonly cornerRounding: number;
  readonly enableDiag: boolean;
  readonly enableCorner: boolean;
}

export interface SmaaRuntimeParams {
  readonly quality: SmaaQualityLevel;
  readonly edgeMode: SmaaEdgeModeLevel;
  readonly subsampleIndices: readonly [number, number, number, number];
}

export interface SmaaParamsUpdate {
  readonly quality?: SmaaQuality | undefined;
  readonly edgeMode?: SmaaEdgeMode | undefined;
  readonly subsampleIndices?: readonly [number, number, number, number] | undefined;
}

const SMAA_PRESETS: readonly SmaaPresetConfig[] = [
  // 0: SMAA_PRESET_LOW
  {
    quality: 0,
    threshold: 0.15,
    maxSearchSteps: 4,
    maxSearchStepsDiag: 0,
    cornerRounding: 0,
    enableDiag: false,
    enableCorner: false,
  },
  // 1: SMAA_PRESET_MEDIUM
  {
    quality: 1,
    threshold: 0.1,
    maxSearchSteps: 8,
    maxSearchStepsDiag: 0,
    cornerRounding: 0,
    enableDiag: false,
    enableCorner: false,
  },
  // 2: SMAA_PRESET_HIGH (UE 5.9 default)
  {
    quality: 2,
    threshold: 0.1,
    maxSearchSteps: 16,
    maxSearchStepsDiag: 8,
    cornerRounding: 25,
    enableDiag: true,
    enableCorner: true,
  },
  // 3: SMAA_PRESET_ULTRA
  {
    quality: 3,
    threshold: 0.05,
    maxSearchSteps: 32,
    maxSearchStepsDiag: 16,
    cornerRounding: 25,
    enableDiag: true,
    enableCorner: true,
  },
];

export const SMAA_DEFAULT_QUALITY: SmaaQualityLevel = 2;
export const SMAA_DEFAULT_EDGE_MODE: SmaaEdgeModeLevel = 0;
export const SMAA_LOCAL_CONTRAST_ADAPTATION_FACTOR = 2.0;
export const SMAA_PARAMS_UBO_FLOATS = 16;

export function normalizeSmaaQuality(q: SmaaQuality | undefined): SmaaQualityLevel {
  if (q === undefined) return SMAA_DEFAULT_QUALITY;
  if (typeof q === 'string') {
    if (q === 'low') return 0;
    if (q === 'medium') return 1;
    if (q === 'ultra') return 3;
    return 2;
  }
  const n = Math.round(q);
  if (n <= 0) return 0;
  if (n === 1) return 1;
  if (n >= 3) return 3;
  return 2;
}

export function normalizeSmaaEdgeMode(m: SmaaEdgeMode | undefined): SmaaEdgeModeLevel {
  if (m === undefined) return SMAA_DEFAULT_EDGE_MODE;
  if (typeof m === 'string') return m === 'luminance' ? 1 : 0;
  return m === 1 ? 1 : 0;
}

export function resolveSmaaPreset(quality: SmaaQuality | undefined): SmaaPresetConfig {
  const idx = normalizeSmaaQuality(quality);
  return SMAA_PRESETS[idx] as SmaaPresetConfig;
}

/** Packs the 64-byte `SmaaParams` uniform shared by all 3 SMAA passes. */
export function packSmaaParams(
  outF32: Float32Array,
  width: number,
  height: number,
  params: SmaaRuntimeParams,
): void {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const preset = resolveSmaaPreset(params.quality);
  outF32[0] = 1.0 / w;
  outF32[1] = 1.0 / h;
  outF32[2] = w;
  outF32[3] = h;
  outF32[4] = preset.threshold;
  outF32[5] = preset.maxSearchSteps;
  outF32[6] = preset.maxSearchStepsDiag;
  outF32[7] = preset.cornerRounding / 100.0;
  outF32[8] = params.edgeMode;
  outF32[9] = preset.enableDiag ? 1.0 : 0.0;
  outF32[10] = preset.enableCorner ? 1.0 : 0.0;
  outF32[11] = SMAA_LOCAL_CONTRAST_ADAPTATION_FACTOR;
  outF32[12] = params.subsampleIndices[0];
  outF32[13] = params.subsampleIndices[1];
  outF32[14] = params.subsampleIndices[2];
  outF32[15] = params.subsampleIndices[3];
}

export interface SmaaGpuResources {
  readonly areaTexture: TextureId;
  readonly searchTexture: TextureId;
  readonly pointSampler: SamplerId;
  readonly linearSampler: SamplerId;
  readonly edgesShader: ShaderProgramId;
  readonly weightsShader: ShaderProgramId;
  readonly outputFormat: GPUTextureFormat;
  ensureBlendShader(format?: GPUTextureFormat): Result<ShaderProgramId, KernelError>;
  dispose(): void;
}

/**
 * Allocates persistent UE 5.9 SMAA LUT textures (AreaTex 160x560 RG8, SearchTex 64x16 R8),
 * point & linear clamp samplers, and stencil-aware fullscreen shader programs.
 */
export function createSmaaGpuResources(
  assets: KernelAssetApi,
  outputFormat: GPUTextureFormat = 'rgba8unorm',
): Result<SmaaGpuResources, KernelError> {
  const lut = buildSmaaLookupData();
  const createdShaders: ShaderProgramId[] = [];
  const blendShadersByFormat = new Map<GPUTextureFormat, ShaderProgramId>();
  let areaTexture: TextureId | undefined;
  let searchTexture: TextureId | undefined;
  let pointSampler: SamplerId | undefined;
  let linearSampler: SamplerId | undefined;

  const cleanup = (): void => {
    for (const sid of createdShaders) assets.destroyShaderProgram(sid);
    createdShaders.length = 0;
    blendShadersByFormat.clear();
    if (linearSampler !== undefined) assets.destroySampler(linearSampler);
    if (pointSampler !== undefined) assets.destroySampler(pointSampler);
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

  const pointRes = assets.createSampler({
    magFilter: 'nearest',
    minFilter: 'nearest',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: 'kernel.smaa.point-sampler',
  });
  if (!pointRes.ok) {
    cleanup();
    return pointRes;
  }
  pointSampler = pointRes.value;

  const linearRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: 'kernel.smaa.linear-sampler',
  });
  if (!linearRes.ok) {
    cleanup();
    return linearRes;
  }
  linearSampler = linearRes.value;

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

  const ensureBlendShader = (
    format: GPUTextureFormat = outputFormat,
  ): Result<ShaderProgramId, KernelError> => {
    const existing = blendShadersByFormat.get(format);
    if (existing !== undefined) return ok(existing);
    const res = assets.registerShaderProgram({
      code: SMAA_BLEND_PASS_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [format],
      label: `kernel.smaa.blend.${format}`,
    });
    if (res.ok) {
      createdShaders.push(res.value);
      blendShadersByFormat.set(format, res.value);
    }
    return res;
  };

  const defaultBlend = ensureBlendShader(outputFormat);
  if (!defaultBlend.ok) {
    cleanup();
    return defaultBlend;
  }

  let disposed = false;
  return ok({
    areaTexture,
    searchTexture,
    pointSampler,
    linearSampler,
    edgesShader: edgesRes.value,
    weightsShader: weightsRes.value,
    outputFormat,
    ensureBlendShader,
    dispose() {
      if (disposed) return;
      disposed = true;
      cleanup();
    },
  });
}

export interface InstallSmaaPassesOptions<TFrame> {
  readonly prefix: string;
  readonly source: KernelGraphTextureHandle;
  /** Optional alternate source for edge detection (defaults to `source`). */
  readonly edgeSource?: KernelGraphTextureHandle | undefined;
  readonly destination: KernelGraphTextureHandle;
  readonly resources: SmaaGpuResources;
  readonly getExtent: (frame: TFrame) => { readonly width: number; readonly height: number };
  readonly getParams?: () => SmaaRuntimeParams;
  readonly scale?: number | undefined;
}

const DEFAULT_RUNTIME_PARAMS: SmaaRuntimeParams = {
  quality: SMAA_DEFAULT_QUALITY,
  edgeMode: SMAA_DEFAULT_EDGE_MODE,
  subsampleIndices: [0, 0, 0, 0],
};

/**
 * Installs the complete UE 5.9 3-pass SMAA chain (`edges-pass` with stencil write ->
 * `weights-pass` with stencil test -> `blend-pass`) into any `KernelRenderGraphBuilderLike`.
 */
export function installSmaaPasses<TFrame>(
  builder: KernelRenderGraphBuilderLike<TFrame>,
  options: InstallSmaaPassesOptions<TFrame>,
): Result<
  {
    readonly edgesTex: KernelGraphTextureHandle;
    readonly blendTex: KernelGraphTextureHandle;
  },
  KernelError
> {
  const { prefix, source, destination, resources, getExtent, scale } = options;
  const edgeSource = options.edgeSource ?? source;
  const getParams = options.getParams ?? (() => DEFAULT_RUNTIME_PARAMS);
  const scaleOpt = scale !== undefined && scale !== 1 ? { scale } : {};

  const blendShaderRes = resources.ensureBlendShader(destination.format);
  if (!blendShaderRes.ok) return blendShaderRes;
  const blendShader = blendShaderRes.value;

  const edgesTexRes = builder.createTexture(`${prefix}.edges`, {
    format: 'rg8unorm',
    ...scaleOpt,
  });
  if (!edgesTexRes.ok) return edgesTexRes;
  const edgesTex = edgesTexRes.value;

  const stencilTexRes = builder.createTexture(`${prefix}.stencil`, {
    format: 'depth24plus-stencil8',
    ...scaleOpt,
  });
  if (!stencilTexRes.ok) return stencilTexRes;
  const stencilTex = stencilTexRes.value;

  const blendTexRes = builder.createTexture(`${prefix}.weights`, {
    format: 'rgba8unorm',
    ...scaleOpt,
  });
  if (!blendTexRes.ok) return blendTexRes;
  const blendTex = blendTexRes.value;

  const uboF32 = new Float32Array(SMAA_PARAMS_UBO_FLOATS);
  const uboBytes = new Uint8Array(uboF32.buffer);
  let uboOffset = 0;
  let uboLength = uboBytes.byteLength;

  let edgesBg = 0;
  const edgesPass = builder.addRasterPass(`${prefix}.edges-pass`, {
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
    prepare: (frame, res) => {
      const ext = getExtent(frame);
      packSmaaParams(uboF32, ext.width, ext.height, getParams());
      const slice = res.writeUniform(uboBytes);
      uboOffset = slice.offset;
      uboLength = slice.length;

      const b = res.beginBindingSet();
      res.bindTexture(b, 0, edgeSource);
      b.bindSampler(1, resources.pointSampler);
      b.bindUniformSlice(2, uboOffset, uboLength);
      edgesBg = b.finish();
    },
    encode: (pass) => {
      pass.setStencilReference(1);
      pass.drawFullscreen(resources.edgesShader, edgesBg as BindingSetId);
    },
  });
  if (!edgesPass.ok) return edgesPass;

  let weightsBg = 0;
  const weightsPass = builder.addRasterPass(`${prefix}.weights-pass`, {
    reads: [edgesTex],
    colorAttachments: [
      { target: blendTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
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
      b.bindUniformSlice(4, uboOffset, uboLength);
      weightsBg = b.finish();
    },
    encode: (pass) => {
      pass.setStencilReference(1);
      pass.drawFullscreen(resources.weightsShader, weightsBg as BindingSetId);
    },
  });
  if (!weightsPass.ok) return weightsPass;

  let blendBg = 0;
  const blendPass = builder.addRasterPass(`${prefix}.blend-pass`, {
    reads: [source, blendTex],
    colorAttachments: [
      { target: destination, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare: (_frame, res) => {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, source);
      res.bindTexture(b, 1, blendTex);
      b.bindSampler(2, resources.linearSampler);
      b.bindUniformSlice(3, uboOffset, uboLength);
      blendBg = b.finish();
    },
    encode: (pass) => {
      pass.drawFullscreen(blendShader, blendBg as BindingSetId);
    },
  });
  if (!blendPass.ok) return blendPass;

  return ok({ edgesTex, blendTex });
}

export interface SmaaKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly outputFormat?: GPUTextureFormat | undefined;
  readonly quality?: SmaaQuality | undefined;
  readonly edgeMode?: SmaaEdgeMode | undefined;
  readonly subsampleIndices?: readonly [number, number, number, number] | undefined;
  readonly enabled?: boolean | undefined;
}

export interface SmaaKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  getParams(): SmaaRuntimeParams;
  setParams(update: SmaaParamsUpdate): void;
  dispose(): void;
}

/**
 * Creates a self-contained UE 5.9 SMAA `KernelRenderFeature` (`kernel.smaa`, stage `'after-tonemap'`)
 * for `KernelStandardSceneRenderer`.
 */
export function createSmaaKernelFeature(
  assets: KernelAssetApi,
  options: SmaaKernelFeatureOptions = {},
): Result<SmaaKernelFeatureHandle, KernelError> {
  const outputFormat = options.outputFormat ?? 'rgba8unorm';
  const gpuRes = createSmaaGpuResources(assets, outputFormat);
  if (!gpuRes.ok) return gpuRes;
  const resources = gpuRes.value;
  const prefix = options.name ?? 'kernel.smaa';

  let runtimeParams: SmaaRuntimeParams = {
    quality: normalizeSmaaQuality(options.quality),
    edgeMode: normalizeSmaaEdgeMode(options.edgeMode),
    subsampleIndices: options.subsampleIndices ?? [0, 0, 0, 0],
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: prefix,
    stage: options.stage ?? 'after-tonemap',
    before: ['kernel.editor-assistance', 'kernel.stereo-composite'],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const src = targets.currentColor ?? targets.sceneColor;
      const outRes = builder.createTexture(`${prefix}.output`, {
        format: src.format,
      });
      if (!outRes.ok) return outRes;

      const passesRes = installSmaaPasses(builder, {
        prefix,
        source: src,
        destination: outRes.value,
        resources,
        getExtent: (frame) => ({ width: frame.width, height: frame.height }),
        getParams: () => runtimeParams,
      });
      if (!passesRes.ok) return passesRes;

      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    featureName: prefix,
    getParams() {
      return runtimeParams;
    },
    setParams(update) {
      runtimeParams = {
        quality:
          update.quality !== undefined
            ? normalizeSmaaQuality(update.quality)
            : runtimeParams.quality,
        edgeMode:
          update.edgeMode !== undefined
            ? normalizeSmaaEdgeMode(update.edgeMode)
            : runtimeParams.edgeMode,
        subsampleIndices: update.subsampleIndices ?? runtimeParams.subsampleIndices,
      };
    },
    dispose() {
      resources.dispose();
    },
  });
}
