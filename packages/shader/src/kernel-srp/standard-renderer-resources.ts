import { UNIFORM_DFG_SAMPLER, UNIFORM_DFG_TEXTURE } from '../kernel/forward-dfg.js';
import { kernelFallbackDepthShader } from '../kernel/shared-pbr-wgsl.js';
import { buildUniformProgramKey } from './uniform-program-key.js';
import { uniformVertexLayout, usesSingleWeightVertices } from './uniform-vertex-layout.js';
// Internal resource, shader-program, and material-setup helpers extracted from standard-renderer.ts.

import {
  createNeutralStandardOutputCandidateBytes,
  POST_SCENE_COLOR_HALF_WGSL,
  type StandardOutputV2EntryPoint,
} from '../embedded-wgsl.js';
import { buildDecalGBufferWgsl } from '../kernel/core-pipeline-wgsl.js';
import {
  linkForwardPass,
  MOBILE_PCF3,
  type SceneShaderSource,
  UNIFORM_FITTED_DFG,
  UNIFORM_GATHER_CSM,
  UNIFORM_NO_SCREEN_MASKS,
  uniformUsesFittedDfg,
  uniformUsesScreenMasks,
} from '../kernel/forward-pass-variant.js';
import { UNIFORM_OIT_PROGRAM_MASK, UNIFORM_PBR_PROGRAM_MASK } from '../kernel/shared-pbr-wgsl.js';
import {
  coatTextureCount,
  coreTextureBinding,
  StandardMaterialTextureSlot as Slot,
  standardBoundTextureMask,
  UNIFORM_COAT_BINDING,
  UNIFORM_COAT_ROUGHNESS_BINDING,
  type UniformCoatMap,
  usesMobileBrdf,
} from '../kernel/standard-material-slots.js';
import { LTC_TABLE_HEIGHT, LTC_TABLE_WIDTH, LTC_TABLES } from '../ltc/tables.js';
import { standardOutputGradeMode, standardOutputProgramWgsl } from '../standard-output-source.js';
import { BuiltinResources, RENDER_ENTRY_POINTS } from './builtin-resources.js';
import { resolveBloomQualityLevel } from './feature-keys.js';
import { classifyOitMaterial } from './features/oit-composite-feature.js';
import { createFilmicLut } from './filmic-lut.js';
import { createForwardDfgLut } from './forward-dfg-lut.js';
import {
  FORWARD_DIRECTIONAL_SHADOW_PASS,
  FORWARD_SHADOW_COLOR_ENTRY,
  WGSL_FORWARD_DEPTH_POSITION_ONLY,
  WGSL_FORWARD_DEPTH_PREPASS_MASKED,
  WGSL_FORWARD_DEPTH_PREPASS_MASKED_SKINNED,
  WGSL_FORWARD_SCREEN_SHADOW_RECEIVER,
} from './forward-screen-shadow.js';
import type {
  KernelAssetApi,
  KernelBindGroupLayoutEntry,
  KernelBlendMode,
  KernelCustomMaterialBinding,
  KernelCustomMaterialLayoutEntry,
  KernelDepthStencilDesc,
  KernelMaterialDesc,
  KernelShaderProgramDesc,
  RenderKernelExecutionTarget,
} from './kernel-interfaces.js';
import type {
  BufferId,
  MaterialId,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from './kernel-primitives.js';
import {
  type KernelError,
  LAYOUT_FAMILY_DEFERRED_LIGHTING,
  LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE,
  LAYOUT_FAMILY_DEPTH_POSITION_ONLY,
  LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW,
  LAYOUT_FAMILY_FORWARD_SHADOW_PROJECT,
  LAYOUT_FAMILY_SCENE_4BGL,
  ok,
  packRenderStateStencilRef,
  RENDER_STATE_ADDITIVE_BLEND,
  RENDER_STATE_ALPHA_BLEND,
  RENDER_STATE_ALPHA_TO_COVERAGE,
  RENDER_STATE_CULL_BACK,
  RENDER_STATE_CULL_FRONT,
  RENDER_STATE_CULL_NONE,
  RENDER_STATE_DEPTH_ALWAYS,
  RENDER_STATE_DEPTH_EQUAL,
  RENDER_STATE_DEPTH_GREATER,
  RENDER_STATE_DEPTH_GREATER_EQUAL,
  RENDER_STATE_DEPTH_LESS,
  RENDER_STATE_DEPTH_LESS_EQUAL,
  RENDER_STATE_DEPTH_WRITE,
  RENDER_STATE_FRONT_FACE_CW,
  RENDER_STATE_MULTIPLICATIVE_BLEND,
  RENDER_STATE_PASS_VARIANT,
  RENDER_STATE_PREMULTIPLIED_BLEND,
  RENDER_STATE_SEEDED_EQUAL,
  type Result,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureFormatCode,
} from './kernel-primitives.js';
import { isSceneShadowCaster } from './math.js';
import {
  buildKernel4BglPbrProgram,
  buildKernelUniformPbrWgsl,
  downgradeDeferredGbufferTemporalToScene4Bgl,
  KERNEL_VERTEX_LAYOUT_DEBUG_LINES,
  KERNEL_VERTEX_LAYOUT_SKINNED,
  KERNEL_VERTEX_LAYOUT_STANDARD,
  KERNEL_WGSL_IBL_MULTISCATTER,
  KERNEL_WGSL_SPECULAR_AA,
  UNIFORM_PBR_FLAG_INLINE_SSR,
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION,
  UNIFORM_PBR_FLAG_RECT_AREA_LTC,
  UNIFORM_PBR_FLAGS_ALL,
  UNIFORM_PBR_FLAGS_OIT_ALL,
  WGSL_KERNEL_4BGL_DEPTH,
  WGSL_KERNEL_4BGL_GBUFFER,
  WGSL_KERNEL_4BGL_GBUFFER_SKINNED,
  WGSL_KERNEL_4BGL_NORMAL,
  WGSL_KERNEL_4BGL_SCENE_DATA_TEMPORAL,
  WGSL_KERNEL_4BGL_SCENE_DATA_TEMPORAL_SCENE4BGL,
  WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE,
  WGSL_KERNEL_CONTACT_SHADOW_MASK,
  WGSL_KERNEL_DEBUG_LINES,
  WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_COMPACT,
  WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_COMPACT_SKINNED,
  WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_FULL,
  WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_FULL_SKINNED,
  WGSL_KERNEL_DEFERRED_GBUFFER,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_SKINNED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_SKINNED_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_TEMPORAL,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_TEMPORAL_SKINNED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_TEMPORAL_SKINNED_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_TEMPORAL_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SKINNED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SKINNED_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS_SKINNED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS_SKINNED_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_TEMPORAL,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_TEMPORAL_SKINNED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_TEMPORAL_SKINNED_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_TEMPORAL_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED,
  WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_TEMPORAL,
  WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_UNTEXTURED_TEMPORAL,
  WGSL_KERNEL_DEFERRED_GBUFFER_TEMPORAL,
  WGSL_KERNEL_DEFERRED_GBUFFER_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_UNTEXTURED_TEMPORAL,
  WGSL_KERNEL_DEPTH_COPY,
  WGSL_KERNEL_DEPTH_PREPASS,
  WGSL_KERNEL_DEPTH_PREPASS_SKINNED,
  WGSL_KERNEL_DEPTH_RESOLVE_MSAA,
  WGSL_KERNEL_DEPTH_RESOLVE_MSAA_SURFACE,
  WGSL_KERNEL_ENV_BACKGROUND,
  WGSL_KERNEL_ENV_BACKGROUND_CUBE,
  WGSL_KERNEL_FALLBACK_DEPTH,
  WGSL_KERNEL_FALLBACK_DEPTH_INSTANCED,
  WGSL_KERNEL_FALLBACK_DEPTH_MASKED,
  WGSL_KERNEL_FALLBACK_DEPTH_MASKED_SKINNED,
  WGSL_KERNEL_FALLBACK_DEPTH_SKINNED,
  WGSL_KERNEL_FXAA,
  WGSL_KERNEL_MEDIUM_MSAA_PAIRED_RESOLVE,
  WGSL_KERNEL_MEDIUM_MSAA_PAIRED_RESOLVE_WITH_DEPTH,
  WGSL_KERNEL_PRESENT_BLIT,
  WGSL_KERNEL_SHADOW_DEPTH,
  WGSL_KERNEL_SHADOW_MASKED,
  WGSL_KERNEL_SHADOW_MASKED_SKINNED,
  WGSL_KERNEL_SHADOW_SKINNED,
  WGSL_KERNEL_SHADOW_TILE_CLEAR,
  WGSL_KERNEL_SHADOW_TILE_EXTRACT,
  WGSL_KERNEL_SKYBOX,
  WGSL_KERNEL_TONEMAP_LINEAR_LDR,
  WGSL_KERNEL_TONEMAP_OUTPUT,
  WGSL_KERNEL_UI_LAYER_OVERLAY,
  WGSL_KERNEL_UI_OVERLAY,
  WGSL_KERNEL_UI_OVERLAY_STRAIGHT,
} from './shaders.js';
import {
  OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE,
  OIT_RIGID_PREMUL_QUEUE,
  OIT_RIGID_STRAIGHT_QUEUE,
  OIT_SKINNED_PREMUL_QUEUE,
  OIT_SKINNED_STRAIGHT_QUEUE,
  TRANSMISSION_BACK_TRANSPARENT_QUEUE,
  TRANSMISSION_FRONT_TRANSPARENT_QUEUE,
} from './standard-graph-passes.js';
import {
  canUseStandardOpaquePbr,
  standardForwardTextureMask,
  usesDefaultOpaqueInputs,
  usesNonMetalPbr,
} from './standard-material-features.js';
import { GPU_TEX_RENDER_ATTACHMENT, GPU_TEX_TEXTURE_BINDING } from './standard-renderer-helpers.js';
import type {
  KernelResourceKey,
  KernelStandardCameraInput,
  KernelStandardCustomShaderOptions,
  KernelStandardMaterialCustomBinding,
  KernelStandardMaterialInput,
  KernelStandardMeshInput,
  StandardMaterialLayout,
  UniformPbrOitVariantKind,
  UniformPbrVariantKind,
  UniformShading,
} from './types.js';
import { admittedCoatMap, resolveUniformMaterialLayers } from './uniform-material-layers.js';

export function topologyToMeshCode(topology: KernelStandardMeshInput['topology']): number {
  if (topology === 'line-list') return 1;
  if (topology === 'line-strip') return 2;
  if (topology === 'triangle-strip') return 3;
  if (topology === 'point-list') return 4;
  return 0;
}

export interface CachedMeshRecord {
  readonly uniformUvStream?:
    | import('./kernel-interfaces.js').KernelMeshVertexStreamDesc
    | undefined;
  readonly meshId: MeshId;
  readonly skinned: boolean;
  singleJointMax?: number | undefined;
  readonly indexCount: number;
  readonly vertexCount: number;
  readonly isUint32Index: boolean;
  readonly topologyCode?: number | undefined;
  readonly vertexStrideBytes?: number | undefined;
  readonly vertexStreams?:
    | readonly import('./kernel-interfaces.js').KernelMeshVertexStreamDesc[]
    | undefined;
  readonly hasSplitStreams?: boolean | undefined;
  revision?: number | undefined;
  hasExternalVb?: boolean | undefined;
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

export { canUseStandardOpaquePbr };

/** Each record is one instance. Only the renderer's built-in Standard path owns this parent. */
export interface CachedMaterialRecord {
  uniformLayers?: UniformShading['uniformLayers'];
  uniformStandardOnly?: boolean | undefined;
  standardParent?: StandardMaterialParent | undefined;
  materialId: MaterialId;
  revision?: number | undefined;
  skinnedMaterialId?: MaterialId | undefined;
  skinnedQueue?: number | undefined;
  skinnedHasCustomShadow?: boolean | undefined;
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
  uniformFallbackSurface?: import('./types.js').KernelUniformFallbackSurfaceSpec | undefined;
}

interface RegisteredProgram {
  readonly shaderId: ShaderProgramId;
  readonly passVariant?: boolean | undefined;
}

export type CustomShaderResolutionState = 'pending' | 'ready' | 'unavailable' | 'error';

export interface CachedCustomShaderRecord {
  readonly source?: SceneShaderSource;
  passVariant?: boolean | undefined;
  readonly skinned: boolean;
  /** Valid compiled program id (`> 0`) once materialized; `undefined` while pending/unavailable/error (never `0`). */
  compiledShaderId?: ShaderProgramId | undefined;
  resolutionState: CustomShaderResolutionState;
  resolutionError?: KernelError | undefined;
  /** Deferred source builder (e.g. temporal GBuffer variant) invoked once on first actual pass use. */
  lazyFactory?:
    | (() => {
        readonly code: SceneShaderSource;
        readonly options: KernelStandardCustomShaderOptions;
      })
    | undefined;
  /** Marks synthetic derived lazy variants rebuilt from base shaders on device-loss recovery replay. */
  readonly derivedLazy?: boolean | undefined;
  code: string;
  options: KernelStandardCustomShaderOptions;
}

export function resolveSupportsScene4Bgl(kernel: RenderKernelExecutionTarget): boolean {
  if (typeof kernel.supportsScene4Bgl === 'function') return kernel.supportsScene4Bgl();
  if (typeof kernel.supportsScene4Bgl === 'boolean') return kernel.supportsScene4Bgl;
  return false;
}

export function resolveSupportsCompute(kernel: RenderKernelExecutionTarget): boolean {
  if (typeof kernel.supportsCompute === 'function') return kernel.supportsCompute();
  if (typeof kernel.supportsCompute === 'boolean') return kernel.supportsCompute;
  return resolveSupportsScene4Bgl(kernel);
}

export function resolveSupportsForwardExtras(kernel: RenderKernelExecutionTarget): boolean {
  if (typeof kernel.supportsForwardExtras === 'function') return kernel.supportsForwardExtras();
  if (typeof kernel.supportsForwardExtras === 'boolean') return kernel.supportsForwardExtras;
  return resolveSupportsScene4Bgl(kernel);
}

export function resolveMaxColorAttachmentBytesPerSample(
  kernel: RenderKernelExecutionTarget,
): number | undefined {
  const cap = kernel.maxColorAttachmentBytesPerSample;
  if (typeof cap === 'function') {
    const n = cap.call(kernel);
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) return n;
  } else if (typeof cap === 'number' && Number.isFinite(cap) && cap > 0) {
    return cap;
  }
  const rawLimits = (
    kernel as {
      readonly deviceLimits?:
        | (() => Readonly<Record<string, number>> | undefined)
        | Readonly<Record<string, number>>
        | undefined;
    }
  ).deviceLimits;
  const limits = typeof rawLimits === 'function' ? rawLimits.call(kernel) : rawLimits;
  const fromLimits = limits?.maxColorAttachmentBytesPerSample;
  return typeof fromLimits === 'number' && Number.isFinite(fromLimits) && fromLimits > 0
    ? fromLimits
    : undefined;
}

export function resolveSupportsExtendedLighting(kernel: RenderKernelExecutionTarget): boolean {
  if (typeof kernel.supportsExtendedLighting === 'function') {
    return kernel.supportsExtendedLighting();
  }
  if (typeof kernel.supportsExtendedLighting === 'boolean') {
    return kernel.supportsExtendedLighting;
  }
  return resolveSupportsScene4Bgl(kernel);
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

function readOptionalKernelBool(
  kernel: RenderKernelExecutionTarget,
  cap: boolean | (() => boolean) | undefined,
  fallback: boolean,
): boolean {
  if (typeof cap === 'function') return cap.call(kernel);
  if (typeof cap === 'boolean') return cap;
  return fallback;
}

export function resolveSupportsCubeArrayDepth(kernel: RenderKernelExecutionTarget): boolean {
  return readOptionalKernelBool(
    kernel,
    kernel.supportsCubeArrayDepth,
    resolveSupportsScene4Bgl(kernel),
  );
}

export function resolveFloat16Filterable(kernel: RenderKernelExecutionTarget): boolean {
  return readOptionalKernelBool(kernel, kernel.float16Filterable, true);
}

export function resolveR16FloatRenderable(kernel: RenderKernelExecutionTarget): boolean {
  return readOptionalKernelBool(kernel, kernel.r16floatRenderable, true);
}

export function resolveRg16FloatRenderable(kernel: RenderKernelExecutionTarget): boolean {
  return readOptionalKernelBool(kernel, kernel.rg16floatRenderable, true);
}

export function resolveRgba16FloatRenderable(kernel: RenderKernelExecutionTarget): boolean {
  return readOptionalKernelBool(kernel, kernel.rgba16floatRenderable, true);
}

export function resolveSupportsStorageTexture(kernel: RenderKernelExecutionTarget): boolean {
  return resolveSupportsCompute(kernel);
}

export interface StandardResourceCapabilities {
  readonly specializeOpaquePbr?: boolean | undefined;
  readonly shaderF16?: boolean | undefined;
  readonly supportsCubeArrayDepth?: boolean | undefined;
  readonly float16Filterable?: boolean | undefined;
  readonly r16floatRenderable?: boolean | undefined;
  readonly rg16floatRenderable?: boolean | undefined;
  readonly rgba16floatRenderable?: boolean | undefined;
  readonly supportsStorageTexture?: boolean | undefined;
  readonly getHwrtDirShadowWgsl?:
    | (() => { readonly trace: string; readonly filter: string } | undefined)
    | undefined;
  readonly getSsaoFullDepthWgsl?: (() => string | undefined) | undefined;
  readonly getHzbCoreWgsl?:
    | (() =>
        | { readonly seed: string; readonly seedMsaa: string; readonly reduce: string }
        | undefined)
    | undefined;
  readonly getBloomWgsl?:
    | (() =>
        | {
            readonly prefilter: string;
            readonly extractH: string;
            readonly blurH: string;
            readonly blurV: string;
            readonly downsample4: string;
            readonly buildDownsampleCompute: (quality?: number) => string;
          }
        | undefined)
    | undefined;
  readonly getSsrHistoryCopyWgsl?: (() => string | undefined) | undefined;
  readonly getForwardShadowProjectionWgsl?: (() => string | undefined) | undefined;
  readonly getBuildDeferredLightingWgsl?:
    | (() => typeof import('./shaders.js').buildKernelDeferredLightingWgsl | undefined)
    | undefined;
  readonly getOitProviders?:
    | (() =>
        | {
            readonly build4BglOit: typeof import('./shaders.js').buildKernel4BglPbrOitWgsl;
            readonly buildUniformOit: typeof import('./shaders.js').buildKernelUniformPbrOitWgsl;
            readonly unlitOitWgsl: string;
            readonly fragmentEntry: string;
            readonly premulFragmentEntry: string;
            readonly createAccumulateColorTargets: typeof import('./features/oit-composite-feature.js').createOitAccumulateColorTargets;
            readonly createAccumulateDepthStencil: typeof import('./features/oit-composite-feature.js').createOitAccumulateDepthStencil;
            readonly registerComposite: typeof import('./features/oit-composite-feature.js').registerOitCompositeShader;
          }
        | undefined)
    | undefined;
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
    readonly cascadeCount?: number | undefined;
    readonly shadowMapSize?: number | undefined;
  }[],
  defaultShadowMapSize: number,
  hasPointShadow: boolean,
  maxTileDim: number | boolean = 4096,
): number {
  if (hasPointShadow) return defaultShadowMapSize;
  let requested = 0;
  for (let i = 0; i < lights.length; i++) {
    const l = lights[i];
    if (l === undefined || !isSceneShadowCaster(l)) continue;
    if (l.kind === 'point') continue;
    const sz = l.shadowMapSize;
    if (sz !== undefined && Number.isFinite(sz) && sz > requested) {
      requested = sz;
    }
  }
  const effective = requested > 0 ? requested : defaultShadowMapSize;
  const ceiling = typeof maxTileDim === 'boolean' ? (maxTileDim ? 4096 : 2048) : maxTileDim;
  const maxDim = Math.max(defaultShadowMapSize, ceiling);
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
  float16Filterable = true,
  featureFlags: number = UNIFORM_PBR_FLAGS_ALL,
  textureMask?: number,
  coat: UniformCoatMap = 'none',
): readonly (readonly KernelBindGroupLayoutEntry[])[] {
  const screenMasks = uniformUsesScreenMasks(featureFlags);
  const slots = standardBoundTextureMask(textureMask);
  const ltcSampleType = float16Filterable ? 'float' : 'unfilterable-float';
  const hasSsr = (featureFlags & UNIFORM_PBR_FLAG_INLINE_SSR) !== 0;
  const hasPlanar = (featureFlags & UNIFORM_PBR_FLAG_PLANAR_REFLECTION) !== 0;
  const hasLtc = (featureFlags & UNIFORM_PBR_FLAG_RECT_AREA_LTC) !== 0;
  const entries: KernelBindGroupLayoutEntry[] = [
    { binding: 0, visibility: STAGE_VERTEX_FRAGMENT, buffer: { type: 'uniform' } },
  ];
  for (let slot: number = Slot.baseColor; slot <= Slot.occlusion; slot++) {
    if (slots & (1 << slot)) {
      entries.push({
        binding: coreTextureBinding(slot, true),
        visibility: STAGE_FRAGMENT,
        texture: { sampleType: 'float' },
      });
    }
    if (slot === Slot.baseColor) {
      entries.push(
        { binding: 2, visibility: STAGE_FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 3, visibility: STAGE_VERTEX_FRAGMENT, buffer: { type: 'uniform' } },
      );
    }
  }
  entries.push(
    {
      binding: 8,
      visibility: STAGE_FRAGMENT,
      texture: { sampleType: 'depth', viewDimension: '2d-array' },
    },
    {
      binding: 9,
      visibility: STAGE_FRAGMENT,
      sampler: { type: (featureFlags & UNIFORM_GATHER_CSM) !== 0 ? 'non-filtering' : 'comparison' },
    },
  );
  if (screenMasks)
    entries.push({
      binding: 10,
      visibility: STAGE_FRAGMENT,
      texture: { sampleType: 'unfilterable-float' },
    });
  if (uniformUsesFittedDfg(featureFlags))
    entries.push(
      {
        binding: UNIFORM_DFG_TEXTURE,
        visibility: STAGE_FRAGMENT,
        texture: { sampleType: 'float' },
      },
      { binding: UNIFORM_DFG_SAMPLER, visibility: STAGE_FRAGMENT, sampler: { type: 'filtering' } },
    );
  if (mode === 'skinned' || mode === 'instanced') {
    entries.push({ binding: 11, visibility: STAGE_VERTEX, buffer: { type: 'uniform' } });
  }
  entries.push(
    {
      binding: 12,
      visibility: STAGE_FRAGMENT,
      texture: { sampleType: 'float', viewDimension: 'cube' },
    },
    { binding: 13, visibility: STAGE_FRAGMENT, texture: { sampleType: 'uint' } },
  );
  if (hasSsr) {
    entries.push({
      binding: 14,
      visibility: STAGE_FRAGMENT,
      texture: { sampleType: 'unfilterable-float' },
    });
  }
  if (screenMasks)
    entries.push({
      binding: 15,
      visibility: STAGE_FRAGMENT,
      texture: { sampleType: 'unfilterable-float' },
    });
  entries.push({
    binding: 22,
    visibility: STAGE_FRAGMENT,
    texture: { sampleType: 'depth', viewDimension: '2d-array' },
  });
  if (hasLtc) {
    entries.push(
      { binding: 24, visibility: STAGE_FRAGMENT, texture: { sampleType: ltcSampleType } },
      { binding: 25, visibility: STAGE_FRAGMENT, texture: { sampleType: ltcSampleType } },
    );
  }
  if (hasPlanar) {
    entries.push(
      { binding: 26, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 27, visibility: STAGE_FRAGMENT, buffer: { type: 'uniform' } },
    );
  }
  if (hasSsr) {
    entries.push({ binding: 28, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float' } });
  }
  if (coatTextureCount(coat) > 0)
    entries.push({
      binding: UNIFORM_COAT_BINDING,
      visibility: STAGE_FRAGMENT,
      texture: { sampleType: 'float' },
    });
  if (coat === 'separate')
    entries.push({
      binding: UNIFORM_COAT_ROUGHNESS_BINDING,
      visibility: STAGE_FRAGMENT,
      texture: { sampleType: 'float' },
    });
  return [entries];
}

const UNIFORM_PBR_BGL_CACHE = new Map<string, readonly (readonly KernelBindGroupLayoutEntry[])[]>();

export function getCachedUniformPbrBgl(
  mode: 'standard' | 'skinned' | 'instanced',
  float16Filterable: boolean,
  featureFlags: number,
  textureMask?: number,
  coat: UniformCoatMap = 'none',
): readonly (readonly KernelBindGroupLayoutEntry[])[] {
  const layoutFlags =
    featureFlags &
    (UNIFORM_PBR_FLAGS_ALL | UNIFORM_GATHER_CSM | UNIFORM_NO_SCREEN_MASKS | UNIFORM_FITTED_DFG);
  const key = `${mode}:${float16Filterable ? 1 : 0}:${layoutFlags}:${standardBoundTextureMask(textureMask)}:${coatTextureCount(coat)}`;
  const cached = UNIFORM_PBR_BGL_CACHE.get(key);
  if (cached !== undefined) return cached;
  const built = buildUniformPbrBindGroupLayouts(
    mode,
    float16Filterable,
    featureFlags,
    textureMask,
    coat,
  );
  UNIFORM_PBR_BGL_CACHE.set(key, built);
  return built;
}

interface UniformPbrVariantSpec {
  readonly mode: 'standard' | 'skinned' | 'instanced';
  readonly skinned: boolean;
  readonly instanced: boolean;
  readonly routeB: boolean;
  readonly transparent: boolean;
  readonly topology?: 'line-list' | 'line-strip' | 'point-list';
  readonly label: string;
}

const UNIFORM_SKINNED_OPAQUE: UniformPbrVariantSpec = {
  mode: 'skinned',
  skinned: true,
  instanced: false,
  routeB: false,
  transparent: false,
  label: 'standard.uniform-pbr-opaque-skinned',
};

const UNIFORM_PBR_VARIANT_SPECS: Record<UniformPbrVariantKind, UniformPbrVariantSpec> = {
  opaque: {
    mode: 'standard',
    skinned: false,
    instanced: false,
    routeB: false,
    transparent: false,
    label: 'standard.uniform-pbr-opaque',
  },
  transparent: {
    mode: 'standard',
    skinned: false,
    instanced: false,
    routeB: false,
    transparent: true,
    label: 'standard.uniform-pbr-transparent',
  },
  instanced: {
    mode: 'instanced',
    skinned: false,
    instanced: true,
    routeB: false,
    transparent: false,
    label: 'standard.uniform-pbr-instanced',
  },
  'opaque-skinned': UNIFORM_SKINNED_OPAQUE,
  'opaque-single-matrix': {
    ...UNIFORM_SKINNED_OPAQUE,
    label: 'standard.uniform-pbr-opaque-single-matrix',
  },
  'transparent-skinned': {
    mode: 'skinned',
    skinned: true,
    instanced: false,
    routeB: false,
    transparent: true,
    label: 'standard.uniform-pbr-transparent-skinned',
  },
  'line-list': {
    mode: 'standard',
    skinned: false,
    instanced: false,
    routeB: false,
    transparent: false,
    topology: 'line-list',
    label: 'standard.uniform-pbr-line-list',
  },
  'line-strip': {
    mode: 'standard',
    skinned: false,
    instanced: false,
    routeB: false,
    transparent: false,
    topology: 'line-strip',
    label: 'standard.uniform-pbr-line-strip',
  },
  points: {
    mode: 'standard',
    skinned: false,
    instanced: false,
    routeB: false,
    transparent: false,
    topology: 'point-list',
    label: 'standard.uniform-pbr-points',
  },
  'forward-screen': {
    mode: 'standard',
    skinned: false,
    instanced: false,
    routeB: true,
    transparent: false,
    label: 'standard.uniform-pbr-forward-screen',
  },
  'forward-screen-skinned': {
    mode: 'skinned',
    skinned: true,
    instanced: false,
    routeB: true,
    transparent: false,
    label: 'standard.uniform-pbr-forward-screen-skinned',
  },
  'forward-screen-instanced': {
    mode: 'instanced',
    skinned: false,
    instanced: true,
    routeB: true,
    transparent: false,
    label: 'standard.uniform-pbr-forward-screen-instanced',
  },
};

function buildUniformPbrVariantProgramDesc(
  kind: UniformPbrVariantKind,
  flags: number,
  hdr: GPUTextureFormat,
  float16Filterable: boolean,
  alphaState: {
    readonly colorTargets: readonly {
      readonly format: GPUTextureFormat;
      readonly blendMode: 'alpha';
    }[];
    readonly depthStencil: {
      readonly format: 'depth32float';
      readonly depthWriteEnabled: boolean;
      readonly depthCompare: 'greater-equal';
    };
  },
  textureMask?: number,
  filter = 0,
  standardOnly = false,
  flatShading?: boolean,
  defaultOpaque?: boolean,
  shading?: UniformShading,
  nonMetal = false,
): KernelShaderProgramDesc {
  const spec = UNIFORM_PBR_VARIANT_SPECS[kind];
  const singleWeightVertices = usesSingleWeightVertices(shading);
  const coat = admittedCoatMap(shading?.uniformLayers, textureMask, flags);
  const base = {
    code: buildKernelUniformPbrWgsl({
      nonMetal,
      layerBits: shading?.uniformLayers?.bits,
      coatMap: coat,
      textureMask,
      flatShading,
      defaultOpaque,
      specularAa: shading?.specularAa,
      mobileBrdf: shading?.mobileBrdf,
      shadowFilter: filter,
      standardPbrOnly: standardOnly,
      skinned: spec.skinned,
      singleMatrix: kind === 'opaque-single-matrix',
      singleWeightVertices,
      instanced: spec.instanced,
      ltcManualBilinear: !float16Filterable,
      forwardScreenMode: spec.routeB ? 'route-b' : 'none',
      featureFlags: flags,
    }),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: spec.routeB ? 'fs_forward_screen' : 'fs_opaque',
    layoutFamilyId: 0,
    bindGroupLayouts: getCachedUniformPbrBgl(
      spec.mode,
      float16Filterable,
      flags,
      textureMask,
      coat,
    ),
    vertexBufferLayouts: uniformVertexLayout(spec.skinned, singleWeightVertices),
    ...(spec.topology === undefined ? {} : { primitiveTopology: spec.topology }),
    label: `${spec.label}${singleWeightVertices ? '.sw52' : ''}.v${flags}${textureMask === undefined ? '' : `.t${textureMask}`}${filter ? `.f${filter}` : ''}${shading?.uniformLayers ? `.layers${shading.uniformLayers.bits}.${coat}` : ''}${standardOnly ? '.standard' : ''}${nonMetal ? '.nonmetal' : ''}${flatShading ? '.flat' : ''}${defaultOpaque ? '.opaque' : ''}`,
  };
  return spec.transparent
    ? { ...base, ...alphaState }
    : { ...base, colorFormats: [hdr], depthFormat: 'depth32float' };
}

interface UniformOitVariantSpec {
  readonly mode: 'standard' | 'skinned' | 'instanced';
  readonly skinned: boolean;
  readonly instanced: boolean;
  readonly unlit: boolean;
  readonly premul: boolean;
  readonly label: string;
}

const UNIFORM_OIT_VARIANT_SPECS: Record<UniformPbrOitVariantKind, UniformOitVariantSpec> = {
  oit: {
    mode: 'standard',
    skinned: false,
    instanced: false,
    unlit: false,
    premul: false,
    label: 'standard.uniform-pbr-oit',
  },
  'oit-premul': {
    mode: 'standard',
    skinned: false,
    instanced: false,
    unlit: false,
    premul: true,
    label: 'standard.uniform-pbr-oit-premul',
  },
  'skinned-oit': {
    mode: 'skinned',
    skinned: true,
    instanced: false,
    unlit: false,
    premul: false,
    label: 'standard.uniform-pbr-skinned-oit',
  },
  'instanced-oit': {
    mode: 'instanced',
    skinned: false,
    instanced: true,
    unlit: false,
    premul: false,
    label: 'standard.uniform-pbr-instanced-oit',
  },
  'unlit-oit': {
    mode: 'standard',
    skinned: false,
    instanced: false,
    unlit: true,
    premul: false,
    label: 'standard.uniform-unlit-oit',
  },
};

function buildUniformOitVariantProgramDesc(
  kind: UniformPbrOitVariantKind,
  flags: number,
  float16Filterable: boolean,
  r16floatRenderable: boolean,
  oit: NonNullable<ReturnType<NonNullable<StandardResourceCapabilities['getOitProviders']>>>,
  singleWeightVertices: boolean,
): KernelShaderProgramDesc {
  const spec = UNIFORM_OIT_VARIANT_SPECS[kind];
  const code = spec.unlit
    ? oit.unlitOitWgsl
    : oit.buildUniformOit({
        skinned: spec.skinned,
        singleWeightVertices,
        instanced: spec.instanced,
        ltcManualBilinear: !float16Filterable,
        featureFlags: flags,
      });
  return {
    code,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: spec.premul ? oit.premulFragmentEntry : oit.fragmentEntry,
    layoutFamilyId: 0,
    bindGroupLayouts: getCachedUniformPbrBgl(spec.mode, float16Filterable, flags),
    vertexBufferLayouts: uniformVertexLayout(spec.skinned, singleWeightVertices),
    colorTargets: oit.createAccumulateColorTargets(r16floatRenderable),
    depthStencil: oit.createAccumulateDepthStencil('depth32float'),
    label: `${spec.label}${singleWeightVertices ? '.sw52' : ''}.v${flags}`,
  };
}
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

export function resolveDeferredTemporalTargetFormat(hdr: GPUTextureFormat): GPUTextureFormat {
  return hdr === 'rgba8unorm' ? 'rgba8unorm' : 'rgba16float';
}

/** One static five-slot definition per renderer. Never captures an instance or its textures. */
export interface StandardMaterialParent {
  readonly layout: StandardMaterialLayout;
  readonly sceneProgram: (
    input: KernelStandardMaterialInput,
    noDiscard: boolean,
    standardOnly: boolean,
  ) => RegisteredProgram | undefined;
  readonly uniformProgram: (
    kind: UniformPbrVariantKind,
    flags: number,
    depth?: KernelDepthStencilDesc,
    filter?: number,
    standardOnly?: boolean,
    flatShading?: boolean,
    defaultOpaque?: boolean,
    shading?: UniformShading,
  ) => ShaderProgramId;
}

function withSceneDepthBias(
  desc: KernelShaderProgramDesc,
  depthBias: number,
  depthBiasSlopeScale: number,
  depthBiasClamp: number,
): KernelShaderProgramDesc {
  if (depthBias === 0 && depthBiasSlopeScale === 0 && depthBiasClamp === 0) return desc;
  return {
    ...desc,
    depthStencil: {
      format: 'depth32float',
      depthBias,
      depthBiasSlopeScale,
      depthBiasClamp,
    },
  };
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
  supportsForwardExtras = supported,
  supportsCompute = supported,
  capabilities?: StandardResourceCapabilities,
) {
  const supportsCubeArrayDepth = capabilities?.supportsCubeArrayDepth ?? supported;
  const supportsTemporalGroup3 = supported && typeof assets.uploadVisibleSurfaceData === 'function';
  const float16Filterable = capabilities?.float16Filterable ?? true;
  const r16floatRenderable = capabilities?.r16floatRenderable ?? true;
  const ltcManualBilinear = !float16Filterable;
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
            depthCompare: 'greater-equal',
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

  const specialize = supported && capabilities?.specializeOpaquePbr === true;
  const linkSceneProgram = (source: SceneShaderSource) =>
    linkForwardPass(source, specialize, capabilities?.shaderF16);

  const describe4BglPbr = (
    opts: {
      readonly standardPbrOnly?: boolean;
      readonly nonMetal?: boolean;
      readonly specularAa?: boolean | undefined;
      readonly mobileBrdf?: boolean | undefined;
      readonly flatShading?: boolean;
      readonly defaultOpaque?: boolean;
      readonly passShadowFilter?: boolean;
      readonly textureMask?: number;
      readonly skinned?: boolean;
      readonly noDiscard?: boolean;
      readonly forwardScreenMode?: 'none' | 'route-a' | 'route-b';
    },
    label: string,
  ) => {
    const program = linkSceneProgram(
      buildKernel4BglPbrProgram({
        skinned: opts.skinned,
        noDiscard: opts.noDiscard,
        standardPbrOnly: opts.standardPbrOnly,
        nonMetal: opts.nonMetal,
        flatShading: opts.flatShading,
        specularAa: opts.specularAa,
        mobileBrdf: opts.mobileBrdf,
        defaultOpaque: opts.defaultOpaque,
        passShadowFilter: opts.passShadowFilter,
        textureMask: opts.textureMask,
        forwardExtras: supportsForwardExtras,
        pointShadow: supportsCubeArrayDepth,
        ltcManualBilinear,
        forwardScreenMode: opts.forwardScreenMode ?? 'none',
      }),
    );
    const desc: KernelShaderProgramDesc = {
      code: applySpecularAa(program.code),
      vertexEntryPoint: opts.skinned === true ? 'vs_main' : 'vs_scene_index',
      fragmentEntryPoint:
        opts.forwardScreenMode === 'route-a'
          ? 'fs_forward_sun_shadow'
          : opts.forwardScreenMode === 'route-b'
            ? 'fs_forward_screen'
            : 'fs_opaque',
      layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
      vertexBufferLayouts:
        opts.skinned === true ? KERNEL_VERTEX_LAYOUT_SKINNED : KERNEL_VERTEX_LAYOUT_STANDARD,
      colorFormats: [hdr],
      depthFormat: 'depth32float',
      label,
    };
    return { desc, passVariant: program.passVariant };
  };
  const make4BglPbr = (opts: Parameters<typeof describe4BglPbr>[0], label: string) =>
    lazyShader(() => (supported ? describe4BglPbr(opts, label).desc : undefined));

  const sceneProgram = (
    variants: Map<string | number, RegisteredProgram>,
    textureMask: number,
    input: KernelStandardMaterialInput,
    noDiscard: boolean,
    standardOnly: boolean,
  ) => {
    const depthBias = input.depthBias ?? 0;
    const depthBiasSlopeScale = input.depthBiasSlopeScale ?? 0;
    const depthBiasClamp = input.depthBiasClamp ?? 0;
    if (!supported) return;
    const skinned = input.skinned === true;
    const standardPbrOnly = standardOnly && specialize;
    const nonMetal = usesNonMetalPbr(standardPbrOnly, input.metallic ?? 0);
    const flatShading = input.flatShading === true;
    const specularAa = !flatShading && input.specularAa !== false;
    const mobileBrdf = usesMobileBrdf(input, textureMask);
    const defaultOpaque = noDiscard && standardPbrOnly && usesDefaultOpaqueInputs(input);
    const key = `${+skinned}:${+noDiscard}:${+standardPbrOnly}${nonMetal ? ':nonmetal' : ''}:${depthBias}:${depthBiasSlopeScale}:${depthBiasClamp}${flatShading ? ':flat' : !specularAa ? ':no-aa' : ''}${defaultOpaque ? ':opaque' : ''}${mobileBrdf ? ':mobile-brdf' : ''}`;
    const cached = variants.get(key);
    if (cached !== undefined) return cached;
    const { desc, passVariant } = describe4BglPbr(
      {
        skinned,
        noDiscard,
        standardPbrOnly,
        nonMetal,
        textureMask,
        passShadowFilter: specialize,
        flatShading,
        specularAa,
        mobileBrdf,
        defaultOpaque,
      },
      `standard.4bgl-material:${key}:t${textureMask}`,
    );
    const res = assets.registerShaderProgram(
      withSceneDepthBias(desc, depthBias, depthBiasSlopeScale, depthBiasClamp),
    );
    if (!res.ok || res.value === 0) return;
    const program = { shaderId: res.value, passVariant };
    variants.set(key, program);
    allocatedShaders.push(res.value);
    return program;
  };

  const pbr = make4BglPbr({}, 'standard.4bgl-pbr');
  const pbrForwardSunShadow = make4BglPbr(
    { forwardScreenMode: 'route-a' },
    'standard.4bgl-pbr-forward-sun-shadow',
  );
  const pbrForwardSunShadowSkinned = make4BglPbr(
    { skinned: true, forwardScreenMode: 'route-a' },
    'standard.4bgl-pbr-forward-sun-shadow-skinned',
  );
  const pbrForwardScreen = make4BglPbr(
    { forwardScreenMode: 'route-b' },
    'standard.4bgl-pbr-forward-screen',
  );
  const pbrForwardScreenSkinned = make4BglPbr(
    { skinned: true, forwardScreenMode: 'route-b' },
    'standard.4bgl-pbr-forward-screen-skinned',
  );
  const pbrForwardScreenOpaque = make4BglPbr(
    { noDiscard: true, forwardScreenMode: 'route-b' },
    'standard.4bgl-pbr-forward-screen-opaque',
  );
  const pbrForwardScreenOpaqueSkinned = make4BglPbr(
    { skinned: true, noDiscard: true, forwardScreenMode: 'route-b' },
    'standard.4bgl-pbr-forward-screen-opaque-skinned',
  );
  const pbrOpaque = make4BglPbr({ noDiscard: true }, 'standard.4bgl-pbr-opaque');
  const pbrForwardOpaque = pbrOpaque;
  const skinnedPbrOpaque = make4BglPbr(
    { skinned: true, noDiscard: true },
    'standard.4bgl-pbr-opaque-skinned',
  );
  const make4BglOit = (skinned: boolean, premultiplied: boolean, label: string) =>
    lazyShader(() => {
      if (!supported) return undefined;
      const oit = capabilities?.getOitProviders?.();
      if (oit === undefined) return undefined;
      return {
        code: applySpecularAa(
          oit.build4BglOit({
            skinned,
            forwardExtras: supportsForwardExtras,
            pointShadow: supportsCubeArrayDepth,
            ltcManualBilinear,
          }),
        ),
        vertexEntryPoint: skinned ? 'vs_main' : 'vs_scene_index',
        fragmentEntryPoint: premultiplied ? oit.premulFragmentEntry : oit.fragmentEntry,
        layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
        vertexBufferLayouts: skinned ? KERNEL_VERTEX_LAYOUT_SKINNED : KERNEL_VERTEX_LAYOUT_STANDARD,
        colorTargets: oit.createAccumulateColorTargets(r16floatRenderable),
        depthStencil: oit.createAccumulateDepthStencil('depth32float'),
        label,
      };
    });
  const pbrOit = make4BglOit(false, false, 'standard.4bgl-pbr-oit');
  const pbrOitPremultiplied = make4BglOit(false, true, 'standard.4bgl-pbr-oit-premul');
  const skinnedPbrOit = make4BglOit(true, false, 'standard.4bgl-skinned-oit');
  const skinnedPbrOitPremultiplied = make4BglOit(true, true, 'standard.4bgl-skinned-oit-premul');
  let oitCompositeId: ShaderProgramId | undefined;
  let oitCompositeMsaaId: ShaderProgramId | undefined;
  const getOitComposite = (): ShaderProgramId => {
    if (oitCompositeId !== undefined) return oitCompositeId;
    const oit = capabilities?.getOitProviders?.();
    if (oit === undefined) return 0 as ShaderProgramId;
    const res = oit.registerComposite(assets, { hdrFormat: hdr, sampleCount: 1 });
    oitCompositeId = res.ok ? res.value : (0 as ShaderProgramId);
    if (oitCompositeId !== 0) allocatedShaders.push(oitCompositeId);
    return oitCompositeId;
  };
  const getOitCompositeMsaa = (): ShaderProgramId => {
    if (oitCompositeMsaaId !== undefined) return oitCompositeMsaaId;
    const oit = capabilities?.getOitProviders?.();
    if (oit === undefined) return 0 as ShaderProgramId;
    const res = oit.registerComposite(assets, { hdrFormat: hdr, sampleCount: 4 });
    oitCompositeMsaaId = res.ok ? res.value : (0 as ShaderProgramId);
    if (oitCompositeMsaaId !== 0) allocatedShaders.push(oitCompositeMsaaId);
    return oitCompositeMsaaId;
  };
  const temporalFormat = resolveDeferredTemporalTargetFormat(hdr);
  const sceneDataTemporal = lazyShader(() =>
    supported
      ? {
          code: supportsTemporalGroup3
            ? WGSL_KERNEL_4BGL_SCENE_DATA_TEMPORAL
            : WGSL_KERNEL_4BGL_SCENE_DATA_TEMPORAL_SCENE4BGL,
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_temporal',
          layoutFamilyId: supportsTemporalGroup3
            ? LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE
            : LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
          colorTargets: [{ format: temporalFormat, blendMode: 'none' }],
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: false,
            depthCompare: 'greater-equal',
          },
          label: 'standard.4bgl-scene-data-temporal',
        }
      : undefined,
  );
  const sceneDataTemporalMsaa = lazyShader(() =>
    supported
      ? {
          code: supportsTemporalGroup3
            ? WGSL_KERNEL_4BGL_SCENE_DATA_TEMPORAL
            : WGSL_KERNEL_4BGL_SCENE_DATA_TEMPORAL_SCENE4BGL,
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_temporal',
          layoutFamilyId: supportsTemporalGroup3
            ? LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE
            : LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
          colorTargets: [{ format: temporalFormat, blendMode: 'none' }],
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: false,
            depthCompare: 'greater-equal',
          },
          sampleCount: 4,
          label: 'standard.4bgl-scene-data-temporal-msaa',
        }
      : undefined,
  );
  const skinnedPbr = make4BglPbr({ skinned: true }, 'standard.4bgl-pbr-skinned');
  const shadowDepthStencil = {
    format: 'depth32float' as const,
    depthWriteEnabled: true,
    depthCompare: 'greater-equal' as const,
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
  const skinnedShadowOpaque = lazyShader(() =>
    supported
      ? {
          code: WGSL_KERNEL_SHADOW_SKINNED,
          vertexEntryPoint: 'vs_shadow',
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_SKINNED,
          colorFormats: [],
          depthStencil: shadowDepthStencil,
          label: 'standard.default-shadow-caster-skinned-opaque',
        }
      : undefined,
  );
  const shadowReflected = lazyShader(() =>
    supported
      ? {
          code: WGSL_KERNEL_SHADOW_DEPTH,
          vertexEntryPoint: 'vs_shadow',
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_STANDARD,
          maxVertexStreamCount: 2,
          colorFormats: [],
          depthStencil: shadowDepthStencil,
          frontFace: 'cw' as const,
          label: 'standard.default-shadow-caster-reflected',
        }
      : undefined,
  );
  const shadowMaskedReflected = lazyShader(() =>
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
          frontFace: 'cw' as const,
          label: 'standard.default-shadow-caster-masked-reflected',
        }
      : undefined,
  );
  const skinnedShadowReflected = lazyShader(() =>
    supported
      ? {
          code: WGSL_KERNEL_SHADOW_MASKED_SKINNED,
          vertexEntryPoint: 'vs_shadow',
          fragmentEntryPoint: 'fs_shadow_masked',
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_SKINNED,
          colorFormats: [],
          depthStencil: shadowDepthStencil,
          frontFace: 'cw' as const,
          label: 'standard.default-shadow-caster-skinned-reflected',
        }
      : undefined,
  );
  const skinnedShadowOpaqueReflected = lazyShader(() =>
    supported
      ? {
          code: WGSL_KERNEL_SHADOW_SKINNED,
          vertexEntryPoint: 'vs_shadow',
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_SKINNED,
          colorFormats: [],
          depthStencil: shadowDepthStencil,
          frontFace: 'cw' as const,
          label: 'standard.default-shadow-caster-skinned-opaque-reflected',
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
    code: string | (() => string),
    layout: typeof KERNEL_VERTEX_LAYOUT_STANDARD,
    label: string,
    unbiased = false,
    maxVertexStreamCount?: number,
    fragmentEntryPoint?: string,
  ) =>
    lazyShader(() => ({
      code: typeof code === 'string' ? code : code(),
      vertexEntryPoint: 'vs_shadow',
      ...(fragmentEntryPoint === undefined ? {} : { fragmentEntryPoint }),
      layoutFamilyId: 0,
      vertexBufferLayouts: layout,
      ...(maxVertexStreamCount === undefined ? {} : { maxVertexStreamCount }),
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
    1,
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
  const forwardShadowDirR8 = lazyShader(() => {
    const code = supported ? capabilities?.getForwardShadowProjectionWgsl?.() : undefined;
    return code !== undefined
      ? {
          code,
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
      : undefined;
  });
  const forwardShadowDirRgba = lazyShader(() => {
    const code = supported ? capabilities?.getForwardShadowProjectionWgsl?.() : undefined;
    return code !== undefined
      ? {
          code,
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
      : undefined;
  });
  const singleWeightDepth = (prepass: boolean, masked: boolean) =>
    fbDepth(
      () => kernelFallbackDepthShader(true, false, masked, true),
      uniformVertexLayout(true, true),
      `standard.fallback-${prepass ? 'depth-prepass' : 'shadow-depth'}${masked ? '-masked' : ''}-sw52`,
      prepass,
      undefined,
      masked ? 'fs_shadow_masked' : undefined,
    );
  const fallbackShadowDepth = fbDepth(
    WGSL_KERNEL_FALLBACK_DEPTH,
    KERNEL_VERTEX_LAYOUT_STANDARD,
    'standard.fallback-shadow-depth',
    false,
    1,
  );
  const fallbackShadowDepthInstanced = fbDepth(
    WGSL_KERNEL_FALLBACK_DEPTH_INSTANCED,
    KERNEL_VERTEX_LAYOUT_STANDARD,
    'standard.fallback-shadow-depth-instanced',
    false,
    1,
  );
  const fallbackShadowDepthSkinned = fbDepth(
    WGSL_KERNEL_FALLBACK_DEPTH_SKINNED,
    KERNEL_VERTEX_LAYOUT_SKINNED,
    'standard.fallback-shadow-depth-skinned',
  );
  const fallbackShadowDepthMasked = fbDepth(
    WGSL_KERNEL_FALLBACK_DEPTH_MASKED,
    KERNEL_VERTEX_LAYOUT_STANDARD,
    'standard.fallback-shadow-depth-masked',
    false,
    3,
    'fs_shadow_masked',
  );
  const fallbackShadowDepthMaskedSkinned = fbDepth(
    WGSL_KERNEL_FALLBACK_DEPTH_MASKED_SKINNED,
    KERNEL_VERTEX_LAYOUT_SKINNED,
    'standard.fallback-shadow-depth-masked-skinned',
    false,
    undefined,
    'fs_shadow_masked',
  );
  const fallbackDepthPrepass = fbDepth(
    WGSL_KERNEL_FALLBACK_DEPTH,
    KERNEL_VERTEX_LAYOUT_STANDARD,
    'standard.fallback-depth-prepass',
    true,
    1,
  );
  const fallbackDepthPrepassInstanced = fbDepth(
    WGSL_KERNEL_FALLBACK_DEPTH_INSTANCED,
    KERNEL_VERTEX_LAYOUT_STANDARD,
    'standard.fallback-depth-prepass-instanced',
    true,
    1,
  );
  const fallbackDepthPrepassSkinned = fbDepth(
    WGSL_KERNEL_FALLBACK_DEPTH_SKINNED,
    KERNEL_VERTEX_LAYOUT_SKINNED,
    'standard.fallback-depth-prepass-skinned',
    true,
  );
  const fallbackDepthPrepassMasked = fbDepth(
    WGSL_KERNEL_FALLBACK_DEPTH_MASKED,
    KERNEL_VERTEX_LAYOUT_STANDARD,
    'standard.fallback-depth-prepass-masked',
    true,
    3,
    'fs_shadow_masked',
  );
  const fallbackDepthPrepassMaskedSkinned = fbDepth(
    WGSL_KERNEL_FALLBACK_DEPTH_MASKED_SKINNED,
    KERNEL_VERTEX_LAYOUT_SKINNED,
    'standard.fallback-depth-prepass-masked-skinned',
    true,
    undefined,
    'fs_shadow_masked',
  );
  const contactShadowMask = screen(
    WGSL_KERNEL_CONTACT_SHADOW_MASK,
    'rgba8unorm',
    'standard.contact-shadow-mask',
  );
  const hwrtDirShadowTrace = lazyShader(() => {
    const wgsl = capabilities?.getHwrtDirShadowWgsl?.();
    return supportsCompute && wgsl !== undefined
      ? {
          code: wgsl.trace,
          computeEntryPoint: 'cs_main',
          layoutFamilyId: 0,
          label: 'standard.hwrt-dir-shadow-trace',
        }
      : undefined;
  });
  const hwrtDirShadowFilter = lazyShader(() => {
    const wgsl = capabilities?.getHwrtDirShadowWgsl?.();
    return supportsCompute && wgsl !== undefined
      ? {
          code: wgsl.filter,
          computeEntryPoint: 'cs_main',
          layoutFamilyId: 0,
          label: 'standard.hwrt-dir-shadow-filter',
        }
      : undefined;
  });
  const alphaState = {
    colorTargets: [{ format: hdr, blendMode: 'alpha' as const }],
    depthStencil: {
      format: 'depth32float' as const,
      depthWriteEnabled: false,
      depthCompare: 'greater-equal' as const,
    },
  };
  const uniformProgram = (
    variants: Map<string | number, RegisteredProgram>,
    textureMask: number | undefined,
    kind: UniformPbrVariantKind,
    featureFlags: number,
    depth?: KernelDepthStencilDesc,
    filter = 0,
    standardOnly = false,
    flatShading?: boolean,
    defaultOpaque?: boolean,
    shading?: UniformShading,
  ): ShaderProgramId => {
    const mask =
      kind === 'transparent' || kind === 'transparent-skinned'
        ? UNIFORM_OIT_PROGRAM_MASK
        : UNIFORM_PBR_PROGRAM_MASK;
    const flags = featureFlags & mask;
    const nonMetal = usesNonMetalPbr(standardOnly, shading?.metallic);
    const layers = shading?.uniformLayers;
    const singleWeight = usesSingleWeightVertices(shading);
    const noAa = !flatShading && shading?.specularAa === false;
    const mobileBrdf = shading?.mobileBrdf === true;
    const key = buildUniformProgramKey(
      kind,
      flags,
      textureMask,
      depth,
      filter,
      standardOnly,
      flatShading,
      defaultOpaque,
      layers,
      singleWeight,
      nonMetal,
      noAa,
      mobileBrdf,
    );
    const existing = variants.get(key);
    if (existing !== undefined) return existing.shaderId;
    const desc = buildUniformPbrVariantProgramDesc(
      kind,
      flags,
      hdr,
      float16Filterable,
      alphaState,
      textureMask,
      filter,
      standardOnly,
      flatShading,
      defaultOpaque,
      shading,
      nonMetal,
    );
    const res = assets.registerShaderProgram(
      depth === undefined ? desc : { ...desc, depthStencil: depth },
    );
    if (!res.ok || res.value === 0) return 0 as ShaderProgramId;
    variants.set(key, { shaderId: res.value });
    allocatedShaders.push(res.value);
    return res.value;
  };

  // A static slot recipe selects the parent before any program is requested.
  // Geometry, pass features and raster state select lazy variants on that parent.
  const parents = new Map<number, StandardMaterialParent>();
  const getStandardParent = (textureMask: number): StandardMaterialParent => {
    const existing = parents.get(textureMask);
    if (existing !== undefined) return existing;
    const variants = new Map<string | number, RegisteredProgram>();
    const parent: StandardMaterialParent = {
      layout: Object.freeze({
        textureMask,
        boundTextureMask: standardBoundTextureMask(textureMask),
      }),
      sceneProgram: (input, noDiscard, standardOnly) =>
        sceneProgram(variants, textureMask, input, noDiscard, standardOnly),
      uniformProgram: (
        kind,
        flags,
        depth,
        filter,
        standardOnly,
        flatShading = false,
        defaultOpaque = false,
        shading,
      ) =>
        uniformProgram(
          variants,
          textureMask,
          kind,
          flags,
          depth,
          filter,
          standardOnly,
          flatShading,
          defaultOpaque,
          shading,
        ),
    };
    parents.set(textureMask, Object.freeze(parent));
    return parent;
  };
  // Pass-wide overrides have no material and retain the general layout.
  const uniformPassPrograms = new Map<string | number, RegisteredProgram>();
  const getUniformPbrShader = (
    kind: UniformPbrVariantKind,
    flags: number,
    textureMask?: number,
    filter?: number,
    standardOnly?: boolean,
    flatShading?: boolean,
    defaultOpaque?: boolean,
    shading?: UniformShading,
  ): ShaderProgramId =>
    textureMask === undefined
      ? uniformProgram(uniformPassPrograms, undefined, kind, flags)
      : getStandardParent(textureMask).uniformProgram(
          kind,
          flags,
          undefined,
          filter,
          standardOnly,
          flatShading,
          defaultOpaque,
          shading,
        );
  const uniformOitCache = new Map<string, ShaderProgramId>();
  const getUniformPbrOitShader = (
    kind: UniformPbrOitVariantKind,
    featureFlags: number,
    singleWeightVertices = false,
  ): ShaderProgramId => {
    const flags = featureFlags & UNIFORM_OIT_PROGRAM_MASK;
    const key = `${kind}:${flags}${singleWeightVertices ? ':sw52' : ''}`;
    const existing = uniformOitCache.get(key);
    if (existing !== undefined) return existing;
    const oit = capabilities?.getOitProviders?.();
    if (oit === undefined) return 0 as ShaderProgramId;
    const desc = buildUniformOitVariantProgramDesc(
      kind,
      flags,
      float16Filterable,
      r16floatRenderable,
      oit,
      singleWeightVertices,
    );
    const res = assets.registerShaderProgram(desc);
    const id = res.ok ? res.value : (0 as ShaderProgramId);
    uniformOitCache.set(key, id);
    if (id !== 0) allocatedShaders.push(id);
    return id;
  };
  const uniformPbrOpaque = () => getUniformPbrShader('opaque', UNIFORM_PBR_FLAGS_ALL);
  const uniformPbrInstanced = () => getUniformPbrShader('instanced', UNIFORM_PBR_FLAGS_ALL);
  const uniformPbrForwardScreen = () =>
    getUniformPbrShader('forward-screen', UNIFORM_PBR_FLAGS_ALL);
  const uniformPbrForwardScreenSkinned = () =>
    getUniformPbrShader('forward-screen-skinned', UNIFORM_PBR_FLAGS_ALL);
  const uniformPbrForwardScreenInstanced = () =>
    getUniformPbrShader('forward-screen-instanced', UNIFORM_PBR_FLAGS_ALL);
  const uniformPbrOit = () => getUniformPbrOitShader('oit', UNIFORM_PBR_FLAGS_OIT_ALL);
  const uniformPbrOitPremultiplied = () =>
    getUniformPbrOitShader('oit-premul', UNIFORM_PBR_FLAGS_OIT_ALL);
  const uniformPbrSkinnedOit = () =>
    getUniformPbrOitShader('skinned-oit', UNIFORM_PBR_FLAGS_OIT_ALL);
  const uniformPbrInstancedOit = () =>
    getUniformPbrOitShader('instanced-oit', UNIFORM_PBR_FLAGS_OIT_ALL);
  const uniformUnlitOit = () => getUniformPbrOitShader('unlit-oit', UNIFORM_PBR_FLAGS_OIT_ALL);
  const uniformPbrTransparent = () => getUniformPbrShader('transparent', UNIFORM_PBR_FLAGS_OIT_ALL);
  const uniformPbrOpaqueSkinned = () =>
    getUniformPbrShader('opaque-skinned', UNIFORM_PBR_FLAGS_ALL);
  const uniformPbrTransparentSkinned = () =>
    getUniformPbrShader('transparent-skinned', UNIFORM_PBR_FLAGS_OIT_ALL);
  const uniformPbrLineList = () => getUniformPbrShader('line-list', UNIFORM_PBR_FLAGS_ALL);
  const uniformPbrLineStrip = () => getUniformPbrShader('line-strip', UNIFORM_PBR_FLAGS_ALL);
  const uniformPbrPoints = () => getUniformPbrShader('points', UNIFORM_PBR_FLAGS_ALL);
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
    standardOnlyOpaque: capabilities?.specializeOpaquePbr
      ? make4BglPbr({ noDiscard: true, standardPbrOnly: true }, 'standard.4bgl-standard-opaque')
      : pbrOpaque,
    skinnedStandardOnlyOpaque: capabilities?.specializeOpaquePbr
      ? make4BglPbr(
          { skinned: true, noDiscard: true, standardPbrOnly: true },
          'standard.4bgl-standard-opaque-skinned',
        )
      : skinnedPbrOpaque,
    pbr,
    skinnedPbr,
    pbrOpaque,
    skinnedPbrOpaque,
    lineList: primitive('line-list', 'standard.4bgl-line-list'),
    lineStrip: primitive('line-strip', 'standard.4bgl-line-strip'),
    points: primitive('point-list', 'standard.4bgl-points'),
  });
  const deferredColorTargets = (
    withTemporal: boolean,
    compact = false,
    withSubsurface = false,
    withCompactChannels = false,
  ) =>
    compact
      ? [
          { format: hdr, blendMode: 'none' as const },
          { format: 'r32uint' as const, blendMode: 'none' as const },
          { format: 'r32uint' as const, blendMode: 'none' as const },
          { format: 'r32uint' as const, blendMode: 'none' as const },
          { format: 'r32uint' as const, blendMode: 'none' as const },
          ...(withCompactChannels
            ? [{ format: 'r32uint' as const, blendMode: 'none' as const }]
            : []),
          ...(withTemporal ? [{ format: temporalFormat, blendMode: 'none' as const }] : []),
        ]
      : [
          { format: hdr, blendMode: 'none' as const },
          { format: 'rg32uint' as const, blendMode: 'none' as const },
          { format: 'r32uint' as const, blendMode: 'none' as const },
          { format: 'r32uint' as const, blendMode: 'none' as const },
          {
            format: withSubsurface ? ('rg32uint' as const) : ('r32uint' as const),
            blendMode: 'none' as const,
          },
          { format: 'rg32uint' as const, blendMode: 'none' as const },
          ...(withTemporal ? [{ format: temporalFormat, blendMode: 'none' as const }] : []),
        ];
  const makeDeferredGbuf = (
    code: string,
    skinned: boolean,
    untextured: boolean,
    withTemporal: boolean,
    label: string,
    compact = false,
    compactSss = false,
    compactChannels = false,
  ): (() => ShaderProgramId) =>
    lazyShader(() =>
      supported
        ? {
            code: applySpecularAa(
              withTemporal && !supportsTemporalGroup3
                ? downgradeDeferredGbufferTemporalToScene4Bgl(code)
                : code,
            ),
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint: compact ? 'fs_gbuffer_compact' : 'fs_gbuffer',
            layoutFamilyId:
              withTemporal && supportsTemporalGroup3
                ? LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE
                : LAYOUT_FAMILY_SCENE_4BGL,
            ...(untextured ? { customMaterialLayout: [] } : {}),
            vertexBufferLayouts: skinned
              ? KERNEL_VERTEX_LAYOUT_SKINNED
              : KERNEL_VERTEX_LAYOUT_STANDARD,
            colorTargets: deferredColorTargets(withTemporal, compact, compactSss, compactChannels),
            depthFormat: 'depth32float',
            sampleCount: 1,
            label,
          }
        : undefined,
    );
  const makeDeferredForwardOnlyGbuf = (
    code: string,
    skinned: boolean,
    compact: boolean,
    label: string,
  ): (() => ShaderProgramId) =>
    lazyShader(() =>
      supported
        ? {
            code: applySpecularAa(code),
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint: compact ? 'fs_gbuffer_compact' : 'fs_gbuffer',
            layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
            vertexBufferLayouts: skinned
              ? KERNEL_VERTEX_LAYOUT_SKINNED
              : KERNEL_VERTEX_LAYOUT_STANDARD,
            colorTargets: compact
              ? [
                  { format: 'r32uint', blendMode: 'none' },
                  { format: 'r32uint', blendMode: 'none' },
                  { format: 'r32uint', blendMode: 'none' },
                  { format: 'r32uint', blendMode: 'none' },
                ]
              : [
                  { format: 'rg32uint', blendMode: 'none' },
                  { format: 'r32uint', blendMode: 'none' },
                  { format: 'r32uint', blendMode: 'none' },
                  { format: 'rg32uint', blendMode: 'none' },
                ],
            depthStencil: {
              format: 'depth32float',
              depthWriteEnabled: false,
              depthCompare: 'equal',
            },
            sampleCount: 1,
            label,
          }
        : undefined,
    );
  const deferredLightingBlend = {
    color: { operation: 'add' as const, srcFactor: 'one' as const, dstFactor: 'one' as const },
    alpha: { operation: 'add' as const, srcFactor: 'zero' as const, dstFactor: 'one' as const },
  };
  const deferredLighting = (
    directionalShadow: 'virtual' | 'cascaded',
    withReflections: boolean,
    withSubsurface: boolean,
  ) =>
    lazyShader(() => {
      if (!supported) return undefined;
      const buildDeferredLighting = capabilities?.getBuildDeferredLightingWgsl?.();
      if (buildDeferredLighting === undefined) return undefined;
      const nExtra = (withReflections ? 2 : 0) + (withSubsurface ? 1 : 0);
      return {
        code: applySpecularAa(
          buildDeferredLighting({
            directionalShadow,
            withReflections,
            withSubsurface,
            forwardExtras: supportsForwardExtras,
            pointShadow: supportsCubeArrayDepth,
            ltcManualBilinear,
          }),
        ),
        vertexEntryPoint: 'vs_standard_deferred',
        fragmentEntryPoint:
          'fs_standard_deferred' +
          (withReflections ? '_reflections' : '') +
          (withSubsurface ? '_sss' : ''),
        layoutFamilyId: LAYOUT_FAMILY_DEFERRED_LIGHTING,
        vertexBufferLayouts: [],
        colorTargets: [
          { format: hdr, blendState: deferredLightingBlend },
          ...Array.from({ length: nExtra }, () => ({ format: hdr, blendMode: 'none' as const })),
        ],
        label:
          'standard.deferred-lighting' +
          (withReflections ? '-reflections' : '') +
          (withSubsurface ? '-subsurface' : '') +
          (directionalShadow === 'virtual' ? '-vsm' : ''),
      };
    });
  const deferredLightingSingleLight = (
    directionalShadow: 'virtual' | 'cascaded',
    withSubsurface: boolean,
  ) =>
    lazyShader(() => {
      if (!supported) return undefined;
      const buildDeferredLighting = capabilities?.getBuildDeferredLightingWgsl?.();
      if (buildDeferredLighting === undefined) return undefined;
      return {
        code: applySpecularAa(
          buildDeferredLighting({
            directionalShadow,
            withReflections: false,
            withSubsurface,
            forwardExtras: supportsForwardExtras,
            pointShadow: supportsCubeArrayDepth,
            ltcManualBilinear,
            singleLightScreenMask: true,
          }),
        ),
        vertexEntryPoint: 'vs_standard_deferred_single',
        fragmentEntryPoint: `fs_standard_deferred${withSubsurface ? '_sss' : ''}`,
        layoutFamilyId: LAYOUT_FAMILY_DEFERRED_LIGHTING,
        vertexBufferLayouts: [],
        colorTargets: [
          { format: hdr, blendState: deferredLightingBlend },
          ...(withSubsurface ? [{ format: hdr, blendState: deferredLightingBlend }] : []),
        ],
        label: `standard.deferred-lighting-single-lf${withSubsurface ? '-subsurface' : ''}${directionalShadow === 'virtual' ? '-vsm' : ''}`,
      };
    });
  const skyDepthStencil = {
    format: 'depth32float' as const,
    depthWriteEnabled: false,
    depthCompare: 'always' as const,
  };
  const makeGbuffer = (skinned: boolean, compact: boolean, decals = false) =>
    lazyShader(() => ({
      code: applySpecularAa(
        decals
          ? buildDecalGBufferWgsl(skinned)
          : skinned
            ? WGSL_KERNEL_4BGL_GBUFFER_SKINNED
            : WGSL_KERNEL_4BGL_GBUFFER,
      ),
      ...RENDER_ENTRY_POINTS,
      layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
      vertexBufferLayouts: skinned ? KERNEL_VERTEX_LAYOUT_SKINNED : KERNEL_VERTEX_LAYOUT_STANDARD,
      colorTargets: [
        { format: compact ? 'rgb10a2unorm' : 'rgba16float', blendMode: 'none' },
        { format: 'rgba8unorm', blendMode: 'none' },
        { format: 'rgba8unorm', blendMode: 'none' },
        { format: 'rgba8unorm', blendMode: 'none' },
      ],
      depthFormat: 'depth32float',
      sampleCount: 1,
      label: `standard.4bgl-gbuffer${compact ? '-compact' : ''}${skinned ? '-skinned' : ''}${decals ? '-decal' : ''}`,
    }));
  const shaders = defineLazyShaderMap({
    shadow,
    shadowMasked,
    skinnedShadow,
    skinnedShadowOpaque,
    shadowReflected,
    shadowMaskedReflected,
    skinnedShadowReflected,
    skinnedShadowOpaqueReflected,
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
    fallbackShadowSingleWeight: singleWeightDepth(false, false),
    fallbackShadowMaskedSingleWeight: singleWeightDepth(false, true),
    fallbackPrepassSingleWeight: singleWeightDepth(true, false),
    fallbackPrepassMaskedSingleWeight: singleWeightDepth(true, true),
    fallbackShadowDepthMasked,
    fallbackShadowDepthMaskedSkinned,
    fallbackDepthPrepass,
    fallbackDepthPrepassInstanced,
    fallbackDepthPrepassSkinned,
    fallbackDepthPrepassMasked,
    fallbackDepthPrepassMaskedSkinned,
    contactShadowMask,
    hwrtDirShadowTrace,
    hwrtDirShadowFilter,
    uniformPbrOpaque,
    uniformPbrInstanced,
    uniformPbrTransparent,
    uniformPbrOpaqueSkinned,
    uniformPbrTransparentSkinned,
    uniformPbrLineList,
    uniformPbrLineStrip,
    uniformPbrPoints,
    uniformPbrForwardScreen,
    uniformPbrForwardScreenSkinned,
    uniformPbrForwardScreenInstanced,
    uniformPbrOit,
    uniformPbrOitPremultiplied,
    uniformPbrSkinnedOit,
    uniformPbrInstancedOit,
    uniformUnlitOit,
    normalOverride: scene(WGSL_KERNEL_4BGL_NORMAL, 'standard.4bgl-normal'),
    depthOverride: scene(WGSL_KERNEL_4BGL_DEPTH, 'standard.4bgl-depth'),
    pbrForwardSunShadow,
    pbrForwardSunShadowSkinned,
    pbrForwardScreen,
    pbrForwardScreenSkinned,
    pbrForwardScreenOpaque,
    pbrForwardScreenOpaqueSkinned,
    pbrOit,
    pbrOitPremultiplied,
    skinnedPbrOit,
    skinnedPbrOitPremultiplied,
    oitComposite: getOitComposite,
    oitCompositeMsaa: getOitCompositeMsaa,
    pbrForwardOpaque,
    pbrOpaque,
    skinnedPbrOpaque,
    sceneDataTemporal,
    sceneDataTemporalMsaa,
    gbuffer: makeGbuffer(false, false),
    gbufferSkinned: makeGbuffer(true, false),
    gbufferCompact: makeGbuffer(false, true),
    gbufferCompactSkinned: makeGbuffer(true, true),
    gbufferDecal: makeGbuffer(false, false, true),
    gbufferDecalSkinned: makeGbuffer(true, false, true),
    gbufferCompactDecal: makeGbuffer(false, true, true),
    gbufferCompactDecalSkinned: makeGbuffer(true, true, true),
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
    deferredGbufferCompactChannels: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS,
      false,
      false,
      false,
      'standard.deferred-gbuffer-compact-channels',
      true,
      false,
      true,
    ),
    deferredGbufferCompactChannelsSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_SKINNED,
      true,
      false,
      false,
      'standard.deferred-gbuffer-compact-channels-skinned',
      true,
      false,
      true,
    ),
    deferredGbufferCompactChannelsUntextured: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_UNTEXTURED,
      false,
      true,
      false,
      'standard.deferred-gbuffer-compact-channels-untextured',
      true,
      false,
      true,
    ),
    deferredGbufferCompactChannelsUntexturedSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_SKINNED_UNTEXTURED,
      true,
      true,
      false,
      'standard.deferred-gbuffer-compact-channels-untextured-skinned',
      true,
      false,
      true,
    ),
    deferredGbufferCompactTemporal: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_TEMPORAL,
      false,
      false,
      true,
      'standard.deferred-gbuffer-compact-temporal',
      true,
    ),
    deferredGbufferCompactTemporalSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_TEMPORAL_SKINNED,
      true,
      false,
      true,
      'standard.deferred-gbuffer-compact-temporal-skinned',
      true,
    ),
    deferredGbufferCompactTemporalUntextured: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_TEMPORAL_UNTEXTURED,
      false,
      true,
      true,
      'standard.deferred-gbuffer-compact-temporal-untextured',
      true,
    ),
    deferredGbufferCompactTemporalUntexturedSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_TEMPORAL_SKINNED_UNTEXTURED,
      true,
      true,
      true,
      'standard.deferred-gbuffer-compact-temporal-untextured-skinned',
      true,
    ),
    deferredGbufferCompactChannelsTemporal: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_TEMPORAL,
      false,
      false,
      true,
      'standard.deferred-gbuffer-compact-channels-temporal',
      true,
      false,
      true,
    ),
    deferredGbufferCompactChannelsTemporalSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_TEMPORAL_SKINNED,
      true,
      false,
      true,
      'standard.deferred-gbuffer-compact-channels-temporal-skinned',
      true,
      false,
      true,
    ),
    deferredGbufferCompactChannelsTemporalUntextured: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_TEMPORAL_UNTEXTURED,
      false,
      true,
      true,
      'standard.deferred-gbuffer-compact-channels-temporal-untextured',
      true,
      false,
      true,
    ),
    deferredGbufferCompactChannelsTemporalUntexturedSkinned: makeDeferredGbuf(
      WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_TEMPORAL_SKINNED_UNTEXTURED,
      true,
      true,
      true,
      'standard.deferred-gbuffer-compact-channels-temporal-untextured-skinned',
      true,
      false,
      true,
    ),
    deferredForwardOnlyGbufferCompact: makeDeferredForwardOnlyGbuf(
      WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_COMPACT,
      false,
      true,
      'standard.deferred-forward-only-gbuffer-compact',
    ),
    deferredForwardOnlyGbufferCompactSkinned: makeDeferredForwardOnlyGbuf(
      WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_COMPACT_SKINNED,
      true,
      true,
      'standard.deferred-forward-only-gbuffer-compact-skinned',
    ),
    deferredForwardOnlyGbufferFull: makeDeferredForwardOnlyGbuf(
      WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_FULL,
      false,
      false,
      'standard.deferred-forward-only-gbuffer-full',
    ),
    deferredForwardOnlyGbufferFullSkinned: makeDeferredForwardOnlyGbuf(
      WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_FULL_SKINNED,
      true,
      false,
      'standard.deferred-forward-only-gbuffer-full-skinned',
    ),
    deferredLighting: deferredLighting('cascaded', false, false),
    deferredLightingReflections: deferredLighting('cascaded', true, false),
    deferredLightingSubsurface: deferredLighting('cascaded', false, true),
    deferredLightingReflectionsSubsurface: deferredLighting('cascaded', true, true),
    deferredLightingVsm: deferredLighting('virtual', false, false),
    deferredLightingVsmReflections: deferredLighting('virtual', true, false),
    deferredLightingVsmSubsurface: deferredLighting('virtual', false, true),
    deferredLightingVsmReflectionsSubsurface: deferredLighting('virtual', true, true),
    deferredLightingSingleLight: deferredLightingSingleLight('cascaded', false),
    deferredLightingSingleLightSubsurface: deferredLightingSingleLight('cascaded', true),
    deferredLightingSingleLightVsm: deferredLightingSingleLight('virtual', false),
    deferredLightingSingleLightVsmSubsurface: deferredLightingSingleLight('virtual', true),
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
    envBackgroundDepth: lazyShader(() => ({
      ...fullscreenDesc(
        WGSL_KERNEL_ENV_BACKGROUND,
        hdr,
        'standard.env-background-depth',
        { vertexEntryPoint: 'vs_main', fragmentEntryPoint: 'fs_main' },
        undefined,
        ENV_BG_2D_LAYOUT,
      ),
      depthStencil: skyDepthStencil,
    })),
    envBackgroundCubeDepth: lazyShader(() => ({
      ...fullscreenDesc(
        WGSL_KERNEL_ENV_BACKGROUND_CUBE,
        hdr,
        'standard.env-background-cube-depth',
        { vertexEntryPoint: 'vs_main', fragmentEntryPoint: 'fs_main' },
        undefined,
        ENV_BG_CUBE_LAYOUT,
      ),
      depthStencil: skyDepthStencil,
    })),
    skyboxDepth: lazyShader(() => ({
      ...fullscreenDesc(
        WGSL_KERNEL_SKYBOX,
        hdr,
        'standard.skybox-depth',
        { vertexEntryPoint: 'vs_main', fragmentEntryPoint: 'skybox_fs' },
        undefined,
        SKYBOX_LAYOUT,
      ),
      depthStencil: skyDepthStencil,
    })),
    ssaoFullDepth: lazyShader(() => {
      const code = capabilities?.getSsaoFullDepthWgsl?.();
      return code === undefined
        ? undefined
        : fullscreenDesc(code, 'r8unorm', 'standard.ssao-full-depth', {
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint: 'fs_ssao_full_depth',
          });
    }),
    hzbSeed: lazyShader(() => {
      const code = capabilities?.getHzbCoreWgsl?.()?.seed;
      return code === undefined
        ? undefined
        : fullscreenDesc(code, 'r32float', 'standard.hzb-seed', {
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint: 'fs_hzb_seed',
          });
    }),
    hzbSeedMsaa: lazyShader(() => {
      const code = capabilities?.getHzbCoreWgsl?.()?.seedMsaa;
      return code === undefined
        ? undefined
        : fullscreenDesc(code, 'r32float', 'standard.hzb-seed-msaa', {
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint: 'fs_hzb_seed_msaa',
          });
    }),
    hzbReduce: lazyShader(() => {
      const code = capabilities?.getHzbCoreWgsl?.()?.reduce;
      return code === undefined
        ? undefined
        : fullscreenDesc(code, 'r32float', 'standard.hzb-reduce', {
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint: 'fs_hzb_reduce',
          });
    }),
    ssrHistoryCopy: lazyShader(() => {
      const code = capabilities?.getSsrHistoryCopyWgsl?.();
      return code === undefined
        ? undefined
        : fullscreenDesc(code, hdr, 'standard.ssr-history-copy', {
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint: 'fs_ssr_history_copy',
          });
    }),
    depthResolveMsaa: lazyShader(() => ({
      code: WGSL_KERNEL_DEPTH_RESOLVE_MSAA,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_resolve_depth',
      layoutFamilyId: 0,
      colorFormats: [],
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'always',
      },
      label: 'standard.depth-resolve-msaa',
    })),
    depthResolveMsaaSurface: lazyShader(() => ({
      code: WGSL_KERNEL_DEPTH_RESOLVE_MSAA_SURFACE,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_resolve_surface',
      layoutFamilyId: 0,
      colorFormats: ['rgba16float'],
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'always',
      },
      label: 'standard.depth-resolve-msaa-surface',
    })),
    depthCopyColorless: lazyShader(() => ({
      code: WGSL_KERNEL_DEPTH_COPY,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_copy_depth',
      layoutFamilyId: 0,
      colorFormats: [],
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'always',
      },
      label: 'standard.depth-copy-colorless',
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
    bloomPrefilter: lazyShader(() => {
      const code = capabilities?.getBloomWgsl?.()?.prefilter;
      return code === undefined
        ? undefined
        : fullscreenDesc(code, bloomFormat, 'standard.bloom-prefilter', RENDER_ENTRY_POINTS);
    }),
    bloomExtractH: lazyShader(() => {
      const code = capabilities?.getBloomWgsl?.()?.extractH;
      return code === undefined
        ? undefined
        : fullscreenDesc(code, bloomFormat, 'standard.bloom-extract-h', RENDER_ENTRY_POINTS);
    }),
    bloomDownsampleHigh: lazyShader(() => {
      const code = capabilities?.getBloomWgsl?.()?.blurH;
      return code === undefined
        ? undefined
        : fullscreenDesc(code, bloomFormat, 'standard.bloom-downsample-high', {
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint: 'fs_downsample_high',
          });
    }),
    bloomGaussianH: lazyShader(() => {
      const code = capabilities?.getBloomWgsl?.()?.blurH;
      return code === undefined
        ? undefined
        : fullscreenDesc(code, bloomFormat, 'standard.bloom-gaussian-h', {
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint: 'fs_gaussian',
          });
    }),
    bloomGaussianV: lazyShader(() => {
      const code = capabilities?.getBloomWgsl?.()?.blurV;
      return code === undefined
        ? undefined
        : fullscreenDesc(code, bloomFormat, 'standard.bloom-gaussian-v', {
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint: 'fs_gaussian',
          });
    }),
    bloomBlurH: lazyShader(() => {
      const code = capabilities?.getBloomWgsl?.()?.blurH;
      return code === undefined
        ? undefined
        : fullscreenDesc(code, bloomFormat, 'standard.bloom-blur-h', RENDER_ENTRY_POINTS);
    }),
    bloomBlurV: lazyShader(() => {
      const code = capabilities?.getBloomWgsl?.()?.blurV;
      return code === undefined
        ? undefined
        : fullscreenDesc(code, bloomFormat, 'standard.bloom-blur-v', RENDER_ENTRY_POINTS);
    }),
    bloomDownsample4: lazyShader(() => {
      const code = capabilities?.getBloomWgsl?.()?.downsample4;
      return supportsCompute && code !== undefined
        ? {
            code,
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
        : undefined;
    }),
    bloomDownsampleRaster: lazyShader(() => ({
      code: POST_SCENE_COLOR_HALF_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [bloomFormat],
      label: 'bloom-downsample-raster',
    })),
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
  const presentBlitMsaaCache = new Map<GPUTextureFormat, ShaderProgramId>();
  const getPresentBlitMsaaShader = (format: GPUTextureFormat): ShaderProgramId => {
    const existing = presentBlitMsaaCache.get(format);
    if (existing !== undefined) return existing;
    const res = assets.registerShaderProgram({
      code: WGSL_KERNEL_PRESENT_BLIT,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fragment',
      layoutFamilyId: 0,
      colorFormats: [format],
      sampleCount: 4,
      label: `standard.present-blit-msaa.${format}`,
    });
    const id = res.ok ? res.value : (0 as ShaderProgramId);
    presentBlitMsaaCache.set(format, id);
    if (id !== 0) allocatedShaders.push(id);
    return id;
  };
  const v2Cache = new Map<string, ShaderProgramId>();
  const getStandardOutputV2Shader = (
    entryPoint: StandardOutputV2EntryPoint,
    format: GPUTextureFormat,
    packedToneMode?: number,
  ): ShaderProgramId => {
    const mode = standardOutputGradeMode(entryPoint, packedToneMode);
    const suffix = mode === undefined ? '' : `.tone${mode}`;
    const key = `${entryPoint}:${format}${suffix}`;
    const existing = v2Cache.get(key);
    if (existing !== undefined) return existing;
    const res = assets.registerShaderProgram({
      code: standardOutputProgramWgsl(mode),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: entryPoint,
      layoutFamilyId: 0,
      colorFormats: [format],
      label: `standard.output-v2.${entryPoint}.${format}${suffix}`,
    });
    if (!res.ok || res.value === 0) {
      // Retain the entry's bindings and let the same pass select its curve at runtime.
      const fallback =
        mode === undefined ? (0 as ShaderProgramId) : getStandardOutputV2Shader(entryPoint, format);
      v2Cache.set(key, fallback);
      return fallback;
    }
    v2Cache.set(key, res.value);
    allocatedShaders.push(res.value);
    return res.value;
  };
  const bloomComputeCache = new Map<number, ShaderProgramId>();
  const getBloomDownsampleComputeShader = (quality: number | undefined): ShaderProgramId => {
    if (!supportsCompute) return 0 as ShaderProgramId;
    const tier = resolveBloomQualityLevel(quality);
    const existing = bloomComputeCache.get(tier);
    if (existing !== undefined) return existing;
    const levels = tier - 1;
    const bglEntries: KernelBindGroupLayoutEntry[] = [
      { binding: 0, texture: { sampleType: 'unfilterable-float' } },
    ];
    for (let i = 1; i <= levels; i++) {
      bglEntries.push({
        binding: i,
        storageTexture: { access: 'write-only', format: 'rgba16float' },
      });
    }
    const bloom = capabilities?.getBloomWgsl?.();
    if (bloom === undefined) return 0 as ShaderProgramId;
    const res = assets.registerShaderProgram({
      code: bloom.buildDownsampleCompute(tier),
      computeEntryPoint: 'reduce_bloom',
      layoutFamilyId: 0,
      bindGroupLayouts: [bglEntries],
      label: `bloom-downsample-q${tier}`,
    });
    const id = res.ok ? res.value : (0 as ShaderProgramId);
    bloomComputeCache.set(tier, id);
    if (id !== 0) allocatedShaders.push(id);
    return id;
  };
  const disposeShaders = (): void => {
    for (let i = 0; i < allocatedShaders.length; i++) {
      const id = allocatedShaders[i];
      if (id !== undefined && id !== 0) assets.destroyShaderProgram(id);
    }
    allocatedShaders.length = 0;
    presentBlitMsaaCache.clear();
    v2Cache.clear();
    bloomComputeCache.clear();
    uniformPassPrograms.clear();
    uniformOitCache.clear();
    parents.clear();
  };
  return {
    materialPrograms,
    linkSceneProgram,
    getStandardParent,
    shaders,
    getStandardOutputV2Shader,
    getPresentBlitMsaaShader,
    getBloomDownsampleComputeShader,
    getUniformPbrShader,
    getUniformPbrOitShader,
    disposeShaders,
  };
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
  existing.metallic = input.metallic ?? 0;
}

export function lookupOptionalTexture(
  textures: ReadonlyMap<KernelResourceKey, TextureId>,
  key: KernelResourceKey | undefined,
): TextureId | undefined {
  return key === undefined ? undefined : textures.get(key);
}

function computeMaterialBlendBits(
  input: KernelStandardMaterialInput,
  transparent: boolean,
  additive: boolean,
): number {
  if (input.noBlending === true) return 0;
  if (input.blendMode === 'multiply') return RENDER_STATE_MULTIPLICATIVE_BLEND;
  if (additive || input.blendMode === 'additive') return RENDER_STATE_ADDITIVE_BLEND;
  if (input.blendMode === 'premultiplied' || (transparent && input.premultipliedAlpha === true)) {
    return RENDER_STATE_PREMULTIPLIED_BLEND;
  }
  if (transparent || input.blendMode === 'alpha') return RENDER_STATE_ALPHA_BLEND;
  return 0;
}

function computeMaterialDepthCompareBits(input: KernelStandardMaterialInput): number {
  if (input.depthTest === false) return RENDER_STATE_DEPTH_ALWAYS;
  if (input.depthCompare === undefined) return RENDER_STATE_DEPTH_GREATER_EQUAL;
  switch (input.depthCompare) {
    case 'less':
      return RENDER_STATE_DEPTH_LESS;
    case 'less-equal':
      return RENDER_STATE_DEPTH_LESS_EQUAL;
    case 'greater':
      return RENDER_STATE_DEPTH_GREATER;
    case 'greater-equal':
      return RENDER_STATE_DEPTH_GREATER_EQUAL;
    case 'equal':
      return RENDER_STATE_DEPTH_EQUAL;
    case 'always':
      return RENDER_STATE_DEPTH_ALWAYS;
    default:
      return RENDER_STATE_DEPTH_GREATER_EQUAL;
  }
}

function computeMaterialSeededEqualBits(
  input: KernelStandardMaterialInput,
  transparent: boolean,
  depthWrite: boolean,
  masked: boolean,
): number {
  // Custom vertex/surface shaders without a matching custom depth-prepass shader (e.g. wind-swaying
  // foliage) either skip prepass or write un-displaced depth; never force depthCompare=Equal on them.
  if (input.customShaderKey !== undefined && input.customDepthPrepassShaderKey === undefined) {
    return 0;
  }
  return !transparent &&
    depthWrite &&
    (masked || input.alphaHash === true || (input.clippingPlanes?.length ?? 0) > 0)
    ? RENDER_STATE_SEEDED_EQUAL
    : 0;
}

export function computeStandardResourceMaterialRenderStateBits(
  input: KernelStandardMaterialInput,
  transparent: boolean,
  additive: boolean,
  masked: boolean,
): number {
  const blendBits = computeMaterialBlendBits(input, transparent, additive);
  const depthWrite =
    input.depthWrite !== undefined
      ? input.depthWrite
      : !transparent || ((input.transmission ?? 0) > 0 && input.noBlending === true);
  const cullBits =
    input.cullMode === 'none' || input.doubleSided === true
      ? RENDER_STATE_CULL_NONE
      : input.cullMode === 'front'
        ? RENDER_STATE_CULL_FRONT
        : RENDER_STATE_CULL_BACK;
  const depthCompareBits = computeMaterialDepthCompareBits(input);
  const a2cBits = input.alphaToCoverage === true ? RENDER_STATE_ALPHA_TO_COVERAGE : 0;
  const frontFaceBits = input.frontFace === 'cw' ? RENDER_STATE_FRONT_FACE_CW : 0;
  const stencilRefBits =
    input.stencilRef !== undefined ? packRenderStateStencilRef(input.stencilRef) : 0;
  const seededEqualBits = computeMaterialSeededEqualBits(input, transparent, depthWrite, masked);
  return (
    (depthCompareBits |
      blendBits |
      (depthWrite ? RENDER_STATE_DEPTH_WRITE : 0) |
      cullBits |
      a2cBits |
      frontFaceBits |
      stencilRefBits |
      seededEqualBits) >>>
    0
  );
}

export type MaterialPrograms = ReturnType<typeof standardPrograms>['materialPrograms'];
export type StandardResources = ReturnType<typeof standardPrograms> & {
  readonly postSampler: SamplerId;
  readonly defaultMaterialSampler: SamplerId;
  readonly defaultShadowSampler: SamplerId;
  readonly getUniformShadowGatherSampler: (
    filter: number | undefined,
    cascades: number | undefined,
  ) => SamplerId | undefined;
  readonly defaultWhiteTexture: TextureId;
  readonly defaultFlatNormalTexture: TextureId;
  readonly defaultShadowTexture: TextureId;
  readonly defaultSpotShadowTexture: TextureId;
  readonly defaultEnvCubeTexture: TextureId;
  readonly defaultLutTexture: TextureId;
  readonly getFilmicLut?: ((transfer?: 'srgb' | 'gamma22') => TextureId | undefined) | undefined;
  readonly getForwardDfgLut?: (() => TextureId | undefined) | undefined;
  readonly ltcLambertTexture: TextureId;
  readonly ltcGgxTexture: TextureId;
  readonly defaultPlanarReflectionTexture: TextureId;
  readonly defaultPlanarReflectionUniformBuffer: BufferId;
  readonly neutralAutoExposureCandidateBuf: BufferId;
  readonly dispose: () => void;
};

export function hasMaterialAlphaDiscard(input: KernelStandardMaterialInput): boolean {
  return input.alphaMode === 'mask' || (input.alphaCutoff ?? 0) > 0 || input.alphaHash === true;
}

export function isPureOpaqueStandardMaterial(input: KernelStandardMaterialInput): boolean {
  return (
    input.preserveFragmentDiscard !== true &&
    input.transparent !== true &&
    input.alphaMode !== 'blend' &&
    !hasMaterialAlphaDiscard(input) &&
    input.additive !== true &&
    input.alphaToCoverage !== true &&
    (input.clippingPlanes?.length ?? 0) === 0
  );
}

function sceneSelection(program: RegisteredProgram, skinned: boolean) {
  return { shaderProgramId: program.shaderId, skinned, passVariant: program.passVariant };
}

interface ResolvableCustomSceneProgram {
  readonly shaderId?: ShaderProgramId | undefined;
  readonly compiledShaderId?: ShaderProgramId | undefined;
  readonly passVariant?: boolean | undefined;
  readonly skinned: boolean;
}

function resolveCustomSceneProgramSelection(
  custom: ResolvableCustomSceneProgram | undefined,
  uniformForward: boolean,
):
  | {
      readonly shaderProgramId: ShaderProgramId;
      readonly skinned: boolean;
      readonly passVariant?: boolean | undefined;
    }
  | undefined {
  if (custom === undefined) return undefined;
  const customId = custom.compiledShaderId ?? custom.shaderId;
  if (customId !== undefined && customId !== 0) {
    return {
      shaderProgramId: customId,
      skinned: custom.skinned,
      passVariant: custom.passVariant,
    };
  }
  if (!uniformForward) return undefined;
  return {
    shaderProgramId: 0 as ShaderProgramId,
    skinned: custom.skinned,
    passVariant: custom.passVariant,
  };
}

export function resolveMaterialShaderProgram(
  input: KernelStandardMaterialInput,
  custom: ResolvableCustomSceneProgram | undefined,
  shaders: MaterialPrograms,
  allowNoDiscardOpaque = false,
  standardParent?: StandardMaterialParent,
  uniformForward = false,
): {
  readonly shaderProgramId: ShaderProgramId;
  readonly skinned: boolean;
  readonly passVariant?: boolean | undefined;
} {
  const customSelected = resolveCustomSceneProgramSelection(custom, uniformForward);
  if (customSelected !== undefined) return customSelected;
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
  const noDiscard = allowNoDiscardOpaque && isPureOpaqueStandardMaterial(input);
  const standardOnly = noDiscard && canUseStandardOpaquePbr(input);
  const material = standardParent?.sceneProgram(input, noDiscard, standardOnly);
  if (material !== undefined) return sceneSelection(material, skinned);
  if (noDiscard) {
    const id = standardOnly
      ? skinned
        ? shaders.skinnedStandardOnlyOpaque
        : shaders.standardOnlyOpaque
      : skinned
        ? shaders.skinnedPbrOpaque
        : shaders.pbrOpaque;
    if (id !== 0) return { shaderProgramId: id, skinned };
  }
  return { shaderProgramId: skinned ? shaders.skinnedPbr : shaders.pbr, skinned };
}

function resolveOneCustomSamplerId(
  b: Extract<KernelStandardMaterialCustomBinding, { readonly kind: 'sampler' }>,
  samplers: ReadonlyMap<KernelResourceKey, SamplerId>,
  defaultMaterialSampler?: SamplerId,
): SamplerId | undefined {
  if (b.samplerId !== undefined) return b.samplerId;
  const fromMap = b.samplerKey === undefined ? undefined : samplers.get(b.samplerKey);
  return fromMap ?? defaultMaterialSampler;
}

function isCustomFilteringSamplerLayoutKind(
  kind: KernelCustomMaterialLayoutEntry['kind'],
): boolean {
  return kind === 'sampler-filtering' || kind === 'sampler-non-filtering';
}

function appendDefaultCustomLayoutSamplers(
  out: KernelCustomMaterialBinding[],
  customLayout: readonly KernelCustomMaterialLayoutEntry[] | undefined,
  defaultMaterialSampler: SamplerId | undefined,
): void {
  if (customLayout === undefined || defaultMaterialSampler === undefined) return;
  for (let i = 0; i < customLayout.length; i++) {
    const entry = customLayout[i];
    if (entry === undefined || !isCustomFilteringSamplerLayoutKind(entry.kind)) continue;
    if (!out.some((b) => b.binding === entry.binding)) {
      out.push({ binding: entry.binding, kind: 'sampler', samplerId: defaultMaterialSampler });
    }
  }
}

export function resolveCustomMaterialBindings(
  bindings: readonly KernelStandardMaterialCustomBinding[] | undefined,
  textures: ReadonlyMap<KernelResourceKey, TextureId>,
  samplers: ReadonlyMap<KernelResourceKey, SamplerId>,
  defaultMaterialSampler?: SamplerId,
  customLayout?: readonly KernelCustomMaterialLayoutEntry[],
): readonly KernelCustomMaterialBinding[] | undefined {
  const out: KernelCustomMaterialBinding[] = [];
  const list = bindings ?? [];
  for (let i = 0; i < list.length; i++) {
    const b = list[i] as KernelStandardMaterialCustomBinding;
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
      const samplerId = resolveOneCustomSamplerId(b, samplers, defaultMaterialSampler);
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
  appendDefaultCustomLayoutSamplers(out, customLayout, defaultMaterialSampler);
  return out.length > 0 ? out : undefined;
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

export function materialCanDiscard(
  input: KernelStandardMaterialInput,
  customCode: string | undefined,
): boolean {
  if (hasMaterialAlphaDiscard(input)) return true;
  // A generated template may contain inactive discard branches. Per-draw
  // fades still set OBJ_FLAG_MASKED independently in sceneObjectFlags.
  if (
    input.rigidOpaqueSurface &&
    input.customShaderKey !== undefined &&
    isPureOpaqueStandardMaterial(input)
  ) {
    return false;
  }
  return (
    customCode !== undefined &&
    !customCode.includes('// @forgeax:opaque-no-discard') &&
    customCode.includes('discard;')
  );
}

/**
 * Classifies a transparent material into non-overlapping WBOIT sub-queue bands (`3000`/`3250`
 * rigid straight/premul, `3500`/`3750` skinned straight/premul) or sorted non-OIT (`>= 4000`),
 * preserving SLW water (`2550`), custom-shadow transparents (`3900..3999`), and explicit `>= 4000`.
 */
export function resolveTransparentMaterialQueue(
  input: KernelStandardMaterialInput,
  skinned: boolean,
): number {
  if (input.queue !== undefined && (input.queue === 2550 || input.queue >= 3900)) {
    return input.queue;
  }
  const eligibility = classifyOitMaterial({
    transparent: true,
    alphaMode: input.alphaMode,
    baseColor: input.baseColor,
    blendMode: input.blendMode,
    additive: input.additive,
    noBlending: input.noBlending,
    premultipliedAlpha: input.premultipliedAlpha,
    depthWrite: input.depthWrite,
    transmission: input.transmission,
    alphaToCoverage: input.alphaToCoverage,
    customShaderKey: input.customShaderKey,
    skinned,
    supportsSkinnedOit: true,
    unlit: input.unlit,
    primitiveTopology: input.primitiveTopology,
  });
  if (!eligibility.eligible) {
    if (input.queue === 3001) return TRANSMISSION_BACK_TRANSPARENT_QUEUE;
    if (input.queue === 3002) return TRANSMISSION_FRONT_TRANSPARENT_QUEUE;
    return OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE;
  }
  if (skinned) {
    return eligibility.premultiplied ? OIT_SKINNED_PREMUL_QUEUE : OIT_SKINNED_STRAIGHT_QUEUE;
  }
  if (eligibility.premultiplied) {
    return OIT_RIGID_PREMUL_QUEUE;
  }
  if (input.queue !== undefined && input.queue >= 2501 && input.queue <= 3199) {
    return input.queue;
  }
  return OIT_RIGID_STRAIGHT_QUEUE;
}

function buildScene4BglMaterialDesc(
  shaderProgramId: ShaderProgramId,
  renderStateBits: number,
  queue: number,
  texIds: {
    readonly baseColor: TextureId | undefined;
    readonly normal: TextureId | undefined;
    readonly mr: TextureId | undefined;
    readonly emissive: TextureId | undefined;
    readonly occ: TextureId | undefined;
  },
  samplerId: SamplerId | undefined,
  customBindings: ReturnType<typeof resolveCustomMaterialBindings>,
  label: string | undefined,
): KernelMaterialDesc {
  return {
    shaderProgramId,
    layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
    renderStateBits,
    queue,
    ...(texIds.baseColor === undefined ? {} : { baseColorTextureId: texIds.baseColor }),
    ...(texIds.normal === undefined ? {} : { normalTextureId: texIds.normal }),
    ...(texIds.mr === undefined ? {} : { metallicRoughnessTextureId: texIds.mr }),
    ...(texIds.emissive === undefined ? {} : { emissiveTextureId: texIds.emissive }),
    ...(texIds.occ === undefined ? {} : { occlusionTextureId: texIds.occ }),
    ...(samplerId === undefined ? {} : { samplerId }),
    ...(customBindings === undefined ? {} : { customBindings }),
    ...(label === undefined ? {} : { label }),
  };
}

function resolveMaterialDescSamplerId(
  samplerId: SamplerId | undefined,
  defaultMaterialSampler: SamplerId | undefined,
): SamplerId | undefined {
  return samplerId ?? defaultMaterialSampler;
}

function resolveCustomMaterialLayout(
  input: KernelStandardMaterialInput,
  customShaders: ReadonlyMap<
    KernelResourceKey,
    {
      readonly options?: KernelStandardCustomShaderOptions | undefined;
    }
  >,
): readonly KernelCustomMaterialLayoutEntry[] | undefined {
  if (input.customShaderKey !== undefined) {
    const layout = customShaders.get(input.customShaderKey)?.options?.customMaterialLayout;
    if (layout !== undefined) return layout;
  }
  if (input.customDeferredGbufferShaderKey !== undefined) {
    return customShaders.get(input.customDeferredGbufferShaderKey)?.options?.customMaterialLayout;
  }
  return undefined;
}

export function resolveNewMaterialSetup(
  input: KernelStandardMaterialInput,
  customShaders: ReadonlyMap<
    KernelResourceKey,
    ResolvableCustomSceneProgram & {
      readonly code?: string | undefined;
      readonly options?: KernelStandardCustomShaderOptions | undefined;
    }
  >,
  textures: ReadonlyMap<KernelResourceKey, TextureId>,
  samplers: ReadonlyMap<KernelResourceKey, SamplerId>,
  shaders: MaterialPrograms,
  allowNoDiscardOpaque = false,
  defaultMaterialSampler?: SamplerId,
  getStandardParent?: (textureMask: number) => StandardMaterialParent,
  uniformForward = false,
): {
  readonly uniformLayers: UniformShading['uniformLayers'];
  readonly standardParent: StandardMaterialParent | undefined;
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
  readonly uniformFallbackSurface?:
    | import('./types.js').KernelUniformFallbackSurfaceSpec
    | undefined;
  readonly desc: KernelMaterialDesc;
} {
  const additive = input.additive === true;
  const transparent = input.transparent === true || input.alphaMode === 'blend' || additive;
  const masked = input.alphaMode === 'mask';
  const alphaHashed = input.alphaHash === true;
  const unlit = input.unlit === true;
  const custom =
    input.customShaderKey === undefined ? undefined : customShaders.get(input.customShaderKey);
  const canDiscard = materialCanDiscard(input, custom?.code);
  const standardParent =
    input.customShaderKey === undefined &&
    (input.primitiveTopology ?? 'triangle-list') === 'triangle-list'
      ? getStandardParent?.(standardForwardTextureMask(input))
      : undefined;
  const { shaderProgramId, skinned, passVariant } = resolveMaterialShaderProgram(
    input,
    custom,
    shaders,
    allowNoDiscardOpaque,
    standardParent,
    uniformForward,
  );
  const renderStateBits = computeStandardResourceMaterialRenderStateBits(
    input,
    transparent,
    additive,
    masked,
  );
  const queue = transparent
    ? resolveTransparentMaterialQueue(input, skinned)
    : input.queue !== undefined && !(alphaHashed && input.queue === 2000)
      ? input.queue
      : masked || alphaHashed
        ? 2450
        : 2000;
  const baseColorTexId = lookupOptionalTexture(textures, input.baseColorTextureKey);
  const normalTexId = lookupOptionalTexture(textures, input.normalTextureKey);
  const mrTexId = lookupOptionalTexture(textures, input.metallicRoughnessTextureKey);
  const emissiveTexId = lookupOptionalTexture(textures, input.emissiveTextureKey);
  const occTexId = lookupOptionalTexture(textures, input.occlusionTextureKey);
  const samplerId = input.samplerKey === undefined ? undefined : samplers.get(input.samplerKey);
  const descSamplerId = resolveMaterialDescSamplerId(samplerId, defaultMaterialSampler);
  const customBindings = resolveCustomMaterialBindings(
    input.customBindings,
    textures,
    samplers,
    defaultMaterialSampler,
    resolveCustomMaterialLayout(input, customShaders),
  );
  const desc = buildScene4BglMaterialDesc(
    shaderProgramId,
    renderStateBits | (passVariant && !transparent ? RENDER_STATE_PASS_VARIANT : 0),
    queue,
    {
      baseColor: baseColorTexId,
      normal: normalTexId,
      mr: mrTexId,
      emissive: emissiveTexId,
      occ: occTexId,
    },
    descSamplerId,
    customBindings,
    input.label,
  );
  return {
    standardParent,
    uniformLayers: uniformForward ? resolveUniformMaterialLayers(input, textures) : undefined,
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
    uniformFallbackSurface: custom?.options?.uniformFallbackSurface,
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
  supportsForwardExtras = supports4Bgl,
  supportsCompute = supports4Bgl,
  capabilities?: StandardResourceCapabilities,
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
    // Use rgba8unorm on WebGL2 fallback (avoid unfilterable linear-sampled rgba16float);
    // WebGPU 4-BGL retains half-float (0.5, 0.5, 1.0, 1.0) which decodes exactly to (0, 0, 1).
    const defaultFlatNormalTexel = new Uint16Array([0x3800, 0x3800, 0x3c00, 0x3c00]);
    const defaultFlatNormalTexture = builtin.take(
      supports4Bgl
        ? assets.createTexture(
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
          )
        : assets.createTexture(
            {
              width: 1,
              height: 1,
              format: TEXTURE_FORMAT_RGBA8_UNORM as TextureFormatCode,
              label: 'standard.default-flat-normal',
            },
            new Uint8Array([128, 128, 255, 255]),
          ),
      (id) => assets.destroyTexture(id),
    );
    const defaultShadowSampler = builtin.take(
      assets.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
        compare: 'greater',
        label: 'standard.default-shadow-sampler',
      }),
      (id) => assets.destroySampler(id),
    );
    const defaultShadowTexture = builtin.take(
      assets.createTexture({
        width: 1,
        height: 1,
        arrayLayerCount: 2,
        format: TEXTURE_FORMAT_DEPTH32_FLOAT as TextureFormatCode,
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT,
        label: 'standard.default-shadow-csm',
      }),
      (id) => assets.destroyTexture(id),
    );
    const defaultSpotShadowTexture = builtin.take(
      assets.createTexture({
        width: 1,
        height: 1,
        arrayLayerCount: 2,
        format: TEXTURE_FORMAT_DEPTH32_FLOAT as TextureFormatCode,
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT,
        label: 'standard.default-shadow-spot',
      }),
      (id) => assets.destroyTexture(id),
    );
    const ltcLambertBytes = new Uint8Array(
      LTC_TABLES.lambert.buffer,
      LTC_TABLES.lambert.byteOffset,
      LTC_TABLES.lambert.byteLength,
    );
    const ltcGgxBytes = new Uint8Array(
      LTC_TABLES.ggx.buffer,
      LTC_TABLES.ggx.byteOffset,
      LTC_TABLES.ggx.byteLength,
    );
    const ltcLambertTexture = builtin.take(
      assets.createTexture(
        {
          width: LTC_TABLE_WIDTH,
          height: LTC_TABLE_HEIGHT,
          format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
          usage: GPU_TEX_TEXTURE_BINDING | 0x02,
          label: 'standard.ltc-lambert',
        },
        ltcLambertBytes,
      ),
      (id) => assets.destroyTexture(id),
    );
    const ltcGgxTexture = builtin.take(
      assets.createTexture(
        {
          width: LTC_TABLE_WIDTH,
          height: LTC_TABLE_HEIGHT,
          format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
          usage: GPU_TEX_TEXTURE_BINDING | 0x02,
          label: 'standard.ltc-ggx',
        },
        ltcGgxBytes,
      ),
      (id) => assets.destroyTexture(id),
    );
    assets.setSceneLtcTextures?.(ltcLambertTexture, ltcGgxTexture);
    const defaultPlanarReflectionTexture = builtin.take(
      assets.createTexture(
        {
          width: 1,
          height: 1,
          format: TEXTURE_FORMAT_RGBA8_UNORM as TextureFormatCode,
          label: 'standard.default-planar-reflection',
        },
        new Uint8Array([0, 0, 0, 0]),
      ),
      (id) => assets.destroyTexture(id),
    );
    const defaultPlanarReflectionUniformBuffer = builtin.take(
      assets.createBuffer({
        size: 128,
        usage: 0x0040 | 0x0008,
        label: 'standard.default-planar-reflection-ubo',
      }),
      (id) => assets.destroyBuffer(id),
    );
    assets.writeBuffer?.(defaultPlanarReflectionUniformBuffer, 0, new Uint8Array(128));
    const neutralAutoExposureCandidateBuf = builtin.take(
      assets.createBuffer({
        size: 256,
        usage: 0x0040 | 0x0008,
        label: 'standard.neutral-ae-candidate-ubo',
      }),
      (id) => assets.destroyBuffer(id),
    );
    const neutralCandidatePadded = new Uint8Array(256);
    neutralCandidatePadded.set(createNeutralStandardOutputCandidateBytes(), 0);
    assets.writeBuffer?.(neutralAutoExposureCandidateBuf, 0, neutralCandidatePadded);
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
      supportsForwardExtras,
      supportsCompute,
      capabilities,
    );
    // Gather reads unfiltered depth. Reuse the existing uniform sampler slot
    // and allocate nothing for views without a mobile shadow receiver.
    let rawShadowSampler: SamplerId | null | undefined;
    const getUniformShadowGatherSampler = (
      filter: number | undefined,
      cascades: number | undefined,
    ) => {
      if (filter !== MOBILE_PCF3 || cascades === 0) return undefined;
      if (rawShadowSampler === undefined) {
        const result = assets.createSampler({
          magFilter: 'nearest',
          minFilter: 'nearest',
          addressModeU: 'clamp-to-edge',
          addressModeV: 'clamp-to-edge',
          label: 'standard.raw-shadow-sampler',
        });
        rawShadowSampler = result.ok ? result.value : null;
      }
      return rawShadowSampler ?? undefined;
    };

    const filmic = createFilmicLut(assets);
    const dfg = createForwardDfgLut(assets);
    const dispose = (): void => {
      filmic.dispose();
      dfg.dispose();
      programs.disposeShaders();
      assets.destroyTexture(defaultWhiteTexture);
      assets.destroyTexture(defaultFlatNormalTexture);
      assets.destroyTexture(defaultShadowTexture);
      assets.destroyTexture(defaultSpotShadowTexture);
      assets.destroyTexture(defaultEnvCubeTexture);
      assets.destroyTexture(defaultLutTexture);
      assets.destroyTexture(ltcLambertTexture);
      assets.destroyTexture(ltcGgxTexture);
      assets.destroyTexture(defaultPlanarReflectionTexture);
      assets.destroyBuffer(defaultPlanarReflectionUniformBuffer);
      assets.destroyBuffer(neutralAutoExposureCandidateBuf);
      assets.destroySampler(postSampler);
      assets.destroySampler(defaultMaterialSampler);
      assets.destroySampler(defaultShadowSampler);
      if (rawShadowSampler != null) assets.destroySampler(rawShadowSampler);
    };
    return {
      postSampler,
      defaultMaterialSampler,
      defaultShadowSampler,
      getUniformShadowGatherSampler,
      defaultWhiteTexture,
      defaultFlatNormalTexture,
      defaultShadowTexture,
      defaultSpotShadowTexture,
      defaultEnvCubeTexture,
      defaultLutTexture,
      getFilmicLut: filmic.get,
      getForwardDfgLut: dfg.get,
      ltcLambertTexture,
      ltcGgxTexture,
      defaultPlanarReflectionTexture,
      defaultPlanarReflectionUniformBuffer,
      neutralAutoExposureCandidateBuf,
      ...programs,
      dispose,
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
