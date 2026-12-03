// Device-agnostic Standard 3D PBR Scene Renderer built directly on RenderKernel + KernelRenderGraph.
// Runs identically on Desktop Native (Metal/DX12/Vulkan), WebGPU/Dawn (RhiPhysicalExecutor),
// and Browser WebGL2 WASM closure (WasmWgpuRenderKernel) with hot-pluggable KernelRenderFeatures.

import {
  CULL_FLAG_INCLUDE_SHADOW_ONLY,
  type FrameSubmitReceipt,
  type KernelAssetApi,
  type KernelCullParams,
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
  MaterialId,
  MeshId,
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
  RENDER_STATE_CULL_FRONT,
  RENDER_STATE_CULL_NONE,
  RENDER_STATE_DEPTH_LESS_EQUAL,
  RENDER_STATE_DEPTH_WRITE,
} from '../pso-key.js';
import { KernelScenePublication, SCENE_DELTA_HEADER_BYTES } from '../scene-delta.js';
import { KernelSceneObjects, quantizeDistSqU16, sceneObjectFlags } from '../scene-objects.js';
import {
  type BloomBlurUboBank,
  createBloomBlurUboBank,
  updateBloomBlurStepSizes,
} from './bloom-kernels.js';
import { BuiltinResources, RENDER_ENTRY_POINTS } from './builtin-resources.js';
import {
  computeInterleavedBounds,
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Ortho,
  kernelMat4Perspective,
} from './math.js';
import { packTonemapOutputUbo, TONEMAP_OUTPUT_UBO_FLOATS } from './output-effects.js';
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
  WGSL_KERNEL_DEPTH_RESOLVE_MSAA,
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
  WGSL_KERNEL_UI_OVERLAY_STRAIGHT,
  WGSL_KERNEL_UNIFORM_PBR,
} from './shaders.js';
import { fogModeToCode, KernelViewUniform, writeKernelMaterialUniform } from './shared-shaders.js';
import {
  createKernelStandardPipeline,
  type KernelStandardGraphTopology,
} from './standard-graph.js';
import { KernelStandardRecoveryStore } from './standard-recovery.js';
import type {
  KernelResourceKey,
  KernelStandardCameraInput,
  KernelStandardCustomShaderOptions,
  KernelStandardExternalSceneFrameInput,
  KernelStandardFrameInput,
  KernelStandardIncrementalFrameInput,
  KernelStandardLightInput,
  KernelStandardMaterialInput,
  KernelStandardMeshInput,
  KernelStandardPipelineFrame,
  KernelStandardPointShadowState,
  KernelStandardRendererOptions,
  KernelStandardRenderObjectInput,
  KernelStandardSceneStats,
  KernelStandardShadowAtlasState,
  KernelStandardTextureInput,
  KernelStandardWitnessFrameResult,
  KernelTonemapMode,
  KernelUniformFallbackDraw,
} from './types.js';

const MAX_KERNEL_LIGHTS = 48;
const VIEW_UBO_BYTES = 1392;
const SHADOW_VIEW_UBO_BYTES = 128;
const MATERIAL_UBO_FLOATS = 24;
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
  boundsMin: readonly [number, number, number];
  boundsMax: readonly [number, number, number];
}

interface CachedMaterialRecord {
  materialId: MaterialId;
  skinnedMaterialId?: MaterialId | undefined;
  input: KernelStandardMaterialInput;
  params: Float32Array;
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

interface CachedCustomShaderRecord {
  shaderId: ShaderProgramId;
  readonly skinned: boolean;
  code: string;
  options: KernelStandardCustomShaderOptions;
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

const DEFAULT_SKY = [0.2, 0.22, 0.25] as const;
const DEFAULT_GROUND = [0.1, 0.1, 0.12] as const;
const MAX_SHADOW_SLOTS = 10;

const POINT_CUBE_FACES: readonly {
  readonly dir: readonly [number, number, number];
  readonly up: readonly [number, number, number];
}[] = [
  { dir: [1, 0, 0], up: [0, 1, 0] },
  { dir: [-1, 0, 0], up: [0, 1, 0] },
  { dir: [0, 1, 0], up: [0, 0, 1] },
  { dir: [0, -1, 0], up: [0, 0, -1] },
  { dir: [0, 0, 1], up: [0, 1, 0] },
  { dir: [0, 0, -1], up: [0, 1, 0] },
];

interface ShadowAtlasLayout {
  readonly cols: number;
  readonly rows: number;
  readonly tileDim: number;
  readonly width: number;
  readonly height: number;
}

function computeShadowAtlasLayout(
  totalSlots: number,
  hasPointShadow: boolean,
  baseShadowMapSize: number,
): ShadowAtlasLayout {
  if (!hasPointShadow) {
    if (totalSlots <= 1) {
      return {
        cols: 1,
        rows: 1,
        tileDim: baseShadowMapSize,
        width: baseShadowMapSize,
        height: baseShadowMapSize,
      };
    }
    return {
      cols: 2,
      rows: 2,
      tileDim: baseShadowMapSize,
      width: baseShadowMapSize * 2,
      height: baseShadowMapSize * 2,
    };
  }
  const tileDim = Math.min(baseShadowMapSize, 512);
  if (totalSlots <= 6) {
    return { cols: 3, rows: 2, tileDim, width: tileDim * 3, height: tileDim * 2 };
  }
  if (totalSlots <= 8) {
    return { cols: 4, rows: 2, tileDim, width: tileDim * 4, height: tileDim * 2 };
  }
  return { cols: 4, rows: 3, tileDim, width: tileDim * 4, height: tileDim * 3 };
}

function packLightExtraUniforms(
  f: Float32Array,
  lights: readonly KernelStandardLightInput[],
  pointShadow: KernelStandardPointShadowState | undefined,
): void {
  const lightCount = Math.min(lights.length, MAX_KERNEL_LIGHTS);
  for (let i = 0; i < lightCount; i++) {
    const l = lights[i] as KernelStandardLightInput;
    const base = 140 + i * 4;
    if (l.kind === 'point') {
      if (pointShadow !== undefined && i === pointShadow.lightIndex) {
        f[base] = pointShadow.baseSlot;
        f[base + 1] = l.decay ?? 2.0;
        f[base + 2] = pointShadow.near;
        f[base + 3] = pointShadow.far;
      } else {
        f[base] = -1;
        f[base + 1] = l.decay ?? 2.0;
        f[base + 2] = 0;
        f[base + 3] = 0;
      }
      continue;
    }
    const outerCos = l.outerConeCos ?? 0.5;
    f[base] =
      l.innerConeCos !== undefined
        ? Math.max(outerCos, Math.min(1.0, l.innerConeCos))
        : Math.min(1.0, outerCos + (1.0 - outerCos) * 0.35);
    f[base + 1] = l.decay ?? 2.0;
  }
}

function packViewTailUniforms(
  f: Float32Array,
  input: Omit<KernelStandardFrameInput, 'objects'>,
  pointShadow: KernelStandardPointShadowState | undefined,
): void {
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
  packLightExtraUniforms(f, input.lights, pointShadow);
  const viewMatOffset = 140 + MAX_KERNEL_LIGHTS * 4;
  if (input.camera.view !== undefined && input.camera.view.length >= 16) {
    f.set(input.camera.view.subarray(0, 16), viewMatOffset);
  } else {
    f[viewMatOffset] = 1;
    f[viewMatOffset + 5] = 1;
    f[viewMatOffset + 10] = 1;
    f[viewMatOffset + 15] = 1;
  }
}

function writeMaterialUvTransform(
  out: Float32Array,
  uv: KernelStandardMaterialInput['uvTransform'],
): void {
  if (uv === undefined) {
    out[16] = 1;
    out[17] = 0;
    out[18] = 0;
    out[19] = 1;
    out[20] = 0;
    out[21] = 0;
  } else {
    out[16] = uv[0];
    out[17] = uv[1];
    out[18] = uv[2];
    out[19] = uv[3];
    out[20] = uv[4];
    out[21] = uv[5];
  }
  out[22] = 0;
  out[23] = 0;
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

function standardPrograms(
  builtin: BuiltinResources,
  supported: boolean,
  hdr: GPUTextureFormat,
  output: GPUTextureFormat,
  uiOverlayStraight: boolean,
) {
  const scene = (
    code: string,
    label: string,
    layout = KERNEL_VERTEX_LAYOUT_STANDARD,
    shadow = false,
  ) =>
    supported
      ? builtin.scene(code, layout, label, shadow ? undefined : hdr)
      : (0 as ShaderProgramId);
  const primitive = (topology: 'line-list' | 'line-strip' | 'point-list', label: string) =>
    supported
      ? builtin.scene(
          WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE,
          KERNEL_VERTEX_LAYOUT_STANDARD,
          label,
          hdr,
          topology,
        )
      : (0 as ShaderProgramId);
  const screen = (
    code: string,
    format: GPUTextureFormat,
    label: string,
    blend?: 'alpha' | 'additive',
  ) => builtin.fullscreen(code, format, label, RENDER_ENTRY_POINTS, blend);

  const pbr = scene(WGSL_KERNEL_4BGL_PBR, 'standard.4bgl-pbr');
  const skinnedPbr = scene(
    WGSL_KERNEL_4BGL_PBR_SKINNED,
    'standard.4bgl-pbr-skinned',
    KERNEL_VERTEX_LAYOUT_SKINNED,
  );
  const shadow = scene(
    WGSL_KERNEL_SHADOW_DEPTH,
    'standard.shadow',
    KERNEL_VERTEX_LAYOUT_STANDARD,
    true,
  );
  const skinnedShadow = scene(
    WGSL_KERNEL_SHADOW_SKINNED,
    'standard.shadow-skinned',
    KERNEL_VERTEX_LAYOUT_SKINNED,
    true,
  );
  const uniform = {
    code: WGSL_KERNEL_UNIFORM_PBR,
    ...RENDER_ENTRY_POINTS,
    layoutFamilyId: 0,
    vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
  };
  const alphaState = {
    colorTargets: [{ format: hdr, blendMode: 'alpha' as const }],
    depthStencil: {
      format: 'depth32float' as const,
      depthWriteEnabled: false,
      depthCompare: 'less-equal' as const,
    },
  };
  const uniformPbrOpaque = builtin.shader({
    ...uniform,
    colorFormats: [hdr],
    depthFormat: 'depth32float',
    cullMode: 'back',
    label: 'standard.uniform-pbr-opaque',
  });
  const uniformPbrTransparent = builtin.shader({
    ...uniform,
    ...alphaState,
    label: 'standard.uniform-pbr-transparent',
  });
  const materialPrograms = {
    pbr,
    skinnedPbr,
    lineList: primitive('line-list', 'standard.4bgl-line-list'),
    lineStrip: primitive('line-strip', 'standard.4bgl-line-strip'),
    points: primitive('point-list', 'standard.4bgl-points'),
  };
  const shaders = {
    shadow,
    skinnedShadow,
    uniformPbrOpaque,
    uniformPbrTransparent,
    normalOverride: scene(WGSL_KERNEL_4BGL_NORMAL, 'standard.4bgl-normal'),
    depthOverride: scene(WGSL_KERNEL_4BGL_DEPTH, 'standard.4bgl-depth'),
    envBackground: screen(WGSL_KERNEL_ENV_BACKGROUND, hdr, 'standard.env-background'),
    skybox: screen(WGSL_KERNEL_SKYBOX, hdr, 'standard.skybox'),
    ssao: screen(WGSL_KERNEL_SSAO, hdr, 'standard.ssao'),
    ssaoMsaa: screen(WGSL_KERNEL_SSAO_MSAA, hdr, 'standard.ssao-msaa'),
    depthResolveMsaa: builtin.shader({
      code: WGSL_KERNEL_DEPTH_RESOLVE_MSAA,
      ...RENDER_ENTRY_POINTS,
      layoutFamilyId: 0,
      colorFormats: [],
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'always',
      },
      label: 'standard.depth-resolve-msaa',
    }),
    bloomExtractH: screen(WGSL_KERNEL_BLOOM_EXTRACT_H, hdr, 'standard.bloom-extract-h'),
    bloomBlurV: screen(WGSL_KERNEL_BLOOM_BLUR_V, hdr, 'standard.bloom-blur-v'),
    bloomComposite: screen(
      WGSL_KERNEL_BLOOM_COMPOSITE,
      hdr,
      'standard.bloom-composite',
      'additive',
    ),
    tonemapLdr: screen(WGSL_KERNEL_TONEMAP_OUTPUT, 'rgba8unorm', 'standard.tonemap-ldr'),
    tonemapOutput: screen(WGSL_KERNEL_TONEMAP_OUTPUT, output, 'standard.tonemap-output'),
    fxaaOutput: screen(WGSL_KERNEL_FXAA, output, 'standard.fxaa-output'),
    debugLines: builtin.shader({
      code: WGSL_KERNEL_DEBUG_LINES,
      ...RENDER_ENTRY_POINTS,
      layoutFamilyId: 0,
      vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_DEBUG_LINES,
      ...alphaState,
      primitiveTopology: 'line-list',
      label: 'standard.debug-lines',
    }),
    uiOverlayOutput: screen(
      uiOverlayStraight ? WGSL_KERNEL_UI_OVERLAY_STRAIGHT : WGSL_KERNEL_UI_OVERLAY,
      output,
      'standard.ui-overlay',
      'alpha',
    ),
    uiLayerOutput: screen(
      WGSL_KERNEL_UI_LAYER_OVERLAY,
      output,
      'standard.ui-layer-overlay',
      'alpha',
    ),
  };
  return { materialPrograms, shaders: Object.freeze(shaders) };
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
    input.cullMode === 'none' || input.doubleSided === true || masked
      ? RENDER_STATE_CULL_NONE
      : input.cullMode === 'front'
        ? RENDER_STATE_CULL_FRONT
        : RENDER_STATE_CULL_BACK;
  return (
    RENDER_STATE_DEPTH_LESS_EQUAL |
    blendBits |
    (depthWrite ? RENDER_STATE_DEPTH_WRITE : 0) |
    cullBits
  );
}

type MaterialPrograms = ReturnType<typeof standardPrograms>['materialPrograms'];
type StandardResources = ReturnType<typeof standardPrograms> & {
  readonly postSampler: SamplerId;
  readonly defaultWhiteTexture: TextureId;
};

function resolveMaterialShaderProgram(
  input: KernelStandardMaterialInput,
  custom: { readonly shaderId: ShaderProgramId; readonly skinned: boolean } | undefined,
  shaders: MaterialPrograms,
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
  shaders: MaterialPrograms,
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
      layerMask: obj.layerMask,
      entityOrder: obj.entityId & 0xffff,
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
    (arrayLayerCount === 1 || arrayLayerCount === 6) &&
    !isFloat32FormatCode(format) &&
    !isCompressedTextureFormat(format) &&
    format !== TEXTURE_FORMAT_DEPTH32_FLOAT &&
    format !== 14 &&
    format !== 15;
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
  return code === 12 || code === 13 || code === 17;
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

function isMsaaSupportedColorFormat(format: GPUTextureFormat): boolean {
  return format !== 'rgba32float' && format !== 'rg32float' && format !== 'r32float';
}

function resolveStandardSampleCount(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  directTargetOutput: boolean,
  outputColorFormats: readonly GPUTextureFormat[],
): 1 | 4 {
  if (input.camera.sampleCount !== 4) return 1;
  if (!directTargetOutput) return 4;
  if (
    input.outputColorLayer !== undefined ||
    input.camera.clearColorOp === 'load' ||
    input.camera.clearDepthOp === 'load'
  ) {
    return 1;
  }
  return outputColorFormats.every(isMsaaSupportedColorFormat) ? 4 : 1;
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
    readonly shadowAtlasHeight: number;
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
  const sampleCount = resolveStandardSampleCount(
    input,
    base.directTargetOutput,
    base.outputColorFormats,
  );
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
    topology.hasShadowLight
      ? `${topology.shadowAtlasDim}x${topology.shadowAtlasHeight ?? topology.shadowAtlasDim}`
      : 0,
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

function createStandardResources(
  assets: KernelAssetApi,
  supports4Bgl: boolean,
  hdrFormat: GPUTextureFormat,
  outputFormat: GPUTextureFormat,
  uiOverlayStraight: boolean,
): Result<StandardResources, KernelError> {
  return BuiltinResources.create(assets, (builtin) => {
    const postSampler = builtin.take(
      assets.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
        label: 'standard.post-sampler',
      }),
      (id) => assets.destroySampler(id),
    );
    const defaultWhiteTexture = builtin.take(
      assets.createTexture(
        {
          width: 1,
          height: 1,
          format: TEXTURE_FORMAT_RGBA8_UNORM as TextureFormatCode,
          label: 'standard.default-white',
        },
        new Uint8Array([255, 255, 255, 255]),
      ),
      (id) => assets.destroyTexture(id),
    );
    const programs = standardPrograms(
      builtin,
      supports4Bgl,
      hdrFormat,
      outputFormat,
      uiOverlayStraight,
    );
    return { postSampler, defaultWhiteTexture, ...programs };
  });
}

function packMaterialParams(input: KernelStandardMaterialInput, out: Float32Array): void {
  const transparent =
    input.transparent === true || input.alphaMode === 'blend' || input.additive === true;
  const extraFlags =
    (input.unlit === true ? 8 : 0) |
    (input.flipYBaseColor === true ? 16 : 0) |
    (input.vertexColors === true ? 32 : 0) |
    (input.fog === false ? 64 : 0);
  writeKernelMaterialUniform(
    out,
    input,
    transparent,
    input.normalTextureKey !== undefined,
    extraFlags,
  );
  const nsX = input.normalScale ?? 1.0;
  out[13] = input.normalScaleY ?? nsX;
  out[14] = input.envMapIntensity ?? 1.0;
  writeMaterialUvTransform(out, input.uvTransform);
  if (input.extraParams !== undefined && input.extraParams.length > 0) {
    out.set(input.extraParams, MATERIAL_UBO_FLOATS);
  }
}

function floatArraysEqual(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export class KernelStandardSceneRenderer {
  readonly kernel: RenderKernelExecutionTarget;
  readonly supportsScene4Bgl: boolean;
  readonly headless: boolean;
  private readonly assets: KernelAssetApi;
  private readonly shadowMapSize: number;
  private readonly hdrFormat: GPUTextureFormat;
  private readonly outputFormat: GPUTextureFormat;
  private readonly uiOverlayStraight: boolean;
  private readonly defaultClearColor: readonly [number, number, number, number];
  private readonly defaultAmbientColor: readonly [number, number, number] | undefined;

  private resources: StandardResources;

  private readonly meshes = new Map<KernelResourceKey, CachedMeshRecord>();
  private readonly textures = new Map<KernelResourceKey, TextureId>();
  private readonly externalTextureKeys = new Set<KernelResourceKey>();
  private readonly samplers = new Map<KernelResourceKey, SamplerId>();
  private readonly materials = new Map<KernelResourceKey, CachedMaterialRecord>();
  private readonly customShaders = new Map<KernelResourceKey, CachedCustomShaderRecord>();
  private readonly pendingMaterialRebinds = new Set<KernelResourceKey>();
  private readonly skinPalettes = new Map<
    KernelResourceKey,
    { offset: number; jointCount: number }
  >();
  private nextSkinJointOffset = 0;
  private readonly recovery: KernelStandardRecoveryStore;
  private readonly formatMatchedShaders = new Map<string, ShaderProgramId>();
  private readonly pendingMipGenTextures: TextureId[] = [];
  private readonly visibleFallbackDraws: KernelUniformFallbackDraw[] = [];
  private readonly transparentFallbackDraws: KernelUniformFallbackDraw[] = [];
  private readonly objects = new KernelSceneObjects();
  private readonly features: KernelRenderFeature<KernelStandardPipelineFrame>[] = [];
  private readonly graphCache = new KernelGraphCache<KernelStandardPipelineFrame>();

  private cachedShadowTextureId: TextureId | undefined;
  private cachedShadowAtlasDim = 0;
  private cachedShadowAtlasHeight = 0;
  private shadowCacheValid = false;
  private lastShadowCastersRevision = -1;
  private lastShadowCascadeCount = 0;
  private lastShadowLightIdx = -1;
  private readonly lastShadowVps: readonly Float32Array[] = Array.from(
    { length: MAX_SHADOW_SLOTS },
    () => new Float32Array(16),
  );
  private shadowCacheHits = 0;
  private shadowCacheMisses = 0;
  private internalShadowCastersRevision = 0;
  private lastDirtyTransformCount = 0;
  private lastUpsertCount = 0;
  private lastRemoveCount = 0;
  private nextWitnessTicketId = 0x7fff_0001;

  private uiDynamicTexId: DynamicTextureId | undefined;
  private uiRevision = 0;
  private uiOverlayActive = false;
  private debugLineBuffer: BufferId | undefined;
  private debugLineCapacityBytes = 0;
  private debugLineVertexCount = 0;

  private framesSubmitted = 0;
  private readonly publication = new KernelScenePublication();
  private disposed = false;

  // Persistent zero-alloc UBO scratch views
  private readonly viewUniform = new KernelViewUniform(VIEW_UBO_BYTES);
  private readonly cascadeVps: readonly Float32Array[] = Array.from(
    { length: MAX_SHADOW_SLOTS },
    () => new Float32Array(16),
  );
  private readonly cascadeCamPositions: readonly [number, number, number][] = Array.from(
    { length: MAX_SHADOW_SLOTS },
    () => [0, 10, 0] as [number, number, number],
  );
  private readonly cascadeViewUboF32: readonly Float32Array[] = Array.from(
    { length: MAX_SHADOW_SLOTS },
    () => new Float32Array(SHADOW_VIEW_UBO_BYTES / 4),
  );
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
  private readonly bloomBlurBank: BloomBlurUboBank = createBloomBlurUboBank();
  private readonly tonemapUboF32 = new Float32Array(TONEMAP_OUTPUT_UBO_FLOATS);
  private readonly tonemapUboBytes: Uint8Array;
  private readonly fxaaUboF32 = new Float32Array(4);
  private readonly fxaaUboBytes: Uint8Array;

  private constructor(
    kernel: RenderKernelExecutionTarget,
    assets: KernelAssetApi,
    options: KernelStandardRendererOptions,
    resources: StandardResources,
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
    this.uiOverlayStraight = options.uiOverlayAlphaMode === 'straight';
    this.defaultClearColor = options.defaultClearColor ?? [0.05, 0.06, 0.08, 1];
    this.defaultAmbientColor = options.defaultAmbientColor;
    this.recovery = new KernelStandardRecoveryStore(options.retainForRecovery === true);

    this.resources = resources;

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
        'pass a NativeRenderKernel, WasmRenderKernel, or WasmWgpuRenderKernel',
      );
    }
    const supports4Bgl = resolveSupportsScene4Bgl(kernel);
    const hdrFormat: GPUTextureFormat =
      options.hdrFormat ?? (supports4Bgl ? 'rgba16float' : 'rgba8unorm');
    const outputFormat: GPUTextureFormat = options.outputFormat ?? 'rgba8unorm';
    const uiStraight = options.uiOverlayAlphaMode === 'straight';
    const res = createStandardResources(assets, supports4Bgl, hdrFormat, outputFormat, uiStraight);
    if (!res.ok) return res;
    return ok(
      new KernelStandardSceneRenderer(kernel, assets, options, res.value, hdrFormat, outputFormat),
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
    const stride = input.vertexStrideFloats ?? (skinned ? 20 : 12);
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
    this.recovery.saveMesh(input);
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
    this.recovery.saveTexture(input);
    if (cfg.shouldGenerateMips) {
      this.pendingMipGenTextures.push(res.value);
    }
    return res;
  }

  getSamplerId(key: KernelResourceKey): SamplerId | undefined {
    return this.samplers.get(key);
  }

  ensureSampler(key: KernelResourceKey, desc: KernelSamplerDesc): Result<SamplerId, KernelError> {
    const existing = this.samplers.get(key);
    if (existing !== undefined) return ok(existing);
    const res = this.assets.createSampler(desc);
    if (!res.ok) return res;
    this.samplers.set(key, res.value);
    this.recovery.saveSampler(key, desc);
    return res;
  }

  removeSampler(key: KernelResourceKey): boolean {
    const id = this.samplers.get(key);
    if (id === undefined) return false;
    this.assets.destroySampler(id);
    this.samplers.delete(key);
    this.recovery.deleteSampler(key);
    return true;
  }

  invalidateShadowCache(): void {
    this.shadowCacheValid = false;
  }

  private compileCustomShader(
    key: KernelResourceKey,
    code: string,
    options: KernelStandardCustomShaderOptions,
  ): Result<ShaderProgramId, KernelError> {
    const skinned = options.skinned === true;
    return this.assets.registerShaderProgram({
      code,
      vertexEntryPoint: options.vertexEntryPoint ?? 'vs_main',
      fragmentEntryPoint: options.fragmentEntryPoint ?? 'fs_main',
      layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
      vertexBufferLayouts: skinned ? KERNEL_VERTEX_LAYOUT_SKINNED : KERNEL_VERTEX_LAYOUT_STANDARD,
      colorFormats: options.colorFormats ?? [this.hdrFormat],
      depthFormat: 'depth32float',
      ...(options.primitiveTopology === undefined
        ? {}
        : { primitiveTopology: options.primitiveTopology }),
      ...(options.blendMode === undefined ? {} : { blendMode: options.blendMode }),
      label: options.label ?? `standard.custom.${String(key)}`,
    });
  }

  registerCustomShader(
    key: KernelResourceKey,
    code: string,
    options: KernelStandardCustomShaderOptions = {},
  ): Result<ShaderProgramId, KernelError> {
    const existing = this.customShaders.get(key);
    if (existing !== undefined) {
      if (existing.code === code) return ok(existing.shaderId);
      return this.reloadCustomShader(key, code, options);
    }
    const res = this.compileCustomShader(key, code, options);
    if (!res.ok) return res;
    this.customShaders.set(key, {
      shaderId: res.value,
      skinned: options.skinned === true,
      code,
      options,
    });
    return res;
  }

  reloadCustomShader(
    key: KernelResourceKey,
    code: string,
    options?: KernelStandardCustomShaderOptions,
  ): Result<ShaderProgramId, KernelError> {
    const existing = this.customShaders.get(key);
    const mergedOpts = options ?? existing?.options ?? {};
    const res = this.compileCustomShader(key, code, mergedOpts);
    if (!res.ok) return res;
    const oldShaderId = existing?.shaderId;
    this.customShaders.set(key, {
      shaderId: res.value,
      skinned: mergedOpts.skinned === true,
      code,
      options: mergedOpts,
    });
    for (const [matKey, matRec] of this.materials) {
      if (matRec.input.customShaderKey !== key) continue;
      this.rebuildMaterialRecord(matKey, matRec, matRec.input, matRec.params);
    }
    if (oldShaderId !== undefined) {
      this.assets.destroyShaderProgram(oldShaderId);
    }
    return res;
  }

  private uploadExistingMaterialParams(materialId: MaterialId, paramBytes: Uint8Array): void {
    if (this.assets.updateMaterialParams !== undefined) {
      this.assets.updateMaterialParams(materialId, paramBytes);
      return;
    }
    if (
      this.supportsScene4Bgl &&
      this.kernel.beginSceneDelta !== undefined &&
      this.kernel.commitSceneDelta !== undefined
    ) {
      const writer = this.kernel.beginSceneDelta();
      writer.updateMaterialParams(materialId, 0, paramBytes);
      this.kernel.commitSceneDelta(writer);
    }
  }

  private rebuildMaterialRecord(
    key: KernelResourceKey,
    existing: CachedMaterialRecord,
    input: KernelStandardMaterialInput,
    params: Float32Array,
  ): Result<MaterialId, KernelError> {
    const resolved = resolveNewMaterialSetup(
      input,
      this.customShaders,
      this.textures,
      this.samplers,
      this.resources.materialPrograms,
    );
    const paramBytes = new Uint8Array(params.buffer, params.byteOffset, params.byteLength);
    const rebuilt = this.supportsScene4Bgl
      ? this.assets.createMaterial(resolved.desc, paramBytes)
      : ok(existing.materialId);
    if (!rebuilt.ok) return rebuilt;
    const prevId = existing.materialId;
    const prevSkinnedId = existing.skinnedMaterialId;
    existing.materialId = rebuilt.value;
    existing.skinnedMaterialId = undefined;
    existing.input = input;
    if (existing.params.length === params.length) {
      existing.params.set(params);
    } else {
      existing.params = new Float32Array(params);
    }
    updateCachedMaterialRecord(existing, input);
    this.recovery.updateMaterial(input, existing.params);
    if (this.supportsScene4Bgl) {
      if (prevId !== rebuilt.value) this.assets.destroyMaterial(prevId);
      if (prevSkinnedId !== undefined) this.assets.destroyMaterial(prevSkinnedId);
    }
    this.pendingMaterialRebinds.add(key);
    return rebuilt;
  }

  private resolveMaterialIdForMesh(mat: CachedMaterialRecord, meshSkinned: boolean): MaterialId {
    if (!meshSkinned || mat.skinned || !this.supportsScene4Bgl) return mat.materialId;
    if (mat.skinnedMaterialId !== undefined) return mat.skinnedMaterialId;
    const skinnedInput: KernelStandardMaterialInput = {
      ...mat.input,
      skinned: true,
      customShaderKey: undefined,
      queue: mat.transparent ? mat.queue : 2460,
    };
    const resolved = resolveNewMaterialSetup(
      skinnedInput,
      this.customShaders,
      this.textures,
      this.samplers,
      this.resources.materialPrograms,
    );
    const bytes = new Uint8Array(mat.params.buffer, mat.params.byteOffset, mat.params.byteLength);
    const created = this.assets.createMaterial(resolved.desc, bytes);
    if (!created.ok) return mat.materialId;
    mat.skinnedMaterialId = created.value;
    return created.value;
  }

  ensureMaterial(input: KernelStandardMaterialInput): Result<MaterialId, KernelError> {
    const extraLen =
      input.extraParams !== undefined ? Math.ceil(input.extraParams.length / 4) * 4 : 0;
    const params = new Float32Array(MATERIAL_UBO_FLOATS + extraLen);
    packMaterialParams(input, params);
    return this.ensureMaterialWithParams(input, params);
  }

  ensureMaterialWithParams(
    input: KernelStandardMaterialInput,
    params: Float32Array,
  ): Result<MaterialId, KernelError> {
    const existing = this.materials.get(input.key);
    if (existing !== undefined) {
      if (
        existing.input.customShaderKey !== input.customShaderKey ||
        existing.params.length !== params.length
      ) {
        return this.rebuildMaterialRecord(input.key, existing, input, params);
      }
      if (!floatArraysEqual(existing.params, params)) {
        existing.params.set(params);
        existing.input = input;
        updateCachedMaterialRecord(existing, input);
        this.recovery.updateMaterial(input, existing.params);
        const bytes = new Uint8Array(
          existing.params.buffer,
          existing.params.byteOffset,
          existing.params.byteLength,
        );
        this.uploadExistingMaterialParams(existing.materialId, bytes);
        if (existing.skinnedMaterialId !== undefined) {
          this.uploadExistingMaterialParams(existing.skinnedMaterialId, bytes);
        }
      }
      return ok(existing.materialId);
    }

    const resolved = resolveNewMaterialSetup(
      input,
      this.customShaders,
      this.textures,
      this.samplers,
      this.resources.materialPrograms,
    );
    const paramCopy = new Float32Array(params.length);
    paramCopy.set(params);
    const paramBytes = new Uint8Array(paramCopy.buffer, paramCopy.byteOffset, paramCopy.byteLength);
    const matIdRes = this.supportsScene4Bgl
      ? this.assets.createMaterial(resolved.desc, paramBytes)
      : ok((this.materials.size + 1) as MaterialId);
    if (!matIdRes.ok) return matIdRes;

    this.materials.set(input.key, {
      materialId: matIdRes.value,
      input,
      params: paramCopy,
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
    this.recovery.saveMaterial(input, paramCopy);
    return matIdRes;
  }

  get defaultWhiteTexture(): TextureId {
    return this.resources.defaultWhiteTexture;
  }

  get postSampler(): SamplerId {
    return this.resources.postSampler;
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

  updateMeshVertices(
    key: KernelResourceKey,
    vertices: Float32Array,
    bounds?: Pick<CachedMeshRecord, 'boundsMin' | 'boundsMax'>,
  ): Result<boolean, KernelError> {
    const rec = this.meshes.get(key);
    if (rec === undefined || this.assets.updateMeshVertices === undefined) return ok(false);
    const bytes = new Uint8Array(vertices.buffer, vertices.byteOffset, vertices.byteLength);
    const res = this.assets.updateMeshVertices(rec.meshId, bytes);
    if (!res.ok) return res;
    if (bounds !== undefined) {
      rec.boundsMin = bounds.boundsMin;
      rec.boundsMax = bounds.boundsMax;
    }
    this.shadowCacheValid = false;
    return ok(true);
  }

  removeMesh(key: KernelResourceKey): boolean {
    const rec = this.meshes.get(key);
    if (rec === undefined) return false;
    this.assets.destroyMesh(rec.meshId);
    this.meshes.delete(key);
    this.recovery.deleteMesh(key);
    return true;
  }

  removeTexture(key: KernelResourceKey): boolean {
    const id = this.textures.get(key);
    if (id === undefined) return false;
    if (!this.externalTextureKeys.delete(key)) {
      this.assets.destroyTexture(id);
    }
    this.textures.delete(key);
    this.recovery.deleteTexture(key);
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
    if (this.supportsScene4Bgl) {
      this.assets.destroyMaterial(rec.materialId);
      if (rec.skinnedMaterialId !== undefined) this.assets.destroyMaterial(rec.skinnedMaterialId);
    }
    this.materials.delete(key);
    this.recovery.deleteMaterial(key);
    return true;
  }

  setSkinJoints(slotOffset: number, jointMatrices: Float32Array): Result<void, KernelError> {
    this.shadowCacheValid = false;
    if (this.assets.setSkinJoints === undefined) return ok(undefined);
    return this.assets.setSkinJoints(slotOffset, jointMatrices);
  }

  /**
   * Allocates or updates a named GPU skinning joint palette and returns its 1-based slot index
   * (`0` means unskinned), usable via `obj.skinKey` or `obj.skinSlot`.
   */
  setSkinPalette(
    skinKey: KernelResourceKey,
    matrices: Float32Array,
    jointCount = Math.floor(matrices.length / 16),
  ): number {
    if (jointCount <= 0) return 0;
    let entry = this.skinPalettes.get(skinKey);
    if (entry === undefined || entry.jointCount < jointCount) {
      entry = { offset: this.nextSkinJointOffset, jointCount };
      this.nextSkinJointOffset += jointCount;
      this.skinPalettes.set(skinKey, entry);
    }
    this.setSkinJoints(entry.offset, matrices.subarray(0, jointCount * 16));
    return entry.offset + 1;
  }

  setUiOverlayRgba(
    width: number,
    height: number,
    rgbaBytes: Uint8Array,
    revision?: number,
  ): Result<boolean, KernelError> {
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
    const rev = revision ?? this.uiRevision + 1;
    this.uiRevision = rev;
    const up = this.assets.uploadDynamicTexture(this.uiDynamicTexId, rev, w, h, rgbaBytes);
    if (!up.ok) return up;
    this.recovery.saveUiOverlay(w, h, rgbaBytes, rev);
    if (!this.uiOverlayActive) {
      this.uiOverlayActive = true;
      this.graphCache.invalidate();
    }
    return up;
  }

  clearUiOverlay(): void {
    this.recovery.clearUiOverlay();
    if (this.uiOverlayActive) {
      this.uiOverlayActive = false;
      this.graphCache.invalidate();
    }
  }

  setDebugLines(vertices: Float32Array | null): Result<void, KernelError> {
    if (vertices === null || vertices.length < 7) {
      this.recovery.saveDebugLines(null);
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
    this.recovery.saveDebugLines(vertices);
    const hadLines = this.debugLineVertexCount > 0;
    this.debugLineVertexCount = Math.floor(vertices.length / 7);
    if (!hadLines && this.debugLineVertexCount > 0) this.graphCache.invalidate();
    return ok(undefined);
  }

  clearDebugLines(): void {
    this.recovery.saveDebugLines(null);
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

  private computePointShadowFaces(
    baseSlot: number,
    camera: KernelStandardCameraInput,
    light: KernelStandardLightInput,
  ): {
    readonly near: number;
    readonly far: number;
    readonly pos: readonly [number, number, number];
  } {
    const pos = light.position ?? [0, 2, 0];
    const far = Math.max(
      1,
      light.shadowDistance ?? (light.range !== undefined && light.range < 1e7 ? light.range : 30),
    );
    const near = Math.max(0.05, Math.min(far * 0.5, light.shadowNear ?? 0.1));
    kernelMat4Perspective(Math.PI * 0.5, 1.0, near, far, this.shadowOrthoScratch);
    for (let f = 0; f < 6; f++) {
      const slot = baseSlot + f;
      const face = POINT_CUBE_FACES[f] as (typeof POINT_CUBE_FACES)[number];
      const vpOut = this.cascadeVps[slot] as Float32Array;
      const camPos = this.cascadeCamPositions[slot] as [number, number, number];
      camPos[0] = pos[0];
      camPos[1] = pos[1];
      camPos[2] = pos[2];
      const target: readonly [number, number, number] = [
        pos[0] + face.dir[0],
        pos[1] + face.dir[1],
        pos[2] + face.dir[2],
      ];
      kernelMat4LookAt(pos, target, face.up, this.shadowViewScratch);
      kernelMat4Multiply(this.shadowOrthoScratch, this.shadowViewScratch, vpOut);
      const cUbo = this.cascadeViewUboF32[slot] as Float32Array;
      cUbo.set(camera.viewProj, 0);
      cUbo.set(vpOut, 16);
    }
    return { near, far, pos };
  }

  private computeShadowSlots(
    camera: KernelStandardCameraInput,
    lights: readonly KernelStandardLightInput[],
  ): {
    readonly dirIdx: number;
    readonly dirCascadeCount: number;
    readonly totalSlots: number;
    readonly atlas: ShadowAtlasLayout;
    readonly pointShadow: KernelStandardPointShadowState | undefined;
  } {
    const dirIdx = lights.findIndex(
      (l) => l.kind === 'directional' && l.castShadow === true && l.intensity > 0,
    );
    let nonPointSlots = 0;
    let dirCascadeCount = 1;
    if (dirIdx >= 0) {
      nonPointSlots = this.computeCascadeShadowMatrices(
        camera,
        lights[dirIdx] as KernelStandardLightInput,
      );
      dirCascadeCount = nonPointSlots;
    }
    for (let i = 0; i < lights.length && nonPointSlots < 4; i++) {
      const l = lights[i] as KernelStandardLightInput;
      if (l.castShadow !== true || l.kind !== 'spot' || l.intensity <= 0) continue;
      const slot =
        l.cascadeCount !== undefined && l.cascadeCount >= 1 && l.cascadeCount <= 4
          ? l.cascadeCount - 1
          : nonPointSlots;
      if (slot < 4) {
        this.computeSpotOrPointShadowMatrix(slot, camera, l);
        if (slot + 1 > nonPointSlots) nonPointSlots = slot + 1;
      }
    }
    let totalSlots = nonPointSlots;
    let pointShadow: KernelStandardPointShadowState | undefined;
    for (let i = 0; i < lights.length; i++) {
      const l = lights[i] as KernelStandardLightInput;
      if (l.castShadow !== true || l.kind !== 'point' || l.intensity <= 0) continue;
      const baseSlot = totalSlots;
      const { near, far, pos } = this.computePointShadowFaces(baseSlot, camera, l);
      pointShadow = { lightIndex: i, baseSlot, position: pos, near, far };
      totalSlots += 6;
      break;
    }
    const atlas = computeShadowAtlasLayout(
      Math.max(1, totalSlots),
      pointShadow !== undefined,
      this.shadowMapSize,
    );
    return { dirIdx, dirCascadeCount, totalSlots, atlas, pointShadow };
  }

  private packViewUniforms(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    hasShadowLight: boolean,
    shadowLightIdx: number,
    dirCascadeCount: number,
    atlas: ShadowAtlasLayout,
    pointShadow: KernelStandardPointShadowState | undefined,
    directTargetOutput: boolean,
  ): void {
    const view = this.viewUniform;
    const f = view.f32;
    view.begin(input.camera);
    f[103] = directTargetOutput ? (input.camera.exposure ?? 1.0) : 1.0;
    for (let c = 0; c < 4; c++) view.cascade(c, this.cascadeVps[c]);
    const maxDist = Math.max(2, input.lights[shadowLightIdx]?.shadowDistance ?? 24);
    for (let c = 0; c < 4; c++) f[80 + c] = maxDist * ((c + 1) * 0.25);
    view.atlasGrid(atlas.cols, atlas.rows, 1 / atlas.width, 1 / atlas.height);
    const sky = input.skylight;
    const ambient = input.ambientColor ?? this.defaultAmbientColor;
    view.skylight(
      sky?.skyColor ?? ambient ?? DEFAULT_SKY,
      sky?.intensity ?? (ambient !== undefined ? 1.0 : 0.35),
      sky?.groundColor ?? sky?.skyColor ?? ambient ?? DEFAULT_GROUND,
      0.0025,
    );
    view.lights(
      Math.min(input.lights.length, MAX_KERNEL_LIGHTS),
      hasShadowLight,
      shadowLightIdx >= 0 ? shadowLightIdx : 0xffff_ffff,
      dirCascadeCount,
    );
    view.fog(input.fog);
    packViewTailUniforms(f, input, pointShadow);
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
    this.bloomUboF32[0] = input.camera.bloom?.threshold ?? 1.0;
    this.bloomUboF32[1] = input.camera.bloom?.intensity ?? 0.65;
    this.bloomUboF32[2] = input.camera.bloom?.radius ?? 0.4;
    this.bloomUboF32[3] = 0;
    if (input.camera.bloom?.enabled === true) {
      updateBloomBlurStepSizes(this.bloomBlurBank, width, height);
    }

    packTonemapOutputUbo(
      this.tonemapUboF32,
      input.camera,
      tonemapModeToCode(input.camera.tonemap),
      input.camera.tonemap,
    );

    this.fxaaUboF32[0] = 1 / Math.max(1, width);
    this.fxaaUboF32[1] = 1 / Math.max(1, height);
    this.fxaaUboF32[2] = width;
    this.fxaaUboF32[3] = height;
  }

  private flushPendingMaterialRebinds(): void {
    if (this.pendingMaterialRebinds.size === 0) return;
    for (const tracked of this.objects.rows.values()) {
      if (!this.pendingMaterialRebinds.has(tracked.materialKey)) continue;
      const meshRec = this.meshes.get(tracked.meshKey);
      const matRec = this.materials.get(tracked.materialKey);
      if (meshRec === undefined || matRec === undefined) continue;
      const nextMatId = this.resolveMaterialIdForMesh(matRec, meshRec.skinned);
      if (tracked.materialId !== nextMatId) {
        tracked.materialId = nextMatId;
        this.objects.upserts.push(tracked);
      }
    }
    this.pendingMaterialRebinds.clear();
  }

  private encodeSnapshotDelta(input: KernelStandardFrameInput) {
    const scene = this.objects;
    scene.begin();
    for (const obj of input.objects) this.syncObject(obj);
    scene.finishSnapshot();
    this.pendingMaterialRebinds.clear();
    return this.finishEncodedDelta(input);
  }

  private encodeIncrementalDelta(input: KernelStandardIncrementalFrameInput) {
    const scene = this.objects;
    scene.begin();
    if (input.removedEntityIds !== undefined) {
      for (const id of input.removedEntityIds) scene.remove(id);
    }
    if (input.upserts !== undefined) {
      for (const obj of input.upserts) this.syncObject(obj);
    }
    const {
      dirtyTransformEntityIds: ids,
      dirtyTransformMatrices: mats,
      dirtyTransformCount = 0,
    } = input;
    if (ids && mats) scene.moveBatch(ids, mats, dirtyTransformCount);
    this.flushPendingMaterialRebinds();
    return this.finishEncodedDelta(input);
  }

  private finishEncodedDelta(input: Omit<KernelStandardFrameInput, 'objects'>) {
    const scene = this.objects;
    this.lastDirtyTransformCount = scene.transforms.length;
    this.lastUpsertCount = scene.upserts.length;
    this.lastRemoveCount = scene.removed.length;
    const writer = this.kernel.beginSceneDelta?.();
    if (writer !== undefined) {
      this.publication.begin(writer, input.elapsedSeconds, input.deltaSeconds);
      scene.write(writer);
      this.publication.lights(writer, input.lights);
    }
    return {
      writer,
      hasDelta: writer !== undefined && writer.byteLength > SCENE_DELTA_HEADER_BYTES,
      hasTransparent: scene.transparent > 0,
      skinnedCount: scene.skinned,
      hasSceneEdits:
        scene.upserts.length > 0 ||
        scene.removed.length > 0 ||
        scene.transforms.length > 0 ||
        scene.skinned > 0,
    };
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

    const kernel = this.kernel;
    if (!kernel.beginSceneDelta || !kernel.commitSceneDelta) {
      return ok({ hasTransparent: false, skinnedCount: 0, fallbackDraws: [] });
    }
    const retry = this.publication.retry(kernel);
    if (retry) {
      if (!retry.ok) return retry;
      this.acceptObjectChanges();
    }
    const encoded = this.encodeSnapshotDelta(input);
    if (encoded.writer !== undefined && encoded.hasDelta) {
      const committed = kernel.commitSceneDelta(encoded.writer);
      if (!committed.ok) {
        this.publication.reject(encoded.writer);
        return committed;
      }
      this.publication.accept(encoded.writer);
    }
    this.acceptObjectChanges();
    return ok({
      hasTransparent: encoded.hasTransparent,
      skinnedCount: encoded.skinnedCount,
      fallbackDraws: [],
    });
  }

  private acceptObjectChanges(): void {
    const scene = this.objects;
    if (scene.upserts.length || scene.removed.length || scene.transforms.length || scene.skinned) {
      this.internalShadowCastersRevision++;
    }
  }

  private syncObject(obj: KernelStandardRenderObjectInput): void {
    const mesh = this.meshes.get(obj.meshKey);
    const mat = this.materials.get(obj.materialKey);
    if (!mesh || !mat) return;
    const namedSkin = obj.skinKey !== undefined ? this.skinPalettes.get(obj.skinKey) : undefined;
    const skinSlot = obj.skinSlot ?? (namedSkin === undefined ? 0 : namedSkin.offset + 1);
    const baseQueue = obj.queue ?? mat.queue;
    const transparent = mat.transparent || baseQueue > 2500;
    const queue =
      mesh.skinned && !transparent ? Math.max(2451, Math.min(2490, baseQueue)) : baseQueue;
    const materialId = this.resolveMaterialIdForMesh(mat, mesh.skinned);
    const row = this.objects.update(
      obj,
      mesh.meshId,
      materialId,
      mesh,
      sceneObjectFlags(obj, transparent, mat.masked, obj.castShadow !== false && !transparent),
      queue,
      skinSlot,
      mesh.skinned && (skinSlot > 0 || queue === 2460),
    );
    const skinLocal = obj.skinInLocalSpace === true || obj.skinAffinePoint === true;
    if (obj.drawParams !== undefined) {
      this.objects.updateParams(
        row,
        obj.drawParams,
        skinLocal ? 1 : (obj.drawParams[6] ?? 0),
        skinSlot || (obj.drawParams[7] ?? 0),
      );
    } else {
      this.objects.updateParams(row, obj.tint, skinLocal ? 1 : 0, skinSlot);
    }
  }

  private ensurePersistentShadowTexture(
    atlasWidth: number,
    atlasHeight: number,
  ): Result<TextureId, KernelError> {
    if (
      this.cachedShadowTextureId !== undefined &&
      this.cachedShadowAtlasDim === atlasWidth &&
      this.cachedShadowAtlasHeight === atlasHeight
    ) {
      return ok(this.cachedShadowTextureId);
    }
    if (this.cachedShadowTextureId !== undefined) {
      this.assets.destroyTexture(this.cachedShadowTextureId);
      this.cachedShadowTextureId = undefined;
      this.shadowCacheValid = false;
    }
    const created = this.assets.createTexture({
      width: atlasWidth,
      height: atlasHeight,
      format: TEXTURE_FORMAT_DEPTH32_FLOAT as TextureFormatCode,
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT,
      label: 'standard.persistent-shadow-atlas',
    });
    if (!created.ok) return created;
    this.cachedShadowTextureId = created.value;
    this.cachedShadowAtlasDim = atlasWidth;
    this.cachedShadowAtlasHeight = atlasHeight;
    this.shadowCacheValid = false;
    return created;
  }

  private evaluateShadowCache(
    hasShadowLight: boolean,
    shadowLightIdx: number,
    cascadeCount: number,
    shadowAtlasWidth: number,
    shadowAtlasHeight: number,
    externalRev: number | undefined,
    skipShadowRender?: boolean,
  ): boolean {
    if (!hasShadowLight) return false;
    if (
      skipShadowRender === true &&
      this.shadowCacheValid &&
      this.cachedShadowTextureId !== undefined &&
      this.cachedShadowAtlasDim === shadowAtlasWidth &&
      this.cachedShadowAtlasHeight === shadowAtlasHeight
    ) {
      this.shadowCacheHits += 1;
      return false;
    }
    const effectiveRev = externalRev ?? this.internalShadowCastersRevision;
    const isHit =
      this.shadowCacheValid &&
      this.cachedShadowTextureId !== undefined &&
      this.cachedShadowAtlasDim === shadowAtlasWidth &&
      this.cachedShadowAtlasHeight === shadowAtlasHeight &&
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
    kind: 'pbr' | 'normal' | 'depth' | 'envBg' | 'fxaa' | 'uiOverlay',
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
            : kind === 'fxaa'
              ? WGSL_KERNEL_FXAA
              : kind === 'uiOverlay'
                ? this.uiOverlayStraight
                  ? WGSL_KERNEL_UI_OVERLAY_STRAIGHT
                  : WGSL_KERNEL_UI_OVERLAY
                : WGSL_KERNEL_4BGL_PBR;
    const isScene4Bgl = kind === 'pbr' || kind === 'normal' || kind === 'depth';
    const res = this.assets.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: isScene4Bgl ? LAYOUT_FAMILY_SCENE_4BGL : 0,
      ...(isScene4Bgl
        ? { vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD, depthFormat: 'depth32float' }
        : {}),
      ...(kind === 'uiOverlay' ? { blendMode: 'alpha' as const } : {}),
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
        ? this.resources.shaders.normalOverride
        : this.getOrRegisterFormatShader('normal', colorFormats);
    }
    if (overrideMode === 'depth') {
      return matchesHdr
        ? this.resources.shaders.depthOverride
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
      input.camera.outputEffects !== undefined ||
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

  private emitPostMipGens(
    rec: ReturnType<RenderKernelExecutionTarget['beginFrame']> extends Result<infer R, KernelError>
      ? R
      : never,
    ids: readonly TextureId[] | undefined,
  ): void {
    if (ids === undefined || ids.length === 0) return;
    for (let i = 0; i < ids.length; i++) {
      rec.generateMips(ids[i] as TextureId);
    }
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
    const plan = this.computeShadowSlots(camera, lights);
    if (plan.totalSlots === 0) return undefined;
    const shTex = this.ensurePersistentShadowTexture(plan.atlas.width, plan.atlas.height);
    if (!shTex.ok) return undefined;
    return {
      textureId: shTex.value,
      cascadeCount: plan.totalSlots,
      atlasDim: plan.atlas.width,
      atlasWidth: plan.atlas.width,
      atlasHeight: plan.atlas.height,
      atlasCols: plan.atlas.cols,
      atlasRows: plan.atlas.rows,
      vps: this.cascadeVps,
      pointShadow: plan.pointShadow,
    };
  }

  private resolveShadowFrameSetup(input: Omit<KernelStandardFrameInput, 'objects'>): Result<
    {
      readonly shadowLightIdx: number;
      readonly dirCascadeCount: number;
      readonly hasShadowLight: boolean;
      readonly cascadeCount: number;
      readonly atlas: ShadowAtlasLayout;
      readonly pointShadow: KernelStandardPointShadowState | undefined;
      readonly cachedShadowTextureId: TextureId | undefined;
      readonly renderShadowPass: boolean;
    },
    KernelError
  > {
    const defaultAtlas = computeShadowAtlasLayout(1, false, this.shadowMapSize);
    if (!this.supportsScene4Bgl || input.skipScene4BglDraw === true) {
      return ok({
        shadowLightIdx: -1,
        dirCascadeCount: 1,
        hasShadowLight: false,
        cascadeCount: 1,
        atlas: defaultAtlas,
        pointShadow: undefined,
        cachedShadowTextureId: undefined,
        renderShadowPass: false,
      });
    }
    const plan = this.computeShadowSlots(input.camera, input.lights);
    const hasShadowLight = plan.totalSlots > 0;
    const cascadeCount = Math.max(1, plan.totalSlots);
    let cachedShadowTextureId: TextureId | undefined;
    if (hasShadowLight) {
      const shTex = this.ensurePersistentShadowTexture(plan.atlas.width, plan.atlas.height);
      if (!shTex.ok) return shTex;
      cachedShadowTextureId = shTex.value;
    }
    const renderShadowPass = this.evaluateShadowCache(
      hasShadowLight,
      plan.dirIdx,
      cascadeCount,
      plan.atlas.width,
      plan.atlas.height,
      input.shadowCastersRevision,
      input.skipShadowRender,
    );
    return ok({
      shadowLightIdx: plan.dirIdx,
      dirCascadeCount: plan.dirCascadeCount,
      hasShadowLight,
      cascadeCount,
      atlas: plan.atlas,
      pointShadow: plan.pointShadow,
      cachedShadowTextureId,
      renderShadowPass,
    });
  }

  private selectFallbackDraws(
    draws: readonly KernelUniformFallbackDraw[],
    camera: KernelStandardCameraInput,
  ): void {
    const visible = this.visibleFallbackDraws;
    const transparent = this.transparentFallbackDraws;
    visible.length = 0;
    transparent.length = 0;
    const mask = camera.cullMask ?? 0xffff_ffff;
    for (const draw of draws) {
      if (((draw.layerMask ?? 0xffff_ffff) & mask) === 0) continue;
      (draw.transparent ? transparent : visible).push(draw);
    }
    const [x, y, z] = camera.position;
    const depth = (draw: KernelUniformFallbackDraw) =>
      quantizeDistSqU16(
        (draw.worldMatrix[12] as number) - x,
        (draw.worldMatrix[13] as number) - y,
        (draw.worldMatrix[14] as number) - z,
      );
    transparent.sort((a, b) => depth(b) - depth(a) || (a.entityOrder ?? 0) - (b.entityOrder ?? 0));
    for (const draw of transparent) visible.push(draw);
  }

  private resolveFrameShaders(
    directTargetOutput: boolean,
    activeSceneFormats: readonly GPUTextureFormat[],
    forceWitnessRgba8: boolean,
  ): KernelStandardPipelineFrame['shaders'] {
    let shaders = this.resources.shaders;
    if (directTargetOutput && activeSceneFormats[0] !== this.hdrFormat) {
      shaders = {
        ...shaders,
        envBackground: this.getOrRegisterFormatShader('envBg', [
          activeSceneFormats[0] ?? this.outputFormat,
        ]),
      };
    }
    if (forceWitnessRgba8 && this.outputFormat !== 'rgba8unorm') {
      shaders = {
        ...shaders,
        tonemapOutput: shaders.tonemapLdr,
        fxaaOutput: this.getOrRegisterFormatShader('fxaa', ['rgba8unorm']),
        uiOverlayOutput: this.getOrRegisterFormatShader('uiOverlay', ['rgba8unorm']),
      };
    }
    return shaders;
  }

  private prepareFrameGraph(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    width: number,
    height: number,
    hasTransparent: boolean,
    shadowRevOverride: number | undefined,
    forceWitnessRgba8: boolean,
  ) {
    const shadowInput =
      shadowRevOverride !== undefined && input.shadowCastersRevision === undefined
        ? { ...input, shadowCastersRevision: shadowRevOverride }
        : input;
    const shadowSetupRes = this.resolveShadowFrameSetup(shadowInput);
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
    const shaders = this.resolveFrameShaders(
      directCfg.directTargetOutput,
      activeSceneFormats,
      forceWitnessRgba8,
    );

    this.packViewUniforms(
      input,
      sh.hasShadowLight,
      sh.shadowLightIdx,
      sh.dirCascadeCount,
      sh.atlas,
      sh.pointShadow,
      directCfg.directTargetOutput,
    );
    this.packPostUniforms(input, width, height);

    const effectiveOutputFormat: GPUTextureFormat = forceWitnessRgba8
      ? 'rgba8unorm'
      : this.outputFormat;
    const effectiveHeadless = forceWitnessRgba8 || this.headless;
    const { topology, topoKey } = buildStandardTopologyKey(
      input,
      {
        hdrFormat: this.hdrFormat,
        outputFormat: effectiveOutputFormat,
        headless: effectiveHeadless,
        supportsScene4Bgl: this.supportsScene4Bgl,
        hasShadowLight: sh.hasShadowLight,
        shadowAtlasDim: sh.atlas.width,
        shadowAtlasHeight: sh.atlas.height,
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

    return ok({
      sh,
      directCfg,
      customOpaqueDraws,
      customTransparentDraws,
      effectiveHasTransparent,
      overrideShaderId,
      shaders,
      topology,
      graph: graphRes.value,
    });
  }

  private buildPipelineFramePayload(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    rec: import('../command-stream.js').FrameRecorder,
    width: number,
    height: number,
    prepared: Extract<
      ReturnType<KernelStandardSceneRenderer['prepareFrameGraph']>,
      { ok: true }
    >['value'],
    mainCullId: CullId,
    shadowCullIds: readonly CullId[],
    skinnedObjectCount: number,
    fallbackDraws: readonly KernelUniformFallbackDraw[],
  ): KernelStandardPipelineFrame {
    const vSlice = rec.writeUniform(this.viewUniform.bytes);
    const fallbackLighting = buildFallbackLightingPayload(input);
    return {
      width,
      height,
      camera: input.camera,
      skybox: input.skybox,
      clearColor: input.camera.clearColor ?? this.defaultClearColor,
      clearColorOp: input.camera.clearColorOp ?? 'clear',
      clearDepthOp: input.camera.clearDepthOp ?? 'clear',
      viewUniformOffset: vSlice.offset,
      viewUniformLength: vSlice.length,
      mainCullId,
      shadowCullIds,
      cascadeCount: prepared.sh.cascadeCount,
      shadowMapSize: this.shadowMapSize,
      shadowAtlasCols: prepared.sh.atlas.cols,
      shadowAtlasRows: prepared.sh.atlas.rows,
      shadowTileDim: prepared.sh.atlas.tileDim,
      hasShadowLight: prepared.sh.hasShadowLight,
      renderShadowPass: prepared.sh.renderShadowPass,
      cachedShadowTextureId: prepared.sh.cachedShadowTextureId,
      backgroundTextureId: input.backgroundTextureId,
      envCubeTextureId: input.envCubeTextureId,
      skipScene4BglDraw: input.skipScene4BglDraw === true,
      sampleCount: prepared.topology.sampleCount ?? 1,
      hasTransparent: prepared.effectiveHasTransparent,
      skinnedObjectCount,
      supportsScene4Bgl: this.supportsScene4Bgl,
      postSampler: this.resources.postSampler,
      overrideShaderId: prepared.overrideShaderId,
      customOpaqueDraws: prepared.customOpaqueDraws,
      customTransparentDraws: prepared.customTransparentDraws,
      customShadowDraws: input.customShadowDraws ?? [],
      shaders: prepared.shaders,
      defaultWhiteTexture: this.resources.defaultWhiteTexture,
      uiOverlayTexId: this.uiDynamicTexId,
      uiOverlayActive: this.uiOverlayActive,
      debugLineBuffer: this.debugLineBuffer,
      debugLineVertexCount: this.debugLineVertexCount,
      readbackTicketId: input.readbackTicketId,
      outputTextureId: prepared.directCfg.outputTextureIds[0],
      outputTextureIds: prepared.directCfg.outputTextureIds,
      outputColorLayer: input.outputColorLayer ?? 0,
      outputDepthTextureId: input.outputDepthTextureId,
      fallbackDraws,
      ...fallbackLighting,
      cascadeVps: this.cascadeVps,
      cascadeViewUboBytes: this.cascadeViewUboBytes,
      skyboxUboBytes: this.skyboxUboBytes,
      aoUboBytes: this.aoUboBytes,
      bloomUboBytes: this.bloomUboBytes,
      bloomBlurUboBytes: this.bloomBlurBank.bytes,
      tonemapUboBytes: this.tonemapUboBytes,
      fxaaUboBytes: this.fxaaUboBytes,
      shadowBindSet: 0,
      userData: input.userData,
      recorder: rec,
    };
  }

  private renderPreparedFrame(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    hasTransparent: boolean,
    skinnedObjectCount: number,
    fallbackDraws: readonly KernelUniformFallbackDraw[],
    forceWitnessRgba8 = false,
  ): Result<FrameSubmitReceipt, KernelError> {
    const width = Math.max(1, input.width | 0);
    const height = Math.max(1, input.height | 0);

    if (!this.supportsScene4Bgl) {
      this.selectFallbackDraws(fallbackDraws, input.camera);
      fallbackDraws = this.visibleFallbackDraws;
      hasTransparent = this.transparentFallbackDraws.length > 0;
    }

    const prepRes = this.prepareFrameGraph(
      input,
      width,
      height,
      hasTransparent,
      undefined,
      forceWitnessRgba8,
    );
    if (!prepRes.ok) return prepRes;
    const prepared = prepRes.value;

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
          prepared.sh.renderShadowPass,
          prepared.sh.cascadeCount,
          this.cascadeVps,
          this.cascadeCamPositions,
          input.camera,
        );
    if (!cullsRes.ok) return cullsRes;

    const framePayload = this.buildPipelineFramePayload(
      input,
      rec,
      width,
      height,
      prepared,
      cullsRes.value.mainCullId,
      cullsRes.value.shadowCullIds,
      skinnedObjectCount,
      fallbackDraws,
    );
    prepared.graph.record(rec, framePayload);
    this.emitPostMipGens(rec, input.postMipGenTextureIds);
    return this.kernel.submitFrame(rec);
  }

  private buildPipelinedCulls(
    renderShadowPass: boolean,
    cascadeCount: number,
    camera: KernelStandardCameraInput,
    skip4Bgl: boolean,
  ): {
    readonly culls: readonly KernelCullParams[];
    readonly mainCullId: CullId;
    readonly shadowCullIds: readonly CullId[];
  } {
    if (!this.supportsScene4Bgl || skip4Bgl) {
      return { culls: [], mainCullId: 1 as CullId, shadowCullIds: [] };
    }
    const culls: KernelCullParams[] = [];
    const shadowCullIds: CullId[] = [];
    if (renderShadowPass) {
      for (let c = 0; c < cascadeCount; c++) {
        culls.push({
          viewProj: this.cascadeVps[c] as Float32Array,
          cameraPos: this.cascadeCamPositions[c] as readonly [number, number, number],
          flags: CULL_FLAG_INCLUDE_SHADOW_ONLY,
        });
        shadowCullIds.push((c + 1) as CullId);
      }
    }
    const mainCullId = (culls.length + 1) as CullId;
    culls.push({
      viewProj: camera.viewProj,
      cameraPos: camera.position,
      layerMask: camera.cullMask ?? 0xffff_ffff,
      flags: 0,
    });
    return { culls, mainCullId, shadowCullIds };
  }

  private submitEncodedFrameAsync(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    encoded: ReturnType<KernelStandardSceneRenderer['finishEncodedDelta']>,
  ): Result<number, KernelError> {
    const kernel = this.kernel;
    if (!kernel.preparePipelinedRecorder || !kernel.submitPipelinedFrameAsync) {
      if (encoded.writer !== undefined && encoded.hasDelta && kernel.commitSceneDelta) {
        const committed = kernel.commitSceneDelta(encoded.writer);
        if (!committed.ok) {
          this.publication.reject(encoded.writer);
          return committed;
        }
        this.publication.accept(encoded.writer);
      }
      this.acceptObjectChanges();
      const rendered = this.renderPreparedFrame(
        input,
        encoded.hasTransparent,
        encoded.skinnedCount,
        [],
      );
      return rendered.ok ? ok(rendered.value.frameId) : rendered;
    }

    const width = Math.max(1, input.width | 0);
    const height = Math.max(1, input.height | 0);
    const shadowRev = this.internalShadowCastersRevision + (encoded.hasSceneEdits ? 1 : 0);
    const prepRes = this.prepareFrameGraph(
      input,
      width,
      height,
      encoded.hasTransparent,
      shadowRev,
      false,
    );
    if (!prepRes.ok) {
      if (encoded.writer !== undefined && encoded.hasDelta) this.publication.reject(encoded.writer);
      return prepRes;
    }
    const prepared = prepRes.value;
    const frameId = ++this.framesSubmitted;
    const rec = kernel.preparePipelinedRecorder(frameId, width, height);
    this.flushPendingMipGens(rec);

    const { culls, mainCullId, shadowCullIds } = this.buildPipelinedCulls(
      prepared.sh.renderShadowPass,
      prepared.sh.cascadeCount,
      input.camera,
      input.skipScene4BglDraw === true,
    );
    const framePayload = this.buildPipelineFramePayload(
      input,
      rec,
      width,
      height,
      prepared,
      mainCullId,
      shadowCullIds,
      encoded.skinnedCount,
      [],
    );
    prepared.graph.record(rec, framePayload);
    this.emitPostMipGens(rec, input.postMipGenTextureIds);

    const submitted = kernel.submitPipelinedFrameAsync(rec, {
      ...(encoded.writer !== undefined && encoded.hasDelta ? { delta: encoded.writer } : {}),
      culls,
    });
    if (!submitted.ok) {
      if (encoded.writer !== undefined && encoded.hasDelta) this.publication.reject(encoded.writer);
      return submitted;
    }
    if (encoded.writer !== undefined && encoded.hasDelta) this.publication.accept(encoded.writer);
    this.acceptObjectChanges();
    return submitted;
  }

  /**
   * Non-blocking pipelined frame submission using a full snapshot object list (diffed incrementally
   * into an FXK1 SceneDelta and executed on the render thread when supported).
   */
  submitFrameAsync(input: KernelStandardFrameInput): Result<number, KernelError> {
    if (this.disposed) {
      return kernelErr(
        'kernel-disposed',
        'KernelStandardSceneRenderer.submitFrameAsync',
        'live renderer',
        'renderer has been disposed',
      );
    }
    if (!this.supportsScene4Bgl) {
      const rendered = this.renderFrame(input);
      return rendered.ok ? ok(rendered.value.frameId) : rendered;
    }
    const retry = this.publication.retry(this.kernel);
    if (retry) {
      if (!retry.ok) return retry;
      this.acceptObjectChanges();
    }
    const encoded = this.encodeSnapshotDelta(input);
    return this.submitEncodedFrameAsync(input, encoded);
  }

  /**
   * Non-blocking pipelined frame submission from an incremental ECS delta (upserts, removals, and
   * dirty transform matrices only), avoiding O(N) unchanged-entity scans on the main thread.
   */
  submitIncrementalFrameAsync(
    input: KernelStandardIncrementalFrameInput,
  ): Result<number, KernelError> {
    if (this.disposed) {
      return kernelErr(
        'kernel-disposed',
        'KernelStandardSceneRenderer.submitIncrementalFrameAsync',
        'live renderer',
        'renderer has been disposed',
      );
    }
    const retry = this.publication.retry(this.kernel);
    if (retry) {
      if (!retry.ok) return retry;
      this.acceptObjectChanges();
    }
    const encoded = this.encodeIncrementalDelta(input);
    return this.submitEncodedFrameAsync(input, encoded);
  }

  /**
   * Executes one deterministic synchronous frame to an `rgba8unorm` target and returns both the
   * `FrameSubmitReceipt` and readback RGBA8 pixels for visual/pixel-witness verification.
   */
  renderWitnessFrame(
    input: KernelStandardFrameInput,
  ): Result<KernelStandardWitnessFrameResult, KernelError> {
    if (this.disposed) {
      return kernelErr(
        'kernel-disposed',
        'KernelStandardSceneRenderer.renderWitnessFrame',
        'live renderer',
        'renderer has been disposed',
      );
    }
    if (this.kernel.readbackTicketSync === undefined) {
      return kernelErr(
        'kernel-capability-unsupported',
        'KernelStandardSceneRenderer.renderWitnessFrame',
        'kernel with synchronous readbackTicketSync support',
        'use renderFrame({ readbackTicketId }) + await readbackTicket() on async WebGPU/WASM kernels',
      );
    }
    const syncRes = this.syncSceneDelta(input);
    if (!syncRes.ok) return syncRes;
    const ticketId = this.nextWitnessTicketId++;
    const receiptRes = this.renderPreparedFrame(
      { ...input, readbackTicketId: ticketId },
      syncRes.value.hasTransparent,
      syncRes.value.skinnedCount,
      syncRes.value.fallbackDraws,
      true,
    );
    if (!receiptRes.ok) return receiptRes;
    const imageRes = this.kernel.readbackTicketSync(ticketId);
    if (!imageRes.ok) return imageRes;
    return ok({ receipt: receiptRes.value, image: imageRes.value });
  }

  /**
   * Recovers from GPU device loss: recreates the backend device, rebuilds builtin resources,
   * clears GPU handles, and replays all retained assets (`retainForRecovery: true`).
   */
  recover(): Result<number, KernelError> {
    if (this.disposed) {
      return kernelErr(
        'kernel-disposed',
        'KernelStandardSceneRenderer.recover',
        'live renderer',
        'renderer has been disposed',
      );
    }
    if (this.kernel.recoverDevice === undefined) {
      return kernelErr(
        'kernel-capability-unsupported',
        'KernelStandardSceneRenderer.recover',
        'kernel with recoverDevice support',
        'backend does not expose recoverDevice',
      );
    }
    const genRes = this.kernel.recoverDevice();
    if (!genRes.ok) return genRes;

    const builtinRes = createStandardResources(
      this.assets,
      this.supportsScene4Bgl,
      this.hdrFormat,
      this.outputFormat,
      this.uiOverlayStraight,
    );
    if (!builtinRes.ok) return builtinRes;
    this.resources = builtinRes.value;

    const savedCustomShaders = new Map(this.customShaders);
    const wasUiActive = this.uiOverlayActive;
    this.meshes.clear();
    this.textures.clear();
    this.externalTextureKeys.clear();
    this.samplers.clear();
    this.materials.clear();
    this.customShaders.clear();
    this.pendingMaterialRebinds.clear();
    this.formatMatchedShaders.clear();
    this.skinPalettes.clear();
    this.nextSkinJointOffset = 0;
    this.objects.clear();
    this.publication.clear();
    this.pendingMipGenTextures.length = 0;
    this.cachedShadowTextureId = undefined;
    this.cachedShadowAtlasDim = 0;
    this.cachedShadowAtlasHeight = 0;
    this.shadowCacheValid = false;
    this.uiDynamicTexId = undefined;
    this.uiOverlayActive = false;
    this.debugLineBuffer = undefined;
    this.debugLineCapacityBytes = 0;
    this.debugLineVertexCount = 0;
    this.graphCache.invalidate();

    const replayRes = this.recovery.replay(this, savedCustomShaders, wasUiActive);
    if (!replayRes.ok) return replayRes;
    return genRes;
  }

  flush(): Result<void, KernelError> {
    return this.kernel.flush ? this.kernel.flush() : ok(undefined);
  }

  trimPoolTextures(): Result<number, KernelError> {
    return this.kernel.trimPoolTextures ? this.kernel.trimPoolTextures() : ok(0);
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
      objectCount: this.objects.rows.size,
      meshCount: this.meshes.size,
      materialCount: this.materials.size,
      textureCount: this.textures.size,
      samplerCount: this.samplers.size,
      shadowCacheHits: this.shadowCacheHits,
      shadowCacheMisses: this.shadowCacheMisses,
      framesSubmitted: this.framesSubmitted,
      sceneRevision: this.publication.revision,
      lastDirtyTransformCount: this.lastDirtyTransformCount,
      lastUpsertCount: this.lastUpsertCount,
      lastRemoveCount: this.lastRemoveCount,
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
      for (const mat of this.materials.values()) {
        this.assets.destroyMaterial(mat.materialId);
        if (mat.skinnedMaterialId !== undefined) this.assets.destroyMaterial(mat.skinnedMaterialId);
      }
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
    for (const programs of [this.resources.shaders, this.resources.materialPrograms])
      for (const id of Object.values(programs)) if (id !== 0) this.assets.destroyShaderProgram(id);
    this.assets.destroyTexture(this.resources.defaultWhiteTexture);
    this.assets.destroySampler(this.resources.postSampler);
    this.meshes.clear();
    this.textures.clear();
    this.materials.clear();
    this.customShaders.clear();
    this.pendingMaterialRebinds.clear();
    this.skinPalettes.clear();
    this.recovery.clear();
    this.objects.clear();
    this.publication.clear();
    this.pendingMipGenTextures.length = 0;
    this.visibleFallbackDraws.length = 0;
    this.transparentFallbackDraws.length = 0;
    this.features.length = 0;
    this.graphCache.invalidate();
  }
}
