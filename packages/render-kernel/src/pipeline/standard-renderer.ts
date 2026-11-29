// Device-agnostic Standard 3D PBR Scene Renderer built directly on RenderKernel + KernelRenderGraph.
// Runs identically on Desktop Native (Metal/DX12/Vulkan), WebGPU/Dawn (RhiPhysicalExecutor),
// and Browser WebGL2 WASM closure (WasmWgpuRenderKernel) with hot-pluggable KernelRenderFeatures.

import {
  CULL_FLAG_INCLUDE_SHADOW_ONLY,
  type FrameSubmitReceipt,
  type KernelAssetApi,
  type KernelMaterialDesc,
  type KernelReadbackResult,
  type KernelSamplerDesc,
  type RenderKernelExecutionTarget,
} from '../contract.js';
import {
  gpuTextureFormatToCode,
  isCompressedTextureFormat,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  type TextureFormatCode,
} from '../dynamic-texture.js';
import { type KernelError, kernelErr, ok, type Result } from '../errors.js';
import { KernelGraphCache } from '../graph/cache.js';
import type { CompiledKernelGraphInfo, KernelRenderFeature } from '../graph/types.js';
import type {
  BufferId,
  CullId,
  DynamicTextureId,
  LightId,
  MaterialId,
  MeshId,
  RenderObjectId,
  SamplerId,
  ShaderProgramId,
  TextureId,
  TextureOrTempId,
} from '../handles.js';
import {
  LAYOUT_FAMILY_SCENE_4BGL,
  RENDER_STATE_ADDITIVE_BLEND,
  RENDER_STATE_ALPHA_BLEND,
  RENDER_STATE_CULL_BACK,
  RENDER_STATE_CULL_NONE,
  RENDER_STATE_DEPTH_LESS_EQUAL,
  RENDER_STATE_DEPTH_WRITE,
} from '../pso-key.js';
import {
  DELTA_FLAG_BASELINE,
  LIGHT_KIND_DIRECTIONAL,
  LIGHT_KIND_POINT,
  LIGHT_KIND_SPOT,
  type LightInput,
  OBJ_FLAG_CAST_SHADOW,
  OBJ_FLAG_FRUSTUM_CULLED,
  OBJ_FLAG_MASKED,
  OBJ_FLAG_RECEIVE_SHADOW,
  OBJ_FLAG_TRANSPARENT,
  OBJ_FLAG_VISIBLE,
  type SceneDeltaWriter,
  type UpsertObjectInput,
} from '../scene-delta.js';
import {
  computeInterleavedBounds,
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Ortho,
  kernelMat4Perspective,
} from './math.js';
import {
  KERNEL_VERTEX_LAYOUT_DEBUG_LINES,
  KERNEL_VERTEX_LAYOUT_SKINNED,
  KERNEL_VERTEX_LAYOUT_STANDARD,
  WGSL_KERNEL_4BGL_DEPTH,
  WGSL_KERNEL_4BGL_NORMAL,
  WGSL_KERNEL_4BGL_PBR,
  WGSL_KERNEL_4BGL_PBR_SKINNED,
  WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE,
  WGSL_KERNEL_BLOOM_BLUR_V,
  WGSL_KERNEL_BLOOM_COMPOSITE,
  WGSL_KERNEL_BLOOM_EXTRACT_H,
  WGSL_KERNEL_DEBUG_LINES,
  WGSL_KERNEL_ENV_BACKGROUND,
  WGSL_KERNEL_FXAA,
  WGSL_KERNEL_SHADOW_DEPTH,
  WGSL_KERNEL_SHADOW_SKINNED,
  WGSL_KERNEL_SKYBOX,
  WGSL_KERNEL_SSAO,
  WGSL_KERNEL_SSAO_MSAA,
  WGSL_KERNEL_TONEMAP_OUTPUT,
  WGSL_KERNEL_UI_LAYER_OVERLAY,
  WGSL_KERNEL_UI_OVERLAY,
  WGSL_KERNEL_UNIFORM_PBR,
} from './shaders.js';
import {
  createKernelStandardPipeline,
  type KernelStandardGraphTopology,
} from './standard-graph.js';
import type {
  KernelResourceKey,
  KernelStandardCameraInput,
  KernelStandardCustomShaderOptions,
  KernelStandardExternalSceneFrameInput,
  KernelStandardFogInput,
  KernelStandardFrameInput,
  KernelStandardLightInput,
  KernelStandardMaterialInput,
  KernelStandardMeshInput,
  KernelStandardPipelineFrame,
  KernelStandardRendererOptions,
  KernelStandardRenderObjectInput,
  KernelStandardSceneStats,
  KernelStandardShadowAtlasState,
  KernelStandardTextureInput,
  KernelTonemapMode,
  KernelUniformFallbackDraw,
} from './types.js';

const VIEW_UBO_BYTES = 560;
const SHADOW_VIEW_UBO_BYTES = 128;
const MATERIAL_UBO_FLOATS = 16;
const GPU_USAGE_VERTEX = 0x20;
const GPU_USAGE_COPY_DST = 0x08;
const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

function topologyToMeshCode(topology: KernelStandardMeshInput['topology']): number {
  if (topology === 'line-list') return 1;
  if (topology === 'line-strip') return 2;
  if (topology === 'triangle-strip') return 3;
  if (topology === 'point-list') return 4;
  return 0;
}

interface CachedMeshRecord {
  readonly meshId: MeshId;
  readonly skinned: boolean;
  readonly indexCount: number;
  readonly vertexCount: number;
  readonly isUint32Index: boolean;
  readonly submeshes: readonly {
    readonly firstIndex: number;
    readonly indexCount: number;
    readonly baseVertex: number;
    readonly firstVertex: number;
    readonly vertexCount: number;
  }[];
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
}

interface CachedMaterialRecord {
  readonly materialId: MaterialId;
  readonly transparent: boolean;
  readonly masked: boolean;
  readonly unlit: boolean;
  readonly skinned: boolean;
  readonly queue: number;
  readonly baseColor: [number, number, number, number];
  readonly emissive: [number, number, number];
  roughness: number;
  metallic: number;
  readonly baseColorTexId: TextureId | undefined;
}

interface TrackedObjectState {
  readonly objectId: RenderObjectId;
  meshId: MeshId;
  submeshIndex: number;
  materialId: MaterialId;
  layerMask: number;
  flags: number;
  queue: number;
  skinSlot: number;
  readonly worldMatrix: Float32Array;
}

function resolveSupportsScene4Bgl(kernel: RenderKernelExecutionTarget): boolean {
  if (typeof kernel.supportsScene4Bgl === 'function') return kernel.supportsScene4Bgl();
  if (typeof kernel.supportsScene4Bgl === 'boolean') return kernel.supportsScene4Bgl;
  return false;
}

function tonemapModeToCode(mode: KernelTonemapMode | undefined): number {
  switch (mode) {
    case 'agx':
      return 1;
    case 'reinhard':
      return 2;
    case 'neutral':
      return 3;
    case 'none':
      return 4;
    default:
      return 0;
  }
}

function fogModeToCode(mode: KernelStandardFogInput['mode'] | undefined): number {
  if (mode === 'exp') return 1;
  if (mode === 'exp2') return 2;
  if (mode === 'linear') return 3;
  return 0;
}

function writeMaterialUbo(
  out: Float32Array,
  input: KernelStandardMaterialInput,
  hasNormalMap: boolean,
): void {
  const transparent =
    input.transparent === true || input.alphaMode === 'blend' || input.additive === true;
  const masked = input.alphaMode === 'mask';
  const unlit = input.unlit === true;
  const flipY = input.flipYBaseColor === true;
  out[0] = input.baseColor[0];
  out[1] = input.baseColor[1];
  out[2] = input.baseColor[2];
  out[3] = input.baseColor[3];
  out[4] = input.roughness ?? 0.5;
  out[5] = input.metallic ?? 0.0;
  out[6] = input.alphaCutoff ?? 0.5;
  out[7] =
    (transparent ? 1 : 0) |
    (masked ? 2 : 0) |
    (hasNormalMap ? 4 : 0) |
    (unlit ? 8 : 0) |
    (flipY ? 16 : 0);
  out[8] = input.emissive?.[0] ?? 0;
  out[9] = input.emissive?.[1] ?? 0;
  out[10] = input.emissive?.[2] ?? 0;
  out[11] = input.occlusionStrength ?? 1.0;
  out[12] = input.normalScale ?? 1.0;
  out[13] = 0;
  out[14] = 0;
  out[15] = 0;
}

function matsDiffer(a: Float32Array, b: Float32Array): boolean {
  for (let i = 0; i < 16; i++) {
    if (a[i] !== b[i]) return true;
  }
  return false;
}

function encodeFeatureTopologyKey(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): string {
  const parts: string[] = [];
  for (const f of features) {
    if (f.enabled !== false) parts.push(`${f.stage}:${f.name}`);
  }
  return parts.join(',');
}

function registerStandardSceneShaders(
  assets: KernelAssetApi,
  supports4Bgl: boolean,
  hdrFormat: GPUTextureFormat,
): Result<
  {
    readonly pbr: ShaderProgramId;
    readonly skinnedPbr: ShaderProgramId;
    readonly shadow: ShaderProgramId;
    readonly skinnedShadow: ShaderProgramId;
    readonly uniformPbrOpaque: ShaderProgramId;
    readonly uniformPbrTransparent: ShaderProgramId;
  },
  KernelError
> {
  const pbr = supports4Bgl
    ? assets.registerShaderProgram({
        code: WGSL_KERNEL_4BGL_PBR,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
        vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
        colorFormats: [hdrFormat],
        depthFormat: 'depth32float',
        label: 'standard.4bgl-pbr',
      })
    : ok(0 as ShaderProgramId);
  if (!pbr.ok) return pbr;

  const skinnedPbr = supports4Bgl
    ? assets.registerShaderProgram({
        code: WGSL_KERNEL_4BGL_PBR_SKINNED,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
        vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_SKINNED,
        colorFormats: [hdrFormat],
        depthFormat: 'depth32float',
        label: 'standard.4bgl-pbr-skinned',
      })
    : ok(0 as ShaderProgramId);
  if (!skinnedPbr.ok) return skinnedPbr;

  const shadow = supports4Bgl
    ? assets.registerShaderProgram({
        code: WGSL_KERNEL_SHADOW_DEPTH,
        vertexEntryPoint: 'vs_shadow',
        layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
        vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
        colorFormats: [],
        depthFormat: 'depth32float',
        label: 'standard.shadow',
      })
    : ok(0 as ShaderProgramId);
  if (!shadow.ok) return shadow;

  const skinnedShadow = supports4Bgl
    ? assets.registerShaderProgram({
        code: WGSL_KERNEL_SHADOW_SKINNED,
        vertexEntryPoint: 'vs_shadow',
        layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
        vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_SKINNED,
        colorFormats: [],
        depthFormat: 'depth32float',
        label: 'standard.shadow-skinned',
      })
    : ok(0 as ShaderProgramId);
  if (!skinnedShadow.ok) return skinnedShadow;

  const uniformPbrOpaque = assets.registerShaderProgram({
    code: WGSL_KERNEL_UNIFORM_PBR,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
    colorFormats: [hdrFormat],
    depthFormat: 'depth32float',
    cullMode: 'back',
    label: 'standard.uniform-pbr-opaque',
  });
  if (!uniformPbrOpaque.ok) return uniformPbrOpaque;

  const uniformPbrTransparent = assets.registerShaderProgram({
    code: WGSL_KERNEL_UNIFORM_PBR,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
    colorTargets: [{ format: hdrFormat, blendMode: 'alpha' }],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: false,
      depthCompare: 'less-equal',
    },
    label: 'standard.uniform-pbr-transparent',
  });
  if (!uniformPbrTransparent.ok) return uniformPbrTransparent;

  return ok({
    pbr: pbr.value,
    skinnedPbr: skinnedPbr.value,
    shadow: shadow.value,
    skinnedShadow: skinnedShadow.value,
    uniformPbrOpaque: uniformPbrOpaque.value,
    uniformPbrTransparent: uniformPbrTransparent.value,
  });
}

function registerStandardPostShaders(
  assets: KernelAssetApi,
  hdrFormat: GPUTextureFormat,
  outputFormat: GPUTextureFormat,
): Result<
  {
    readonly skybox: ShaderProgramId;
    readonly ssao: ShaderProgramId;
    readonly ssaoMsaa: ShaderProgramId;
    readonly bloomExtractH: ShaderProgramId;
    readonly bloomBlurV: ShaderProgramId;
    readonly bloomComposite: ShaderProgramId;
    readonly tonemapLdr: ShaderProgramId;
    readonly tonemapOutput: ShaderProgramId;
    readonly fxaaOutput: ShaderProgramId;
    readonly debugLines: ShaderProgramId;
    readonly uiOverlayOutput: ShaderProgramId;
    readonly uiLayerOutput: ShaderProgramId;
  },
  KernelError
> {
  const skybox = assets.registerShaderProgram({
    code: WGSL_KERNEL_SKYBOX,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: 'standard.skybox',
  });
  if (!skybox.ok) return skybox;

  const ssao = assets.registerShaderProgram({
    code: WGSL_KERNEL_SSAO,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: 'standard.ssao',
  });
  if (!ssao.ok) return ssao;

  const ssaoMsaa = assets.registerShaderProgram({
    code: WGSL_KERNEL_SSAO_MSAA,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: 'standard.ssao-msaa',
  });
  if (!ssaoMsaa.ok) return ssaoMsaa;

  const bloomExtractH = assets.registerShaderProgram({
    code: WGSL_KERNEL_BLOOM_EXTRACT_H,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: 'standard.bloom-extract-h',
  });
  if (!bloomExtractH.ok) return bloomExtractH;

  const bloomBlurV = assets.registerShaderProgram({
    code: WGSL_KERNEL_BLOOM_BLUR_V,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: 'standard.bloom-blur-v',
  });
  if (!bloomBlurV.ok) return bloomBlurV;

  const bloomComposite = assets.registerShaderProgram({
    code: WGSL_KERNEL_BLOOM_COMPOSITE,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    blendMode: 'additive',
    label: 'standard.bloom-composite',
  });
  if (!bloomComposite.ok) return bloomComposite;

  const tonemapLdr = assets.registerShaderProgram({
    code: WGSL_KERNEL_TONEMAP_OUTPUT,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba8unorm'],
    label: 'standard.tonemap-ldr',
  });
  if (!tonemapLdr.ok) return tonemapLdr;

  const tonemapOutput = assets.registerShaderProgram({
    code: WGSL_KERNEL_TONEMAP_OUTPUT,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [outputFormat],
    label: 'standard.tonemap-output',
  });
  if (!tonemapOutput.ok) return tonemapOutput;

  const fxaaOutput = assets.registerShaderProgram({
    code: WGSL_KERNEL_FXAA,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [outputFormat],
    label: 'standard.fxaa-output',
  });
  if (!fxaaOutput.ok) return fxaaOutput;

  const debugLines = assets.registerShaderProgram({
    code: WGSL_KERNEL_DEBUG_LINES,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_DEBUG_LINES,
    colorTargets: [{ format: hdrFormat, blendMode: 'alpha' }],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: false,
      depthCompare: 'less-equal',
    },
    primitiveTopology: 'line-list',
    label: 'standard.debug-lines',
  });
  if (!debugLines.ok) return debugLines;

  const uiOverlayOutput = assets.registerShaderProgram({
    code: WGSL_KERNEL_UI_OVERLAY,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [outputFormat],
    blendMode: 'alpha',
    label: 'standard.ui-overlay',
  });
  if (!uiOverlayOutput.ok) return uiOverlayOutput;

  const uiLayerOutput = assets.registerShaderProgram({
    code: WGSL_KERNEL_UI_LAYER_OVERLAY,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [outputFormat],
    blendMode: 'alpha',
    label: 'standard.ui-layer-overlay',
  });
  if (!uiLayerOutput.ok) return uiLayerOutput;

  return ok({
    skybox: skybox.value,
    ssao: ssao.value,
    ssaoMsaa: ssaoMsaa.value,
    bloomExtractH: bloomExtractH.value,
    bloomBlurV: bloomBlurV.value,
    bloomComposite: bloomComposite.value,
    tonemapLdr: tonemapLdr.value,
    tonemapOutput: tonemapOutput.value,
    fxaaOutput: fxaaOutput.value,
    debugLines: debugLines.value,
    uiOverlayOutput: uiOverlayOutput.value,
    uiLayerOutput: uiLayerOutput.value,
  });
}

function updateCachedMaterialRecord(
  existing: CachedMaterialRecord,
  input: KernelStandardMaterialInput,
): void {
  existing.baseColor[0] = input.baseColor[0];
  existing.baseColor[1] = input.baseColor[1];
  existing.baseColor[2] = input.baseColor[2];
  existing.baseColor[3] = input.baseColor[3];
  existing.emissive[0] = input.emissive?.[0] ?? 0;
  existing.emissive[1] = input.emissive?.[1] ?? 0;
  existing.emissive[2] = input.emissive?.[2] ?? 0;
  existing.roughness = input.roughness ?? existing.roughness;
  existing.metallic = input.metallic ?? existing.metallic;
}

function lookupOptionalTexture(
  textures: ReadonlyMap<KernelResourceKey, TextureId>,
  key: KernelResourceKey | undefined,
): TextureId | undefined {
  return key === undefined ? undefined : textures.get(key);
}

function computeMaterialRenderStateBits(
  input: KernelStandardMaterialInput,
  transparent: boolean,
  additive: boolean,
  masked: boolean,
): number {
  const blendBits = additive
    ? RENDER_STATE_ADDITIVE_BLEND
    : transparent
      ? RENDER_STATE_ALPHA_BLEND
      : 0;
  const depthWrite = input.depthWrite !== undefined ? input.depthWrite : !transparent;
  const cullBits =
    input.doubleSided === true || masked ? RENDER_STATE_CULL_NONE : RENDER_STATE_CULL_BACK;
  return (
    RENDER_STATE_DEPTH_LESS_EQUAL |
    blendBits |
    (depthWrite ? RENDER_STATE_DEPTH_WRITE : 0) |
    cullBits
  );
}

function registerStandardPrimitiveShaders(
  assets: KernelAssetApi,
  supports4Bgl: boolean,
  hdrFormat: GPUTextureFormat,
): Result<
  {
    readonly lineList: ShaderProgramId;
    readonly lineStrip: ShaderProgramId;
    readonly points: ShaderProgramId;
    readonly normalOverride: ShaderProgramId;
    readonly depthOverride: ShaderProgramId;
    readonly envBackground: ShaderProgramId;
  },
  KernelError
> {
  const zero = ok(0 as ShaderProgramId);
  const lineList = supports4Bgl
    ? assets.registerShaderProgram({
        code: WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
        vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
        colorFormats: [hdrFormat],
        depthFormat: 'depth32float',
        primitiveTopology: 'line-list',
        label: 'standard.4bgl-line-list',
      })
    : zero;
  if (!lineList.ok) return lineList;

  const lineStrip = supports4Bgl
    ? assets.registerShaderProgram({
        code: WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
        vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
        colorFormats: [hdrFormat],
        depthFormat: 'depth32float',
        primitiveTopology: 'line-strip',
        label: 'standard.4bgl-line-strip',
      })
    : zero;
  if (!lineStrip.ok) return lineStrip;

  const points = supports4Bgl
    ? assets.registerShaderProgram({
        code: WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
        vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
        colorFormats: [hdrFormat],
        depthFormat: 'depth32float',
        primitiveTopology: 'point-list',
        label: 'standard.4bgl-points',
      })
    : zero;
  if (!points.ok) return points;

  const normalOverride = supports4Bgl
    ? assets.registerShaderProgram({
        code: WGSL_KERNEL_4BGL_NORMAL,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
        vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
        colorFormats: [hdrFormat],
        depthFormat: 'depth32float',
        label: 'standard.4bgl-normal',
      })
    : zero;
  if (!normalOverride.ok) return normalOverride;

  const depthOverride = supports4Bgl
    ? assets.registerShaderProgram({
        code: WGSL_KERNEL_4BGL_DEPTH,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
        vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
        colorFormats: [hdrFormat],
        depthFormat: 'depth32float',
        label: 'standard.4bgl-depth',
      })
    : zero;
  if (!depthOverride.ok) return depthOverride;

  const envBackground = assets.registerShaderProgram({
    code: WGSL_KERNEL_ENV_BACKGROUND,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: 'standard.env-background',
  });
  if (!envBackground.ok) return envBackground;

  return ok({
    lineList: lineList.value,
    lineStrip: lineStrip.value,
    points: points.value,
    normalOverride: normalOverride.value,
    depthOverride: depthOverride.value,
    envBackground: envBackground.value,
  });
}

function resolveMaterialShaderProgram(
  input: KernelStandardMaterialInput,
  custom: { readonly shaderId: ShaderProgramId; readonly skinned: boolean } | undefined,
  shaders: {
    readonly pbr: ShaderProgramId;
    readonly skinnedPbr: ShaderProgramId;
    readonly lineList: ShaderProgramId;
    readonly lineStrip: ShaderProgramId;
    readonly points: ShaderProgramId;
  },
): { readonly shaderProgramId: ShaderProgramId; readonly skinned: boolean } {
  if (custom !== undefined) return { shaderProgramId: custom.shaderId, skinned: custom.skinned };
  if (input.primitiveTopology === 'line-list' && shaders.lineList !== 0) {
    return { shaderProgramId: shaders.lineList, skinned: false };
  }
  if (input.primitiveTopology === 'line-strip' && shaders.lineStrip !== 0) {
    return { shaderProgramId: shaders.lineStrip, skinned: false };
  }
  if (input.primitiveTopology === 'point-list' && shaders.points !== 0) {
    return { shaderProgramId: shaders.points, skinned: false };
  }
  const skinned = input.skinned === true;
  return { shaderProgramId: skinned ? shaders.skinnedPbr : shaders.pbr, skinned };
}

function resolveNewMaterialSetup(
  input: KernelStandardMaterialInput,
  customShaders: ReadonlyMap<
    KernelResourceKey,
    { readonly shaderId: ShaderProgramId; readonly skinned: boolean }
  >,
  textures: ReadonlyMap<KernelResourceKey, TextureId>,
  samplers: ReadonlyMap<KernelResourceKey, SamplerId>,
  shaders: {
    readonly pbr: ShaderProgramId;
    readonly skinnedPbr: ShaderProgramId;
    readonly lineList: ShaderProgramId;
    readonly lineStrip: ShaderProgramId;
    readonly points: ShaderProgramId;
  },
): {
  readonly transparent: boolean;
  readonly masked: boolean;
  readonly unlit: boolean;
  readonly skinned: boolean;
  readonly queue: number;
  readonly baseColorTexId: TextureId | undefined;
  readonly desc: KernelMaterialDesc;
} {
  const additive = input.additive === true;
  const transparent = input.transparent === true || input.alphaMode === 'blend' || additive;
  const masked = input.alphaMode === 'mask';
  const unlit = input.unlit === true;
  const custom =
    input.customShaderKey === undefined ? undefined : customShaders.get(input.customShaderKey);
  const { shaderProgramId, skinned } = resolveMaterialShaderProgram(input, custom, shaders);
  const renderStateBits = computeMaterialRenderStateBits(input, transparent, additive, masked);
  const queue = input.queue ?? (transparent ? 3000 : masked ? 2450 : 2000);
  const baseColorTexId = lookupOptionalTexture(textures, input.baseColorTextureKey);
  const normalTexId = lookupOptionalTexture(textures, input.normalTextureKey);
  const mrTexId = lookupOptionalTexture(textures, input.metallicRoughnessTextureKey);
  const emissiveTexId = lookupOptionalTexture(textures, input.emissiveTextureKey);
  const occTexId = lookupOptionalTexture(textures, input.occlusionTextureKey);
  const samplerId = input.samplerKey === undefined ? undefined : samplers.get(input.samplerKey);
  const desc: KernelMaterialDesc = {
    shaderProgramId,
    layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
    renderStateBits,
    queue,
    ...(baseColorTexId === undefined ? {} : { baseColorTextureId: baseColorTexId }),
    ...(normalTexId === undefined ? {} : { normalTextureId: normalTexId }),
    ...(mrTexId === undefined ? {} : { metallicRoughnessTextureId: mrTexId }),
    ...(emissiveTexId === undefined ? {} : { emissiveTextureId: emissiveTexId }),
    ...(occTexId === undefined ? {} : { occlusionTextureId: occTexId }),
    ...(samplerId === undefined ? {} : { samplerId }),
    ...(input.label === undefined ? {} : { label: input.label }),
  };
  return { transparent, masked, unlit, skinned, queue, baseColorTexId, desc };
}

function packCascadeViewUniforms(
  f: Float32Array,
  cascadeVps: readonly Float32Array[],
  cascadeCount: number,
  maxDist: number,
): void {
  for (let c = 0; c < 4; c++) {
    f.set(cascadeVps[Math.min(c, cascadeCount - 1)] as Float32Array, 16 + c * 16);
  }
  f[80] = maxDist * 0.25;
  f[81] = maxDist * 0.5;
  f[82] = maxDist * 0.75;
  f[83] = maxDist;
  const isTiled = cascadeCount > 1;
  for (let c = 0; c < 4; c++) {
    const base = 84 + c * 4;
    f[base] = isTiled ? (c & 1) * 0.5 : 0;
    f[base + 1] = isTiled ? ((c >> 1) & 1) * 0.5 : 0;
    f[base + 2] = isTiled ? 0.5 : 1;
    f[base + 3] = isTiled ? 0.5 : 1;
  }
}

function packSkylightAndShadowMetaUniforms(
  f: Float32Array,
  u: Uint32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  hasShadowLight: boolean,
  shadowLightIdx: number,
  cascadeCount: number,
  shadowMapSize: number,
): void {
  const sky = input.skylight;
  f[104] = sky?.skyColor[0] ?? 0.2;
  f[105] = sky?.skyColor[1] ?? 0.22;
  f[106] = sky?.skyColor[2] ?? 0.25;
  f[107] = sky?.intensity ?? 0.35;
  f[108] = sky?.groundColor?.[0] ?? sky?.skyColor[0] ?? 0.1;
  f[109] = sky?.groundColor?.[1] ?? sky?.skyColor[1] ?? 0.1;
  f[110] = sky?.groundColor?.[2] ?? sky?.skyColor[2] ?? 0.12;
  f[111] = 0.0025;

  u[112] = Math.min(input.lights.length, 16);
  u[113] = hasShadowLight ? 1 : 0;
  u[114] = shadowLightIdx >= 0 ? shadowLightIdx : 0xffff_ffff;
  u[115] = cascadeCount;

  const atlasDim = cascadeCount > 1 ? shadowMapSize * 2 : shadowMapSize;
  f[116] = 1 / atlasDim;
  f[117] = 1 / atlasDim;
  f[118] = atlasDim;
  f[119] = atlasDim;
}

function packFogUniforms(f: Float32Array, fog: KernelStandardFogInput | undefined): void {
  f[120] = fog?.color[0] ?? 0;
  f[121] = fog?.color[1] ?? 0;
  f[122] = fog?.color[2] ?? 0;
  f[123] = fogModeToCode(fog?.mode);
  f[124] = fog?.density ?? 0.02;
  f[125] = fog?.heightFalloff ?? 0;
  f[126] = fog?.near ?? 10;
  f[127] = fog?.far ?? 100;
  f[128] = fog?.maxOpacity ?? 1;
}

function collectUniformFallbackDraws(
  objects: readonly KernelStandardRenderObjectInput[],
  meshes: ReadonlyMap<KernelResourceKey, CachedMeshRecord>,
  materials: ReadonlyMap<KernelResourceKey, CachedMaterialRecord>,
): {
  readonly hasTransparent: boolean;
  readonly skinnedCount: number;
  readonly fallbackDraws: readonly KernelUniformFallbackDraw[];
} {
  let hasTransparent = false;
  const fallbackDraws: KernelUniformFallbackDraw[] = [];
  for (const obj of objects) {
    if (obj.visible === false) continue;
    const mesh = meshes.get(obj.meshKey);
    const mat = materials.get(obj.materialKey);
    if (mesh === undefined || mat === undefined) continue;
    if (mat.transparent) hasTransparent = true;
    const sub = mesh.submeshes[obj.submeshIndex ?? 0] ?? mesh.submeshes[0];
    if (sub === undefined) continue;
    fallbackDraws.push({
      meshId: mesh.meshId,
      indexCount: sub.indexCount,
      vertexCount: sub.vertexCount,
      isUint32Index: mesh.isUint32Index,
      firstIndex: sub.firstIndex,
      baseVertex: sub.baseVertex,
      firstVertex: sub.firstVertex,
      transparent: mat.transparent,
      unlit: mat.unlit,
      baseColor: mat.baseColor,
      emissive: mat.emissive,
      roughness: mat.roughness,
      metallic: mat.metallic,
      worldMatrix: obj.worldMatrix,
      baseColorTexId: mat.baseColorTexId,
    });
  }
  return { hasTransparent, skinnedCount: 0, fallbackDraws };
}

interface SceneObjectDiffResult {
  readonly hasTransparent: boolean;
  readonly skinnedCount: number;
  readonly upserts: readonly UpsertObjectInput[];
  readonly removed: readonly RenderObjectId[];
  readonly dirtyTransforms: readonly {
    readonly objectId: RenderObjectId;
    readonly worldMatrix: Float32Array;
  }[];
  readonly dirtyDrawParams: readonly {
    readonly objectId: RenderObjectId;
    readonly params: Float32Array;
  }[];
}

function computeObjectFlags(
  obj: KernelStandardRenderObjectInput,
  mat: CachedMaterialRecord,
): number {
  return (
    (obj.visible === false ? 0 : OBJ_FLAG_VISIBLE) |
    (obj.castShadow === false ? 0 : OBJ_FLAG_CAST_SHADOW) |
    (obj.receiveShadow === false ? 0 : OBJ_FLAG_RECEIVE_SHADOW) |
    (obj.frustumCulled === false ? 0 : OBJ_FLAG_FRUSTUM_CULLED) |
    (mat.transparent ? OBJ_FLAG_TRANSPARENT : 0) |
    (mat.masked ? OBJ_FLAG_MASKED : 0)
  );
}

function trackedObjectNeedsUpsert(
  prev: TrackedObjectState | undefined,
  meshId: MeshId,
  subIdx: number,
  materialId: MaterialId,
  layerMask: number,
  flags: number,
  queue: number,
  skinSlot: number,
): boolean {
  return (
    prev === undefined ||
    prev.meshId !== meshId ||
    prev.submeshIndex !== subIdx ||
    prev.materialId !== materialId ||
    prev.layerMask !== layerMask ||
    prev.flags !== flags ||
    prev.queue !== queue ||
    prev.skinSlot !== skinSlot
  );
}

function buildObjectDrawParams(
  obj: KernelStandardRenderObjectInput,
  skinSlot: number,
): Float32Array {
  const drawParams = new Float32Array(8);
  if (obj.tint !== undefined) {
    drawParams[0] = obj.tint[0];
    drawParams[1] = obj.tint[1];
    drawParams[2] = obj.tint[2];
    drawParams[3] = obj.tint[3];
  }
  drawParams[6] = obj.skinInLocalSpace === true ? 1 : 0;
  drawParams[7] = skinSlot;
  return drawParams;
}

function diffTrackedSceneObjects(
  objects: readonly KernelStandardRenderObjectInput[],
  meshes: ReadonlyMap<KernelResourceKey, CachedMeshRecord>,
  materials: ReadonlyMap<KernelResourceKey, CachedMaterialRecord>,
  trackedObjects: Map<number, TrackedObjectState>,
  idAlloc: { next: number },
): SceneObjectDiffResult {
  let hasTransparent = false;
  let skinnedCount = 0;
  const seen = new Set<number>();
  const upserts: UpsertObjectInput[] = [];
  const dirtyTransforms: {
    readonly objectId: RenderObjectId;
    readonly worldMatrix: Float32Array;
  }[] = [];
  const dirtyDrawParams: { readonly objectId: RenderObjectId; readonly params: Float32Array }[] =
    [];

  for (const obj of objects) {
    const mesh = meshes.get(obj.meshKey);
    const mat = materials.get(obj.materialKey);
    if (mesh === undefined || mat === undefined) continue;
    if (mat.transparent && obj.visible !== false) hasTransparent = true;
    const skinSlot = obj.skinSlot ?? 0;
    if (mesh.skinned && skinSlot > 0) skinnedCount += 1;

    seen.add(obj.entityId);
    const subIdx = obj.submeshIndex ?? 0;
    const layerMask = (obj.layerMask ?? 0xffff_ffff) >>> 0;
    const flags = computeObjectFlags(obj, mat);
    const queue = mesh.skinned ? Math.max(2451, Math.min(2490, mat.queue)) : mat.queue;
    const prev = trackedObjects.get(obj.entityId);

    if (
      trackedObjectNeedsUpsert(
        prev,
        mesh.meshId,
        subIdx,
        mat.materialId,
        layerMask,
        flags,
        queue,
        skinSlot,
      )
    ) {
      const objectId = prev?.objectId ?? (idAlloc.next++ as RenderObjectId);
      const storedWorld = prev?.worldMatrix ?? new Float32Array(16);
      storedWorld.set(obj.worldMatrix.subarray(0, 16), 0);
      trackedObjects.set(obj.entityId, {
        objectId,
        meshId: mesh.meshId,
        submeshIndex: subIdx,
        materialId: mat.materialId,
        layerMask,
        flags,
        queue,
        skinSlot,
        worldMatrix: storedWorld,
      });
      upserts.push({
        objectId,
        meshId: mesh.meshId,
        submeshStart: subIdx,
        submeshCount: 1,
        materialId: mat.materialId,
        layerMask,
        objFlags: flags,
        queue,
        entityOrder: obj.entityId & 0xffff,
        localBoundsMin: mesh.boundsMin,
        localBoundsMax: mesh.boundsMax,
        skinSlot,
      });
      dirtyTransforms.push({ objectId, worldMatrix: storedWorld });
      dirtyDrawParams.push({ objectId, params: buildObjectDrawParams(obj, skinSlot) });
    } else if (prev !== undefined && matsDiffer(prev.worldMatrix, obj.worldMatrix)) {
      prev.worldMatrix.set(obj.worldMatrix.subarray(0, 16), 0);
      dirtyTransforms.push({ objectId: prev.objectId, worldMatrix: prev.worldMatrix });
    }
  }

  const removed: RenderObjectId[] = [];
  for (const [entityId, state] of trackedObjects) {
    if (!seen.has(entityId)) {
      removed.push(state.objectId);
      trackedObjects.delete(entityId);
    }
  }
  return { hasTransparent, skinnedCount, upserts, removed, dirtyTransforms, dirtyDrawParams };
}

function encodeSceneLightInputs(lights: readonly KernelStandardLightInput[]): LightInput[] {
  return lights.map((l) => ({
    lightId: l.id as LightId,
    kind:
      l.kind === 'directional'
        ? LIGHT_KIND_DIRECTIONAL
        : l.kind === 'point'
          ? LIGHT_KIND_POINT
          : LIGHT_KIND_SPOT,
    position: l.position ?? [0, 0, 0],
    direction: l.direction ?? [0, -1, 0],
    color: l.color,
    intensity: l.intensity,
    range: l.range ?? 1e9,
    outerConeCos: l.outerConeCos ?? 0.5,
    castShadow: l.castShadow === true,
    cascadeCount: l.cascadeCount ?? 1,
    layerMask: 0xffff_ffff,
  }));
}

function writeSceneDeltaOperations(
  writer: SceneDeltaWriter,
  sceneRevision: number,
  prevRevision: number,
  baselineCommitted: boolean,
  diff: SceneObjectDiffResult,
  lightInputs: readonly LightInput[],
): void {
  writer.reset(
    1,
    sceneRevision,
    baselineCommitted ? prevRevision : 0,
    baselineCommitted ? 0 : DELTA_FLAG_BASELINE,
  );
  if (diff.removed.length > 0) writer.removeObjects(diff.removed);
  if (diff.upserts.length > 0) writer.upsertObjects(diff.upserts);
  if (diff.dirtyTransforms.length > 0) {
    const ids = new Uint32Array(diff.dirtyTransforms.length);
    const mats = new Float32Array(diff.dirtyTransforms.length * 16);
    for (let i = 0; i < diff.dirtyTransforms.length; i++) {
      const entry = diff.dirtyTransforms[i];
      if (entry === undefined) continue;
      ids[i] = entry.objectId;
      mats.set(entry.worldMatrix.subarray(0, 16), i * 16);
    }
    writer.setTransforms(ids, mats, diff.dirtyTransforms.length);
  }
  if (diff.dirtyDrawParams.length > 0) {
    const ids = new Uint32Array(diff.dirtyDrawParams.length);
    const flat = new Float32Array(diff.dirtyDrawParams.length * 8);
    for (let i = 0; i < diff.dirtyDrawParams.length; i++) {
      const entry = diff.dirtyDrawParams[i];
      if (entry === undefined) continue;
      ids[i] = entry.objectId;
      flat.set(entry.params.subarray(0, 8), i * 8);
    }
    writer.setDrawParams(ids, flat, diff.dirtyDrawParams.length);
  }
  writer.setLights(lightInputs);
}

function resolveTextureUploadConfig(input: KernelStandardTextureInput): {
  readonly width: number;
  readonly height: number;
  readonly format: TextureFormatCode;
  readonly arrayLayerCount: number;
  readonly mipLevelCount: number;
  readonly shouldGenerateMips: boolean;
  readonly usage: number;
  readonly payload: Uint8Array | undefined;
} {
  const width = Math.max(1, input.width | 0);
  const height = Math.max(1, input.height | 0);
  const format: TextureFormatCode =
    input.format === undefined
      ? ((input.srgb === true
          ? TEXTURE_FORMAT_RGBA8_UNORM_SRGB
          : TEXTURE_FORMAT_RGBA8_UNORM) as TextureFormatCode)
      : typeof input.format === 'string'
        ? gpuTextureFormatToCode(input.format)
        : input.format;
  const arrayLayerCount = Math.max(1, input.arrayLayerCount ?? 1);
  const canMipGen =
    input.generateMips === true &&
    arrayLayerCount === 1 &&
    !isFloat32FormatCode(format) &&
    !isCompressedTextureFormat(format) &&
    format !== TEXTURE_FORMAT_DEPTH32_FLOAT;
  const maxMips = Math.floor(Math.log2(Math.max(width, height))) + 1;
  const mipLevelCount = Math.max(1, (input.mipLevelCount ?? (canMipGen ? maxMips : 1)) | 0);
  const shouldGenerateMips = canMipGen && mipLevelCount > 1;
  const usage =
    GPU_TEX_TEXTURE_BINDING |
    GPU_TEX_COPY_DST |
    (shouldGenerateMips ? GPU_TEX_RENDER_ATTACHMENT : 0);
  const rawPayload = input.data ?? input.rgbaBytes;
  const payload =
    rawPayload === undefined
      ? undefined
      : rawPayload instanceof Uint8Array
        ? rawPayload
        : new Uint8Array(rawPayload.buffer, rawPayload.byteOffset, rawPayload.byteLength);
  return {
    width,
    height,
    format,
    arrayLayerCount,
    mipLevelCount,
    shouldGenerateMips,
    usage,
    payload,
  };
}

function isFloat32FormatCode(code: TextureFormatCode): boolean {
  return code === 11 || code === 12 || code === 13;
}

function shadowMatricesEqual(
  prev: readonly Float32Array[],
  next: readonly Float32Array[],
  cascadeCount: number,
): boolean {
  for (let c = 0; c < cascadeCount; c++) {
    const a = prev[c] as Float32Array;
    const b = next[c] as Float32Array;
    for (let i = 0; i < 16; i++) {
      if (Math.abs((a[i] as number) - (b[i] as number)) > 1e-6) return false;
    }
  }
  return true;
}

function buildStandardTopologyKey(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  base: {
    readonly hdrFormat: GPUTextureFormat;
    readonly outputFormat: GPUTextureFormat;
    readonly headless: boolean;
    readonly supportsScene4Bgl: boolean;
    readonly hasShadowLight: boolean;
    readonly shadowAtlasDim: number;
    readonly hasTransparent: boolean;
    readonly hasDebugLines: boolean;
    readonly hasUiOverlay: boolean;
    readonly directTargetOutput: boolean;
    readonly outputColorFormats: readonly GPUTextureFormat[];
    readonly hasExternalOutputTarget: boolean;
    readonly hasExternalDepthTarget: boolean;
    readonly hasBackgroundTexture: boolean;
  },
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): { readonly topology: KernelStandardGraphTopology; readonly topoKey: string } {
  const sampleCount: 1 | 4 = !base.directTargetOutput && input.camera.sampleCount === 4 ? 4 : 1;
  const aoEnabled = !base.directTargetOutput && input.camera.ao?.enabled === true;
  const topology: KernelStandardGraphTopology = {
    ...base,
    hasSkybox: input.skybox !== undefined,
    sampleCount,
    aoEnabled,
    bloomEnabled: !base.directTargetOutput && input.camera.bloom?.enabled === true,
    fxaaEnabled: !base.directTargetOutput && input.camera.fxaa === true,
    hasReadback: input.readbackTicketId !== undefined,
  };
  const topoKey = [
    topology.hdrFormat,
    topology.outputFormat,
    Number(topology.headless),
    Number(base.hasExternalOutputTarget),
    Number(base.directTargetOutput),
    base.outputColorFormats.join('+'),
    Number(base.hasExternalDepthTarget),
    Number(base.hasBackgroundTexture),
    Number(topology.supportsScene4Bgl),
    topology.hasShadowLight ? topology.shadowAtlasDim : 0,
    Number(topology.hasSkybox),
    Number(topology.hasTransparent),
    sampleCount,
    Number(aoEnabled),
    Number(topology.bloomEnabled),
    Number(topology.fxaaEnabled),
    Number(topology.hasDebugLines),
    Number(topology.hasUiOverlay),
    Number(topology.hasReadback),
    encodeFeatureTopologyKey(features),
  ].join(':');
  return { topology, topoKey };
}

function runStandardFrameCulls(
  kernel: RenderKernelExecutionTarget,
  supportsScene4Bgl: boolean,
  renderShadowPass: boolean,
  cascadeCount: number,
  cascadeVps: readonly Float32Array[],
  cascadeCamPositions: readonly [number, number, number][],
  camera: KernelStandardCameraInput,
): Result<{ readonly mainCullId: CullId; readonly shadowCullIds: readonly CullId[] }, KernelError> {
  if (!supportsScene4Bgl) {
    return ok({ mainCullId: 1 as CullId, shadowCullIds: [] });
  }
  const shadowCullIds: CullId[] = [];
  if (renderShadowPass) {
    for (let c = 0; c < cascadeCount; c++) {
      const sc = kernel.cull({
        viewProj: cascadeVps[c] as Float32Array,
        cameraPos: cascadeCamPositions[c] as readonly [number, number, number],
        flags: CULL_FLAG_INCLUDE_SHADOW_ONLY,
      });
      if (!sc.ok) return sc;
      shadowCullIds.push(sc.value.cullId);
    }
  }
  const mc = kernel.cull({
    viewProj: camera.viewProj,
    cameraPos: camera.position,
    layerMask: camera.cullMask ?? 0xffff_ffff,
    flags: 0,
  });
  if (!mc.ok) return mc;
  return ok({ mainCullId: mc.value.cullId, shadowCullIds });
}

function buildFallbackLightingPayload(input: Omit<KernelStandardFrameInput, 'objects'>): {
  readonly fallbackLightDir: readonly [number, number, number];
  readonly fallbackLightColorIntensity: readonly [number, number, number, number];
  readonly fallbackAmbient: readonly [number, number, number, number];
  readonly fallbackFog0: readonly [number, number, number, number];
  readonly fallbackFog1: readonly [number, number, number, number];
} {
  const primaryDir = input.lights.find((l) => l.kind === 'directional') ?? input.lights[0];
  const sky = input.skylight;
  const fog = input.fog;
  return {
    fallbackLightDir: primaryDir?.direction ?? [-0.5, -1, -0.3],
    fallbackLightColorIntensity: [
      primaryDir?.color[0] ?? 1,
      primaryDir?.color[1] ?? 1,
      primaryDir?.color[2] ?? 1,
      primaryDir?.intensity ?? 2.5,
    ],
    fallbackAmbient: [
      sky?.skyColor[0] ?? 0.2,
      sky?.skyColor[1] ?? 0.22,
      sky?.skyColor[2] ?? 0.25,
      sky?.intensity ?? 0.35,
    ],
    fallbackFog0: [
      fog?.color[0] ?? 0,
      fog?.color[1] ?? 0,
      fog?.color[2] ?? 0,
      fogModeToCode(fog?.mode),
    ],
    fallbackFog1: [fog?.density ?? 0.02, fog?.heightFalloff ?? 0, fog?.near ?? 10, fog?.far ?? 100],
  };
}

export class KernelStandardSceneRenderer {
  readonly kernel: RenderKernelExecutionTarget;
  readonly supportsScene4Bgl: boolean;
  private readonly assets: KernelAssetApi;
  private readonly shadowMapSize: number;
  private readonly hdrFormat: GPUTextureFormat;
  private readonly outputFormat: GPUTextureFormat;
  private readonly headless: boolean;
  private readonly defaultClearColor: readonly [number, number, number, number];

  private readonly postSampler: SamplerId;
  private readonly defaultWhiteTexture: TextureId;
  private readonly pbrShader: ShaderProgramId;
  private readonly skinnedPbrShader: ShaderProgramId;
  private readonly lineListShader: ShaderProgramId;
  private readonly lineStripShader: ShaderProgramId;
  private readonly pointsShader: ShaderProgramId;
  private readonly normalOverrideShader: ShaderProgramId;
  private readonly depthOverrideShader: ShaderProgramId;
  private readonly envBackgroundShader: ShaderProgramId;
  private readonly shadowShader: ShaderProgramId;
  private readonly skinnedShadowShader: ShaderProgramId;
  private readonly uniformPbrOpaqueShader: ShaderProgramId;
  private readonly uniformPbrTransparentShader: ShaderProgramId;
  private readonly skyboxShader: ShaderProgramId;
  private readonly ssaoShader: ShaderProgramId;
  private readonly ssaoMsaaShader: ShaderProgramId;
  private readonly bloomExtractHShader: ShaderProgramId;
  private readonly bloomBlurVShader: ShaderProgramId;
  private readonly bloomCompositeShader: ShaderProgramId;
  private readonly tonemapLdrShader: ShaderProgramId;
  private readonly tonemapOutputShader: ShaderProgramId;
  private readonly fxaaOutputShader: ShaderProgramId;
  private readonly debugLinesShader: ShaderProgramId;
  private readonly uiOverlayOutputShader: ShaderProgramId;
  private readonly uiLayerOutputShader: ShaderProgramId;

  private readonly meshes = new Map<KernelResourceKey, CachedMeshRecord>();
  private readonly textures = new Map<KernelResourceKey, TextureId>();
  private readonly externalTextureKeys = new Set<KernelResourceKey>();
  private readonly samplers = new Map<KernelResourceKey, SamplerId>();
  private readonly materials = new Map<KernelResourceKey, CachedMaterialRecord>();
  private readonly customShaders = new Map<
    KernelResourceKey,
    { readonly shaderId: ShaderProgramId; readonly skinned: boolean }
  >();
  private readonly formatMatchedShaders = new Map<string, ShaderProgramId>();
  private readonly pendingMipGenTextures: TextureId[] = [];
  private readonly trackedObjects = new Map<number, TrackedObjectState>();
  private readonly features: KernelRenderFeature<KernelStandardPipelineFrame>[] = [];
  private readonly graphCache = new KernelGraphCache<KernelStandardPipelineFrame>();

  private cachedShadowTextureId: TextureId | undefined;
  private cachedShadowAtlasDim = 0;
  private shadowCacheValid = false;
  private lastShadowCastersRevision = -1;
  private lastShadowCascadeCount = 0;
  private lastShadowLightIdx = -1;
  private readonly lastShadowVps: readonly Float32Array[] = [
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array(16),
  ];
  private shadowCacheHits = 0;
  private shadowCacheMisses = 0;
  private internalShadowCastersRevision = 0;

  private uiDynamicTexId: DynamicTextureId | undefined;
  private uiRevision = 0;
  private uiOverlayActive = false;
  private debugLineBuffer: BufferId | undefined;
  private debugLineCapacityBytes = 0;
  private debugLineVertexCount = 0;

  private nextObjectId = 1;
  private framesSubmitted = 0;
  private sceneRevision = 0;
  private baselineCommitted = false;
  private disposed = false;

  // Persistent zero-alloc UBO scratch views
  private readonly viewUboBuf = new ArrayBuffer(VIEW_UBO_BYTES);
  private readonly viewUboF32 = new Float32Array(this.viewUboBuf);
  private readonly viewUboU32 = new Uint32Array(this.viewUboBuf);
  private readonly viewUboBytes = new Uint8Array(this.viewUboBuf);
  private readonly cascadeVps: readonly Float32Array[] = [
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array(16),
  ];
  private readonly cascadeCamPositions: readonly [number, number, number][] = [
    [0, 10, 0],
    [0, 10, 0],
    [0, 10, 0],
    [0, 10, 0],
  ];
  private readonly cascadeViewUboF32: readonly Float32Array[] = [
    new Float32Array(SHADOW_VIEW_UBO_BYTES / 4),
    new Float32Array(SHADOW_VIEW_UBO_BYTES / 4),
    new Float32Array(SHADOW_VIEW_UBO_BYTES / 4),
    new Float32Array(SHADOW_VIEW_UBO_BYTES / 4),
  ];
  private readonly cascadeViewUboBytes: readonly Uint8Array[];
  private readonly shadowViewScratch = new Float32Array(16);
  private readonly shadowOrthoScratch = new Float32Array(16);
  private readonly invViewProjScratch = new Float32Array(16);
  private readonly skyboxUboF32 = new Float32Array(28);
  private readonly skyboxUboBytes: Uint8Array;
  private readonly aoUboF32 = new Float32Array(24);
  private readonly aoUboBytes: Uint8Array;
  private readonly bloomUboF32 = new Float32Array(4);
  private readonly bloomUboBytes: Uint8Array;
  private readonly tonemapUboF32 = new Float32Array(4);
  private readonly tonemapUboBytes: Uint8Array;
  private readonly fxaaUboF32 = new Float32Array(4);
  private readonly fxaaUboBytes: Uint8Array;

  private constructor(
    kernel: RenderKernelExecutionTarget,
    assets: KernelAssetApi,
    options: KernelStandardRendererOptions,
    shaders: {
      readonly postSampler: SamplerId;
      readonly defaultWhiteTexture: TextureId;
      readonly pbr: ShaderProgramId;
      readonly skinnedPbr: ShaderProgramId;
      readonly lineList: ShaderProgramId;
      readonly lineStrip: ShaderProgramId;
      readonly points: ShaderProgramId;
      readonly normalOverride: ShaderProgramId;
      readonly depthOverride: ShaderProgramId;
      readonly envBackground: ShaderProgramId;
      readonly shadow: ShaderProgramId;
      readonly skinnedShadow: ShaderProgramId;
      readonly uniformPbrOpaque: ShaderProgramId;
      readonly uniformPbrTransparent: ShaderProgramId;
      readonly skybox: ShaderProgramId;
      readonly ssao: ShaderProgramId;
      readonly ssaoMsaa: ShaderProgramId;
      readonly bloomExtractH: ShaderProgramId;
      readonly bloomBlurV: ShaderProgramId;
      readonly bloomComposite: ShaderProgramId;
      readonly tonemapLdr: ShaderProgramId;
      readonly tonemapOutput: ShaderProgramId;
      readonly fxaaOutput: ShaderProgramId;
      readonly debugLines: ShaderProgramId;
      readonly uiOverlayOutput: ShaderProgramId;
      readonly uiLayerOutput: ShaderProgramId;
    },
    hdrFormat: GPUTextureFormat,
    outputFormat: GPUTextureFormat,
  ) {
    this.kernel = kernel;
    this.assets = assets;
    this.supportsScene4Bgl = resolveSupportsScene4Bgl(kernel);
    this.shadowMapSize = Math.max(256, options.shadowMapSize ?? 1024);
    this.hdrFormat = hdrFormat;
    this.outputFormat = outputFormat;
    this.headless = options.headless === true;
    this.defaultClearColor = options.defaultClearColor ?? [0.05, 0.06, 0.08, 1];

    this.postSampler = shaders.postSampler;
    this.defaultWhiteTexture = shaders.defaultWhiteTexture;
    this.pbrShader = shaders.pbr;
    this.skinnedPbrShader = shaders.skinnedPbr;
    this.lineListShader = shaders.lineList;
    this.lineStripShader = shaders.lineStrip;
    this.pointsShader = shaders.points;
    this.normalOverrideShader = shaders.normalOverride;
    this.depthOverrideShader = shaders.depthOverride;
    this.envBackgroundShader = shaders.envBackground;
    this.shadowShader = shaders.shadow;
    this.skinnedShadowShader = shaders.skinnedShadow;
    this.uniformPbrOpaqueShader = shaders.uniformPbrOpaque;
    this.uniformPbrTransparentShader = shaders.uniformPbrTransparent;
    this.skyboxShader = shaders.skybox;
    this.ssaoShader = shaders.ssao;
    this.ssaoMsaaShader = shaders.ssaoMsaa;
    this.bloomExtractHShader = shaders.bloomExtractH;
    this.bloomBlurVShader = shaders.bloomBlurV;
    this.bloomCompositeShader = shaders.bloomComposite;
    this.tonemapLdrShader = shaders.tonemapLdr;
    this.tonemapOutputShader = shaders.tonemapOutput;
    this.fxaaOutputShader = shaders.fxaaOutput;
    this.debugLinesShader = shaders.debugLines;
    this.uiOverlayOutputShader = shaders.uiOverlayOutput;
    this.uiLayerOutputShader = shaders.uiLayerOutput;

    this.cascadeViewUboBytes = this.cascadeViewUboF32.map(
      (f) => new Uint8Array(f.buffer, f.byteOffset, f.byteLength),
    );
    this.skyboxUboBytes = new Uint8Array(
      this.skyboxUboF32.buffer,
      this.skyboxUboF32.byteOffset,
      this.skyboxUboF32.byteLength,
    );
    this.aoUboBytes = new Uint8Array(
      this.aoUboF32.buffer,
      this.aoUboF32.byteOffset,
      this.aoUboF32.byteLength,
    );
    this.bloomUboBytes = new Uint8Array(
      this.bloomUboF32.buffer,
      this.bloomUboF32.byteOffset,
      this.bloomUboF32.byteLength,
    );
    this.tonemapUboBytes = new Uint8Array(
      this.tonemapUboF32.buffer,
      this.tonemapUboF32.byteOffset,
      this.tonemapUboF32.byteLength,
    );
    this.fxaaUboBytes = new Uint8Array(
      this.fxaaUboF32.buffer,
      this.fxaaUboF32.byteOffset,
      this.fxaaUboF32.byteLength,
    );
  }

  static create(
    kernel: RenderKernelExecutionTarget,
    options: KernelStandardRendererOptions = {},
  ): Result<KernelStandardSceneRenderer, KernelError> {
    const assets = kernel.assets as KernelAssetApi | undefined;
    if (assets === undefined) {
      return kernelErr(
        'kernel-capability-unsupported',
        'KernelStandardSceneRenderer.create',
        'RenderKernelExecutionTarget with assets API',
        'pass a NativeRenderKernel, WasmRenderKernel, TsRenderKernel, or WasmWgpuRenderKernel',
      );
    }
    const supports4Bgl = resolveSupportsScene4Bgl(kernel);
    const hdrFormat: GPUTextureFormat =
      options.hdrFormat ?? (supports4Bgl ? 'rgba16float' : 'rgba8unorm');
    const outputFormat: GPUTextureFormat = options.outputFormat ?? 'rgba8unorm';

    const smpRes = assets.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      label: 'standard.post-sampler',
    });
    if (!smpRes.ok) return smpRes;

    const whiteRes = assets.createTexture(
      {
        width: 1,
        height: 1,
        format: TEXTURE_FORMAT_RGBA8_UNORM as TextureFormatCode,
        label: 'standard.default-white',
      },
      new Uint8Array([255, 255, 255, 255]),
    );
    if (!whiteRes.ok) return whiteRes;

    const sceneShaders = registerStandardSceneShaders(assets, supports4Bgl, hdrFormat);
    if (!sceneShaders.ok) return sceneShaders;
    const primShaders = registerStandardPrimitiveShaders(assets, supports4Bgl, hdrFormat);
    if (!primShaders.ok) return primShaders;
    const postShaders = registerStandardPostShaders(assets, hdrFormat, outputFormat);
    if (!postShaders.ok) return postShaders;

    return ok(
      new KernelStandardSceneRenderer(
        kernel,
        assets,
        options,
        {
          postSampler: smpRes.value,
          defaultWhiteTexture: whiteRes.value,
          ...sceneShaders.value,
          ...primShaders.value,
          ...postShaders.value,
        },
        hdrFormat,
        outputFormat,
      ),
    );
  }

  registerFeature(
    feature: KernelRenderFeature<KernelStandardPipelineFrame>,
  ): Result<void, KernelError> {
    if (this.features.some((f) => f.name === feature.name)) {
      return kernelErr(
        'kernel-handle-invalid',
        'KernelStandardSceneRenderer.registerFeature',
        'unique feature name',
        `feature '${feature.name}' is already registered`,
      );
    }
    this.features.push(feature);
    this.graphCache.invalidate();
    return ok(undefined);
  }

  unregisterFeature(name: string): boolean {
    const idx = this.features.findIndex((f) => f.name === name);
    if (idx < 0) return false;
    this.features.splice(idx, 1);
    this.graphCache.invalidate();
    return true;
  }

  setFeatureEnabled(name: string, enabled: boolean): boolean {
    const idx = this.features.findIndex((f) => f.name === name);
    if (idx < 0) return false;
    const prev = this.features[idx];
    if (prev === undefined) return false;
    this.features[idx] = { ...prev, enabled };
    this.graphCache.invalidate();
    return true;
  }

  listFeatures(): readonly {
    readonly name: string;
    readonly stage: string;
    readonly enabled: boolean;
  }[] {
    return this.features.map((f) => ({
      name: f.name,
      stage: f.stage,
      enabled: f.enabled !== false,
    }));
  }

  ensureMesh(input: KernelStandardMeshInput): Result<MeshId, KernelError> {
    const existing = this.meshes.get(input.key);
    if (existing !== undefined) return ok(existing.meshId);
    const skinned = input.skinned === true;
    const stride = skinned ? 20 : 12;
    const vertexCount = Math.floor(input.vertices.length / stride);
    const indexCount = input.indices?.length ?? 0;
    const isUint32Index = input.indices instanceof Uint32Array;
    const submeshes = (
      input.submeshes && input.submeshes.length > 0
        ? input.submeshes
        : [{ firstIndex: 0, indexCount, baseVertex: 0, firstVertex: 0, vertexCount }]
    ).map((s) => ({
      firstIndex: s.firstIndex ?? 0,
      indexCount: s.indexCount ?? indexCount,
      baseVertex: s.baseVertex ?? 0,
      firstVertex: s.firstVertex ?? 0,
      vertexCount: s.vertexCount ?? vertexCount,
    }));
    const vBytes = new Uint8Array(
      input.vertices.buffer,
      input.vertices.byteOffset,
      input.vertices.byteLength,
    );
    const iBytes =
      input.indices !== undefined
        ? new Uint8Array(input.indices.buffer, input.indices.byteOffset, input.indices.byteLength)
        : undefined;
    const res = this.assets.createMesh(
      {
        vertexLayoutId: skinned ? 2 : 1,
        vertexCount,
        indexCount,
        isUint32Index,
        topology: topologyToMeshCode(input.topology),
        submeshes,
        ...(input.label === undefined ? {} : { label: input.label }),
      },
      vBytes,
      iBytes,
    );
    if (!res.ok) return res;
    const bounds =
      input.boundsMin !== undefined && input.boundsMax !== undefined
        ? { min: input.boundsMin, max: input.boundsMax }
        : computeInterleavedBounds(input.vertices, stride);
    this.meshes.set(input.key, {
      meshId: res.value,
      skinned,
      indexCount,
      vertexCount,
      isUint32Index,
      submeshes,
      boundsMin: bounds.min,
      boundsMax: bounds.max,
    });
    return res;
  }

  ensureTexture(input: KernelStandardTextureInput): Result<TextureId, KernelError> {
    const existing = this.textures.get(input.key);
    if (existing !== undefined) return ok(existing);
    const cfg = resolveTextureUploadConfig(input);
    const res = this.assets.createTexture(
      {
        width: cfg.width,
        height: cfg.height,
        format: cfg.format,
        mipLevelCount: cfg.mipLevelCount,
        arrayLayerCount: cfg.arrayLayerCount,
        usage: cfg.usage,
        ...(input.label === undefined ? {} : { label: input.label }),
      },
      cfg.payload,
    );
    if (!res.ok) return res;
    this.textures.set(input.key, res.value);
    if (cfg.shouldGenerateMips) {
      this.pendingMipGenTextures.push(res.value);
    }
    return res;
  }

  ensureSampler(key: KernelResourceKey, desc: KernelSamplerDesc): Result<SamplerId, KernelError> {
    const existing = this.samplers.get(key);
    if (existing !== undefined) return ok(existing);
    const res = this.assets.createSampler(desc);
    if (!res.ok) return res;
    this.samplers.set(key, res.value);
    return res;
  }

  removeSampler(key: KernelResourceKey): boolean {
    const id = this.samplers.get(key);
    if (id === undefined) return false;
    this.assets.destroySampler(id);
    this.samplers.delete(key);
    return true;
  }

  invalidateShadowCache(): void {
    this.shadowCacheValid = false;
  }

  registerCustomShader(
    key: KernelResourceKey,
    code: string,
    options?: KernelStandardCustomShaderOptions,
  ): Result<ShaderProgramId, KernelError> {
    const skinned = options?.skinned === true;
    const res = this.assets.registerShaderProgram({
      code,
      vertexEntryPoint: options?.vertexEntryPoint ?? 'vs_main',
      fragmentEntryPoint: options?.fragmentEntryPoint ?? 'fs_main',
      layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
      vertexBufferLayouts: skinned ? KERNEL_VERTEX_LAYOUT_SKINNED : KERNEL_VERTEX_LAYOUT_STANDARD,
      colorFormats: options?.colorFormats ?? [this.hdrFormat],
      depthFormat: 'depth32float',
      ...(options?.primitiveTopology === undefined
        ? {}
        : { primitiveTopology: options.primitiveTopology }),
      ...(options?.blendMode === undefined ? {} : { blendMode: options.blendMode }),
      label: options?.label ?? `standard.custom.${String(key)}`,
    });
    if (!res.ok) return res;
    this.customShaders.set(key, { shaderId: res.value, skinned });
    return res;
  }

  ensureMaterial(input: KernelStandardMaterialInput): Result<MaterialId, KernelError> {
    const existing = this.materials.get(input.key);
    const params = new Float32Array(MATERIAL_UBO_FLOATS);
    writeMaterialUbo(params, input, input.normalTextureKey !== undefined);
    const paramBytes = new Uint8Array(params.buffer, params.byteOffset, params.byteLength);

    if (existing !== undefined) {
      updateCachedMaterialRecord(existing, input);
      this.assets.updateMaterialParams?.(existing.materialId, paramBytes);
      return ok(existing.materialId);
    }

    const resolved = resolveNewMaterialSetup(
      input,
      this.customShaders,
      this.textures,
      this.samplers,
      {
        pbr: this.pbrShader,
        skinnedPbr: this.skinnedPbrShader,
        lineList: this.lineListShader,
        lineStrip: this.lineStripShader,
        points: this.pointsShader,
      },
    );
    const matIdRes = this.supportsScene4Bgl
      ? this.assets.createMaterial(resolved.desc, paramBytes)
      : ok((this.materials.size + 1) as MaterialId);
    if (!matIdRes.ok) return matIdRes;

    this.materials.set(input.key, {
      materialId: matIdRes.value,
      transparent: resolved.transparent,
      masked: resolved.masked,
      unlit: resolved.unlit,
      skinned: resolved.skinned,
      queue: resolved.queue,
      baseColor: [input.baseColor[0], input.baseColor[1], input.baseColor[2], input.baseColor[3]],
      emissive: [input.emissive?.[0] ?? 0, input.emissive?.[1] ?? 0, input.emissive?.[2] ?? 0],
      roughness: input.roughness ?? 0.5,
      metallic: input.metallic ?? 0.0,
      baseColorTexId: resolved.baseColorTexId,
    });
    return matIdRes;
  }

  getMeshRecord(key: KernelResourceKey): Readonly<CachedMeshRecord> | undefined {
    return this.meshes.get(key);
  }

  getMaterialRecord(key: KernelResourceKey): Readonly<CachedMaterialRecord> | undefined {
    return this.materials.get(key);
  }

  getTextureId(key: KernelResourceKey): TextureId | undefined {
    return this.textures.get(key);
  }

  updateMeshVertices(key: KernelResourceKey, vertices: Float32Array): Result<boolean, KernelError> {
    const rec = this.meshes.get(key);
    if (rec === undefined || this.assets.updateMeshVertices === undefined) return ok(false);
    const bytes = new Uint8Array(vertices.buffer, vertices.byteOffset, vertices.byteLength);
    const res = this.assets.updateMeshVertices(rec.meshId, bytes);
    if (!res.ok) return res;
    this.shadowCacheValid = false;
    return ok(true);
  }

  removeMesh(key: KernelResourceKey): boolean {
    const rec = this.meshes.get(key);
    if (rec === undefined) return false;
    this.assets.destroyMesh(rec.meshId);
    this.meshes.delete(key);
    return true;
  }

  removeTexture(key: KernelResourceKey): boolean {
    const id = this.textures.get(key);
    if (id === undefined) return false;
    if (!this.externalTextureKeys.delete(key)) {
      this.assets.destroyTexture(id);
    }
    this.textures.delete(key);
    return true;
  }

  /** Associates an externally owned GPU `TextureId` (such as an offscreen render target) with `key`. */
  registerExternalTexture(key: KernelResourceKey, textureId: TextureId): void {
    this.textures.set(key, textureId);
    this.externalTextureKeys.add(key);
  }

  /** Detaches an externally owned texture key without destroying the underlying GPU texture. */
  unregisterExternalTexture(key: KernelResourceKey): boolean {
    if (!this.externalTextureKeys.delete(key)) return false;
    return this.textures.delete(key);
  }

  removeMaterial(key: KernelResourceKey): boolean {
    const rec = this.materials.get(key);
    if (rec === undefined) return false;
    if (this.supportsScene4Bgl) this.assets.destroyMaterial(rec.materialId);
    this.materials.delete(key);
    return true;
  }

  setSkinJoints(slotOffset: number, jointMatrices: Float32Array): Result<void, KernelError> {
    this.shadowCacheValid = false;
    if (this.assets.setSkinJoints === undefined) return ok(undefined);
    return this.assets.setSkinJoints(slotOffset, jointMatrices);
  }

  setUiOverlayRgba(
    width: number,
    height: number,
    rgbaBytes: Uint8Array,
  ): Result<void, KernelError> {
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    if (this.uiDynamicTexId === undefined) {
      const created = this.assets.createDynamicTexture({
        width: w,
        height: h,
        format: TEXTURE_FORMAT_RGBA8_UNORM as TextureFormatCode,
        label: 'standard.ui-overlay',
      });
      if (!created.ok) return created;
      this.uiDynamicTexId = created.value;
    }
    this.uiRevision += 1;
    const up = this.assets.uploadDynamicTexture(
      this.uiDynamicTexId,
      this.uiRevision,
      w,
      h,
      rgbaBytes,
    );
    if (!up.ok) return up;
    if (!this.uiOverlayActive) {
      this.uiOverlayActive = true;
      this.graphCache.invalidate();
    }
    return ok(undefined);
  }

  clearUiOverlay(): void {
    if (this.uiOverlayActive) {
      this.uiOverlayActive = false;
      this.graphCache.invalidate();
    }
  }

  setDebugLines(vertices: Float32Array | null): Result<void, KernelError> {
    if (vertices === null || vertices.length < 7) {
      if (this.debugLineVertexCount > 0) {
        this.debugLineVertexCount = 0;
        this.graphCache.invalidate();
      }
      return ok(undefined);
    }
    const bytes = new Uint8Array(vertices.buffer, vertices.byteOffset, vertices.byteLength);
    if (this.debugLineBuffer === undefined || bytes.byteLength > this.debugLineCapacityBytes) {
      if (this.debugLineBuffer !== undefined) this.assets.destroyBuffer(this.debugLineBuffer);
      const cap = Math.max(4096, bytes.byteLength * 2);
      const created = this.assets.createBuffer(
        { size: cap, usage: GPU_USAGE_VERTEX | GPU_USAGE_COPY_DST, label: 'standard.debug-lines' },
        bytes,
      );
      if (!created.ok) return created;
      this.debugLineBuffer = created.value;
      this.debugLineCapacityBytes = cap;
    } else {
      const w = this.assets.writeBuffer(this.debugLineBuffer, 0, bytes);
      if (!w.ok) return w;
    }
    const hadLines = this.debugLineVertexCount > 0;
    this.debugLineVertexCount = Math.floor(vertices.length / 7);
    if (!hadLines && this.debugLineVertexCount > 0) this.graphCache.invalidate();
    return ok(undefined);
  }

  clearDebugLines(): void {
    if (this.debugLineVertexCount > 0) {
      this.debugLineVertexCount = 0;
      this.graphCache.invalidate();
    }
  }

  private computeCascadeShadowMatrices(
    camera: KernelStandardCameraInput,
    light: KernelStandardLightInput,
  ): number {
    const cascadeCount = Math.max(1, Math.min(4, light.cascadeCount ?? 1));
    const dir = light.direction ?? [-0.5, -1.0, -0.3];
    const len = Math.hypot(dir[0], dir[1], dir[2]);
    const dx = len > 1e-5 ? dir[0] / len : 0;
    const dy = len > 1e-5 ? dir[1] / len : -1;
    const dz = len > 1e-5 ? dir[2] / len : 0;
    const target = light.shadowTarget ?? [0, 0, 0];
    const baseDist = Math.max(2, light.shadowDistance ?? 24);
    const up: readonly [number, number, number] = Math.abs(dy) > 0.95 ? [0, 0, 1] : [0, 1, 0];

    for (let c = 0; c < cascadeCount; c++) {
      const vpOut = this.cascadeVps[c] as Float32Array;
      if (c === 0 && light.shadowViewProj !== undefined) {
        vpOut.set(light.shadowViewProj.subarray(0, 16), 0);
      } else {
        const scale = cascadeCount === 1 ? 1 : (c + 1) / cascadeCount;
        const halfExtent = baseDist * 0.5 * scale;
        const eye: [number, number, number] = [
          target[0] - dx * baseDist,
          target[1] - dy * baseDist,
          target[2] - dz * baseDist,
        ];
        (this.cascadeCamPositions[c] as [number, number, number])[0] = eye[0];
        (this.cascadeCamPositions[c] as [number, number, number])[1] = eye[1];
        (this.cascadeCamPositions[c] as [number, number, number])[2] = eye[2];
        kernelMat4Ortho(
          -halfExtent,
          halfExtent,
          -halfExtent,
          halfExtent,
          0.5,
          baseDist * 2.5,
          this.shadowOrthoScratch,
        );
        kernelMat4LookAt(eye, target, up, this.shadowViewScratch);
        kernelMat4Multiply(this.shadowOrthoScratch, this.shadowViewScratch, vpOut);
      }
      const cUbo = this.cascadeViewUboF32[c] as Float32Array;
      cUbo.set(camera.viewProj, 0);
      cUbo.set(vpOut, 16);
    }
    return cascadeCount;
  }

  private computeSpotOrPointShadowMatrix(
    slot: number,
    camera: KernelStandardCameraInput,
    light: KernelStandardLightInput,
  ): void {
    const vpOut = this.cascadeVps[slot] as Float32Array;
    const pos = light.position ?? [0, 5, 0];
    const camPos = this.cascadeCamPositions[slot] as [number, number, number];
    camPos[0] = pos[0];
    camPos[1] = pos[1];
    camPos[2] = pos[2];
    if (light.shadowViewProj !== undefined) {
      vpOut.set(light.shadowViewProj.subarray(0, 16), 0);
    } else {
      const dir = light.direction ?? [0, -1, 0];
      const dLen = Math.hypot(dir[0], dir[1], dir[2]);
      const dx = dLen > 1e-5 ? dir[0] / dLen : 0;
      const dy = dLen > 1e-5 ? dir[1] / dLen : -1;
      const dz = dLen > 1e-5 ? dir[2] / dLen : 0;
      const target: readonly [number, number, number] = light.shadowTarget ?? [
        pos[0] + dx,
        pos[1] + dy,
        pos[2] + dz,
      ];
      const up: readonly [number, number, number] = Math.abs(dy) > 0.95 ? [0, 0, 1] : [0, 1, 0];
      const outerCos = Math.max(-0.99, Math.min(0.99, light.outerConeCos ?? 0.5));
      const fov =
        light.kind === 'spot'
          ? Math.max(0.15, Math.min(Math.PI * 0.92, Math.acos(outerCos) * 2))
          : Math.PI * 0.65;
      const far = Math.max(
        2,
        light.shadowDistance ?? (light.range && light.range < 1e7 ? light.range : 40),
      );
      const near = Math.max(0.05, Math.min(far * 0.9, light.shadowNear ?? 0.25));
      kernelMat4Perspective(fov, 1.0, near, far, this.shadowOrthoScratch);
      kernelMat4LookAt(pos, target, up, this.shadowViewScratch);
      kernelMat4Multiply(this.shadowOrthoScratch, this.shadowViewScratch, vpOut);
    }
    const cUbo = this.cascadeViewUboF32[slot] as Float32Array;
    cUbo.set(camera.viewProj, 0);
    cUbo.set(vpOut, 16);
  }

  private packViewUniforms(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    hasShadowLight: boolean,
    shadowLightIdx: number,
    cascadeCount: number,
  ): void {
    const f = this.viewUboF32;
    const u = this.viewUboU32;
    f.fill(0);
    f.set(input.camera.viewProj, 0);
    packCascadeViewUniforms(
      f,
      this.cascadeVps,
      cascadeCount,
      Math.max(2, input.lights[shadowLightIdx]?.shadowDistance ?? 24),
    );
    f[100] = input.camera.position[0];
    f[101] = input.camera.position[1];
    f[102] = input.camera.position[2];
    f[103] = input.camera.exposure ?? 1.0;
    packSkylightAndShadowMetaUniforms(
      f,
      u,
      input,
      hasShadowLight,
      shadowLightIdx,
      cascadeCount,
      this.shadowMapSize,
    );
    packFogUniforms(f, input.fog);
    const cp = input.camera.clippingPlane;
    if (cp !== undefined) {
      f[132] = cp[0];
      f[133] = cp[1];
      f[134] = cp[2];
      f[135] = cp[3];
    }
    if (input.envCubeTextureId !== undefined) {
      f[136] = Math.max(0, input.envCubeIntensity ?? 1.0);
      f[137] = Math.max(0, (input.envCubeMipCount ?? 1) - 1);
    }
  }

  private packPostUniforms(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    width: number,
    height: number,
  ): void {
    if (input.skybox !== undefined) {
      kernelMat4Invert(input.camera.viewProj, this.invViewProjScratch);
      this.skyboxUboF32.set(this.invViewProjScratch, 0);
      this.skyboxUboF32[16] = input.skybox.zenithColor[0];
      this.skyboxUboF32[17] = input.skybox.zenithColor[1];
      this.skyboxUboF32[18] = input.skybox.zenithColor[2];
      this.skyboxUboF32[19] = input.skybox.intensity ?? 1.0;
      this.skyboxUboF32[20] = input.skybox.horizonColor[0];
      this.skyboxUboF32[21] = input.skybox.horizonColor[1];
      this.skyboxUboF32[22] = input.skybox.horizonColor[2];
      this.skyboxUboF32[23] = 0;
      const g = input.skybox.groundColor ?? input.skybox.horizonColor;
      this.skyboxUboF32[24] = g[0];
      this.skyboxUboF32[25] = g[1];
      this.skyboxUboF32[26] = g[2];
      this.skyboxUboF32[27] = 0;
    }
    if (input.camera.ao?.enabled === true) {
      const proj = input.camera.proj ?? input.camera.viewProj;
      kernelMat4Invert(proj, this.invViewProjScratch);
      this.aoUboF32.set(this.invViewProjScratch, 0);
      this.aoUboF32[16] = input.camera.ao.radius ?? 0.5;
      this.aoUboF32[17] = input.camera.ao.intensity ?? 1.0;
      this.aoUboF32[18] = 1 / Math.max(1, width);
      this.aoUboF32[19] = 1 / Math.max(1, height);
      this.aoUboF32[20] = Math.max(4, Math.min(16, input.camera.ao.samples ?? 8));
      this.aoUboF32[21] = 0.02;
      this.aoUboF32[22] = width;
      this.aoUboF32[23] = height;
    }
    const bw = Math.max(1, width >> 1);
    const bh = Math.max(1, height >> 1);
    this.bloomUboF32[0] = input.camera.bloom?.threshold ?? 1.0;
    this.bloomUboF32[1] = input.camera.bloom?.intensity ?? 0.65;
    this.bloomUboF32[2] = 1 / bw;
    this.bloomUboF32[3] = 1 / bh;

    this.tonemapUboF32[0] = tonemapModeToCode(input.camera.tonemap);
    this.tonemapUboF32[1] =
      input.camera.vignette?.enabled === true ? (input.camera.vignette.intensity ?? 0.35) : 0;
    this.tonemapUboF32[2] = input.camera.vignette?.smoothness ?? 0.45;
    this.tonemapUboF32[3] = 1.0;

    this.fxaaUboF32[0] = 1 / Math.max(1, width);
    this.fxaaUboF32[1] = 1 / Math.max(1, height);
    this.fxaaUboF32[2] = width;
    this.fxaaUboF32[3] = height;
  }

  private syncSceneDelta(input: KernelStandardFrameInput): Result<
    {
      readonly hasTransparent: boolean;
      readonly skinnedCount: number;
      readonly fallbackDraws: readonly KernelUniformFallbackDraw[];
    },
    KernelError
  > {
    if (!this.supportsScene4Bgl) {
      return ok(collectUniformFallbackDraws(input.objects, this.meshes, this.materials));
    }

    const beginDelta = this.kernel.beginSceneDelta?.bind(this.kernel);
    const commitDelta = this.kernel.commitSceneDelta?.bind(this.kernel);
    if (beginDelta === undefined || commitDelta === undefined) {
      return ok({ hasTransparent: false, skinnedCount: 0, fallbackDraws: [] });
    }

    const idAlloc = { next: this.nextObjectId };
    const diff = diffTrackedSceneObjects(
      input.objects,
      this.meshes,
      this.materials,
      this.trackedObjects,
      idAlloc,
    );
    this.nextObjectId = idAlloc.next;

    const writer: SceneDeltaWriter = beginDelta();
    const prevRevision = this.sceneRevision;
    this.sceneRevision += 1;
    writeSceneDeltaOperations(
      writer,
      this.sceneRevision,
      prevRevision,
      this.baselineCommitted,
      diff,
      encodeSceneLightInputs(input.lights),
    );

    const commitRes = commitDelta(writer);
    if (!commitRes.ok) return commitRes;
    this.baselineCommitted = true;
    if (
      diff.upserts.length > 0 ||
      diff.removed.length > 0 ||
      diff.dirtyTransforms.length > 0 ||
      diff.skinnedCount > 0
    ) {
      this.internalShadowCastersRevision += 1;
    }
    return ok({
      hasTransparent: diff.hasTransparent,
      skinnedCount: diff.skinnedCount,
      fallbackDraws: [],
    });
  }

  private ensurePersistentShadowTexture(atlasDim: number): Result<TextureId, KernelError> {
    if (this.cachedShadowTextureId !== undefined && this.cachedShadowAtlasDim === atlasDim) {
      return ok(this.cachedShadowTextureId);
    }
    if (this.cachedShadowTextureId !== undefined) {
      this.assets.destroyTexture(this.cachedShadowTextureId);
      this.cachedShadowTextureId = undefined;
      this.shadowCacheValid = false;
    }
    const created = this.assets.createTexture({
      width: atlasDim,
      height: atlasDim,
      format: TEXTURE_FORMAT_DEPTH32_FLOAT as TextureFormatCode,
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT,
      label: 'standard.persistent-shadow-atlas',
    });
    if (!created.ok) return created;
    this.cachedShadowTextureId = created.value;
    this.cachedShadowAtlasDim = atlasDim;
    this.shadowCacheValid = false;
    return created;
  }

  private evaluateShadowCache(
    hasShadowLight: boolean,
    shadowLightIdx: number,
    cascadeCount: number,
    shadowAtlasDim: number,
    externalRev: number | undefined,
  ): boolean {
    if (!hasShadowLight) return false;
    const effectiveRev = externalRev ?? this.internalShadowCastersRevision;
    const isHit =
      this.shadowCacheValid &&
      this.cachedShadowTextureId !== undefined &&
      this.cachedShadowAtlasDim === shadowAtlasDim &&
      this.lastShadowLightIdx === shadowLightIdx &&
      this.lastShadowCascadeCount === cascadeCount &&
      this.lastShadowCastersRevision === effectiveRev &&
      shadowMatricesEqual(this.lastShadowVps, this.cascadeVps, cascadeCount);
    if (isHit) {
      this.shadowCacheHits += 1;
      return false;
    }
    this.lastShadowLightIdx = shadowLightIdx;
    this.lastShadowCascadeCount = cascadeCount;
    this.lastShadowCastersRevision = effectiveRev;
    for (let c = 0; c < cascadeCount; c++) {
      (this.lastShadowVps[c] as Float32Array).set(this.cascadeVps[c] as Float32Array, 0);
    }
    this.shadowCacheValid = true;
    this.shadowCacheMisses += 1;
    return true;
  }

  private getOrRegisterFormatShader(
    kind: 'pbr' | 'normal' | 'depth' | 'envBg',
    colorFormats: readonly GPUTextureFormat[],
  ): ShaderProgramId {
    const key = `${kind}:${colorFormats.join('+')}`;
    const existing = this.formatMatchedShaders.get(key);
    if (existing !== undefined) return existing;
    const code =
      kind === 'normal'
        ? WGSL_KERNEL_4BGL_NORMAL
        : kind === 'depth'
          ? WGSL_KERNEL_4BGL_DEPTH
          : kind === 'envBg'
            ? WGSL_KERNEL_ENV_BACKGROUND
            : WGSL_KERNEL_4BGL_PBR;
    const isScene4Bgl = kind !== 'envBg';
    const res = this.assets.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: isScene4Bgl ? LAYOUT_FAMILY_SCENE_4BGL : 0,
      ...(isScene4Bgl
        ? { vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD, depthFormat: 'depth32float' }
        : {}),
      colorFormats: [...colorFormats],
      label: `standard.fmt.${key}`,
    });
    if (!res.ok) return 0 as ShaderProgramId;
    this.formatMatchedShaders.set(key, res.value);
    return res.value;
  }

  private resolveOverrideShaderId(
    overrideMode: KernelStandardFrameInput['overrideMode'],
    directTargetOutput: boolean,
    colorFormats: readonly GPUTextureFormat[],
  ): ShaderProgramId | 0 {
    if (!this.supportsScene4Bgl) return 0;
    const matchesHdr = colorFormats.length === 1 && colorFormats[0] === this.hdrFormat;
    if (overrideMode === 'normal') {
      return matchesHdr
        ? this.normalOverrideShader
        : this.getOrRegisterFormatShader('normal', colorFormats);
    }
    if (overrideMode === 'depth') {
      return matchesHdr
        ? this.depthOverrideShader
        : this.getOrRegisterFormatShader('depth', colorFormats);
    }
    if (directTargetOutput && !matchesHdr) {
      return this.getOrRegisterFormatShader('pbr', colorFormats);
    }
    return 0;
  }

  private resolveOutputTextureIds(
    input: Omit<KernelStandardFrameInput, 'objects'>,
  ): readonly TextureOrTempId[] {
    if (input.outputTextureIds !== undefined && input.outputTextureIds.length > 0) {
      return input.outputTextureIds;
    }
    return input.outputTextureId !== undefined ? [input.outputTextureId] : [];
  }

  private hasPostProcessingEnabled(input: Omit<KernelStandardFrameInput, 'objects'>): boolean {
    return (
      input.camera.ao?.enabled === true ||
      input.camera.sampleCount === 4 ||
      input.camera.bloom?.enabled === true ||
      input.camera.fxaa === true ||
      input.skybox !== undefined
    );
  }

  private resolveDirectOutputConfig(input: Omit<KernelStandardFrameInput, 'objects'>): {
    readonly outputTextureIds: readonly TextureOrTempId[];
    readonly hasExternalOutputTarget: boolean;
    readonly directTargetOutput: boolean;
    readonly outputColorFormats: readonly GPUTextureFormat[];
  } {
    const outputTextureIds = this.resolveOutputTextureIds(input);
    const hasExternalOutputTarget = outputTextureIds.length > 0;
    const isSwapchainPreserve =
      !hasExternalOutputTarget &&
      !this.headless &&
      !this.hasPostProcessingEnabled(input) &&
      input.camera.clearColorOp === 'load';
    const isMultiOrDirectExternal =
      hasExternalOutputTarget &&
      (outputTextureIds.length > 1 ||
        input.outputDepthTextureId !== undefined ||
        input.outputTextureFormats !== undefined ||
        input.camera.clearColorOp === 'load' ||
        input.camera.clearDepthOp === 'load');
    const directTargetOutput = isMultiOrDirectExternal || isSwapchainPreserve;
    const outputColorFormats: readonly GPUTextureFormat[] =
      input.outputTextureFormats !== undefined && input.outputTextureFormats.length > 0
        ? input.outputTextureFormats
        : directTargetOutput && !hasExternalOutputTarget
          ? [this.outputFormat]
          : outputTextureIds.map(() => this.outputFormat);
    return { outputTextureIds, hasExternalOutputTarget, directTargetOutput, outputColorFormats };
  }

  renderFrame(input: KernelStandardFrameInput): Result<FrameSubmitReceipt, KernelError> {
    if (this.disposed) {
      return kernelErr(
        'kernel-disposed',
        'KernelStandardSceneRenderer.renderFrame',
        'live renderer',
        'renderer has been disposed',
      );
    }
    const syncRes = this.syncSceneDelta(input);
    if (!syncRes.ok) return syncRes;
    return this.renderPreparedFrame(
      input,
      syncRes.value.hasTransparent,
      syncRes.value.skinnedCount,
      syncRes.value.fallbackDraws,
    );
  }

  /**
   * Renders a frame whose `FXK1 SceneDelta` was already committed directly to `kernel`
   * by an external scene owner (such as `ThreeDirectSceneSink`), avoiding redundant object diffing.
   */
  renderExternalSceneFrame(
    input: KernelStandardExternalSceneFrameInput,
  ): Result<FrameSubmitReceipt, KernelError> {
    if (this.disposed) {
      return kernelErr(
        'kernel-disposed',
        'KernelStandardSceneRenderer.renderExternalSceneFrame',
        'live renderer',
        'renderer has been disposed',
      );
    }
    return this.renderPreparedFrame(
      input,
      input.hasTransparent,
      input.skinnedObjectCount ?? 0,
      input.fallbackDraws ?? [],
    );
  }

  private flushPendingMipGens(
    rec: ReturnType<RenderKernelExecutionTarget['beginFrame']> extends Result<infer R, KernelError>
      ? R
      : never,
  ): void {
    if (this.pendingMipGenTextures.length === 0) return;
    for (let i = 0; i < this.pendingMipGenTextures.length; i++) {
      rec.generateMips(this.pendingMipGenTextures[i] as TextureId);
    }
    this.pendingMipGenTextures.length = 0;
  }

  /**
   * Computes current-frame shadow matrices and ensures the persistent shadow atlas texture exists
   * so custom GLSL / hooked materials drawn in `standard-forward-opaque` can sample the same atlas.
   */
  prepareShadowAtlas(
    camera: KernelStandardCameraInput,
    lights: readonly KernelStandardLightInput[],
  ): KernelStandardShadowAtlasState | undefined {
    if (!this.supportsScene4Bgl) return undefined;
    const dirIdx = lights.findIndex((l) => l.kind === 'directional' && l.castShadow === true);
    let totalSlots = 0;
    if (dirIdx >= 0) {
      totalSlots = this.computeCascadeShadowMatrices(
        camera,
        lights[dirIdx] as KernelStandardLightInput,
      );
    }
    for (let i = 0; i < lights.length && totalSlots < 4; i++) {
      const l = lights[i] as KernelStandardLightInput;
      if (l.castShadow !== true || l.kind === 'directional') continue;
      const slot =
        l.cascadeCount !== undefined && l.cascadeCount >= 1 && l.cascadeCount <= 4
          ? l.cascadeCount - 1
          : totalSlots;
      if (slot < 4) {
        this.computeSpotOrPointShadowMatrix(slot, camera, l);
        if (slot + 1 > totalSlots) totalSlots = slot + 1;
      }
    }
    if (totalSlots === 0) return undefined;
    const cascadeCount = Math.max(1, totalSlots);
    const atlasDim = cascadeCount > 1 ? this.shadowMapSize * 2 : this.shadowMapSize;
    const shTex = this.ensurePersistentShadowTexture(atlasDim);
    if (!shTex.ok) return undefined;
    return { textureId: shTex.value, cascadeCount, atlasDim, vps: this.cascadeVps };
  }

  private resolveShadowFrameSetup(input: Omit<KernelStandardFrameInput, 'objects'>): Result<
    {
      readonly shadowLightIdx: number;
      readonly hasShadowLight: boolean;
      readonly cascadeCount: number;
      readonly shadowAtlasDim: number;
      readonly cachedShadowTextureId: TextureId | undefined;
      readonly renderShadowPass: boolean;
    },
    KernelError
  > {
    if (!this.supportsScene4Bgl || input.skipScene4BglDraw === true) {
      return ok({
        shadowLightIdx: -1,
        hasShadowLight: false,
        cascadeCount: 1,
        shadowAtlasDim: this.shadowMapSize,
        cachedShadowTextureId: undefined,
        renderShadowPass: false,
      });
    }
    const dirIdx = input.lights.findIndex((l) => l.kind === 'directional' && l.castShadow === true);
    let totalSlots = 0;
    if (dirIdx >= 0) {
      totalSlots = this.computeCascadeShadowMatrices(
        input.camera,
        input.lights[dirIdx] as KernelStandardLightInput,
      );
    }
    for (let i = 0; i < input.lights.length && totalSlots < 4; i++) {
      const l = input.lights[i] as KernelStandardLightInput;
      if (l.castShadow !== true || l.kind === 'directional') continue;
      const slot =
        l.cascadeCount !== undefined && l.cascadeCount >= 1 && l.cascadeCount <= 4
          ? l.cascadeCount - 1
          : totalSlots;
      if (slot < 4) {
        this.computeSpotOrPointShadowMatrix(slot, input.camera, l);
        if (slot + 1 > totalSlots) totalSlots = slot + 1;
      }
    }
    const hasShadowLight = totalSlots > 0;
    const cascadeCount = Math.max(1, totalSlots);
    const shadowAtlasDim = cascadeCount > 1 ? this.shadowMapSize * 2 : this.shadowMapSize;
    let cachedShadowTextureId: TextureId | undefined;
    if (hasShadowLight) {
      const shTex = this.ensurePersistentShadowTexture(shadowAtlasDim);
      if (!shTex.ok) return shTex;
      cachedShadowTextureId = shTex.value;
    }
    const renderShadowPass = this.evaluateShadowCache(
      hasShadowLight,
      dirIdx,
      cascadeCount,
      shadowAtlasDim,
      input.shadowCastersRevision,
    );
    return ok({
      shadowLightIdx: dirIdx,
      hasShadowLight,
      cascadeCount,
      shadowAtlasDim,
      cachedShadowTextureId,
      renderShadowPass,
    });
  }

  private renderPreparedFrame(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    hasTransparent: boolean,
    skinnedObjectCount: number,
    fallbackDraws: readonly KernelUniformFallbackDraw[],
  ): Result<FrameSubmitReceipt, KernelError> {
    const width = Math.max(1, input.width | 0);
    const height = Math.max(1, input.height | 0);

    const shadowSetupRes = this.resolveShadowFrameSetup(input);
    if (!shadowSetupRes.ok) return shadowSetupRes;
    const sh = shadowSetupRes.value;

    const directCfg = this.resolveDirectOutputConfig(input);
    const customOpaqueDraws = input.customOpaqueDraws ?? [];
    const customTransparentDraws = input.customTransparentDraws ?? [];
    const effectiveHasTransparent = hasTransparent || customTransparentDraws.length > 0;
    const activeSceneFormats = directCfg.directTargetOutput
      ? directCfg.outputColorFormats
      : [this.hdrFormat];
    const overrideShaderId = this.resolveOverrideShaderId(
      input.overrideMode,
      directCfg.directTargetOutput,
      activeSceneFormats,
    );
    const envBgShaderId =
      directCfg.directTargetOutput && activeSceneFormats[0] !== this.hdrFormat
        ? this.getOrRegisterFormatShader('envBg', [activeSceneFormats[0] ?? this.outputFormat])
        : this.envBackgroundShader;

    this.packViewUniforms(input, sh.hasShadowLight, sh.shadowLightIdx, sh.cascadeCount);
    this.packPostUniforms(input, width, height);

    const { topology, topoKey } = buildStandardTopologyKey(
      input,
      {
        hdrFormat: this.hdrFormat,
        outputFormat: this.outputFormat,
        headless: this.headless,
        supportsScene4Bgl: this.supportsScene4Bgl,
        hasShadowLight: sh.hasShadowLight,
        shadowAtlasDim: sh.shadowAtlasDim,
        hasTransparent: effectiveHasTransparent,
        hasDebugLines: this.debugLineVertexCount > 0 && this.debugLineBuffer !== undefined,
        hasUiOverlay: this.uiOverlayActive && this.uiDynamicTexId !== undefined,
        directTargetOutput: directCfg.directTargetOutput,
        outputColorFormats: directCfg.outputColorFormats,
        hasExternalOutputTarget: directCfg.hasExternalOutputTarget,
        hasExternalDepthTarget: input.outputDepthTextureId !== undefined,
        hasBackgroundTexture: input.backgroundTextureId !== undefined,
      },
      this.features,
    );

    const graphRes = this.graphCache.getOrCompileLazy(
      'forgeax::kernel-standard',
      () => createKernelStandardPipeline(topology),
      this.features,
      width,
      height,
      topoKey,
    );
    if (!graphRes.ok) return graphRes;

    const frameId = ++this.framesSubmitted;
    const recRes = this.kernel.beginFrame(frameId, width, height);
    if (!recRes.ok) return recRes;
    const rec = recRes.value;
    this.flushPendingMipGens(rec);

    const skip4Bgl = input.skipScene4BglDraw === true;
    const cullsRes = skip4Bgl
      ? ok({ mainCullId: 1 as CullId, shadowCullIds: [] as readonly CullId[] })
      : runStandardFrameCulls(
          this.kernel,
          this.supportsScene4Bgl,
          sh.renderShadowPass,
          sh.cascadeCount,
          this.cascadeVps,
          this.cascadeCamPositions,
          input.camera,
        );
    if (!cullsRes.ok) return cullsRes;

    const vSlice = rec.writeUniform(this.viewUboBytes);
    const fallbackLighting = buildFallbackLightingPayload(input);
    const framePayload: KernelStandardPipelineFrame = {
      width,
      height,
      camera: input.camera,
      skybox: input.skybox,
      clearColor: input.camera.clearColor ?? this.defaultClearColor,
      clearColorOp: input.camera.clearColorOp ?? 'clear',
      clearDepthOp: input.camera.clearDepthOp ?? 'clear',
      viewUniformOffset: vSlice.offset,
      viewUniformLength: vSlice.length,
      mainCullId: cullsRes.value.mainCullId,
      shadowCullIds: cullsRes.value.shadowCullIds,
      cascadeCount: sh.cascadeCount,
      shadowMapSize: this.shadowMapSize,
      hasShadowLight: sh.hasShadowLight,
      renderShadowPass: sh.renderShadowPass,
      cachedShadowTextureId: sh.cachedShadowTextureId,
      backgroundTextureId: input.backgroundTextureId,
      envCubeTextureId: input.envCubeTextureId,
      skipScene4BglDraw: skip4Bgl,
      sampleCount: topology.sampleCount ?? 1,
      hasTransparent: effectiveHasTransparent,
      skinnedObjectCount,
      supportsScene4Bgl: this.supportsScene4Bgl,
      postSampler: this.postSampler,
      overrideShaderId,
      customOpaqueDraws,
      customTransparentDraws,
      shaders: {
        shadow: this.shadowShader,
        skinnedShadow: this.skinnedShadowShader,
        uniformPbrOpaque: this.uniformPbrOpaqueShader,
        uniformPbrTransparent: this.uniformPbrTransparentShader,
        skybox: this.skyboxShader,
        envBackground: envBgShaderId,
        normalOverride: this.normalOverrideShader,
        depthOverride: this.depthOverrideShader,
        ssao: this.ssaoShader,
        ssaoMsaa: this.ssaoMsaaShader,
        bloomExtractH: this.bloomExtractHShader,
        bloomBlurV: this.bloomBlurVShader,
        bloomComposite: this.bloomCompositeShader,
        tonemapLdr: this.tonemapLdrShader,
        tonemapOutput: this.tonemapOutputShader,
        fxaaOutput: this.fxaaOutputShader,
        debugLines: this.debugLinesShader,
        uiOverlayOutput: this.uiOverlayOutputShader,
        uiLayerOutput: this.uiLayerOutputShader,
      },
      defaultWhiteTexture: this.defaultWhiteTexture,
      uiOverlayTexId: this.uiDynamicTexId,
      uiOverlayActive: this.uiOverlayActive,
      debugLineBuffer: this.debugLineBuffer,
      debugLineVertexCount: this.debugLineVertexCount,
      readbackTicketId: input.readbackTicketId,
      outputTextureId: directCfg.outputTextureIds[0],
      outputTextureIds: directCfg.outputTextureIds,
      outputDepthTextureId: input.outputDepthTextureId,
      fallbackDraws,
      ...fallbackLighting,
      cascadeViewUboBytes: this.cascadeViewUboBytes,
      skyboxUboBytes: this.skyboxUboBytes,
      aoUboBytes: this.aoUboBytes,
      bloomUboBytes: this.bloomUboBytes,
      tonemapUboBytes: this.tonemapUboBytes,
      fxaaUboBytes: this.fxaaUboBytes,
      shadowBindSet: 0,
      userData: input.userData,
      recorder: rec,
    };

    graphRes.value.record(rec, framePayload);
    return this.kernel.submitFrame(rec);
  }

  readbackTicket(ticketId: number): Promise<Result<KernelReadbackResult, KernelError>> {
    if (this.kernel.readbackTicket === undefined) {
      return Promise.resolve(
        kernelErr(
          'kernel-capability-unsupported',
          'KernelStandardSceneRenderer.readbackTicket',
          'kernel with readbackTicket support',
          'backend does not expose readbackTicket',
          ticketId,
        ),
      );
    }
    return this.kernel.readbackTicket(ticketId);
  }

  inspectGraph(): CompiledKernelGraphInfo | undefined {
    return this.graphCache.current?.inspect();
  }

  stats(): KernelStandardSceneStats {
    const cacheStats = this.graphCache.stats();
    return {
      supportsScene4Bgl: this.supportsScene4Bgl,
      graphCompilations: cacheStats.compilations,
      graphCacheHits: cacheStats.cacheHits,
      installedFeatureCount: this.features.filter((f) => f.enabled !== false).length,
      objectCount: this.trackedObjects.size,
      meshCount: this.meshes.size,
      materialCount: this.materials.size,
      textureCount: this.textures.size,
      samplerCount: this.samplers.size,
      shadowCacheHits: this.shadowCacheHits,
      shadowCacheMisses: this.shadowCacheMisses,
      framesSubmitted: this.framesSubmitted,
      sceneRevision: this.sceneRevision,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const m of this.meshes.values()) this.assets.destroyMesh(m.meshId);
    for (const [key, t] of this.textures) {
      if (!this.externalTextureKeys.has(key)) this.assets.destroyTexture(t);
    }
    this.externalTextureKeys.clear();
    for (const smp of this.samplers.values()) this.assets.destroySampler(smp);
    this.samplers.clear();
    if (this.supportsScene4Bgl) {
      for (const mat of this.materials.values()) this.assets.destroyMaterial(mat.materialId);
    }
    for (const cs of this.customShaders.values()) this.assets.destroyShaderProgram(cs.shaderId);
    for (const fs of this.formatMatchedShaders.values()) this.assets.destroyShaderProgram(fs);
    this.formatMatchedShaders.clear();
    if (this.cachedShadowTextureId !== undefined) {
      this.assets.destroyTexture(this.cachedShadowTextureId);
      this.cachedShadowTextureId = undefined;
    }
    if (this.uiDynamicTexId !== undefined) this.assets.destroyDynamicTexture(this.uiDynamicTexId);
    if (this.debugLineBuffer !== undefined) this.assets.destroyBuffer(this.debugLineBuffer);
    this.assets.destroyTexture(this.defaultWhiteTexture);
    this.assets.destroySampler(this.postSampler);
    this.meshes.clear();
    this.textures.clear();
    this.materials.clear();
    this.customShaders.clear();
    this.trackedObjects.clear();
    this.pendingMipGenTextures.length = 0;
    this.features.length = 0;
    this.graphCache.invalidate();
  }
}
