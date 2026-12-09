// SMAA 1x Medium KernelRenderFeature (3-pass: Luma/Color Edge Detection with Stencil Write ->
// Stencil-Masked Area/Search LUT Weight Calculation -> Neighborhood Blending).
// Executes identically across WebGPU/Dawn and Native Rust wgpu (Metal/DX12/Vulkan/GLES).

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
  dispose(): void;
}

/**
 * Allocates persistent SMAA 1x Medium LUT textures (Area 80x80 RG8, Search 66x33 R8),
 * linear clamp sampler, and the 3 stencil-aware fullscreen shader programs.
 */
export function createSmaaGpuResources(
  assets: KernelAssetApi,
  outputFormat: GPUTextureFormat = 'rgba8unorm',
  linearLdrFormat: GPUTextureFormat = 'rgba16float',
): Result<SmaaGpuResources, KernelError> {
  const lut = buildSmaaLookupData();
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
    assets.destroyTexture(areaRes.value);
    return searchRes;
  }

  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: 'kernel.smaa.sampler',
  });
  if (!samplerRes.ok) {
    assets.destroyTexture(areaRes.value);
    assets.destroyTexture(searchRes.value);
    return samplerRes;
  }

  const edgesRes = assets.registerShaderProgram({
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
  if (!edgesRes.ok) {
    assets.destroyTexture(areaRes.value);
    assets.destroyTexture(searchRes.value);
    assets.destroySampler(samplerRes.value);
    return edgesRes;
  }

  const weightsRes = assets.registerShaderProgram({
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
  if (!weightsRes.ok) {
    assets.destroyTexture(areaRes.value);
    assets.destroyTexture(searchRes.value);
    assets.destroySampler(samplerRes.value);
    return weightsRes;
  }

  const blendRes = assets.registerShaderProgram({
    code: SMAA_BLEND_PASS_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [outputFormat],
    label: 'kernel.smaa.blend',
  });
  if (!blendRes.ok) {
    assets.destroyTexture(areaRes.value);
    assets.destroyTexture(searchRes.value);
    assets.destroySampler(samplerRes.value);
    return blendRes;
  }

  const linearBlendRes = assets.registerShaderProgram({
    code: SMAA_BLEND_PASS_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [linearLdrFormat],
    label: 'kernel.smaa.blend-linear',
  });
  if (!linearBlendRes.ok) {
    assets.destroyTexture(areaRes.value);
    assets.destroyTexture(searchRes.value);
    assets.destroySampler(samplerRes.value);
    return linearBlendRes;
  }

  const encodeBlendRes = assets.registerShaderProgram({
    code: SMAA_BLEND_ENCODE_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_smaa_encode',
    layoutFamilyId: 0,
    colorFormats: [outputFormat],
    label: 'kernel.smaa.blend-encode',
  });
  if (!encodeBlendRes.ok) {
    assets.destroyTexture(areaRes.value);
    assets.destroyTexture(searchRes.value);
    assets.destroySampler(samplerRes.value);
    return encodeBlendRes;
  }

  let disposed = false;
  return ok({
    areaTexture: areaRes.value,
    searchTexture: searchRes.value,
    linearSampler: samplerRes.value,
    edgesShader: edgesRes.value,
    weightsShader: weightsRes.value,
    blendShader: blendRes.value,
    linearBlendShader: linearBlendRes.value,
    encodeBlendShader: encodeBlendRes.value,
    outputFormat,
    linearLdrFormat,
    dispose() {
      if (disposed) return;
      disposed = true;
      assets.destroyTexture(areaRes.value);
      assets.destroyTexture(searchRes.value);
      assets.destroySampler(samplerRes.value);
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
  const { prefix, source, destination, resources, scale } = options;
  const edgeSrc = options.edgeSource ?? source;
  const scaleOpt = scale !== undefined && scale !== 1 ? { scale } : {};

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

  const weightsTexRes = builder.createTexture(`${prefix}.weights`, {
    format: 'rgba8unorm',
    ...scaleOpt,
  });
  if (!weightsTexRes.ok) return weightsTexRes;
  const weightsTex = weightsTexRes.value;

  let edgesBg = 0;
  const edgesPass = builder.addRasterPass(`${prefix}.edges-pass`, {
    reads: [edgeSrc],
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
      res.bindTexture(b, 0, edgeSrc);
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

  let blendBg = 0;
  return builder.addRasterPass(`${prefix}.blend-pass`, {
    reads: [source, weightsTex],
    colorAttachments: [
      { target: destination, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare: (_frame, res) => {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, source);
      res.bindTexture(b, 1, weightsTex);
      blendBg = b.finish();
    },
    encode: (pass) => {
      pass.drawFullscreen(
        options.blendShaderOverride ?? resources.blendShader,
        blendBg as BindingSetId,
      );
    },
  });
}

export interface SmaaKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly outputFormat?: GPUTextureFormat | undefined;
  readonly linearLdrFormat?: GPUTextureFormat | undefined;
  readonly enabled?: boolean | undefined;
}

export interface SmaaKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  dispose(): void;
}

/**
 * Creates a self-contained SMAA 1x Medium `KernelRenderFeature` for `KernelStandardSceneRenderer`.
 * Installs at `after-tonemap` by default, replacing `targets.currentColor` with the SMAA output.
 */
export function createSmaaKernelFeature(
  assets: KernelAssetApi,
  options: SmaaKernelFeatureOptions = {},
): Result<SmaaKernelFeatureHandle, KernelError> {
  const outputFormat = options.outputFormat ?? 'rgba8unorm';
  const linearLdrFormat = options.linearLdrFormat ?? 'rgba16float';
  const gpuRes = createSmaaGpuResources(assets, outputFormat, linearLdrFormat);
  if (!gpuRes.ok) return gpuRes;
  const resources = gpuRes.value;
  const prefix = options.name ?? 'kernel.smaa';

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: prefix,
    stage: options.stage ?? 'after-tonemap',
    before: ['kernel.editor-assistance', 'kernel.stereo-composite'],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const src = targets.currentColor ?? targets.sceneColor;
      const edgeSrc = targets.extras?.['smaa-edge-source'] ?? src;
      const directDst = targets.extras?.['smaa-direct-output'];
      if (directDst !== undefined) {
        const installRes = installSmaaPasses(builder, {
          prefix,
          source: src,
          edgeSource: edgeSrc,
          destination: directDst,
          resources,
          blendShaderOverride: resources.encodeBlendShader,
        });
        if (!installRes.ok) return installRes;
        targets.setCurrentColor?.(directDst);
        return ok(undefined);
      }
      const linearMode = targets.extras?.['smaa-linear-ldr'] !== undefined;
      const outRes = builder.createTexture(`${prefix}.output`, {
        format: linearMode ? linearLdrFormat : outputFormat,
        ...(linearMode ? { colorDomain: COLOR_DOMAIN_LINEAR_LDR } : {}),
      });
      if (!outRes.ok) return outRes;
      const installRes = installSmaaPasses(builder, {
        prefix,
        source: src,
        edgeSource: edgeSrc,
        destination: outRes.value,
        resources,
        blendShaderOverride: linearMode ? resources.linearBlendShader : resources.blendShader,
      });
      if (!installRes.ok) return installRes;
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
