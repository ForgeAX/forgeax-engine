// Internal resource, shader-program, and material-setup helpers extracted from standard-renderer.ts.

import {
  BLOOM_DOWNSAMPLE_4_WGSL,
  POST_SCENE_COLOR_HALF_WGSL,
  TONEMAP_SHADER_MODE,
} from '@forgeax/engine-shader';
import type {
  KernelAssetApi,
  KernelBindGroupLayoutEntry,
  KernelBlendMode,
  KernelCustomMaterialBinding,
  KernelMaterialDesc,
  KernelShaderProgramDesc,
  RenderKernelExecutionTarget,
} from '../contract.js';
import {
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureFormatCode,
} from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type { MaterialId, MeshId, SamplerId, ShaderProgramId, TextureId } from '../handles.js';
import {
  LAYOUT_FAMILY_DEFERRED_LIGHTING,
  LAYOUT_FAMILY_DEPTH_POSITION_ONLY,
  LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW,
  LAYOUT_FAMILY_FORWARD_SHADOW_PROJECT,
  LAYOUT_FAMILY_SCENE_4BGL,
  RENDER_STATE_ADDITIVE_BLEND,
  RENDER_STATE_ALPHA_BLEND,
  RENDER_STATE_CULL_BACK,
  RENDER_STATE_CULL_FRONT,
  RENDER_STATE_CULL_NONE,
  RENDER_STATE_DEPTH_ALWAYS,
  RENDER_STATE_DEPTH_GREATER_EQUAL,
  RENDER_STATE_DEPTH_WRITE,
} from '../pso-key.js';
import { BuiltinResources, RENDER_ENTRY_POINTS } from './builtin-resources.js';
import {
  FORWARD_DIRECTIONAL_SHADOW_PASS,
  FORWARD_SHADOW_COLOR_ENTRY,
  WGSL_FORWARD_DEPTH_POSITION_ONLY,
  WGSL_FORWARD_DEPTH_PREPASS_MASKED,
  WGSL_FORWARD_DEPTH_PREPASS_MASKED_SKINNED,
  WGSL_FORWARD_SCREEN_SHADOW_RECEIVER,
  WGSL_FORWARD_SHADOW_PROJECTION,
} from './forward-screen-shadow.js';
import {
  KERNEL_VERTEX_LAYOUT_DEBUG_LINES,
  KERNEL_VERTEX_LAYOUT_SKINNED,
  KERNEL_VERTEX_LAYOUT_STANDARD,
  KERNEL_WGSL_IBL_MULTISCATTER,
  KERNEL_WGSL_SPECULAR_AA,
  WGSL_KERNEL_4BGL_DEPTH,
  WGSL_KERNEL_4BGL_GBUFFER,
  WGSL_KERNEL_4BGL_GBUFFER_SKINNED,
  WGSL_KERNEL_4BGL_NORMAL,
  WGSL_KERNEL_4BGL_PBR,
  WGSL_KERNEL_4BGL_PBR_FORWARD_SUN_SHADOW,
  WGSL_KERNEL_4BGL_PBR_OPAQUE,
  WGSL_KERNEL_4BGL_PBR_OPAQUE_SKINNED,
  WGSL_KERNEL_4BGL_PBR_SKINNED,
  WGSL_KERNEL_4BGL_SCENE_DATA_TEMPORAL,
  WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE,
  WGSL_KERNEL_BLOOM_BLUR_H,
  WGSL_KERNEL_BLOOM_BLUR_V,
  WGSL_KERNEL_BLOOM_COMPOSITE,
  WGSL_KERNEL_BLOOM_EXTRACT_H,
  WGSL_KERNEL_CONTACT_SHADOW_MASK,
  WGSL_KERNEL_DEBUG_LINES,
  WGSL_KERNEL_DEFERRED_GBUFFER,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SKINNED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SKINNED_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS_SKINNED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS_SKINNED_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED,
  WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_TEMPORAL,
  WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_UNTEXTURED_TEMPORAL,
  WGSL_KERNEL_DEFERRED_GBUFFER_TEMPORAL,
  WGSL_KERNEL_DEFERRED_GBUFFER_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_UNTEXTURED_TEMPORAL,
  WGSL_KERNEL_DEFERRED_LIGHTING,
  WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS,
  WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_SUBSURFACE,
  WGSL_KERNEL_DEFERRED_LIGHTING_SUBSURFACE,
  WGSL_KERNEL_DEPTH_PREPASS,
  WGSL_KERNEL_DEPTH_PREPASS_SKINNED,
  WGSL_KERNEL_DEPTH_RESOLVE_MSAA,
  WGSL_KERNEL_ENV_BACKGROUND,
  WGSL_KERNEL_ENV_BACKGROUND_CUBE,
  WGSL_KERNEL_FALLBACK_DEPTH,
  WGSL_KERNEL_FALLBACK_DEPTH_INSTANCED,
  WGSL_KERNEL_FALLBACK_DEPTH_SKINNED,
  WGSL_KERNEL_FXAA,
  WGSL_KERNEL_HZB_REDUCE,
  WGSL_KERNEL_HZB_SEED,
  WGSL_KERNEL_MEDIUM_MSAA_PAIRED_RESOLVE,
  WGSL_KERNEL_MEDIUM_MSAA_PAIRED_RESOLVE_WITH_DEPTH,
  WGSL_KERNEL_PRESENT_BLIT,
  WGSL_KERNEL_SHADOW_DEPTH,
  WGSL_KERNEL_SHADOW_MASKED,
  WGSL_KERNEL_SHADOW_MASKED_SKINNED,
  WGSL_KERNEL_SHADOW_TILE_CLEAR,
  WGSL_KERNEL_SHADOW_TILE_EXTRACT,
  WGSL_KERNEL_SKYBOX,
  WGSL_KERNEL_SSAO_FULL_DEPTH,
  WGSL_KERNEL_SSR_HISTORY_COPY,
  WGSL_KERNEL_TONEMAP_LINEAR_LDR,
  WGSL_KERNEL_TONEMAP_OUTPUT,
  WGSL_KERNEL_UI_LAYER_OVERLAY,
  WGSL_KERNEL_UI_OVERLAY,
  WGSL_KERNEL_UI_OVERLAY_STRAIGHT,
  WGSL_KERNEL_UNIFORM_PBR,
  WGSL_KERNEL_UNIFORM_PBR_INSTANCED,
  WGSL_KERNEL_UNIFORM_PBR_SKINNED,
} from './shaders.js';
import { GPU_TEX_RENDER_ATTACHMENT, GPU_TEX_TEXTURE_BINDING } from './standard-renderer-helpers.js';
import type {
  KernelResourceKey,
  KernelStandardCameraInput,
  KernelStandardCustomShaderOptions,
  KernelStandardMaterialCustomBinding,
  KernelStandardMaterialInput,
  KernelStandardMeshInput,
  KernelTonemapMode,
} from './types.js';

export function topologyToMeshCode(topology: KernelStandardMeshInput['topology']): number {
  if (topology === 'line-list') return 1;
  if (topology === 'line-strip') return 2;
  if (topology === 'triangle-strip') return 3;
  if (topology === 'point-list') return 4;
  return 0;
}

export interface CachedMeshRecord {
  readonly meshId: MeshId;
  readonly skinned: boolean;
  readonly indexCount: number;
  readonly vertexCount: number;
  readonly isUint32Index: boolean;
  submeshes: readonly {
    readonly firstIndex: number;
    readonly indexCount: number;
    readonly baseVertex: number;
    readonly firstVertex: number;
    readonly vertexCount: number;
  }[];
  boundsMin: readonly [number, number, number];
  boundsMax: readonly [number, number, number];
}

export interface CachedMaterialRecord {
  materialId: MaterialId;
  skinnedMaterialId?: MaterialId | undefined;
  clipCapMaterialId?: MaterialId | undefined;
  clipCapSkinnedMaterialId?: MaterialId | undefined;
  input: KernelStandardMaterialInput;
  params: Float32Array;
  readonly transparent: boolean;
  readonly masked: boolean;
  readonly canDiscard: boolean;
  readonly unlit: boolean;
  readonly skinned: boolean;
  queue: number;
  readonly baseColor: [number, number, number, number];
  readonly emissive: [number, number, number];
  roughness: number;
  metallic: number;
  baseColorTexId: TextureId | undefined;
  normalTexId?: TextureId | undefined;
  metallicRoughnessTexId?: TextureId | undefined;
  emissiveTexId?: TextureId | undefined;
  occlusionTexId?: TextureId | undefined;
  samplerId?: SamplerId | undefined;
  customBindingTexIds?: readonly (TextureId | undefined)[] | undefined;
}

export interface CachedCustomShaderRecord {
  shaderId: ShaderProgramId;
  readonly skinned: boolean;
  code: string;
  options: KernelStandardCustomShaderOptions;
}

export function resolveSupportsScene4Bgl(kernel: RenderKernelExecutionTarget): boolean {
  if (typeof kernel.supportsScene4Bgl === 'function') return kernel.supportsScene4Bgl();
  if (typeof kernel.supportsScene4Bgl === 'boolean') return kernel.supportsScene4Bgl;
  return false;
}

export function resolveSupportsDepth32FloatStencil8(kernel: RenderKernelExecutionTarget): boolean {
  if (typeof kernel.supportsDepth32FloatStencil8 === 'function') {
    return kernel.supportsDepth32FloatStencil8();
  }
  if (typeof kernel.supportsDepth32FloatStencil8 === 'boolean') {
    return kernel.supportsDepth32FloatStencil8;
  }
  return false;
}

export function resolveSupportsRg11b10ufloatRenderable(
  kernel: RenderKernelExecutionTarget,
): boolean {
  if (typeof kernel.supportsRg11b10ufloatRenderable === 'function') {
    return kernel.supportsRg11b10ufloatRenderable();
  }
  if (typeof kernel.supportsRg11b10ufloatRenderable === 'boolean') {
    return kernel.supportsRg11b10ufloatRenderable;
  }
  return false;
}

export function tonemapModeToCode(mode: KernelTonemapMode | undefined): number {
  switch (mode) {
    case 'reinhard-extended':
      return TONEMAP_SHADER_MODE.reinhardExtended;
    case 'none':
      return TONEMAP_SHADER_MODE.none;
    case 'linear':
      return TONEMAP_SHADER_MODE.linear;
    case 'cineon':
      return TONEMAP_SHADER_MODE.cineon;
    case 'agx':
      return TONEMAP_SHADER_MODE.agx;
    case 'neutral':
      return TONEMAP_SHADER_MODE.neutral;
    case 'reinhard':
      return TONEMAP_SHADER_MODE.reinhard;
    case 'ue-filmic':
      return TONEMAP_SHADER_MODE.ueFilmic;
    default:
      return TONEMAP_SHADER_MODE.acesFilmic;
  }
}

export const DEFAULT_SKY = [0.2, 0.22, 0.25] as const;
export const DEFAULT_GROUND = [0.1, 0.1, 0.12] as const;
/** Up to 8 dedicated spotlight shadow tiles decoupled from the 4-slot directional CSM array. */
export const MAX_SPOT_SHADOW_SLOTS = 8;
/** Up to 4 directional CSM cascades + 8 spot shadows + 4 simultaneous 6-face point-light cube shadows. */
export const MAX_SHADOW_SLOTS = 36;

export const POINT_CUBE_FACES: readonly {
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

export interface ShadowAtlasLayout {
  readonly cols: number;
  readonly rows: number;
  readonly tileDim: number;
  readonly width: number;
  readonly height: number;
}

export function resolveEffectiveShadowTileDim(
  lights: readonly {
    readonly kind?: string | undefined;
    readonly castShadow?: boolean | undefined;
    readonly intensity?: number | undefined;
    readonly shadowMapSize?: number | undefined;
  }[],
  defaultShadowMapSize: number,
  hasPointShadow: boolean,
): number {
  if (hasPointShadow) return defaultShadowMapSize;
  let requested = 0;
  for (let i = 0; i < lights.length; i++) {
    const l = lights[i];
    if (l === undefined || l.castShadow !== true || (l.intensity ?? 0) <= 0) continue;
    if (l.kind === 'point') continue;
    const sz = l.shadowMapSize;
    if (sz !== undefined && Number.isFinite(sz) && sz > requested) {
      requested = sz;
    }
  }
  const effective = requested > 0 ? requested : defaultShadowMapSize;
  const maxDim = Math.max(defaultShadowMapSize, 2048);
  return Math.max(16, Math.min(maxDim, Math.round(effective)));
}

export function computeShadowAtlasLayout(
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
    if (totalSlots === 2) {
      return {
        cols: 2,
        rows: 1,
        tileDim: baseShadowMapSize,
        width: baseShadowMapSize * 2,
        height: baseShadowMapSize,
      };
    }
    if (totalSlots <= 4) {
      return {
        cols: 2,
        rows: 2,
        tileDim: baseShadowMapSize,
        width: baseShadowMapSize * 2,
        height: baseShadowMapSize * 2,
      };
    }
    if (totalSlots <= 12) {
      const tileDim = Math.min(baseShadowMapSize, 1024);
      if (totalSlots <= 6) {
        return { cols: 3, rows: 2, tileDim, width: tileDim * 3, height: tileDim * 2 };
      }
      if (totalSlots <= 8) {
        return { cols: 4, rows: 2, tileDim, width: tileDim * 4, height: tileDim * 2 };
      }
      return { cols: 4, rows: 3, tileDim, width: tileDim * 4, height: tileDim * 3 };
    }
  }
  const tileDim = Math.min(baseShadowMapSize, 512);
  if (totalSlots <= 6) {
    return { cols: 3, rows: 2, tileDim, width: tileDim * 3, height: tileDim * 2 };
  }
  if (totalSlots <= 8) {
    return { cols: 4, rows: 2, tileDim, width: tileDim * 4, height: tileDim * 2 };
  }
  if (totalSlots <= 12) {
    return { cols: 4, rows: 3, tileDim, width: tileDim * 4, height: tileDim * 3 };
  }
  if (totalSlots <= 16) {
    return { cols: 4, rows: 4, tileDim, width: tileDim * 4, height: tileDim * 4 };
  }
  if (totalSlots <= 20) {
    return { cols: 5, rows: 4, tileDim, width: tileDim * 5, height: tileDim * 4 };
  }
  if (totalSlots <= 24) {
    return { cols: 6, rows: 4, tileDim, width: tileDim * 6, height: tileDim * 4 };
  }
  if (totalSlots <= 25) {
    return { cols: 5, rows: 5, tileDim, width: tileDim * 5, height: tileDim * 5 };
  }
  if (totalSlots <= 30) {
    return { cols: 6, rows: 5, tileDim, width: tileDim * 6, height: tileDim * 5 };
  }
  return { cols: 6, rows: 6, tileDim, width: tileDim * 6, height: tileDim * 6 };
}

export function isCameraClipCapsActive(camera: KernelStandardCameraInput): boolean {
  return (
    camera.clipCaps === true &&
    (camera.clippingPlane !== undefined || camera.clippingPlane1 !== undefined)
  );
}

export function isClipCapCandidate(mat: CachedMaterialRecord): boolean {
  return (
    !mat.transparent &&
    !mat.masked &&
    mat.input.cullMode !== 'none' &&
    mat.input.doubleSided !== true
  );
}

export function encodeInvertedChannelMask(lightingChannels: number | undefined): number {
  return lightingChannels === undefined ? 0 : ~(lightingChannels >>> 0) >>> 0;
}

export const STAGE_VERTEX = 1;
const STAGE_FRAGMENT = 2;
const STAGE_VERTEX_FRAGMENT = 3;

export function buildUniformPbrBindGroupLayouts(
  mode: 'standard' | 'skinned' | 'instanced',
): readonly (readonly KernelBindGroupLayoutEntry[])[] {
  const entries: KernelBindGroupLayoutEntry[] = [
    { binding: 0, visibility: STAGE_VERTEX_FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 2, visibility: STAGE_FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 3, visibility: STAGE_VERTEX_FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 4, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 5, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 6, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 7, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 8, visibility: STAGE_FRAGMENT, texture: { sampleType: 'depth' } },
    { binding: 9, visibility: STAGE_FRAGMENT, sampler: { type: 'comparison' } },
    { binding: 10, visibility: STAGE_FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
  ];
  if (mode === 'skinned') {
    entries.push({
      binding: 11,
      visibility: STAGE_VERTEX,
      texture: { sampleType: 'unfilterable-float' },
    });
  } else if (mode === 'instanced') {
    entries.push({ binding: 11, visibility: STAGE_VERTEX, buffer: { type: 'uniform' } });
  }
  entries.push(
    {
      binding: 12,
      visibility: STAGE_FRAGMENT,
      texture: { sampleType: 'float', viewDimension: 'cube' },
    },
    { binding: 13, visibility: STAGE_FRAGMENT, texture: { sampleType: 'uint' } },
    { binding: 14, visibility: STAGE_FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
    { binding: 15, visibility: STAGE_FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
    { binding: 28, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float' } },
  );
  return [entries];
}

const UNIFORM_PBR_STANDARD_LAYOUT = buildUniformPbrBindGroupLayouts('standard');
const UNIFORM_PBR_SKINNED_LAYOUT = buildUniformPbrBindGroupLayouts('skinned');
const UNIFORM_PBR_INSTANCED_LAYOUT = buildUniformPbrBindGroupLayouts('instanced');
const SKYBOX_LAYOUT: readonly (readonly KernelBindGroupLayoutEntry[])[] = [
  [{ binding: 0, visibility: STAGE_FRAGMENT, buffer: { type: 'uniform' } }],
];
const ENV_BG_2D_LAYOUT: readonly (readonly KernelBindGroupLayoutEntry[])[] = [
  [
    { binding: 0, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 1, visibility: STAGE_FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 2, visibility: STAGE_FRAGMENT, buffer: { type: 'uniform' } },
  ],
];
const ENV_BG_CUBE_LAYOUT: readonly (readonly KernelBindGroupLayoutEntry[])[] = [
  [
    {
      binding: 0,
      visibility: STAGE_FRAGMENT,
      texture: { sampleType: 'float', viewDimension: 'cube' },
    },
    { binding: 1, visibility: STAGE_FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 2, visibility: STAGE_FRAGMENT, buffer: { type: 'uniform' } },
  ],
];
export const DEBUG_LINES_LAYOUT: readonly (readonly KernelBindGroupLayoutEntry[])[] = [
  [{ binding: 0, visibility: STAGE_VERTEX_FRAGMENT, buffer: { type: 'uniform' } }],
];

function defineLazyShaderMap<T extends Record<string, () => ShaderProgramId>>(
  factories: T,
): { readonly [K in keyof T]: ShaderProgramId } {
  const target: Record<string, ShaderProgramId> = {};
  for (const key of Object.keys(factories)) {
    const get = factories[key];
    if (get !== undefined) {
      Object.defineProperty(target, key, {
        enumerable: true,
        configurable: false,
        get,
      });
    }
  }
  return Object.freeze(target) as { readonly [K in keyof T]: ShaderProgramId };
}

function standardPrograms(
  builtin: BuiltinResources,
  assets: KernelAssetApi,
  supported: boolean,
  hdr: GPUTextureFormat,
  output: GPUTextureFormat,
  uiOverlayStraight: boolean,
  specularAaWgsl?: string,
  environmentMultiScatteringWgsl?: string,
  bloomFormat: GPUTextureFormat = hdr,
) {
  const allocatedShaders: ShaderProgramId[] = [];
  const eagerShader = (desc: KernelShaderProgramDesc): ShaderProgramId => {
    const id = builtin.shader(desc);
    if (id !== 0) allocatedShaders.push(id);
    return id;
  };
  const lazyShader = (
    factory: () => KernelShaderProgramDesc | undefined,
  ): (() => ShaderProgramId) => {
    let cached: ShaderProgramId | undefined;
    return () => {
      if (cached !== undefined) return cached;
      const desc = factory();
      if (desc === undefined) {
        cached = 0 as ShaderProgramId;
        return cached;
      }
      const res = assets.registerShaderProgram(desc);
      cached = res.ok ? res.value : (0 as ShaderProgramId);
      if (cached !== 0) allocatedShaders.push(cached);
      return cached;
    };
  };
  const specularAaReplacement =
    specularAaWgsl === undefined
      ? undefined
      : specularAaWgsl.replace(/^\s*#define_import_path\s+[^\n]*\n?/, '');
  const applySpecularAa = (code: string) => {
    let out =
      specularAaReplacement === undefined
        ? code
        : code.replace(KERNEL_WGSL_SPECULAR_AA, specularAaReplacement);
    if (environmentMultiScatteringWgsl !== undefined) {
      out = out.replace(KERNEL_WGSL_IBL_MULTISCATTER, environmentMultiScatteringWgsl);
    }
    return out;
  };
  const sceneDesc = (
    code: string,
    layout: readonly GPUVertexBufferLayout[],
    label: string,
    format?: GPUTextureFormat,
    topology?: KernelShaderProgramDesc['primitiveTopology'],
  ): KernelShaderProgramDesc => ({
    code,
    ...(format === undefined ? { vertexEntryPoint: 'vs_shadow' } : RENDER_ENTRY_POINTS),
    layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
    vertexBufferLayouts: layout,
    colorFormats: format === undefined ? [] : [format],
    ...(format === undefined
      ? {
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: true,
            depthCompare: 'less',
            depthBias: 0,
            depthBiasSlopeScale: 0,
            depthBiasClamp: 0,
          },
        }
      : { depthFormat: 'depth32float' }),
    ...(topology === undefined ? {} : { primitiveTopology: topology }),
    label,
  });
  const fullscreenDesc = (
    code: string,
    format: GPUTextureFormat,
    label: string,
    stages: Pick<KernelShaderProgramDesc, 'vertexEntryPoint' | 'fragmentEntryPoint'>,
    blendMode?: KernelBlendMode,
    bindGroupLayouts?: KernelShaderProgramDesc['bindGroupLayouts'],
  ): KernelShaderProgramDesc => ({
    code,
    ...stages,
    layoutFamilyId: 0,
    ...(bindGroupLayouts === undefined ? {} : { bindGroupLayouts }),
    colorFormats: [format],
    ...(blendMode === undefined ? {} : { blendMode }),
    label,
  });
  const scene = (
    code: string,
    label: string,
    layout = KERNEL_VERTEX_LAYOUT_STANDARD,
    shadow = false,
  ) =>
    lazyShader(() =>
      supported ? sceneDesc(code, layout, label, shadow ? undefined : hdr) : undefined,
    );
  const primitive = (topology: 'line-list' | 'line-strip' | 'point-list', label: string) =>
    lazyShader(() =>
      supported
        ? sceneDesc(
            WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE,
            KERNEL_VERTEX_LAYOUT_STANDARD,
            label,
            hdr,
            topology,
          )
        : undefined,
    );
  const screen = (
    code: string,
    format: GPUTextureFormat,
    label: string,
    blend?: 'alpha' | 'additive',
    fragmentEntryPoint = 'fs_main',
    bindGroupLayouts?: readonly (readonly KernelBindGroupLayoutEntry[])[],
  ) =>
    lazyShader(() =>
      fullscreenDesc(
        code,
        format,
        label,
        { vertexEntryPoint: 'vs_main', fragmentEntryPoint },
        blend,
        bindGroupLayouts,
      ),
    );

  const pbr = lazyShader(() =>
    supported
      ? {
          code: applySpecularAa(WGSL_KERNEL_4BGL_PBR),
          vertexEntryPoint: 'vs_scene_index',
          fragmentEntryPoint: 'fs_opaque',
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
          colorFormats: [hdr],
          depthFormat: 'depth32float',
          label: 'standard.4bgl-pbr',
        }
      : undefined,
  );
  const pbrForwardSunShadow = lazyShader(() =>
    supported
      ? {
          code: applySpecularAa(WGSL_KERNEL_4BGL_PBR_FORWARD_SUN_SHADOW),
          vertexEntryPoint: 'vs_scene_index',
          fragmentEntryPoint: 'fs_forward_sun_shadow',
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
          colorFormats: [hdr],
          depthFormat: 'depth32float',
          label: 'standard.4bgl-pbr-forward-sun-shadow',
        }
      : undefined,
  );
  const pbrOpaque = lazyShader(() =>
    supported
      ? {
          code: applySpecularAa(WGSL_KERNEL_4BGL_PBR_OPAQUE),
          vertexEntryPoint: 'vs_scene_index',
          fragmentEntryPoint: 'fs_opaque',
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
          colorFormats: [hdr],
          depthFormat: 'depth32float',
          label: 'standard.4bgl-pbr-opaque',
        }
      : undefined,
  );
  const pbrForwardOpaque = pbrOpaque;
  const skinnedPbrOpaque = lazyShader(() =>
    supported
      ? {
          code: applySpecularAa(WGSL_KERNEL_4BGL_PBR_OPAQUE_SKINNED),
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_opaque',
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_SKINNED,
          colorFormats: [hdr],
          depthFormat: 'depth32float',
          label: 'standard.4bgl-pbr-opaque-skinned',
        }
      : undefined,
  );
  const sceneDataTemporal = lazyShader(() =>
    supported
      ? {
          code: WGSL_KERNEL_4BGL_SCENE_DATA_TEMPORAL,
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_temporal',
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
          colorTargets: [{ format: hdr, blendMode: 'none' }],
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: false,
            depthCompare: 'greater-equal',
          },
          label: 'standard.4bgl-scene-data-temporal',
        }
      : undefined,
  );
  const skinnedPbr = lazyShader(() =>
    supported
      ? {
          code: applySpecularAa(WGSL_KERNEL_4BGL_PBR_SKINNED),
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_opaque',
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_SKINNED,
          colorFormats: [hdr],
          depthFormat: 'depth32float',
          label: 'standard.4bgl-pbr-skinned',
        }
      : undefined,
  );
  const shadowDepthStencil = {
    format: 'depth32float' as const,
    depthWriteEnabled: true,
    depthCompare: 'less-equal' as const,
    depthBias: 0,
    depthBiasSlopeScale: 0.0,
    depthBiasClamp: 0.0,
  };
  const shadow = lazyShader(() =>
    supported
      ? {
          code: WGSL_KERNEL_SHADOW_DEPTH,
          vertexEntryPoint: 'vs_shadow',
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
          maxVertexStreamCount: 2,
          colorFormats: [],
          depthStencil: shadowDepthStencil,
          label: 'standard.default-shadow-caster',
        }
      : undefined,
  );
  const shadowMasked = lazyShader(() =>
    supported
      ? {
          code: WGSL_KERNEL_SHADOW_MASKED,
          vertexEntryPoint: 'vs_shadow',
          fragmentEntryPoint: 'fs_shadow_masked',
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
          maxVertexStreamCount: 3,
          colorFormats: [],
          depthStencil: shadowDepthStencil,
          label: 'standard.default-shadow-caster-masked',
        }
      : undefined,
  );
  const skinnedShadow = lazyShader(() =>
    supported
      ? {
          code: WGSL_KERNEL_SHADOW_MASKED_SKINNED,
          vertexEntryPoint: 'vs_shadow',
          fragmentEntryPoint: 'fs_shadow_masked',
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_SKINNED,
          colorFormats: [],
          depthStencil: shadowDepthStencil,
          label: 'standard.default-shadow-caster-skinned',
        }
      : undefined,
  );
  const unbiasedDepth = {
    format: 'depth32float' as const,
    depthWriteEnabled: true,
    depthCompare: 'greater' as const,
  };
  // 4-BGL scene depth prepasses omit `depthWriteEnabled` so each draw inherits its
  // material's `RENDER_STATE_DEPTH_WRITE` bit (`depthWrite: false` masks/decals do not
  // poison the prepass depth buffer).
  const unbiasedSceneDepth = {
    format: 'depth32float' as const,
    depthCompare: 'greater' as const,
  };
  const fbDepth = (
    code: string,
    layout: typeof KERNEL_VERTEX_LAYOUT_STANDARD,
    label: string,
    unbiased = false,
  ) =>
    lazyShader(() => ({
      code,
      vertexEntryPoint: 'vs_shadow',
      layoutFamilyId: 0,
      vertexBufferLayouts: layout,
      colorFormats: [],
      depthStencil: unbiased ? unbiasedDepth : shadowDepthStencil,
      label,
    }));
  const prepass4 = (
    code: string,
    layout: typeof KERNEL_VERTEX_LAYOUT_STANDARD,
    label: string,
    maxVertexStreamCount?: number,
  ) =>
    lazyShader(() =>
      supported
        ? {
            code,
            vertexEntryPoint: 'vs_shadow',
            layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
            vertexBufferLayouts: layout,
            ...(maxVertexStreamCount === undefined ? {} : { maxVertexStreamCount }),
            colorFormats: [],
            depthStencil: unbiasedSceneDepth,
            label,
          }
        : undefined,
    );
  const depthPrepass = prepass4(
    WGSL_KERNEL_DEPTH_PREPASS,
    KERNEL_VERTEX_LAYOUT_STANDARD,
    'standard.depth-prepass',
    2,
  );
  const depthPrepassSkinned = prepass4(
    WGSL_KERNEL_DEPTH_PREPASS_SKINNED,
    KERNEL_VERTEX_LAYOUT_SKINNED,
    'standard.depth-prepass-skinned',
  );
  const depthPositionOnly = lazyShader(() =>
    supported
      ? {
          code: WGSL_FORWARD_DEPTH_POSITION_ONLY,
          vertexEntryPoint: 'vs_position_only',
          layoutFamilyId: LAYOUT_FAMILY_DEPTH_POSITION_ONLY,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
          maxVertexStreamCount: 1,
          colorFormats: [],
          depthStencil: unbiasedSceneDepth,
          label: 'standard.depth-position-only',
        }
      : undefined,
  );
  const depthPrepassMasked = lazyShader(() =>
    supported
      ? {
          code: WGSL_FORWARD_DEPTH_PREPASS_MASKED,
          vertexEntryPoint: 'vs_depth_masked',
          fragmentEntryPoint: 'fs_depth_masked',
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
          maxVertexStreamCount: 3,
          colorFormats: [],
          depthStencil: unbiasedSceneDepth,
          label: 'standard.depth-prepass-masked',
        }
      : undefined,
  );
  const depthPrepassMaskedSkinned = lazyShader(() =>
    supported
      ? {
          code: WGSL_FORWARD_DEPTH_PREPASS_MASKED_SKINNED,
          vertexEntryPoint: 'vs_depth_masked',
          fragmentEntryPoint: 'fs_depth_masked',
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_SKINNED,
          colorFormats: [],
          depthStencil: unbiasedSceneDepth,
          label: 'standard.depth-prepass-masked-skinned',
        }
      : undefined,
  );
  const forwardScreenShadowReceiver = lazyShader(() =>
    supported
      ? {
          code: applySpecularAa(WGSL_FORWARD_SCREEN_SHADOW_RECEIVER),
          vertexEntryPoint: 'vs_scene_index',
          fragmentEntryPoint: FORWARD_SHADOW_COLOR_ENTRY,
          layoutFamilyId: LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
          colorFormats: [hdr],
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: false,
            depthCompare: 'greater-equal',
          },
          label: 'standard.forward-screen-shadow-receiver',
        }
      : undefined,
  );
  const forwardShadowDirR8 = lazyShader(() =>
    supported
      ? {
          code: WGSL_FORWARD_SHADOW_PROJECTION,
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_main',
          layoutFamilyId: LAYOUT_FAMILY_FORWARD_SHADOW_PROJECT,
          vertexBufferLayouts: [],
          colorTargets: [{ format: 'r8unorm', writeMask: 0x1 }],
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: false,
            depthCompare: 'always',
          },
          label: FORWARD_DIRECTIONAL_SHADOW_PASS,
        }
      : undefined,
  );
  const forwardShadowDirRgba = lazyShader(() =>
    supported
      ? {
          code: WGSL_FORWARD_SHADOW_PROJECTION,
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_directional_rgba',
          layoutFamilyId: LAYOUT_FAMILY_FORWARD_SHADOW_PROJECT,
          vertexBufferLayouts: [],
          colorTargets: [{ format: 'rgba8unorm', writeMask: 0x9 }],
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: false,
            depthCompare: 'always',
          },
          label: FORWARD_DIRECTIONAL_SHADOW_PASS,
        }
      : undefined,
  );
  const fallbackShadowDepth = fbDepth(
    WGSL_KERNEL_FALLBACK_DEPTH,
    KERNEL_VERTEX_LAYOUT_STANDARD,
    'standard.fallback-shadow-depth',
  );
  const fallbackShadowDepthInstanced = fbDepth(
    WGSL_KERNEL_FALLBACK_DEPTH_INSTANCED,
    KERNEL_VERTEX_LAYOUT_STANDARD,
    'standard.fallback-shadow-depth-instanced',
  );
  const fallbackShadowDepthSkinned = fbDepth(
    WGSL_KERNEL_FALLBACK_DEPTH_SKINNED,
    KERNEL_VERTEX_LAYOUT_SKINNED,
    'standard.fallback-shadow-depth-skinned',
  );
  const fallbackDepthPrepass = fbDepth(
    WGSL_KERNEL_FALLBACK_DEPTH,
    KERNEL_VERTEX_LAYOUT_STANDARD,
    'standard.fallback-depth-prepass',
    true,
  );
  const fallbackDepthPrepassInstanced = fbDepth(
    WGSL_KERNEL_FALLBACK_DEPTH_INSTANCED,
    KERNEL_VERTEX_LAYOUT_STANDARD,
    'standard.fallback-depth-prepass-instanced',
    true,
  );
  const fallbackDepthPrepassSkinned = fbDepth(
    WGSL_KERNEL_FALLBACK_DEPTH_SKINNED,
    KERNEL_VERTEX_LAYOUT_SKINNED,
    'standard.fallback-depth-prepass-skinned',
    true,
  );
  const contactShadowMask = screen(
    WGSL_KERNEL_CONTACT_SHADOW_MASK,
    'rgba8unorm',
    'standard.contact-shadow-mask',
  );
  const uniform = {
    code: WGSL_KERNEL_UNIFORM_PBR,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_opaque',
    layoutFamilyId: 0,
    bindGroupLayouts: UNIFORM_PBR_STANDARD_LAYOUT,
    vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
  };
  const uniformSkinned = {
    code: WGSL_KERNEL_UNIFORM_PBR_SKINNED,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_opaque',
    layoutFamilyId: 0,
    bindGroupLayouts: UNIFORM_PBR_SKINNED_LAYOUT,
    vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_SKINNED,
  };
  const alphaState = {
    colorTargets: [{ format: hdr, blendMode: 'alpha' as const }],
    depthStencil: {
      format: 'depth32float' as const,
      depthWriteEnabled: false,
      depthCompare: 'greater-equal' as const,
    },
  };
  const uniformPbrOpaque = lazyShader(() => ({
    ...uniform,
    colorFormats: [hdr],
    depthFormat: 'depth32float',
    label: 'standard.uniform-pbr-opaque',
  }));
  const uniformPbrInstanced = lazyShader(() => ({
    code: WGSL_KERNEL_UNIFORM_PBR_INSTANCED,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_opaque',
    layoutFamilyId: 0,
    bindGroupLayouts: UNIFORM_PBR_INSTANCED_LAYOUT,
    vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
    colorFormats: [hdr],
    depthFormat: 'depth32float',
    label: 'standard.uniform-pbr-instanced',
  }));
  const uniformPbrTransparent = lazyShader(() => ({
    ...uniform,
    ...alphaState,
    label: 'standard.uniform-pbr-transparent',
  }));
  const uniformPbrOpaqueSkinned = lazyShader(() => ({
    ...uniformSkinned,
    colorFormats: [hdr],
    depthFormat: 'depth32float',
    label: 'standard.uniform-pbr-opaque-skinned',
  }));
  const uniformPbrTransparentSkinned = lazyShader(() => ({
    ...uniformSkinned,
    ...alphaState,
    label: 'standard.uniform-pbr-transparent-skinned',
  }));
  const uniformPbrLineList = lazyShader(() => ({
    ...uniform,
    colorFormats: [hdr],
    depthFormat: 'depth32float',
    primitiveTopology: 'line-list',
    label: 'standard.uniform-pbr-line-list',
  }));
  const uniformPbrLineStrip = lazyShader(() => ({
    ...uniform,
    colorFormats: [hdr],
    depthFormat: 'depth32float',
    primitiveTopology: 'line-strip',
    label: 'standard.uniform-pbr-line-strip',
  }));
  const uniformPbrPoints = lazyShader(() => ({
    ...uniform,
    colorFormats: [hdr],
    depthFormat: 'depth32float',
    primitiveTopology: 'point-list',
    label: 'standard.uniform-pbr-points',
  }));
  // Keep a minimal core set eager so renderer construction still verifies shader
  // registration and rolls back built-in acquisitions atomically on device/budget failure.
  const presentBlitOutputId = eagerShader({
    code: WGSL_KERNEL_PRESENT_BLIT,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fragment',
    layoutFamilyId: 0,
    colorFormats: [output],
    label: 'standard.present-blit',
  });
  const uiOverlayOutputId = eagerShader(
    fullscreenDesc(
      uiOverlayStraight ? WGSL_KERNEL_UI_OVERLAY_STRAIGHT : WGSL_KERNEL_UI_OVERLAY,
      output,
      'standard.ui-overlay',
      { vertexEntryPoint: 'vs_main', fragmentEntryPoint: 'fs_main' },
      'alpha',
    ),
  );
  const debugLinesId = eagerShader({
    code: WGSL_KERNEL_DEBUG_LINES,
    ...RENDER_ENTRY_POINTS,
    layoutFamilyId: 0,
    bindGroupLayouts: DEBUG_LINES_LAYOUT,
    vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_DEBUG_LINES,
    colorTargets: [{ format: output, blendMode: 'alpha' as const }],
    depthStencil: alphaState.depthStencil,
    primitiveTopology: 'line-list',
    label: 'standard.debug-lines',
  });
  const tonemapOutputId = eagerShader(
    fullscreenDesc(WGSL_KERNEL_TONEMAP_OUTPUT, output, 'standard.tonemap-output', {
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_grade',
    }),
  );
  const materialPrograms = defineLazyShaderMap({
    pbr,
    skinnedPbr,
    pbrOpaque,
    skinnedPbrOpaque,
    lineList: primitive('line-list', 'standard.4bgl-line-list'),
    lineStrip: primitive('line-strip', 'standard.4bgl-line-strip'),
    points: primitive('point-list', 'standard.4bgl-points'),
  });
  const deferredColorTargets = (withTemporal: boolean, compact = false, withSubsurface = false) => [
    { format: hdr, blendMode: 'none' as const },
    { format: 'rg32uint' as const, blendMode: 'none' as const },
    { format: 'r32uint' as const, blendMode: 'none' as const },
    { format: 'r32uint' as const, blendMode: 'none' as const },
    ...(compact && !withTemporal
      ? withSubsurface
        ? [{ format: 'rg32uint' as const, blendMode: 'none' as const }]
        : []
      : [
          {
            format: withSubsurface ? ('rg32uint' as const) : ('r32uint' as const),
            blendMode: 'none' as const,
          },
          { format: 'rg32uint' as const, blendMode: 'none' as const },
        ]),
    ...(withTemporal ? [{ format: hdr, blendMode: 'none' as const }] : []),
  ];
  const makeDeferredGbuf = (
    code: string,
    skinned: boolean,
    untextured: boolean,
    withTemporal: boolean,
    label: string,
    compact = false,
    compactSss = false,
  ): (() => ShaderProgramId) =>
    lazyShader(() =>
      supported
        ? {
            code: applySpecularAa(code),
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint: compact ? 'fs_gbuffer_compact' : 'fs_gbuffer',
            layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
            ...(untextured ? { customMaterialLayout: [] } : {}),
            vertexBufferLayouts: skinned
              ? KERNEL_VERTEX_LAYOUT_SKINNED
              : KERNEL_VERTEX_LAYOUT_STANDARD,
            colorTargets: deferredColorTargets(withTemporal, compact, compactSss),
            depthFormat: 'depth32float',
            sampleCount: 1,
            label,
          }
        : undefined,
    );
  const deferredLightingBlend = {
    color: { operation: 'add' as const, srcFactor: 'one' as const, dstFactor: 'one' as const },
    alpha: { operation: 'add' as const, srcFactor: 'zero' as const, dstFactor: 'one' as const },
  };
  const shaders = defineLazyShaderMap({
    shadow,
    shadowMasked,
    skinnedShadow,
    depthPrepass,
    depthPrepassSkinned,
    depthPositionOnly,
    depthPrepassMasked,
    depthPrepassMaskedSkinned,
    forwardScreenShadowReceiver,
    forwardShadowDirR8,
    forwardShadowDirRgba,
    fallbackShadowDepth,
    fallbackShadowDepthInstanced,
    fallbackShadowDepthSkinned,
    fallbackDepthPrepass,
    fallbackDepthPrepassInstanced,
    fallbackDepthPrepassSkinned,
    contactShadowMask,
    uniformPbrOpaque,
    uniformPbrInstanced,
    uniformPbrTransparent,
    uniformPbrOpaqueSkinned,
    uniformPbrTransparentSkinned,
    uniformPbrLineList,
    uniformPbrLineStrip,
    uniformPbrPoints,
    normalOverride: scene(WGSL_KERNEL_4BGL_NORMAL, 'standard.4bgl-normal'),
    depthOverride: scene(WGSL_KERNEL_4BGL_DEPTH, 'standard.4bgl-depth'),
    pbrForwardSunShadow,
    pbrForwardOpaque,
    sceneDataTemporal,
    gbuffer: lazyShader(() => ({
      code: applySpecularAa(WGSL_KERNEL_4BGL_GBUFFER),
      ...RENDER_ENTRY_POINTS,
      layoutFamilyId: 4,
      vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
      colorTargets: [
        { format: 'rgba16float', blendMode: 'none' },
        { format: 'rgba8unorm', blendMode: 'none' },
        { format: 'rgba8unorm', blendMode: 'none' },
        { format: 'rgba8unorm', blendMode: 'none' },
      ],
      depthFormat: 'depth32float',
      sampleCount: 1,
      label: 'standard.4bgl-gbuffer',
    })),
    gbufferSkinned: lazyShader(() => ({
      code: applySpecularAa(WGSL_KERNEL_4BGL_GBUFFER_SKINNED),
      ...RENDER_ENTRY_POINTS,
      layoutFamilyId: 4,
      vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_SKINNED,
      colorTargets: [
        { format: 'rgba16float', blendMode: 'none' },
        { format: 'rgba8unorm', blendMode: 'none' },
        { format: 'rgba8unorm', blendMode: 'none' },
        { format: 'rgba8unorm', blendMode: 'none' },
      ],
      depthFormat: 'depth32float',
      sampleCount: 1,
      label: 'standard.4bgl-gbuffer-skinned',
    })),
    gbufferCompact: lazyShader(() => ({
      code: applySpecularAa(WGSL_KERNEL_4BGL_GBUFFER),
      ...RENDER_ENTRY_POINTS,
      layoutFamilyId: 4,
      vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
      colorTargets: [
        { format: 'rgb10a2unorm', blendMode: 'none' },
        { format: 'rgba8unorm', blendMode: 'none' },
        { format: 'rgba8unorm', blendMode: 'none' },
        { format: 'rgba8unorm', blendMode: 'none' },
      ],
      depthFormat: 'depth32float',
      sampleCount: 1,
      label: 'standard.4bgl-gbuffer-compact',
    })),
    gbufferCompactSkinned: lazyShader(() => ({
      code: applySpecularAa(WGSL_KERNEL_4BGL_GBUFFER_SKINNED),
      ...RENDER_ENTRY_POINTS,
      layoutFamilyId: 4,
      vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_SKINNED,
      colorTargets: [
        { format: 'rgb10a2unorm', blendMode: 'none' },
        { format: 'rgba8unorm', blendMode: 'none' },
        { format: 'rgba8unorm', blendMode: 'none' },
        { format: 'rgba8unorm', blendMode: 'none' },
      ],
      depthFormat: 'depth32float',
      sampleCount: 1,
      label: 'standard.4bgl-gbuffer-compact-skinned',
    })),
    deferredGbuffer: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER,
      false,
      false,
      false,
      'standard.deferred-gbuffer',
    ),
    deferredGbufferSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED,
      true,
      false,
      false,
      'standard.deferred-gbuffer-skinned',
    ),
    deferredGbufferUntextured: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_UNTEXTURED,
      false,
      true,
      false,
      'standard.deferred-gbuffer-untextured',
    ),
    deferredGbufferUntexturedSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_UNTEXTURED,
      true,
      true,
      false,
      'standard.deferred-gbuffer-untextured-skinned',
    ),
    deferredGbufferSss: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER,
      false,
      false,
      false,
      'standard.deferred-gbuffer-sss',
      false,
      true,
    ),
    deferredGbufferSssSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED,
      true,
      false,
      false,
      'standard.deferred-gbuffer-sss-skinned',
      false,
      true,
    ),
    deferredGbufferSssUntextured: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_UNTEXTURED,
      false,
      true,
      false,
      'standard.deferred-gbuffer-sss-untextured',
      false,
      true,
    ),
    deferredGbufferSssUntexturedSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_UNTEXTURED,
      true,
      true,
      false,
      'standard.deferred-gbuffer-sss-untextured-skinned',
      false,
      true,
    ),
    deferredGbufferTemporal: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_TEMPORAL,
      false,
      false,
      true,
      'standard.deferred-gbuffer-temporal',
    ),
    deferredGbufferTemporalSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_TEMPORAL,
      true,
      false,
      true,
      'standard.deferred-gbuffer-temporal-skinned',
    ),
    deferredGbufferTemporalUntextured: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_UNTEXTURED_TEMPORAL,
      false,
      true,
      true,
      'standard.deferred-gbuffer-temporal-untextured',
    ),
    deferredGbufferTemporalUntexturedSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_UNTEXTURED_TEMPORAL,
      true,
      true,
      true,
      'standard.deferred-gbuffer-temporal-untextured-skinned',
    ),
    deferredGbufferTemporalSss: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_TEMPORAL,
      false,
      false,
      true,
      'standard.deferred-gbuffer-temporal-sss',
      false,
      true,
    ),
    deferredGbufferTemporalSssSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_TEMPORAL,
      true,
      false,
      true,
      'standard.deferred-gbuffer-temporal-sss-skinned',
      false,
      true,
    ),
    deferredGbufferTemporalSssUntextured: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_UNTEXTURED_TEMPORAL,
      false,
      true,
      true,
      'standard.deferred-gbuffer-temporal-sss-untextured',
      false,
      true,
    ),
    deferredGbufferTemporalSssUntexturedSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_UNTEXTURED_TEMPORAL,
      true,
      true,
      true,
      'standard.deferred-gbuffer-temporal-sss-untextured-skinned',
      false,
      true,
    ),
    deferredGbufferCompact: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT,
      false,
      false,
      false,
      'standard.deferred-gbuffer-compact',
      true,
    ),
    deferredGbufferCompactSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SKINNED,
      true,
      false,
      false,
      'standard.deferred-gbuffer-compact-skinned',
      true,
    ),
    deferredGbufferCompactUntextured: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_UNTEXTURED,
      false,
      true,
      false,
      'standard.deferred-gbuffer-compact-untextured',
      true,
    ),
    deferredGbufferCompactUntexturedSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SKINNED_UNTEXTURED,
      true,
      true,
      false,
      'standard.deferred-gbuffer-compact-untextured-skinned',
      true,
    ),
    deferredGbufferCompactSss: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS,
      false,
      false,
      false,
      'standard.deferred-gbuffer-compact-sss',
      true,
      true,
    ),
    deferredGbufferCompactSssSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS_SKINNED,
      true,
      false,
      false,
      'standard.deferred-gbuffer-compact-sss-skinned',
      true,
      true,
    ),
    deferredGbufferCompactSssUntextured: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS_UNTEXTURED,
      false,
      true,
      false,
      'standard.deferred-gbuffer-compact-sss-untextured',
      true,
      true,
    ),
    deferredGbufferCompactSssUntexturedSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS_SKINNED_UNTEXTURED,
      true,
      true,
      false,
      'standard.deferred-gbuffer-compact-sss-untextured-skinned',
      true,
      true,
    ),
    deferredLighting: lazyShader(() =>
      supported
        ? {
            code: applySpecularAa(WGSL_KERNEL_DEFERRED_LIGHTING),
            vertexEntryPoint: 'vs_standard_deferred',
            fragmentEntryPoint: 'fs_standard_deferred',
            layoutFamilyId: LAYOUT_FAMILY_DEFERRED_LIGHTING,
            vertexBufferLayouts: [],
            colorTargets: [{ format: hdr, blendState: deferredLightingBlend }],
            label: 'standard.deferred-lighting',
          }
        : undefined,
    ),
    deferredLightingReflections: lazyShader(() =>
      supported
        ? {
            code: applySpecularAa(WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS),
            vertexEntryPoint: 'vs_standard_deferred',
            fragmentEntryPoint: 'fs_standard_deferred_reflections',
            layoutFamilyId: LAYOUT_FAMILY_DEFERRED_LIGHTING,
            vertexBufferLayouts: [],
            colorTargets: [
              { format: hdr, blendState: deferredLightingBlend },
              { format: hdr, blendMode: 'none' },
              { format: hdr, blendMode: 'none' },
            ],
            label: 'standard.deferred-lighting-reflections',
          }
        : undefined,
    ),
    deferredLightingSubsurface: lazyShader(() =>
      supported
        ? {
            code: applySpecularAa(WGSL_KERNEL_DEFERRED_LIGHTING_SUBSURFACE),
            vertexEntryPoint: 'vs_standard_deferred',
            fragmentEntryPoint: 'fs_standard_deferred_sss',
            layoutFamilyId: LAYOUT_FAMILY_DEFERRED_LIGHTING,
            vertexBufferLayouts: [],
            colorTargets: [
              { format: hdr, blendState: deferredLightingBlend },
              { format: hdr, blendMode: 'none' },
            ],
            label: 'standard.deferred-lighting-subsurface',
          }
        : undefined,
    ),
    deferredLightingReflectionsSubsurface: lazyShader(() =>
      supported
        ? {
            code: applySpecularAa(WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_SUBSURFACE),
            vertexEntryPoint: 'vs_standard_deferred',
            fragmentEntryPoint: 'fs_standard_deferred_reflections_sss',
            layoutFamilyId: LAYOUT_FAMILY_DEFERRED_LIGHTING,
            vertexBufferLayouts: [],
            colorTargets: [
              { format: hdr, blendState: deferredLightingBlend },
              { format: hdr, blendMode: 'none' },
              { format: hdr, blendMode: 'none' },
              { format: hdr, blendMode: 'none' },
            ],
            label: 'standard.deferred-lighting-reflections-subsurface',
          }
        : undefined,
    ),
    envBackground: screen(
      WGSL_KERNEL_ENV_BACKGROUND,
      hdr,
      'standard.env-background',
      undefined,
      'fs_main',
      ENV_BG_2D_LAYOUT,
    ),
    envBackgroundCube: screen(
      WGSL_KERNEL_ENV_BACKGROUND_CUBE,
      hdr,
      'standard.env-background-cube',
      undefined,
      'fs_main',
      ENV_BG_CUBE_LAYOUT,
    ),
    skybox: lazyShader(() =>
      fullscreenDesc(
        WGSL_KERNEL_SKYBOX,
        hdr,
        'standard.skybox',
        {
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'skybox_fs',
        },
        undefined,
        SKYBOX_LAYOUT,
      ),
    ),
    ssaoFullDepth: screen(
      WGSL_KERNEL_SSAO_FULL_DEPTH,
      'r8unorm',
      'standard.ssao-full-depth',
      undefined,
      'fs_ssao_full_depth',
    ),
    hzbSeed: screen(
      WGSL_KERNEL_HZB_SEED,
      'r32float',
      'standard.hzb-seed',
      undefined,
      'fs_hzb_seed',
    ),
    hzbReduce: screen(
      WGSL_KERNEL_HZB_REDUCE,
      'r32float',
      'standard.hzb-reduce',
      undefined,
      'fs_hzb_reduce',
    ),
    ssrHistoryCopy: screen(
      WGSL_KERNEL_SSR_HISTORY_COPY,
      hdr,
      'standard.ssr-history-copy',
      undefined,
      'fs_ssr_history_copy',
    ),
    depthResolveMsaa: lazyShader(() => ({
      code: WGSL_KERNEL_DEPTH_RESOLVE_MSAA,
      ...RENDER_ENTRY_POINTS,
      layoutFamilyId: 0,
      colorTargets: [{ format: 'r8unorm', writeMask: 0 }],
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'always',
      },
      label: 'standard.depth-resolve-msaa',
    })),
    mediumMsaaPairedResolve: lazyShader(() => ({
      code: WGSL_KERNEL_MEDIUM_MSAA_PAIRED_RESOLVE,
      ...RENDER_ENTRY_POINTS,
      layoutFamilyId: 0,
      colorTargets: [{ format: hdr }, { format: 'r32float' }],
      label: 'standard.medium-msaa-paired-resolve',
    })),
    mediumMsaaPairedResolveWithDepth: lazyShader(() => ({
      code: WGSL_KERNEL_MEDIUM_MSAA_PAIRED_RESOLVE_WITH_DEPTH,
      ...RENDER_ENTRY_POINTS,
      layoutFamilyId: 0,
      colorTargets: [{ format: hdr }, { format: 'r32float' }],
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'always',
      },
      label: 'standard.medium-msaa-paired-resolve-depth',
    })),
    shadowTileExtract: lazyShader(() => ({
      code: WGSL_KERNEL_SHADOW_TILE_EXTRACT,
      ...RENDER_ENTRY_POINTS,
      layoutFamilyId: 0,
      colorTargets: [{ format: 'r8unorm', writeMask: 0 }],
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'always',
      },
      label: 'standard.shadow-tile-extract',
    })),
    shadowTileClear: lazyShader(() => ({
      code: WGSL_KERNEL_SHADOW_TILE_CLEAR,
      vertexEntryPoint: 'vs_main',
      layoutFamilyId: 0,
      colorFormats: [],
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'always',
      },
      label: 'standard.shadow-tile-clear',
    })),
    bloomExtractH: screen(WGSL_KERNEL_BLOOM_EXTRACT_H, bloomFormat, 'standard.bloom-extract-h'),
    bloomBlurH: screen(WGSL_KERNEL_BLOOM_BLUR_H, bloomFormat, 'standard.bloom-blur-h'),
    bloomBlurV: screen(WGSL_KERNEL_BLOOM_BLUR_V, bloomFormat, 'standard.bloom-blur-v'),
    bloomComposite: screen(
      WGSL_KERNEL_BLOOM_COMPOSITE,
      hdr,
      'standard.bloom-composite',
      'additive',
    ),
    bloomDownsample4: lazyShader(() =>
      supported
        ? {
            code: BLOOM_DOWNSAMPLE_4_WGSL,
            computeEntryPoint: 'reduce_bloom',
            layoutFamilyId: 0,
            bindGroupLayouts: [
              [
                { binding: 0, texture: { sampleType: 'unfilterable-float' } },
                { binding: 1, storageTexture: { access: 'write-only', format: 'rgba16float' } },
                { binding: 2, storageTexture: { access: 'write-only', format: 'rgba16float' } },
                { binding: 3, storageTexture: { access: 'write-only', format: 'rgba16float' } },
                { binding: 4, storageTexture: { access: 'write-only', format: 'rgba16float' } },
              ],
            ],
            label: 'bloom-downsample',
          }
        : undefined,
    ),
    bloomDownsampleRaster: lazyShader(() =>
      !supported
        ? {
            code: POST_SCENE_COLOR_HALF_WGSL,
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint: 'fs_main',
            layoutFamilyId: 0,
            colorFormats: [bloomFormat],
            label: 'bloom-downsample-raster',
          }
        : undefined,
    ),
    tonemapLdr: screen(
      WGSL_KERNEL_TONEMAP_OUTPUT,
      'rgba8unorm',
      'standard.tonemap-ldr',
      undefined,
      'fs_grade',
    ),
    tonemapLinearLdr: screen(
      WGSL_KERNEL_TONEMAP_LINEAR_LDR,
      hdr,
      'standard.tonemap-linear-ldr',
      undefined,
      'fs_grade',
    ),
    tonemapOutput: () => tonemapOutputId,
    fxaaOutput: screen(
      WGSL_KERNEL_FXAA,
      output,
      'standard.fxaa-output',
      undefined,
      'fs_final_fxaa',
    ),
    presentBlitOutput: () => presentBlitOutputId,
    presentBlitHdr: lazyShader(() => ({
      code: WGSL_KERNEL_PRESENT_BLIT,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fragment',
      layoutFamilyId: 0,
      colorFormats: [hdr],
      label: 'standard.present-blit-hdr',
    })),
    debugLines: () => debugLinesId,
    uiOverlayOutput: () => uiOverlayOutputId,
    uiLayerOutput: screen(
      WGSL_KERNEL_UI_LAYER_OVERLAY,
      output,
      'standard.ui-layer-overlay',
      'alpha',
    ),
  });
  const disposeShaders = (): void => {
    for (let i = 0; i < allocatedShaders.length; i++) {
      const id = allocatedShaders[i];
      if (id !== undefined && id !== 0) assets.destroyShaderProgram(id);
    }
    allocatedShaders.length = 0;
  };
  return { materialPrograms, shaders, disposeShaders };
}

export function updateCachedMaterialRecord(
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

export function lookupOptionalTexture(
  textures: ReadonlyMap<KernelResourceKey, TextureId>,
  key: KernelResourceKey | undefined,
): TextureId | undefined {
  return key === undefined ? undefined : textures.get(key);
}

export function computeMaterialRenderStateBits(
  input: KernelStandardMaterialInput,
  transparent: boolean,
  additive: boolean,
  _masked: boolean,
): number {
  const blendBits =
    input.noBlending === true
      ? 0
      : additive
        ? RENDER_STATE_ADDITIVE_BLEND
        : transparent
          ? RENDER_STATE_ALPHA_BLEND
          : 0;
  const depthWrite = input.depthWrite !== undefined ? input.depthWrite : !transparent;
  const cullBits =
    input.cullMode === 'none' || input.doubleSided === true
      ? RENDER_STATE_CULL_NONE
      : input.cullMode === 'front'
        ? RENDER_STATE_CULL_FRONT
        : RENDER_STATE_CULL_BACK;
  const depthCompareBits =
    input.depthTest === false ? RENDER_STATE_DEPTH_ALWAYS : RENDER_STATE_DEPTH_GREATER_EQUAL;
  return depthCompareBits | blendBits | (depthWrite ? RENDER_STATE_DEPTH_WRITE : 0) | cullBits;
}

export type MaterialPrograms = ReturnType<typeof standardPrograms>['materialPrograms'];
export type StandardResources = ReturnType<typeof standardPrograms> & {
  readonly postSampler: SamplerId;
  readonly defaultMaterialSampler: SamplerId;
  readonly defaultShadowSampler: SamplerId;
  readonly defaultWhiteTexture: TextureId;
  readonly defaultFlatNormalTexture: TextureId;
  readonly defaultShadowTexture: TextureId;
  readonly defaultEnvCubeTexture: TextureId;
  readonly defaultLutTexture: TextureId;
};

export function resolveMaterialShaderProgram(
  input: KernelStandardMaterialInput,
  custom: { readonly shaderId: ShaderProgramId; readonly skinned: boolean } | undefined,
  shaders: MaterialPrograms,
  allowNoDiscardOpaque = false,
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
  const isPureOpaque =
    allowNoDiscardOpaque &&
    input.preserveFragmentDiscard !== true &&
    input.transparent !== true &&
    input.alphaMode !== 'blend' &&
    input.alphaMode !== 'mask' &&
    input.additive !== true &&
    input.alphaHash !== true &&
    input.alphaToCoverage !== true;
  if (isPureOpaque) {
    const id = skinned ? shaders.skinnedPbrOpaque : shaders.pbrOpaque;
    if (id !== 0) return { shaderProgramId: id, skinned };
  }
  return { shaderProgramId: skinned ? shaders.skinnedPbr : shaders.pbr, skinned };
}

export function resolveCustomMaterialBindings(
  bindings: readonly KernelStandardMaterialCustomBinding[] | undefined,
  textures: ReadonlyMap<KernelResourceKey, TextureId>,
  samplers: ReadonlyMap<KernelResourceKey, SamplerId>,
): readonly KernelCustomMaterialBinding[] | undefined {
  if (bindings === undefined || bindings.length === 0) return undefined;
  const out: KernelCustomMaterialBinding[] = [];
  for (let i = 0; i < bindings.length; i++) {
    const b = bindings[i] as KernelStandardMaterialCustomBinding;
    if (b.kind === 'texture') {
      const textureId =
        b.textureId ?? (b.textureKey === undefined ? undefined : textures.get(b.textureKey));
      out.push({
        binding: b.binding,
        kind: 'texture',
        ...(textureId === undefined ? {} : { textureId }),
        ...(b.cubeView === undefined ? {} : { cubeView: b.cubeView }),
      });
    } else if (b.kind === 'external-texture') {
      out.push({
        binding: b.binding,
        kind: 'external-texture',
        ...(b.externalId === undefined ? {} : { externalId: b.externalId }),
      });
    } else if (b.kind === 'sampler') {
      const samplerId =
        b.samplerId ?? (b.samplerKey === undefined ? undefined : samplers.get(b.samplerKey));
      out.push({
        binding: b.binding,
        kind: 'sampler',
        ...(samplerId === undefined ? {} : { samplerId }),
      });
    } else {
      out.push({
        binding: b.binding,
        kind: 'buffer',
        ...(b.bufferId === undefined ? {} : { bufferId: b.bufferId }),
        ...(b.offset === undefined ? {} : { offset: b.offset }),
        ...(b.size === undefined ? {} : { size: b.size }),
      });
    }
  }
  return out;
}

export function customBindingEntryEqual(
  a: KernelStandardMaterialCustomBinding,
  b: KernelStandardMaterialCustomBinding,
): boolean {
  if (a.binding !== b.binding || a.kind !== b.kind) return false;
  if (a.kind === 'texture' && b.kind === 'texture') {
    return (
      a.textureKey === b.textureKey && a.textureId === b.textureId && a.cubeView === b.cubeView
    );
  }
  if (a.kind === 'external-texture' && b.kind === 'external-texture') {
    return a.externalId === b.externalId;
  }
  if (a.kind === 'sampler' && b.kind === 'sampler') {
    return a.samplerKey === b.samplerKey && a.samplerId === b.samplerId;
  }
  if (a.kind === 'buffer' && b.kind === 'buffer') {
    return a.bufferId === b.bufferId && a.offset === b.offset && a.size === b.size;
  }
  return false;
}

export function customBindingsEqual(
  a: readonly KernelStandardMaterialCustomBinding[] | undefined,
  b: readonly KernelStandardMaterialCustomBinding[] | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      !customBindingEntryEqual(
        a[i] as KernelStandardMaterialCustomBinding,
        b[i] as KernelStandardMaterialCustomBinding,
      )
    ) {
      return false;
    }
  }
  return true;
}

function materialCanDiscard(
  masked: boolean,
  alphaHashed: boolean,
  customCode: string | undefined,
): boolean {
  if (masked || alphaHashed) return true;
  return (
    customCode !== undefined &&
    !customCode.includes('// @forgeax:opaque-no-discard') &&
    customCode.includes('discard;')
  );
}

export function resolveNewMaterialSetup(
  input: KernelStandardMaterialInput,
  customShaders: ReadonlyMap<
    KernelResourceKey,
    {
      readonly shaderId: ShaderProgramId;
      readonly skinned: boolean;
      readonly code?: string | undefined;
    }
  >,
  textures: ReadonlyMap<KernelResourceKey, TextureId>,
  samplers: ReadonlyMap<KernelResourceKey, SamplerId>,
  shaders: MaterialPrograms,
  allowNoDiscardOpaque = false,
): {
  readonly transparent: boolean;
  readonly masked: boolean;
  readonly canDiscard: boolean;
  readonly unlit: boolean;
  readonly skinned: boolean;
  readonly queue: number;
  readonly baseColorTexId: TextureId | undefined;
  readonly normalTexId: TextureId | undefined;
  readonly metallicRoughnessTexId: TextureId | undefined;
  readonly emissiveTexId: TextureId | undefined;
  readonly occlusionTexId: TextureId | undefined;
  readonly samplerId: SamplerId | undefined;
  readonly desc: KernelMaterialDesc;
} {
  const additive = input.additive === true;
  const transparent = input.transparent === true || input.alphaMode === 'blend' || additive;
  const masked = input.alphaMode === 'mask';
  const alphaHashed = input.alphaHash === true;
  const unlit = input.unlit === true;
  const custom =
    input.customShaderKey === undefined ? undefined : customShaders.get(input.customShaderKey);
  const canDiscard = materialCanDiscard(masked, alphaHashed, custom?.code);
  const { shaderProgramId, skinned } = resolveMaterialShaderProgram(
    input,
    custom,
    shaders,
    allowNoDiscardOpaque,
  );
  const renderStateBits = computeMaterialRenderStateBits(input, transparent, additive, masked);
  const queue =
    input.queue !== undefined && !(alphaHashed && input.queue === 2000)
      ? input.queue
      : transparent
        ? 3000
        : masked || alphaHashed
          ? 2450
          : 2000;
  const baseColorTexId = lookupOptionalTexture(textures, input.baseColorTextureKey);
  const normalTexId = lookupOptionalTexture(textures, input.normalTextureKey);
  const mrTexId = lookupOptionalTexture(textures, input.metallicRoughnessTextureKey);
  const emissiveTexId = lookupOptionalTexture(textures, input.emissiveTextureKey);
  const occTexId = lookupOptionalTexture(textures, input.occlusionTextureKey);
  const samplerId = input.samplerKey === undefined ? undefined : samplers.get(input.samplerKey);
  const customBindings = resolveCustomMaterialBindings(input.customBindings, textures, samplers);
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
    ...(customBindings === undefined ? {} : { customBindings }),
    ...(input.label === undefined ? {} : { label: input.label }),
  };
  return {
    transparent,
    masked,
    canDiscard,
    unlit,
    skinned,
    queue,
    baseColorTexId,
    normalTexId,
    metallicRoughnessTexId: mrTexId,
    emissiveTexId,
    occlusionTexId: occTexId,
    samplerId,
    desc,
  };
}

export function createStandardResources(
  assets: KernelAssetApi,
  supports4Bgl: boolean,
  hdrFormat: GPUTextureFormat,
  outputFormat: GPUTextureFormat,
  uiOverlayStraight: boolean,
  specularAaWgsl?: string,
  environmentMultiScatteringWgsl?: string,
  bloomFormat: GPUTextureFormat = hdrFormat,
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
    const defaultMaterialSampler = builtin.take(
      assets.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        label: 'standard.default-material-sampler',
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
    // Half-float (0.5, 0.5, 1.0, 1.0) decodes exactly to tangent (0, 0, 1) in tbn.wgsl.
    const defaultFlatNormalTexel = new Uint16Array([0x3800, 0x3800, 0x3c00, 0x3c00]);
    const defaultFlatNormalTexture = builtin.take(
      assets.createTexture(
        {
          width: 1,
          height: 1,
          format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
          label: 'standard.default-flat-normal',
        },
        new Uint8Array(
          defaultFlatNormalTexel.buffer,
          defaultFlatNormalTexel.byteOffset,
          defaultFlatNormalTexel.byteLength,
        ),
      ),
      (id) => assets.destroyTexture(id),
    );
    const defaultShadowSampler = builtin.take(
      assets.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
        compare: 'less',
        label: 'standard.default-shadow-sampler',
      }),
      (id) => assets.destroySampler(id),
    );
    const defaultShadowTexture = builtin.take(
      assets.createTexture({
        width: 1,
        height: 1,
        format: TEXTURE_FORMAT_DEPTH32_FLOAT as TextureFormatCode,
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT,
        label: 'standard.default-shadow',
      }),
      (id) => assets.destroyTexture(id),
    );
    const defaultEnvCubeTexture = builtin.take(
      assets.createTexture(
        {
          width: 1,
          height: 1,
          arrayLayerCount: 6,
          textureBindingViewDimension: 'cube',
          format: TEXTURE_FORMAT_RGBA8_UNORM as TextureFormatCode,
          label: 'standard.default-env-cube',
        },
        new Uint8Array(6 * 4),
      ),
      (id) => assets.destroyTexture(id),
    );
    const defaultLutTexture = builtin.take(
      assets.createTexture(
        {
          width: 2,
          height: 2,
          arrayLayerCount: 2,
          dimension: '3d',
          format: TEXTURE_FORMAT_RGBA8_UNORM as TextureFormatCode,
          label: 'standard.default-lut',
        },
        new Uint8Array([
          0, 0, 0, 255, 255, 0, 0, 255, 0, 255, 0, 255, 255, 255, 0, 255, 0, 0, 255, 255, 255, 0,
          255, 255, 0, 255, 255, 255, 255, 255, 255, 255,
        ]),
      ),
      (id) => assets.destroyTexture(id),
    );
    const programs = standardPrograms(
      builtin,
      assets,
      supports4Bgl,
      hdrFormat,
      outputFormat,
      uiOverlayStraight,
      specularAaWgsl,
      environmentMultiScatteringWgsl,
      bloomFormat,
    );
    return {
      postSampler,
      defaultMaterialSampler,
      defaultShadowSampler,
      defaultWhiteTexture,
      defaultFlatNormalTexture,
      defaultShadowTexture,
      defaultEnvCubeTexture,
      defaultLutTexture,
      ...programs,
    };
  });
}

/** Manages a persistent resized auxiliary render-attachment texture slot. */
export class CachedDepthTextureSlot {
  textureId: TextureId | undefined;
  width = 0;
  height = 0;
  format: TextureFormatCode = 0 as TextureFormatCode;

  ensure(
    assets: KernelAssetApi,
    width: number,
    height: number,
    label: string,
    format: TextureFormatCode = TEXTURE_FORMAT_DEPTH32_FLOAT as TextureFormatCode,
    usage: number = GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT,
  ): Result<TextureId, KernelError> {
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    if (
      this.textureId !== undefined &&
      this.width === w &&
      this.height === h &&
      this.format === format
    ) {
      return ok(this.textureId);
    }
    this.destroy(assets);
    const created = assets.createTexture({
      width: w,
      height: h,
      format,
      usage,
      label,
    });
    if (!created.ok) return created;
    this.textureId = created.value;
    this.width = w;
    this.height = h;
    this.format = format;
    return created;
  }

  destroy(assets: KernelAssetApi): void {
    if (this.textureId !== undefined) {
      assets.destroyTexture(this.textureId);
      this.reset();
    }
  }

  reset(): void {
    this.textureId = undefined;
    this.width = 0;
    this.height = 0;
    this.format = 0 as TextureFormatCode;
  }
}
