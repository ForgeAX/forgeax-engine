import { stripWgslComments } from '@forgeax/engine-types';
import { UNIFORM_DFG_BINDINGS, UNIFORM_DFG_LOOKUP } from './forward-dfg.js';
import {
  forwardSsrGuard,
  linkForwardPass,
  mobileForwardBrdf,
  type SceneShaderSource,
  UNIFORM_EXTERNAL_OPAQUE_FOG,
  UNIFORM_NO_CLIP,
  UNIFORM_PREFILTERED_PERSPECTIVE,
  UNIFORM_PRIMARY_ONLY,
  UNIFORM_SCENE_COLOR_ONLY,
  uniformUsesFittedDfg,
  uniformUsesScreenMasks,
} from './forward-pass-variant.js';
import { FORWARD_CAPTURE_FUNCS_WGSL } from './ltc-planar-wgsl.js';
import { getPhysicalMaterialWgsl, TBN_NORMAL_BUMP_WGSL } from './shader-deps.js';
import {
  buildStandardPbrIblSnippets,
  buildStandardPbrPhysicalFinishWgsl,
  buildStandardPbrReflectionSetupWgsl,
  buildStandardPbrSampleBlocks,
  standardNormalBasis,
  standardNormalSpread,
  standardPbrTextureBindings,
  supportsDefaultOpaqueReads,
} from './standard-pbr-helpers.js';
import { uniformSkinTransform, uniformSkinVertex } from './uniform-skin-wgsl.js';
import { BLOOM_WGSL_ASSETS } from './wgsl-slices/bloom.js';
import { CORE_WGSL_ASSETS } from './wgsl-slices/core.js';
import { POST_SHARED_WGSL_ASSETS } from './wgsl-slices/post-shared.js';
import { SSR_WGSL_ASSETS } from './wgsl-slices/ssr.js';
// Cross-backend WGSL shader sources for the built-in KernelStandardPipeline.
// Supports Desktop Native (Metal/DX12/Vulkan), WebGPU/Dawn, and
// Browser WebGL2 WASM closure (uniform-buffer PBR fallback + identical Skybox/Bloom/Tonemap/FXAA).

import {
  ALPHA_HASH_WGSL,
  BLOOM_FILTER_WGSL,
  MATERIAL_OUTPUT_ALPHA_WGSL,
  SCENE_TEMPORAL_WGSL,
  SINGLE_LAYER_MEDIUM_MSAA_PAIRED_WGSL,
  SPECULAR_AA_WGSL,
  STANDARD_GBUFFER_WGSL,
  STANDARD_OUTPUT_V2_WGSL,
} from './shader-deps.js';
import {
  debugLineVertexLayout,
  getKernelStandardTransmissionWgsl,
  KERNEL_CLUSTER_LOOKUP_WGSL,
  KERNEL_FULLSCREEN_OUTPUT,
  KERNEL_FULLSCREEN_TRIANGLE,
  KERNEL_FULLSCREEN_VERTEX,
  KERNEL_LUMEN_TRANSLUCENCY_GI_DISABLED_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_ONLY_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_WGSL,
  KERNEL_MATERIAL_CLIP_HELPER,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SCENE_OBJECT,
  KERNEL_STANDARD_MATERIAL_UNIFORM,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VOLUMETRIC_FOG_3D_DISABLED_WGSL,
  KERNEL_VOLUMETRIC_FOG_3D_WGSL,
  KERNEL_WGSL_DIRECT_OUTPUT_ENCODE,
  KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES,
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_IBL_ENERGY_COMP,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
  type KernelForwardScreenMode,
  kernelDebugLinesShader,
  kernelFxaaShader,
  kernelLtcRectAreaWgsl,
  kernelPbrBindings,
  kernelPbrDirectLighting,
  kernelPbrLighting,
  kernelPbrVertex,
  kernelUniformDirectLighting,
  kernelUniformFallbackReverseZShadowWgsl,
  kernelWgslApplyFog,
  kernelWgslApplyTransparentAerial,
  kernelWgslInlineSsrHelper,
  kernelWgslTransformUv,
  physicalBrdfWgsl,
  skinnedVertexLayout,
  standardVertexLayout,
  UNIFORM_PBR_FLAG_INLINE_SSR,
  UNIFORM_PBR_FLAG_NO_LOCAL,
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION,
  UNIFORM_PBR_FLAG_RECT_AREA_LTC,
  UNIFORM_PBR_FLAGS_ALL,
  UNIFORM_PBR_FLAGS_OIT_ALL,
  UNIFORM_UNOCCLUDED_IBL,
  uniformSolarIntegration,
  WGSL_FORWARD_SCREEN_DATA_BASEPASS_HELPERS,
} from './shared-pbr-wgsl.js';
import { DIRECT_UNIFORM_LAYERS, type UniformCoatMap } from './standard-material-slots.js';
import { uniformCoatReads, uniformPhysicalSections } from './uniform-material-wgsl.js';

export {
  buildKernelDeferredLightingWgsl,
  type KernelDeferredLightingOptions,
  WGSL_KERNEL_DEFERRED_LIGHTING,
  WGSL_KERNEL_DEFERRED_LIGHTING_LTC_MANUAL,
  WGSL_KERNEL_DEFERRED_LIGHTING_NO_EXTRAS,
  WGSL_KERNEL_DEFERRED_LIGHTING_NO_POINT_SHADOW,
  WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS,
  WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_NO_EXTRAS,
  WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_SUBSURFACE,
  WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_SUBSURFACE_NO_EXTRAS,
  WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_UNFOGGED,
  WGSL_KERNEL_DEFERRED_LIGHTING_SUBSURFACE,
  WGSL_KERNEL_DEFERRED_LIGHTING_SUBSURFACE_NO_EXTRAS,
  WGSL_KERNEL_DEFERRED_LIGHTING_UNFOGGED,
} from './deferred-lighting-wgsl.js';
export {
  buildKernel4BglPbrOitWgsl,
  buildKernelUniformPbrOitWgsl,
  type Kernel4BglPbrOitOptions,
  type KernelUniformPbrOitOptions,
  WGSL_KERNEL_4BGL_PBR_OIT,
  WGSL_KERNEL_4BGL_PBR_OIT_LTC_MANUAL,
  WGSL_KERNEL_4BGL_PBR_OIT_NO_EXTRAS,
  WGSL_KERNEL_4BGL_PBR_OIT_NO_POINT_SHADOW,
  WGSL_KERNEL_4BGL_SKINNED_OIT,
  WGSL_KERNEL_4BGL_SKINNED_OIT_LTC_MANUAL,
  WGSL_KERNEL_4BGL_SKINNED_OIT_NO_EXTRAS,
  WGSL_KERNEL_4BGL_SKINNED_OIT_NO_POINT_SHADOW,
  WGSL_KERNEL_UNIFORM_PBR_INSTANCED_OIT,
  WGSL_KERNEL_UNIFORM_PBR_OIT,
  WGSL_KERNEL_UNIFORM_PBR_SKINNED_OIT,
  WGSL_KERNEL_UNIFORM_UNLIT_OIT,
} from './oit-pbr-wgsl.js';
export {
  buildKernel4BglCustomShadowCasterWgsl,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET,
  KERNEL_WGSL_IBL_MULTISCATTER,
  type Kernel4BglCustomShadowCasterOptions,
  type KernelForwardScreenMode,
  WGSL_KERNEL_CONTACT_SHADOW_MASK,
  WGSL_KERNEL_DEPTH_PREPASS,
  WGSL_KERNEL_DEPTH_PREPASS_SKINNED,
  WGSL_KERNEL_FALLBACK_DEPTH,
  WGSL_KERNEL_FALLBACK_DEPTH_INSTANCED,
  WGSL_KERNEL_FALLBACK_DEPTH_MASKED,
  WGSL_KERNEL_FALLBACK_DEPTH_MASKED_SKINNED,
  WGSL_KERNEL_FALLBACK_DEPTH_SKINNED,
  WGSL_KERNEL_SHADOW_DEPTH,
  WGSL_KERNEL_SHADOW_MASKED,
  WGSL_KERNEL_SHADOW_MASKED_SKINNED,
  WGSL_KERNEL_SHADOW_SKINNED,
  WGSL_KERNEL_SHADOW_TILE_CLEAR,
  WGSL_KERNEL_SKYBOX,
} from './shared-pbr-wgsl.js';

export {
  UNIFORM_PBR_FLAG_INLINE_SSR,
  UNIFORM_PBR_FLAG_NO_LOCAL,
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION,
  UNIFORM_PBR_FLAG_RECT_AREA_LTC,
  UNIFORM_PBR_FLAGS_ALL,
  UNIFORM_PBR_FLAGS_OIT_ALL,
};

export const KERNEL_VERTEX_LAYOUT_STANDARD = standardVertexLayout();

export const KERNEL_VERTEX_LAYOUT_SKINNED = skinnedVertexLayout();

export const KERNEL_VERTEX_LAYOUT_DEBUG_LINES = debugLineVertexLayout();

const makeDefaultPbrLighting = (standardPbrOnly: boolean) =>
  kernelPbrLighting('textureSampleCompareLevel', {
    typedShadowArrays: true,
    pointShadow: true,
    ltcManualBilinear: false,
    ltcSamplerIdent: 's_env_cube',
    standardPbrOnly,
  });
const makeDefaultDirectLighting = (standardPbrOnly: boolean) =>
  kernelPbrDirectLighting(true, true, true, true, {
    typedShadowArrays: true,
    ltcLuts: true,
    forwardScreenMode: 'none',
    solarTransmittance: true,
    standardPbrOnly,
  });
const defaultPbrLightingCache = new Map<string, string>();
function getDefaultPbrLighting(standardPbrOnly: boolean): string {
  const iridKey = getPhysicalMaterialWgsl().iridescence ? 1 : 0;
  const key = `${standardPbrOnly ? 1 : 0}:${iridKey}`;
  const cached = defaultPbrLightingCache.get(key);
  if (cached !== undefined) return cached;
  const built = makeDefaultPbrLighting(standardPbrOnly);
  defaultPbrLightingCache.set(key, built);
  return built;
}
const defaultDirectLightingCache = new Map<string, string>();
function getDefaultDirectLighting(standardPbrOnly: boolean): string {
  const iridKey = getPhysicalMaterialWgsl().iridescence ? 1 : 0;
  const key = `${standardPbrOnly ? 1 : 0}:${iridKey}`;
  const cached = defaultDirectLightingCache.get(key);
  if (cached !== undefined) return cached;
  const built = makeDefaultDirectLighting(standardPbrOnly);
  defaultDirectLightingCache.set(key, built);
  return built;
}

export interface Kernel4BglCustomVarying {
  readonly name: string;
  readonly type: string;
  readonly interpolate?: string;
}

export interface Kernel4BglCustomSurfaceOptions {
  /** Mesh-backed UV1..UV7 inputs. Locations 4 and 5 are reserved for skinning. */
  readonly meshUvChannels?: readonly number[];
  readonly skinned: boolean;
  readonly extraVec4Count: number;
  /**
   * Optional custom `@group(1)` WGSL resource declarations (`@binding(1..N)`) replacing the
   * fixed 5-texture PBR slots (`t_albedo`, `s_albedo`, `t_normal`, `t_metallic_roughness`,
   * `t_emissive`, `t_occlusion`). `@group(1) @binding(0) var<uniform> u_mat` is always preserved.
   */
  readonly customGroup1BindingsWgsl?: string;
  /**
   * Optional extra `@group(1)` WGSL resource declarations (`@binding(7..N)`) appended after the
   * standard 5-texture PBR slots (e.g. extra textures, vertex textures, or read-only storage buffers).
   */
  readonly extraGroup1BindingsWgsl?: string;
  readonly helperWgsl?: string;
  readonly vsDeformWgsl?: string;
  /** Optional WGSL snippet computing `prev_local_pos: vec3<f32>` for temporal/velocity GBuffer passes only. */
  readonly vsPrevDeformWgsl?: string;
  /** Optional WGSL snippet appended right before `return out;` in `vs_main` to override `out.pos` / `out.uv` (e.g. fullscreen clip-space custom vertex shaders). */
  readonly vsClipOverrideWgsl?: string;
  readonly extraVaryings?: readonly Kernel4BglCustomVarying[];
  readonly vsExtraVaryingsWgsl?: string;
  readonly fsSurfaceWgsl: string;
  /** Optional WGSL snippet overriding `f0_dielectric`, `spec_f90`, `f0`, `anisotropy`, `aniso_t`, `aniso_b` right before direct/IBL lighting. */
  readonly fsSpecularOverrideWgsl?: string;
  /** Optional WGSL snippet evaluated once right before the direct lighting loop (e.g. hoisted screen-space derivatives of loop-invariant inputs so gradient ops stay outside dynamic loops). */
  readonly fsDirectLightingPreLoopWgsl?: string;
  /** Optional WGSL snippet evaluated inside each active light iteration (`kind` is zero for a directional light, the light type for a local light) to add custom direct lighting contributions. */
  readonly fsDirectLightingDeltaWgsl?: string;
  /** When true, skip the `dot(n, l) <= 0` light-loop early-out so `fsDirectLightingDeltaWgsl` can evaluate volumetric/backlit scattering smoothly (`eval_physical_brdf` still returns 0 for back-facing surface BRDF). */
  readonly allowBacklitDirectLighting?: boolean;
  /** Optional WGSL snippet modulating `indirect_diffuse` and `indirect_specular` after skylight + IBL accumulation. */
  readonly fsIndirectLightingWgsl?: string;
  /** Optional WGSL snippet modulating `sheen_direct`, `sheen_indirect`, and `outgoing_lit` during `LightingModel.finish()`. */
  readonly fsFinishLightingWgsl?: string;
  readonly unlit?: boolean;
  readonly passLocalPos?: boolean;
  readonly passVertexIndex?: boolean;
  /** When true, binds a per-material cubemap at `@group(1) @binding(7)` (`t_mat_env_cube`) with metadata in `u_mat.extra[0]` (`[intensity, maxMip, isPmrem, 0]`). */
  readonly useMaterialEnvCube?: boolean;
  /**
   * When true, `obj.params1.x` and `obj.params1.y` are owned by the custom surface
   * (e.g. Three.js TSL local 0-based `instanceIndex` and per-object `reference()` scalar)
   * rather than the built-in ECS `lod_fade` / `light_channels` slots.
   */
  readonly customObjectParamsXY?: boolean;
  /**
   * Optional starting `u_mat.extra[slot..slot+2]` vec4 index carrying a per-material `lightsNode`
   * subset override: `extra[s] = sky_color_intensity`, `extra[s+1] = (ground_rgb, f32(0x3f800000|mask23))`,
   * `extra[s+2] = (hemi_dir_xyz, 0)`.
   */
  readonly lightsOverrideExtraSlot?: number | undefined;
  /** Optional per-slot standard PBR texture skip flags (e.g. when TSL hijacks standard `@group(1)` texture slots). */
  readonly skipStdSamples?:
    | {
        readonly albedo?: boolean | undefined;
        readonly normal?: boolean | undefined;
        readonly mr?: boolean | undefined;
        readonly occlusion?: boolean | undefined;
        readonly emissive?: boolean | undefined;
        readonly bump?: boolean | undefined;
        readonly uvDeriv?: boolean | undefined;
      }
    | undefined;
  readonly standardPbrOnly?: boolean | undefined;
  readonly nonMetal?: boolean | undefined;
  /** When true, omits built-in alpha-cutoff, alpha-hash, LOD coverage, and material clip-plane discards while preserving explicit discards in custom hooks. */
  readonly skipAlphaClip?: boolean | undefined;
  /** Rigid deferred cutouts use opacity for coverage only, as in the forward pass. */
  readonly opaqueAfterCoverage?: boolean;
  /** Read linear tint and diffuse fraction from the rigid Surface V1 hook in compact deferred. */
  readonly surfaceDiffuseTransmission?: boolean;
  /** Optional WGSL struct/helper preamble emitted immediately before `@fragment`. */
  readonly fsOutputPreambleWgsl?: string | undefined;
  /** Optional custom `@fragment` return type replacing `@location(0) vec4<f32>`. */
  readonly fsReturnTypeWgsl?: string | undefined;
  /** Optional custom WGSL return block replacing `return vec4<f32>(lit_out, direct_out.a);`. */
  readonly fsReturnWgsl?: string | undefined;
  /** When true, declares `@builtin(frag_depth) depth: f32` and `var frag_depth_out: f32 = in.pos.z;` in custom G-Buffer output. */
  readonly fsWritesFragDepth?: boolean | undefined;
  readonly vertexEntryPoint?: string | undefined;
  readonly fragmentEntryPoint?: string | undefined;
  /** When false, omits Group 2 bindings 17..21 (HZB, SSR history, SSAO mask, reflection probes) for 8/16-texture WebGPU devices. */
  readonly forwardExtras?: boolean | undefined;
  /** When false, omits `@group(2) @binding(23) t_shadow_point` (`texture_depth_cube_array`) when adapter lacks `CUBE_ARRAY_TEXTURES`. */
  readonly pointShadow?: boolean | undefined;
  /** When true, uses 4-tap manual `textureLoad` bilinear filtering on `64x64 rgba16float` LTC LUTs (`!float16Filterable`). */
  readonly ltcManualBilinear?: boolean | undefined;
  /** Fused Forward screen-surface mode (`'route-a'` = `fs_forward_sun_shadow`, `'route-b'` = `fs_forward_screen`). */
  readonly forwardScreenMode?: KernelForwardScreenMode | undefined;
  /** Force compile-time unfogged opaque output (in addition to runtime `KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG`). */
  readonly unfoggedOpaque?: boolean | undefined;
  /** When true, omits fragment `discard` guards, alpha-hash, LOD coverage, and transparent aerial perspective so opaque custom TSL shaders preserve Early-Z / TBDR HSR. */
  readonly opaqueNoDiscard?: boolean | undefined;
  /**
   * When true, statically folds `const is_transparent = false;` and prunes transparent-only
   * paths (Front-Layer HWRT / 2-clipmap RC reflections, transparent aerial perspective) while
   * still allowing custom surface hooks to emit explicit `discard` (e.g. Single-Layer Water).
   */
  readonly opaqueSurface?: boolean | undefined;
  /**
   * Compile-time Lumen translucency volume helper tier:
   * - `'full'`: 2-Band SH GI + 2-clipmap Radiance Cache reflections (transparent / OIT shaders).
   * - `'gi-only'`: 2-Band SH GI only, omitting the 2-clipmap RC reflection loop (opaque custom / SLW).
   * - `'none'`: zero-cost disabled stubs (non-HWRT / WebGPU / no forward extras).
   */
  readonly lumenTranslucencyMode?: 'full' | 'gi-only' | 'none' | undefined;
  /**
   * When false, omits the inline HZB SSR raymarch helper (`kernel_trace_inline_ssr`) and binds
   * `ssr_hit = vec4<f32>(0.0)` at compile time (e.g. Deferred SLW passes that run dedicated
   * tiled reflection passes instead of inline SSR).
   */
  readonly inlineSsr?: boolean | undefined;
  /**
   * When false, replaces `eval_scene_reflection_probes` with a zero-returning stub (e.g. Deferred
   * passes whose specular reflections are resolved in a dedicated downstream composite pass).
   */
  readonly reflectionProbes?: boolean | undefined;
  /**
   * When true, omits the direct-output tonemapper / sRGB encoder (`KERNEL_WGSL_DIRECT_OUTPUT_ENCODE`)
   * and outputs sanitized linear HDR directly (for offscreen HDR passes such as Deferred SLW).
   */
  readonly hdrOnlyOutput?: boolean | undefined;
  /** When true, omits the `apply_transparent_aerial` raymarch helper and call sites for opaque custom TSL shaders where `is_transparent` is always false. */
  readonly noTransparentAerial?: boolean | undefined;
  /**
   * When true, evaluates inline atmospheric aerial perspective and view fog even when
   * `is_transparent` is false and `KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG` is set (for custom
   * surface passes scheduled after post-opaque fog/aerial composition).
   */
  readonly forceInlineFogAndAerial?: boolean | undefined;
}

export function applyCustomGroup1Wgsl(
  bindingsWgsl: string,
  custom?: Kernel4BglCustomSurfaceOptions,
): string {
  if (custom?.customGroup1BindingsWgsl !== undefined) {
    return bindingsWgsl.replace(
      CORE_WGSL_ASSETS['core/passes/bindings'],
      custom.customGroup1BindingsWgsl,
    );
  }
  if (custom?.extraGroup1BindingsWgsl !== undefined && custom.extraGroup1BindingsWgsl.length > 0) {
    return bindingsWgsl.replace(
      '@group(1) @binding(6) var t_occlusion: texture_2d<f32>;',
      CORE_WGSL_ASSETS['core/passes/apply-custom-group1'].replaceAll(
        '__FX_TPL_0__',
        String(custom.extraGroup1BindingsWgsl),
      ),
    );
  }
  return bindingsWgsl;
}

interface ParsedVaryingLane {
  readonly scalar: 'f32' | 'u32' | 'i32';
  readonly width: 1 | 2 | 3 | 4;
}

interface PackedVaryingBin {
  readonly name: string;
  readonly scalar: 'f32' | 'u32' | 'i32';
  readonly interpolate?: string;
  used: number;
  readonly items: { readonly varying: Kernel4BglCustomVarying; readonly swizzle: string }[];
}

function parseVaryingLane(type: string): ParsedVaryingLane | undefined {
  const t = type.trim();
  if (t === 'f32' || t === 'u32' || t === 'i32') return { scalar: t, width: 1 };
  const m = /^vec([234])<(f32|u32|i32)>$/.exec(t);
  if (m === null) return undefined;
  return {
    scalar: m[2] as 'f32' | 'u32' | 'i32',
    width: Number(m[1]) as 2 | 3 | 4,
  };
}

function formatPackedVaryingType(scalar: 'f32' | 'u32' | 'i32', width: number): string {
  return width <= 1 ? scalar : `vec${width}<${scalar}>`;
}

function rewriteVaryingFieldRefs(
  wgsl: string | undefined,
  prefix: 'in' | 'out',
  replacements: ReadonlyMap<string, string>,
): string | undefined {
  if (wgsl === undefined || replacements.size === 0) return wgsl;
  let result = wgsl;
  for (const [name, replacement] of replacements) {
    result = result.replace(new RegExp(`\\b${prefix}\\.${name}\\b`, 'g'), replacement);
  }
  return result;
}

function buildPackedVaryingBins(
  packable: { readonly varying: Kernel4BglCustomVarying; readonly lane: ParsedVaryingLane }[],
): PackedVaryingBin[] {
  const sorted = [...packable].sort((a, b) => b.lane.width - a.lane.width);
  const bins: PackedVaryingBin[] = [];
  const swizzleChars = 'xyzw';
  for (const item of sorted) {
    const interp = item.varying.interpolate ?? '';
    let target = bins.find(
      (b) =>
        b.scalar === item.lane.scalar &&
        (b.interpolate ?? '') === interp &&
        b.used + item.lane.width <= 4,
    );
    if (target === undefined) {
      target = {
        name: `_pk_v${bins.length}`,
        scalar: item.lane.scalar,
        ...(item.varying.interpolate !== undefined
          ? { interpolate: item.varying.interpolate }
          : {}),
        used: 0,
        items: [],
      };
      bins.push(target);
    }
    const swizzle = swizzleChars.slice(target.used, target.used + item.lane.width);
    target.used += item.lane.width;
    target.items.push({ varying: item.varying, swizzle });
  }
  return bins;
}

function collectPackedVaryingPlan(
  passthrough: readonly Kernel4BglCustomVarying[],
  bins: readonly PackedVaryingBin[],
) {
  const packedVaryings: Kernel4BglCustomVarying[] = [...passthrough];
  const vsDecls: string[] = [];
  const vsAssigns: string[] = [];
  const outRewrites = new Map<string, string>();
  const inRewrites = new Map<string, string>();
  for (const bin of bins) {
    if (bin.items.length === 1) {
      packedVaryings.push((bin.items[0] as { readonly varying: Kernel4BglCustomVarying }).varying);
      continue;
    }
    const binType = formatPackedVaryingType(bin.scalar, bin.used);
    packedVaryings.push({
      name: bin.name,
      type: binType,
      ...(bin.interpolate !== undefined ? { interpolate: bin.interpolate } : {}),
    });
    const args: string[] = [];
    for (const entry of bin.items) {
      const localName = `_ev_${entry.varying.name}`;
      vsDecls.push(`  var ${localName}: ${entry.varying.type};`);
      outRewrites.set(entry.varying.name, localName);
      inRewrites.set(entry.varying.name, `in.${bin.name}.${entry.swizzle}`);
      args.push(localName);
    }
    vsAssigns.push(`  out.${bin.name} = ${binType}(${args.join(', ')});`);
  }
  return { packedVaryings, vsDecls, vsAssigns, outRewrites, inRewrites };
}

/**
 * Packs compatible custom inter-stage varyings into `vec4` slots grouped by scalar type and
 * interpolation mode so complex TSL surface shaders stay within the WebGPU Core
 * `maxInterStageShaderVariables = 16` (`@location(0..15)`) budget.
 */
function packCustomSurfaceOptions<T extends Kernel4BglCustomSurfaceOptions>(
  custom: T | undefined,
): T | undefined {
  const varyings = custom?.extraVaryings;
  if (custom === undefined || varyings === undefined || varyings.length <= 1) return custom;
  const packable: {
    readonly varying: Kernel4BglCustomVarying;
    readonly lane: ParsedVaryingLane;
  }[] = [];
  const passthrough: Kernel4BglCustomVarying[] = [];
  for (const v of varyings) {
    const lane = parseVaryingLane(v.type);
    if (lane !== undefined && lane.width < 4) packable.push({ varying: v, lane });
    else passthrough.push(v);
  }
  if (packable.length <= 1) return custom;

  const bins = buildPackedVaryingBins(packable);
  if (bins.length >= packable.length) return custom;

  const { packedVaryings, vsDecls, vsAssigns, outRewrites, inRewrites } = collectPackedVaryingPlan(
    passthrough,
    bins,
  );
  if (outRewrites.size === 0) return custom;

  const rewrittenVs = rewriteVaryingFieldRefs(custom.vsExtraVaryingsWgsl, 'out', outRewrites);
  const vsExtraVaryingsWgsl =
    rewrittenVs !== undefined
      ? `${vsDecls.join('\n')}\n${rewrittenVs}\n${vsAssigns.join('\n')}`
      : undefined;
  const fsShadow = (custom as T & { readonly fsShadowWgsl?: string }).fsShadowWgsl;
  const rewriteIn = (src: string | undefined) => rewriteVaryingFieldRefs(src, 'in', inRewrites);
  return {
    ...custom,
    extraVaryings: packedVaryings,
    ...(vsExtraVaryingsWgsl !== undefined ? { vsExtraVaryingsWgsl } : {}),
    fsSurfaceWgsl: rewriteIn(custom.fsSurfaceWgsl) ?? '',
    ...(custom.fsSpecularOverrideWgsl !== undefined
      ? { fsSpecularOverrideWgsl: rewriteIn(custom.fsSpecularOverrideWgsl) }
      : {}),
    ...(custom.fsDirectLightingPreLoopWgsl !== undefined
      ? { fsDirectLightingPreLoopWgsl: rewriteIn(custom.fsDirectLightingPreLoopWgsl) }
      : {}),
    ...(custom.fsDirectLightingDeltaWgsl !== undefined
      ? { fsDirectLightingDeltaWgsl: rewriteIn(custom.fsDirectLightingDeltaWgsl) }
      : {}),
    ...(custom.fsIndirectLightingWgsl !== undefined
      ? { fsIndirectLightingWgsl: rewriteIn(custom.fsIndirectLightingWgsl) }
      : {}),
    ...(custom.fsFinishLightingWgsl !== undefined
      ? { fsFinishLightingWgsl: rewriteIn(custom.fsFinishLightingWgsl) }
      : {}),
    ...(fsShadow !== undefined ? { fsShadowWgsl: rewriteIn(fsShadow) } : {}),
    ...(custom.fsReturnWgsl !== undefined ? { fsReturnWgsl: rewriteIn(custom.fsReturnWgsl) } : {}),
  };
}

export function injectMeshUvInputs(vs: string, channels: readonly number[] | undefined): string {
  if (!channels?.length) return vs;
  const fields = channels.map((k) => `  @location(${5 + k}) _fx_mesh_uv${k}: vec2<f32>,`);
  return vs.replace('fn vs_main(', `fn vs_main(\n${fields.join('\n')}`);
}

export function buildStandardVertexWgsl(
  skinned: boolean,
  custom?: Kernel4BglCustomSurfaceOptions,
  opaqueInputs?: { readonly uv: boolean; readonly gradient: boolean },
): string {
  let vs = injectMeshUvInputs(
    kernelPbrVertex(skinned, true, custom?.passVertexIndex === true, opaqueInputs),
    custom?.meshUvChannels,
  );
  if (custom?.vsDeformWgsl !== undefined && custom.vsDeformWgsl.length > 0) {
    const matExpr = skinned ? 'skin_mat' : 'obj.world';
    vs = vs
      .replace(
        `  let wp = ${matExpr} * vec4<f32>(pos, 1.0);`,
        `  var local_pos = pos;\n  var local_n = normal;\n${custom.vsDeformWgsl}\n  let wp = ${matExpr} * vec4<f32>(local_pos, 1.0);`,
      )
      .replace(
        '  let wn = (cross(c1, c2) * normal.x + cross(c2, c0) * normal.y + cross(c0, c1) * normal.z) * det_sign;',
        '  let wn = (cross(c1, c2) * local_n.x + cross(c2, c0) * local_n.y + cross(c0, c1) * local_n.z) * det_sign;',
      );
  }
  const localExpr =
    custom?.vsDeformWgsl !== undefined && custom.vsDeformWgsl.length > 0 ? 'local_pos' : 'pos';
  // Pack per-object flat flags (recv_shadow, light_channels, lod_fade, obj_idx) into one vec4<u32> slot
  // so built-in VsOut uses 10 locations (0..9), leaving 6 full locations (10..15) under WebGPU's 16 limit.
  const extraOutFields: string[] = [];
  const extraOutAssigns: string[] = [];
  if (!opaqueInputs) {
    extraOutFields.push('  @location(7) local_pos: vec3<f32>,');
    extraOutAssigns.push(`  out.local_pos = ${localExpr};`);
  }
  const customXY = custom?.customObjectParamsXY === true;
  const lightChannelsExpr = customXY ? '0xffffffffu' : '~bitcast<u32>(obj.params1.y)';
  const lodFadeBitsExpr = customXY ? '0u' : 'bitcast<u32>(obj.params1.x)';
  extraOutFields.push('  @location(8) @interpolate(flat) obj_meta: vec4<u32>,');
  extraOutAssigns.push(
    `  out.obj_meta = vec4<u32>(select(0u, 1u, obj.params1.z > -0.5 && obj.params1.z < 1.5), ${lightChannelsExpr}, ${lodFadeBitsExpr}, s_instance_rows[inst]);`,
  );
  if (!opaqueInputs) {
    extraOutFields.push('  @location(9) v_alpha: f32,');
    extraOutAssigns.push(
      '  out.v_alpha = select(1.0, select(1.0, saturate(tangent.w - 3.0), tangent.w >= 2.5), has_vcolor);',
    );
  }
  let nextLoc = 10;
  if (custom?.extraVaryings !== undefined && custom.extraVaryings.length > 0) {
    for (let i = 0; i < custom.extraVaryings.length; i++) {
      const v = custom.extraVaryings[i] as Kernel4BglCustomVarying;
      const interp = v.interpolate !== undefined ? ` @interpolate(${v.interpolate})` : '';
      extraOutFields.push(
        CORE_WGSL_ASSETS['core/passes/interp']
          .replaceAll('__FX_TPL_0__', String(nextLoc++))
          .replaceAll('__FX_TPL_1__', String(interp))
          .replaceAll('__FX_TPL_2__', String(v.name))
          .replaceAll('__FX_TPL_3__', String(v.type)),
      );
    }
  }
  if (custom?.vsExtraVaryingsWgsl !== undefined && custom.vsExtraVaryingsWgsl.length > 0) {
    extraOutAssigns.push(custom.vsExtraVaryingsWgsl);
  }
  if (custom?.vsClipOverrideWgsl !== undefined && custom.vsClipOverrideWgsl.length > 0) {
    extraOutAssigns.push(custom.vsClipOverrideWgsl);
  }
  vs = vs
    .replace(
      '\n};',
      CORE_WGSL_ASSETS['core/passes/build-standard-vertex'].replaceAll(
        '__FX_TPL_0__',
        extraOutFields.join('\n'),
      ),
    )
    .replace('  return out;\n}', `${extraOutAssigns.join('\n')}\n  return out;\n}`);
  return vs;
}

export const KERNEL_WGSL_SPECULAR_AA = SPECULAR_AA_WGSL.replace(
  /^\s*#define_import_path\s+[^\n]*\n?/,
  '',
);

export const KERNEL_WGSL_STANDARD_GBUFFER = STANDARD_GBUFFER_WGSL.replace(
  /^\s*#define_import_path\s+[^\n]*\n?/,
  '',
);

export const KERNEL_WGSL_ALPHA_HASH = ALPHA_HASH_WGSL;

export const KERNEL_WGSL_LOD_COVERAGE = CORE_WGSL_ASSETS['core/passes/lod-coverage'];

function composeDirectLightingWgsl(
  custom?: Kernel4BglCustomSurfaceOptions,
  forwardScreenMode: KernelForwardScreenMode = 'none',
  standardPbrOnly = false,
  passLighting = false,
  defaultOpaque = false,
): string {
  const allowBacklitDirectLighting = custom?.allowBacklitDirectLighting === true;
  const mixedF0Override = !!custom?.fsSpecularOverrideWgsl;
  const separateSheen = !standardPbrOnly && !!custom?.fsFinishLightingWgsl;
  let directLightingWgsl =
    !separateSheen &&
    !custom?.fsDirectLightingPreLoopWgsl &&
    !custom?.fsDirectLightingDeltaWgsl &&
    forwardScreenMode === 'none' &&
    !passLighting &&
    !mixedF0Override &&
    !defaultOpaque &&
    !allowBacklitDirectLighting
      ? getDefaultDirectLighting(standardPbrOnly)
      : kernelPbrDirectLighting(true, true, true, true, {
          typedShadowArrays: true,
          ltcLuts: true,
          forwardScreenMode,
          solarTransmittance: true,
          standardPbrOnly,
          passLighting,
          defaultOpaque,
          mixedF0Override,
          preLoopWgsl: custom?.fsDirectLightingPreLoopWgsl,
          directDeltaWgsl: custom?.fsDirectLightingDeltaWgsl,
          separateSheen,
          allowBacklitDirectLighting,
        });
  if (mixedF0Override) {
    directLightingWgsl = directLightingWgsl
      .replace('  let f0_dielectric =', '  var f0_dielectric =')
      .replace('  let dielectric_f90 =', '  var dielectric_f90 =')
      .replace('  let spec_f90 =', '  var spec_f90 =')
      .replace('  let f0 =', '  var f0 =')
      .replace('  let clearcoat =', '  var clearcoat =')
      .replace('  let cc_rough =', '  var cc_rough =')
      .replace('  let sheen =', '  var sheen =')
      .replace('  let sheen_rough =', '  var sheen_rough =')
      .replace('  let sheen_color =', '  var sheen_color =')
      .replace('  let anisotropy =', '  var anisotropy =')
      .replace('  var dir_shadow =', `${custom.fsSpecularOverrideWgsl}\n  var dir_shadow =`);
  }
  if (custom?.lightsOverrideExtraSlot !== undefined) {
    directLightingWgsl = directLightingWgsl.replaceAll(
      'in.obj_meta.y',
      `(bitcast<u32>(u_mat.extra[${custom.lightsOverrideExtraSlot + 1}].w) & 0x007fffffu)`,
    );
  }
  return directLightingWgsl;
}

function standardPbrFragmentAlphaWgsl(
  noDiscard: boolean,
  skipAlphaClip = false,
  opaqueSurface = false,
): string {
  if (noDiscard) {
    return CORE_WGSL_ASSETS['core/standard-pbr-fragment-alpha'];
  }
  if (skipAlphaClip) {
    if (opaqueSurface) {
      return /* wgsl */ `
  const is_transparent = false;
  let is_no_blending = (mat_flags & 2048u) != 0u;
  if (!is_no_blending) {
    alpha = 1.0;
  }`;
    }
    return /* wgsl */ `
  let is_transparent = (mat_flags & 1u) != 0u;
  let is_no_blending = (mat_flags & 2048u) != 0u;
  if (!is_transparent && !is_no_blending) {
    alpha = 1.0;
  }`;
  }
  if (opaqueSurface) {
    return CORE_WGSL_ASSETS['core/is-no-blending'].replace(
      'let is_transparent = (mat_flags & 1u) != 0u;',
      'const is_transparent = false;',
    );
  }
  return CORE_WGSL_ASSETS['core/is-no-blending'];
}

function buildStandardPbrEnvLightExprs(custom: Kernel4BglCustomSurfaceOptions | undefined): {
  readonly useMatEnv: boolean;
  readonly envTexIdent: string;
  readonly envMetaExpr: string;
  readonly skyColorIntExpr: string;
  readonly groundColorExpr: string;
  readonly hemiDirExpr: string;
  readonly skyIrrOnlyExpr: string;
} {
  const useMatEnv = custom?.useMaterialEnvCube === true;
  const loSlot = custom?.lightsOverrideExtraSlot;
  return {
    useMatEnv,
    envTexIdent: useMatEnv ? 't_mat_env_cube' : 't_env_cube',
    envMetaExpr: useMatEnv ? 'u_mat.extra[0]' : 'u_view.env_meta',
    skyColorIntExpr: loSlot !== undefined ? `u_mat.extra[${loSlot}]` : 'u_view.sky_color_intensity',
    groundColorExpr:
      loSlot !== undefined ? `u_mat.extra[${loSlot + 1}].rgb` : 'u_view.ground_color_bias.rgb',
    hemiDirExpr:
      loSlot !== undefined
        ? `  let hemi_dir = u_mat.extra[${loSlot + 2}].xyz;
  let hemi_len = length(hemi_dir);
  let hemi_up = select(vec3<f32>(0.0, 1.0, 0.0), hemi_dir / hemi_len, hemi_len > 1e-4);`
        : '  let hemi_up = u_view.fog_params2.yzw;',
    skyIrrOnlyExpr: loSlot !== undefined ? 'true' : '((u_view.view_flags.x & 256u) != 0u)',
  };
}

function buildStandardPbrUnlitTailWgsl(
  skipTransparentAerial: boolean,
  unfoggedOpaque: boolean,
  forceInlineFogAndAerial = false,
): string {
  const aerialWgsl = skipTransparentAerial
    ? '  let unlit_air = unlit_raw;'
    : forceInlineFogAndAerial
      ? '  var unlit_air = unlit_raw;\n  if (!skip_fog) {\n    unlit_air = apply_transparent_aerial(unlit_raw, in.world_pos, is_additive);\n  }'
      : CORE_WGSL_ASSETS['core/aerial'];
  const opaqueFogExpr = unfoggedOpaque
    ? 'true'
    : forceInlineFogAndAerial
      ? 'false'
      : `((u_view.view_flags.x & ${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u) != 0u)`;
  return CORE_WGSL_ASSETS['core/opaque-fog-expr']
    .replaceAll('__FX_TPL_0__', String(aerialWgsl))
    .replaceAll('__FX_TPL_1__', String(opaqueFogExpr));
}

function buildStandardPbrForwardScreenSetupWgsl(
  forwardScreenMode: KernelForwardScreenMode,
): string {
  if (forwardScreenMode === 'route-a') {
    return CORE_WGSL_ASSETS['core/forward-screen-mode-build-standard-pbr-forward-scree'];
  }
  if (forwardScreenMode === 'route-b') {
    return CORE_WGSL_ASSETS['core/forward-screen-mode-world-pos'];
  }
  return '';
}

function buildStandardPbrForwardExtrasWgsl(
  forwardExtras: boolean,
  opaqueOnly: boolean,
  forwardScreenMode: KernelForwardScreenMode,
  standardPbrOnly: boolean,
  passVariant: boolean,
  opaqueSurface = false,
  inlineSsr = true,
): string {
  const screenAoStmt =
    forwardScreenMode !== 'none'
      ? '  ao = ao * _fsd_ao;'
      : forwardExtras
        ? CORE_WGSL_ASSETS['core/screen-ao-stmt-forward-extras']
        : '';
  if (!forwardExtras || !inlineSsr) {
    return `${screenAoStmt}\n  let _lumen_tr_gi = vec4<f32>(0.0);\n  let ssr_hit = vec4<f32>(0.0);`;
  }
  const ssrRoughExpr = standardPbrOnly
    ? 'roughness'
    : 'mix(roughness, max(cc_rough, 0.045), clearcoat)';
  const allowSsr = forwardSsrGuard(passVariant);
  const ssrSetup =
    opaqueOnly || opaqueSurface
      ? `  let _lumen_tr_gi = vec4<f32>(0.0);
  var ssr_hit = vec4<f32>(0.0);
  let _ssr_rough = ${ssrRoughExpr};
  if (${allowSsr}u_view.ssr_params.x > 0.5 && _ssr_rough < u_view.ssr_params.w) {
    let ssr_r = normalize(reflect(-v, n));
    let _ssr_vp = u_view.ssr_prev_view_proj;
    let _ssr_p = u_view.ssr_params;`
      : CORE_WGSL_ASSETS['core/screen-ao-stmt-subsurface']
          .replaceAll('__FX_TPL_1__', ssrRoughExpr)
          .replaceAll('__FX_ALLOW_SSR__', allowSsr);
  return CORE_WGSL_ASSETS['core/screen-ao-stmt-trace']
    .replaceAll('__FX_TPL_0__', screenAoStmt)
    .replaceAll('__FX_TPL_1__', ssrSetup);
}

function buildStandardIndirectHook(hook: string | undefined): string {
  if (!hook) return '';
  return `  var indirect_diffuse = sky_light.diffuse;
  var indirect_specular = sky_light.specular;
  ${hook}
  sky_light = KernelIblLighting(indirect_diffuse, indirect_specular);`;
}

function resolveStandardPbrLightingLib(
  pointShadow: boolean,
  ltcManualBilinear: boolean,
  standardPbrOnly = false,
  passShadowFilter = false,
): string {
  if (!passShadowFilter && pointShadow && !ltcManualBilinear) {
    return getDefaultPbrLighting(standardPbrOnly);
  }
  return kernelPbrLighting('textureSampleCompareLevel', {
    typedShadowArrays: true,
    pointShadow,
    ltcManualBilinear,
    ltcSamplerIdent: 's_env_cube',
    standardPbrOnly,
    passShadowFilter,
  });
}

function resolveForwardScreenMode(
  custom: Kernel4BglCustomSurfaceOptions | undefined,
  fsName: string,
): KernelForwardScreenMode {
  if (custom?.forwardScreenMode !== undefined) return custom.forwardScreenMode;
  if (fsName === 'fs_forward_sun_shadow') return 'route-a';
  if (fsName === 'fs_forward_screen') return 'route-b';
  return 'none';
}

function resolveTranslucencyGiWgsl(
  opaqueOnly: boolean,
  forwardExtras: boolean,
  opaqueSurface: boolean,
  lumenTranslucencyMode?: 'full' | 'gi-only' | 'none',
): string {
  const mode: 'full' | 'gi-only' | 'none' =
    lumenTranslucencyMode ??
    (opaqueOnly || !forwardExtras ? 'none' : opaqueSurface ? 'gi-only' : 'full');
  if (mode === 'none') {
    return opaqueOnly ? '' : KERNEL_LUMEN_TRANSLUCENCY_GI_DISABLED_WGSL;
  }
  if (!forwardExtras) {
    return KERNEL_LUMEN_TRANSLUCENCY_GI_DISABLED_WGSL;
  }
  return mode === 'gi-only'
    ? KERNEL_LUMEN_TRANSLUCENCY_GI_ONLY_WGSL
    : KERNEL_LUMEN_TRANSLUCENCY_GI_WGSL;
}

function resolveInlineSsrAndVolFogWgsl(
  isUnlitOnly: boolean,
  opaqueOnly: boolean,
  forwardExtras: boolean,
  unfoggedOpaque: boolean,
  opaqueSurface: boolean,
  inlineSsr: boolean,
  lumenTranslucencyMode?: 'full' | 'gi-only' | 'none',
): string {
  const translucencyGi = resolveTranslucencyGiWgsl(
    opaqueOnly,
    forwardExtras,
    opaqueSurface,
    lumenTranslucencyMode,
  );
  const volFog3d =
    opaqueOnly || !forwardExtras || (unfoggedOpaque && opaqueSurface)
      ? KERNEL_VOLUMETRIC_FOG_3D_DISABLED_WGSL
      : KERNEL_VOLUMETRIC_FOG_3D_WGSL;
  if (isUnlitOnly && !forwardExtras) return volFog3d;
  const ssrLib =
    forwardExtras && inlineSsr
      ? kernelWgslInlineSsrHelper('s_env_cube')
      : CORE_WGSL_ASSETS['core/passes/inline-ssr-helper'];
  return `${ssrLib}\n${translucencyGi}\n${volFog3d}`;
}

function buildStandardPbrPreambles(
  isUnlitOnly: boolean,
  opaqueOnly: boolean,
  forwardExtras: boolean,
  pointShadow: boolean,
  ltcManualBilinear: boolean,
  forwardScreenMode: KernelForwardScreenMode,
  unfoggedOpaque: boolean,
  standardPbrOnly = false,
  passShadowFilter = false,
  forceInlineFogAndAerial = false,
  opaqueSurface = false,
  lumenTranslucencyMode?: 'full' | 'gi-only' | 'none',
  inlineSsr = true,
  reflectionProbes = true,
): {
  readonly iblCompPreamble: string;
  readonly pbrPreamble: string;
  readonly forwardExtrasBindings: string;
  readonly inlineSsrHelperWgsl: string;
  readonly opaqueFogExpr: string;
} {
  const reflectionProbesWgsl =
    forwardExtras && reflectionProbes
      ? KERNEL_REFLECTION_PROBE_ARRAY_WGSL
      : KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL;
  const pbrLightingWgsl = resolveStandardPbrLightingLib(
    pointShadow,
    ltcManualBilinear,
    standardPbrOnly,
    passShadowFilter,
  );
  const forwardScreenHelpersWgsl =
    forwardScreenMode === 'route-b' ? `${WGSL_FORWARD_SCREEN_DATA_BASEPASS_HELPERS}\n` : '';
  const transmissionWgsl = standardPbrOnly ? '' : `${getKernelStandardTransmissionWgsl()}\n`;
  const pbrPreamble = isUnlitOnly
    ? `${KERNEL_CLUSTER_LOOKUP_WGSL}\n`
    : `${pbrLightingWgsl}\n${passShadowFilter ? FORWARD_CAPTURE_FUNCS_WGSL : KERNEL_PLANAR_REFLECTION_FUNCS_WGSL}\n${KERNEL_CLUSTER_LOOKUP_WGSL}\n${reflectionProbesWgsl}\n${transmissionWgsl}${forwardScreenHelpersWgsl}`;
  const iblCompPreamble = isUnlitOnly ? '' : `${KERNEL_WGSL_IBL_ENERGY_COMP}\n`;
  const forwardExtrasBindings = forwardExtras
    ? CORE_WGSL_ASSETS['core/passes/forward-extras-bindings']
    : '';
  const inlineSsrHelperWgsl = resolveInlineSsrAndVolFogWgsl(
    isUnlitOnly,
    opaqueOnly,
    forwardExtras,
    unfoggedOpaque,
    opaqueSurface,
    inlineSsr,
    lumenTranslucencyMode,
  );
  const opaqueFogExpr = unfoggedOpaque
    ? 'true'
    : forceInlineFogAndAerial
      ? 'false'
      : `((u_view.view_flags.x & ${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u) != 0u)`;
  return {
    iblCompPreamble,
    pbrPreamble,
    forwardExtrasBindings,
    inlineSsrHelperWgsl,
    opaqueFogExpr,
  };
}

function buildStandardPbrCustomHooks(custom: Kernel4BglCustomSurfaceOptions | undefined): {
  readonly helpers: string;
  readonly surfaceHook: string;
  readonly hasFinishHook: boolean;
  readonly hasIndirectHook: boolean;
} {
  return {
    helpers:
      custom?.helperWgsl !== undefined && custom.helperWgsl.length > 0
        ? `${custom.helperWgsl}\n`
        : '',
    surfaceHook:
      custom?.fsSurfaceWgsl !== undefined && custom.fsSurfaceWgsl.length > 0
        ? `\n${custom.fsSurfaceWgsl}\n`
        : '',
    hasFinishHook:
      custom?.fsFinishLightingWgsl !== undefined && custom.fsFinishLightingWgsl.length > 0,
    hasIndirectHook:
      custom?.fsIndirectLightingWgsl !== undefined && custom.fsIndirectLightingWgsl.length > 0,
  };
}

function resolveCustomNormalDecodeWgsl(skipNormal: boolean, skipBump: boolean): string {
  if (skipNormal) return '';
  if (skipBump) {
    return [
      '  if ((mat_flags & 4u) != 0u) {',
      '    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, sample_duv_dx, sample_duv_dy, eff_front);',
      '  }',
    ].join('\n');
  }
  return [
    '  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, sample_uv, sample_duv_dx, sample_duv_dy).r;',
    '  let _bump_hx = textureSampleGrad(t_normal, s_albedo, sample_uv + sample_duv_dx, sample_duv_dx, sample_duv_dy).r;',
    '  let _bump_hy = textureSampleGrad(t_normal, s_albedo, sample_uv + sample_duv_dy, sample_duv_dx, sample_duv_dy).r;',
    '  let _bump_n = perturbBumpNormal(in.world_pos, geom_n, u_mat.physical2.w * vec2<f32>(_bump_hx - _bump_h0, _bump_hy - _bump_h0), select(-1.0, 1.0, eff_front));',
    '  if ((mat_flags & 4u) != 0u) {',
    '    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, sample_duv_dx, sample_duv_dy, eff_front);',
    '  } else if ((mat_flags & 16384u) != 0u) {',
    '    n = _bump_n;',
    '  }',
  ].join('\n');
}

function resolveCustomOcclusionReadWgsl(skipOcclusion: boolean): string {
  if (skipOcclusion) {
    return ['  let occ_tex = 1.0;', '  let eff_tex_a = tex.a;'].join('\n');
  }
  return [
    '  let occ_tex_raw = sample_material_tex_biased(t_occlusion, s_albedo, sample_uv, surface_mip_bias);',
    '  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);',
    '  let alpha_ch = (mat_flags >> 16u) & 3u;',
    '  let ind_alpha = select(',
    '    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),',
    '    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),',
    '    alpha_ch >= 2u,',
    '  );',
    '  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);',
  ].join('\n');
}

function resolveCustomStandardPbrReads(custom: Kernel4BglCustomSurfaceOptions) {
  const hasCustomGroup1 = custom.customGroup1BindingsWgsl !== undefined;
  const skip = custom.skipStdSamples;
  const skipAlbedo = hasCustomGroup1 || skip?.albedo === true;
  const skipNormal = hasCustomGroup1 || skip?.normal === true;
  const skipBump = skipNormal || skip?.bump === true;
  const skipMetallicRoughness = hasCustomGroup1 || skip?.mr === true;
  const skipOcclusion = hasCustomGroup1 || skip?.occlusion === true;
  const skipEmissive = hasCustomGroup1 || skip?.emissive === true;
  return {
    albedoWgsl: skipAlbedo
      ? '  let tex = vec4<f32>(1.0);'
      : '  let tex = sample_material_tex_biased(t_albedo, s_albedo, sample_uv, surface_mip_bias);',
    normalReadWgsl: skipNormal
      ? '  let n_sample_raw = vec3<f32>(0.5, 0.5, 1.0);'
      : '  let n_sample_raw = sample_material_tex_biased(t_normal, s_albedo, sample_uv, surface_mip_bias).xyz;',
    metallicRoughnessWgsl: skipMetallicRoughness
      ? '  let mr_tex = vec4<f32>(1.0);'
      : '  let mr_tex = sample_material_tex_biased(t_metallic_roughness, s_albedo, sample_uv, surface_mip_bias);',
    occlusionWgsl: resolveCustomOcclusionReadWgsl(skipOcclusion),
    emissiveWgsl: skipEmissive
      ? '  let emissive_tex = vec3<f32>(0.0);'
      : '  let emissive_tex = sample_material_tex_biased(t_emissive, s_albedo, sample_uv, surface_mip_bias).rgb;',
    bumpAndDecodeWgsl: resolveCustomNormalDecodeWgsl(skipNormal, skipBump),
  };
}

function hasCustomStandardPbrHead(custom: Kernel4BglCustomSurfaceOptions | undefined): boolean {
  return (
    custom !== undefined &&
    (custom.customGroup1BindingsWgsl !== undefined ||
      custom.skipStdSamples?.bump === true ||
      custom.fsOutputPreambleWgsl !== undefined ||
      custom.fsReturnTypeWgsl !== undefined)
  );
}

// The view selector rejects compact GBuffer emulation. Both material heads
// must use the same condition, including the dynamic fallback.
const forwardQuantization = `  if (!/*__FX_SIMPLE_VIEW__*/false && (u_view.view_flags.x & 1024u) != 0u) {
    // UE Default Lit GBuffer A-D quantization (10-bit normal + 8-bit base/roughness/metallic/AO).
    let qn_u = round(saturate(n * 0.5 + vec3<f32>(0.5)) * 1023.0);
    n = normalize(qn_u * (2.0 / 1023.0) - vec3<f32>(1.0));
    base = round(saturate(base) * 255.0) * (1.0 / 255.0);
    roughness = max(round(roughness * 255.0) * (1.0 / 255.0), 0.045);
    metallic = round(metallic * 255.0) * (1.0 / 255.0);
    ao = round(ao * 255.0) * (1.0 / 255.0);
  }`;

function metallicExpression(
  options: Pick<KernelUniformPbrOptions, 'standardPbrOnly' | 'nonMetal'> | undefined,
  uniform: 'u_mat' | 'u_draw',
): string {
  return options?.standardPbrOnly && options.nonMetal
    ? '0.0'
    : `saturate(${uniform}.pbr_params.y * mr_tex.b)`;
}

function resolveStandardPbrTemplateWgsl(
  custom: Kernel4BglCustomSurfaceOptions | undefined,
  stdSampleBlock: string,
  stdNormalBlock: string,
  uvSetup: string,
  flatShading: boolean | undefined,
  defaultOpaque: boolean,
  specularAa: boolean,
): string {
  const basis = standardNormalBasis(flatShading, 'mat_flags', defaultOpaque);
  const spread = standardNormalSpread(flatShading, 'unitNormalSpread(geom_n)', specularAa);
  if (!hasCustomStandardPbrHead(custom) || custom === undefined) {
    return CORE_WGSL_ASSETS['core/passes/std-normal-block']
      .replaceAll('__FX_METALLIC__', metallicExpression(custom, 'u_mat'))
      .replaceAll('__FX_FORWARD_QUANTIZE__', forwardQuantization)
      .replaceAll(
        '__FX_SCENE_BASE__',
        defaultOpaque
          ? '  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb;'
          : `  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  var alpha = saturate(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a);
  var alpha_cutoff = u_mat.pbr_params.z;`,
      )
      .replaceAll(
        '__FX_OUTPUT_FLAGS__',
        defaultOpaque
          ? ''
          : `  let is_premul = (mat_flags & 1024u) != 0u;
  let is_additive = (mat_flags & 8192u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;`,
      )
      .replaceAll('__FX_TPL_24__', String(stdSampleBlock))
      .replaceAll('__FX_TPL_25__', String(stdNormalBlock))
      .replaceAll('__FX_TPL_26__', uvSetup)
      .replaceAll('__FX_TPL_27__', basis)
      .replaceAll('__FX_TPL_28__', spread);
  }
  const reads = resolveCustomStandardPbrReads(custom);
  const outputPreamble = custom.fsOutputPreambleWgsl ?? '';
  const returnType = custom.fsReturnTypeWgsl ?? '@location(0) vec4<f32>';
  return [
    '',
    'const PI: f32 = 3.141592654;',
    '',
    '__FX_TPL_0__',
    '__FX_TPL_1__',
    '@group(2) @binding(5) var t_env_cube: texture_cube<f32>;',
    '@group(2) @binding(6) var s_env_cube: sampler;',
    '@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;',
    '@group(2) @binding(16) var<storage, read> s_cluster_data: array<u32>;__FX_TPL_2__',
    '@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;',
    '',
    '__FX_TPL_3____FX_TPL_4__',
    '',
    '__FX_TPL_5____FX_TPL_6____FX_TPL_7____FX_TPL_8__',
    '__FX_TPL_9__',
    '',
    '__FX_TPL_10__',
    '__FX_TPL_11__',
    '',
    '__FX_TPL_12__',
    '__FX_TPL_13__',
    '',
    '__FX_TPL_14__',
    '',
    '__FX_TPL_15__',
    '',
    '__FX_TPL_16__',
    '',
    '__FX_TPL_17__',
    '',
    '__FX_TPL_18__',
    '',
    '__FX_TPL_19__',
    outputPreamble,
    '@fragment',
    `fn __FX_TPL_20__(in: VsOut, @builtin(front_facing) is_front: bool) -> ${returnType} {`,
    '  let mat_uv = transform_mat_uv(in.uv);',
    '  let dpos_dx = dpdx(in.world_pos);',
    '  let dpos_dy = dpdy(in.world_pos);',
    '  let duv_dx = dpdx(mat_uv);',
    '  let duv_dy = dpdy(mat_uv);',
    '  let mat_flags = u32(u_mat.pbr_params.w + 0.5);',
    '  let flip_y = (mat_flags & 16u) != 0u;',
    '  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), flip_y);',
    '  let sample_duv_dx = select(duv_dx, vec2<f32>(duv_dx.x, -duv_dx.y), flip_y);',
    '  let sample_duv_dy = select(duv_dy, vec2<f32>(duv_dy.x, -duv_dy.y), flip_y);',
    '  let surface_mip_bias = bitcast<f32>(u_view.view_flags.z);',
    reads.albedoWgsl,
    reads.normalReadWgsl,
    reads.metallicRoughnessWgsl,
    reads.occlusionWgsl,
    reads.emissiveWgsl,
    '  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);',
    '  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);',
    '  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;',
    '  var alpha = saturate(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a);',
    '  var alpha_cutoff = u_mat.pbr_params.z;',
    basis,
    '  var n = geom_n;',
    reads.bumpAndDecodeWgsl,
    `  let normal_spread = ${spread};`,
    '  var roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * mr_tex.g, 0.045), normal_spread), 0.045, 1.0);',
    '  var metallic = saturate(u_mat.pbr_params.y * mr_tex.b);',
    '__FX_STANDARD_SPECULAR__',
    '  var ao = mix(1.0, occ_tex, u_mat.emissive_occ.w);',
    forwardQuantization,
    '  var emissive = u_mat.emissive_occ.rgb * emissive_tex;__FX_TPL_21____FX_TPL_22__',
    '  let is_premul = (mat_flags & 1024u) != 0u;',
    '  let is_additive = (mat_flags & 8192u) != 0u;',
    '  let skip_fog = (mat_flags & 64u) != 0u;__FX_TPL_23__',
  ].join('\n');
}

function resolveStandardPbrReturnStatement(
  custom: Kernel4BglCustomSurfaceOptions | undefined,
): string {
  if (custom?.fsReturnWgsl !== undefined && custom.fsReturnWgsl.length > 0) {
    return custom.fsReturnWgsl;
  }
  return '  return vec4<f32>(lit_out, direct_out.a);';
}

function resolveStandardPbrDiscardFlags(
  custom: Kernel4BglCustomSurfaceOptions | undefined,
  noDiscard: boolean,
) {
  const writesFragDepth = custom?.fsWritesFragDepth === true;
  const skipDiscard = noDiscard || (custom?.opaqueNoDiscard === true && !writesFragDepth);
  const skipAlphaClip = custom?.skipAlphaClip === true;
  return {
    skipDiscard,
    skipAlphaClip,
    omitBuiltInDiscards: skipDiscard || skipAlphaClip,
  };
}

function standardSamplingHelpers(
  reads: ReturnType<typeof buildStandardPbrSampleBlocks>,
  material: 'u_draw' | 'u_mat',
  customReads: boolean,
) {
  return {
    uv:
      customReads || reads.uv
        ? kernelWgslTransformUv(
            material,
            material === 'u_draw' ? 'fb_transform_uv' : 'transform_mat_uv',
          )
        : '',
    biased: customReads || reads.sample ? KERNEL_SAMPLE_MATERIAL_BIASED_WGSL : '',
    normal: reads.skipNormal
      ? reads.gradient
        ? TBN_NORMAL_BUMP_WGSL
        : ''
      : KERNEL_WGSL_PERTURB_NORMAL_ARB,
  };
}

function resolveStandardPbrPass(
  custom: ReturnType<typeof packCustomSurfaceOptions>,
  noDiscard: boolean,
  requestVariant: boolean,
) {
  const { skipDiscard, skipAlphaClip, omitBuiltInDiscards } = resolveStandardPbrDiscardFlags(
    custom,
    noDiscard,
  );
  const forceInlineFogAndAerial = custom?.forceInlineFogAndAerial === true;
  const skipTransparentAerial =
    !forceInlineFogAndAerial && (skipDiscard || custom?.noTransparentAerial === true);
  const pointShadow = custom?.pointShadow !== false;
  const ltcManualBilinear = custom?.ltcManualBilinear === true;
  const unfoggedOpaque = custom?.unfoggedOpaque === true;
  const vsName = custom?.vertexEntryPoint ?? 'vs_main';
  const fsName = custom?.fragmentEntryPoint ?? 'fs_main';
  const forwardScreenMode = resolveForwardScreenMode(custom, fsName);
  const passShadowFilter = requestVariant && forwardScreenMode === 'none' && !custom?.unlit;
  return {
    skipDiscard,
    skipAlphaClip,
    omitBuiltInDiscards,
    forceInlineFogAndAerial,
    skipTransparentAerial,
    pointShadow,
    ltcManualBilinear,
    unfoggedOpaque,
    vsName,
    fsName,
    forwardScreenMode,
    passShadowFilter,
  };
}

function buildLitAerialWgsl(
  skipTransparentAerial: boolean,
  forceInlineFogAndAerial: boolean,
): string {
  if (skipTransparentAerial) {
    return '  let lit_air = lit_raw;';
  }
  if (forceInlineFogAndAerial) {
    return '  var lit_air = lit_raw;\n  if (!skip_fog) {\n    lit_air = apply_transparent_aerial(lit_raw, in.world_pos, is_additive);\n  }';
  }
  return '  var lit_air = lit_raw;\n  if (is_transparent) {\n    lit_air = apply_transparent_aerial(lit_raw, in.world_pos, is_additive);\n  }';
}

function buildStandardPbrBindings(
  skinned: boolean,
  custom: ReturnType<typeof packCustomSurfaceOptions>,
  pointShadow: boolean,
  textureMask: number | undefined,
): string {
  const baseBindings = kernelPbrBindings(skinned, custom?.extraVec4Count, pointShadow);
  return textureMask === undefined
    ? applyCustomGroup1Wgsl(baseBindings, custom)
    : baseBindings.replace(
        CORE_WGSL_ASSETS['core/passes/bindings'],
        standardPbrTextureBindings(textureMask, false),
      );
}

function resolveStandardPbrOutputWgsl(
  defaultOpaque: boolean,
  hdrOnlyOutput: boolean,
  omitViewFog: boolean,
): string {
  if (defaultOpaque) {
    return `  if (!external_opaque_fog) {
    hdr = apply_view_fog(lit_air, in.world_pos, false);
  }
  let direct_out = kernel_encode_direct_output_rgba(kernel_sanitize_hdr(hdr), 1.0, u_view.direct_output_params, in.pos.xy);
  let lit_out = direct_out.rgb;`;
  }
  if (hdrOnlyOutput && omitViewFog) {
    return `  let lit_safe = select(kernel_sanitize_hdr(hdr), kernel_sanitize_signed_hdr(hdr), is_unlit);
  let direct_out = vec4<f32>(lit_safe, alpha);
  let lit_out = select(direct_out.rgb, direct_out.rgb * alpha, is_premul);`;
  }
  if (omitViewFog) {
    return CORE_WGSL_ASSETS['core/forward-material-output'].replace(
      / {2}if \(!skip_fog && \(is_transparent \|\| !external_opaque_fog\)\) \{[\s\S]*? {2}\}\n {2}if \(!skip_fog && is_transparent\) \{[\s\S]*? {2}\}\n/,
      '',
    );
  }
  return CORE_WGSL_ASSETS['core/forward-material-output'];
}

function resolveStandardPbrSurfaceDfgWgsl(mobileBrdf: boolean, standardPbrOnly: boolean): string {
  if (mobileBrdf) return 'mobile_env_dfg(roughness, ndotv)';
  return standardPbrOnly ? 'dfgFromTerms(shared_dfg)' : 'env_approximate_dfg(roughness, ndotv)';
}

function standardPbrShader(
  skinned: boolean,
  rawCustom?: Kernel4BglCustomSurfaceOptions,
  noDiscard = false,
  forwardExtras = rawCustom?.forwardExtras !== false,
  textureMask?: number,
  requestVariant = false,
  flatShading?: boolean,
  defaultOpaque = false,
  specularAa = true,
  mobileBrdf = false,
): SceneShaderSource {
  const custom = packCustomSurfaceOptions(rawCustom);
  const {
    skipDiscard,
    skipAlphaClip,
    omitBuiltInDiscards,
    forceInlineFogAndAerial,
    skipTransparentAerial,
    pointShadow,
    ltcManualBilinear,
    unfoggedOpaque,
    vsName,
    fsName,
    forwardScreenMode,
    passShadowFilter,
  } = resolveStandardPbrPass(custom, noDiscard, requestVariant);
  const bindings = buildStandardPbrBindings(skinned, custom, pointShadow, textureMask);
  const { helpers, surfaceHook, hasIndirectHook } = buildStandardPbrCustomHooks(custom);
  const standardPbrOnly = custom?.standardPbrOnly === true;
  const opaqueSurface = custom?.opaqueSurface === true;
  const inlineSsr = custom?.inlineSsr !== false;
  const reflectionProbes = custom?.reflectionProbes !== false;
  const hdrOnlyOutput = custom?.hdrOnlyOutput === true;
  const omitViewFog = unfoggedOpaque && opaqueSurface;
  const lumenTranslucencyMode = custom?.lumenTranslucencyMode;
  const reads = buildStandardPbrSampleBlocks(
    custom?.skipStdSamples,
    standardPbrOnly,
    textureMask,
    false,
    defaultOpaque,
  );
  const { uvSetup, stdSampleBlock, stdNormalBlock } = reads;
  const sampling = standardSamplingHelpers(reads, 'u_mat', textureMask === undefined);
  const vsWgsl = buildStandardVertexWgsl(skinned, custom, defaultOpaque ? reads : undefined);
  const directLightingWgsl = composeDirectLightingWgsl(
    custom,
    forwardScreenMode,
    standardPbrOnly,
    passShadowFilter,
    defaultOpaque,
  );
  const isUnlitOnly = custom?.unlit === true;

  const {
    useMatEnv,
    envTexIdent,
    envMetaExpr,
    skyColorIntExpr,
    groundColorExpr,
    hemiDirExpr,
    skyIrrOnlyExpr,
  } = buildStandardPbrEnvLightExprs(custom);
  const {
    iblCompPreamble,
    pbrPreamble,
    forwardExtrasBindings,
    inlineSsrHelperWgsl,
    opaqueFogExpr,
  } = buildStandardPbrPreambles(
    isUnlitOnly,
    skipDiscard,
    forwardExtras,
    pointShadow,
    ltcManualBilinear,
    forwardScreenMode,
    unfoggedOpaque,
    standardPbrOnly,
    passShadowFilter,
    forceInlineFogAndAerial,
    opaqueSurface,
    lumenTranslucencyMode,
    inlineSsr,
    reflectionProbes,
  );
  const namedVsWgsl =
    vsName === 'vs_main' ? vsWgsl : vsWgsl.replace('fn vs_main(', `fn ${vsName}(`);
  const forwardScreenSetupWgsl = buildStandardPbrForwardScreenSetupWgsl(forwardScreenMode);
  const iblSnip = buildStandardPbrIblSnippets(
    standardPbrOnly,
    hasIndirectHook,
    envTexIdent,
    skyColorIntExpr,
  );
  const body = resolveStandardPbrTemplateWgsl(
    custom,
    stdSampleBlock,
    stdNormalBlock,
    uvSetup,
    flatShading,
    defaultOpaque,
    specularAa,
  )
    .replaceAll(
      '__FX_STANDARD_SPECULAR__',
      standardPbrOnly ? '' : '  var specular_intensity = u_mat.physical2.z;',
    )
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll(
      '__FX_TPL_1__',
      standardPbrOnly ? bindings.replace('transmission0:', 'dielectric_f0_f90:') : bindings,
    )
    .replaceAll('__FX_TPL_2__', String(forwardExtrasBindings))
    .replaceAll('__FX_TPL_3__', String(helpers))
    .replaceAll('__FX_TPL_4__', String(namedVsWgsl))
    .replaceAll('__FX_TPL_5__', String(iblCompPreamble))
    .replaceAll('__FX_TPL_6__', String(pbrPreamble))
    .replaceAll('__FX_TPL_7__', String(inlineSsrHelperWgsl))
    .replaceAll(
      '__FX_TPL_8__',
      omitViewFog ? '' : String(kernelWgslApplyFog('u_view', 'apply_view_fog', true)),
    )
    .replaceAll(
      '__FX_TPL_9__',
      String(
        skipTransparentAerial
          ? ''
          : kernelWgslApplyTransparentAerial('u_view', 'apply_transparent_aerial'),
      ),
    )
    .replaceAll('__FX_TPL_10__', sampling.uv)
    .replaceAll('__FX_TPL_11__', sampling.biased)
    .replaceAll('__FX_TPL_12__', sampling.normal)
    .replaceAll('__FX_TPL_13__', hdrOnlyOutput ? '' : String(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE))
    .replaceAll('__FX_TPL_14__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_15__', String(omitBuiltInDiscards ? '' : KERNEL_WGSL_ALPHA_HASH))
    .replaceAll('__FX_TPL_16__', String(KERNEL_WGSL_SPECULAR_AA))
    .replaceAll('__FX_TPL_17__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_18__', String(omitBuiltInDiscards ? '' : KERNEL_WGSL_LOD_COVERAGE))
    .replaceAll('__FX_TPL_19__', String(KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES))
    .replaceAll('__FX_TPL_20__', String(fsName))
    .replaceAll('__FX_TPL_21__', String(surfaceHook))
    .replaceAll(
      '__FX_TPL_22__',
      defaultOpaque
        ? '\n  const is_transparent = false;'
        : standardPbrFragmentAlphaWgsl(skipDiscard, skipAlphaClip, opaqueSurface),
    )
    .replaceAll(
      '__FX_TPL_23__',
      String(
        isUnlitOnly
          ? buildStandardPbrUnlitTailWgsl(
              skipTransparentAerial,
              unfoggedOpaque,
              forceInlineFogAndAerial,
            )
          : CORE_WGSL_ASSETS['core/planar-refl-world-pos']
              .replaceAll(
                '__FX_SURFACE_DFG__',
                resolveStandardPbrSurfaceDfgWgsl(mobileBrdf, standardPbrOnly),
              )
              .replaceAll(
                '__FX_LIGHT_BEGIN__',
                defaultOpaque
                  ? `  let direct_exposure = u_view.camera_pos_exposure.w;
  var lit_raw: vec3<f32>;
  {`
                  : `  let is_unlit = (mat_flags & 8u) != 0u;
  let direct_flags = u32(max(u_view.direct_output_params.w, 0.0) + 0.5);
  let skip_direct_tm = (mat_flags & 262144u) != 0u && u_view.direct_output_params.x >= 0.5 && (direct_flags & 8u) != 0u;
  let direct_exposure = select(u_view.camera_pos_exposure.w, 1.0, skip_direct_tm);
  var lit_raw = base * direct_exposure;
  if (!is_unlit) {`,
              )
              .replaceAll(
                '__FX_OUTPUT__',
                resolveStandardPbrOutputWgsl(defaultOpaque, hdrOnlyOutput, omitViewFog),
              )
              .replaceAll('__FX_TPL_1__', String(forwardScreenSetupWgsl))
              .replaceAll('__FX_TPL_2__', String(directLightingWgsl))
              .replaceAll(
                '__FX_TPL_3__',
                String(
                  buildStandardPbrForwardExtrasWgsl(
                    forwardExtras,
                    skipDiscard,
                    forwardScreenMode,
                    standardPbrOnly,
                    passShadowFilter,
                    opaqueSurface,
                    inlineSsr,
                  ),
                ),
              )
              .replaceAll('__FX_TPL_4__', String(hemiDirExpr))
              .replaceAll('__FX_TPL_5__', String(groundColorExpr))
              .replaceAll('__FX_TPL_6__', String(skyColorIntExpr))
              .replaceAll('__FX_TPL_7__', String(envMetaExpr))
              .replaceAll(
                '__FX_TPL_8__',
                custom?.lightsOverrideExtraSlot === undefined
                  ? 'u_view.sky_color_intensity.w'
                  : `max(${skyColorIntExpr}.w, 0.0)`,
              )
              .replaceAll('__FX_TPL_9__', buildStandardIndirectHook(custom?.fsIndirectLightingWgsl))
              .replaceAll('__FX_TPL_10__', String(skyIrrOnlyExpr))
              .replaceAll(
                '__FX_TPL_11__',
                String(buildStandardPbrReflectionSetupWgsl(standardPbrOnly, useMatEnv)),
              )
              .replaceAll('__FX_TPL_12__', String(envMetaExpr))
              .replaceAll('__FX_TPL_13__', String(envMetaExpr))
              .replaceAll('__FX_TPL_14__', String(envMetaExpr))
              .replaceAll('__FX_TPL_15__', String(envMetaExpr))
              .replaceAll('__FX_TPL_16__', String(envTexIdent))
              .replaceAll('__FX_TPL_17__', String(envTexIdent))
              .replaceAll('__FX_TPL_18__', String(envMetaExpr))
              .replaceAll('__FX_TPL_20__', String(iblSnip.envCcSample))
              .replaceAll('__FX_TPL_21__', String(skyColorIntExpr))
              .replaceAll('__FX_TPL_23__', String(iblSnip.solidCcAssign))
              .replaceAll(
                '__FX_TPL_25__',
                String(
                  buildStandardPbrPhysicalFinishWgsl(
                    standardPbrOnly,
                    skyIrrOnlyExpr,
                    custom?.fsFinishLightingWgsl,
                  ),
                ),
              )
              .replaceAll(
                '__FX_TPL_26__',
                buildLitAerialWgsl(skipTransparentAerial, forceInlineFogAndAerial),
              )
              .replaceAll(
                '__FX_OPAQUE_FOG__',
                unfoggedOpaque ? 'true' : `/*__FX_SIMPLE_VIEW__*/false || ${opaqueFogExpr}`,
              )
              .replaceAll('__FX_TPL_28__', String(iblSnip.baseDiffExpr))
              .replaceAll('__FX_TPL_29__', String(iblSnip.envIrrDecl))
              .replaceAll('__FX_TPL_30__', String(iblSnip.envCcDecl))
              .replaceAll('__FX_TPL_31__', String(iblSnip.envIrrAssign))
              .replaceAll('__FX_TPL_32__', String(resolveStandardPbrReturnStatement(custom))),
      ),
    );
  const forwardBody = mobileBrdf ? mobileForwardBrdf(body) : body;
  return passShadowFilter ? { forwardBody } : forwardBody;
}

export interface Kernel4BglPbrOptions {
  readonly passShadowFilter?: boolean | undefined;
  /** Omit only for a shared program which reads the normal source from the material. */
  readonly specularAa?: boolean | undefined;
  readonly mobileBrdf?: boolean | undefined;
  readonly flatShading?: boolean | undefined;
  /** The material owner has excluded all optional input and output modes. */
  readonly defaultOpaque?: boolean | undefined;
  /** Canonical material slots. An omitted mask keeps the shared, general program. */
  readonly textureMask?: number | undefined;
  /** Only when the material cannot use the additional physical layers. */
  readonly standardPbrOnly?: boolean | undefined;
  readonly nonMetal?: boolean | undefined;
  readonly skinned?: boolean | undefined;
  readonly noDiscard?: boolean | undefined;
  readonly forwardExtras?: boolean | undefined;
  readonly pointShadow?: boolean | undefined;
  readonly ltcManualBilinear?: boolean | undefined;
  readonly forwardScreenMode?: KernelForwardScreenMode | undefined;
  readonly unfoggedOpaque?: boolean | undefined;
  readonly vertexEntryPoint?: string | undefined;
  readonly fragmentEntryPoint?: string | undefined;
}

/** Parameterized 4-BGL PBR shader builder for capability-gated variants (Route A/B, no-point-shadow, manual LTC, unfogged). */
export function buildKernel4BglPbrProgram(options: Kernel4BglPbrOptions = {}): SceneShaderSource {
  const skinned = options.skinned === true;
  const forwardScreenMode = options.forwardScreenMode ?? 'none';
  const defaultFs =
    forwardScreenMode === 'route-a'
      ? 'fs_forward_sun_shadow'
      : forwardScreenMode === 'route-b'
        ? 'fs_forward_screen'
        : 'fs_opaque';
  return standardPbrShader(
    skinned,
    {
      skinned,
      extraVec4Count: 0,
      fsSurfaceWgsl: '',
      vertexEntryPoint: options.vertexEntryPoint ?? (skinned ? 'vs_main' : 'vs_scene_index'),
      fragmentEntryPoint: options.fragmentEntryPoint ?? defaultFs,
      standardPbrOnly: options.standardPbrOnly,
      nonMetal: options.nonMetal,
      forwardExtras: options.forwardExtras,
      pointShadow: options.pointShadow,
      ltcManualBilinear: options.ltcManualBilinear,
      forwardScreenMode,
      unfoggedOpaque: options.unfoggedOpaque,
    },
    options.noDiscard === true,
    options.forwardExtras !== false,
    options.textureMask,
    options.passShadowFilter,
    options.flatShading,
    options.defaultOpaque === true &&
      options.noDiscard === true &&
      options.standardPbrOnly === true &&
      options.flatShading !== undefined &&
      supportsDefaultOpaqueReads(options.textureMask),
    options.specularAa,
    options.mobileBrdf,
  );
}

export function buildKernel4BglPbrWgsl(options: Kernel4BglPbrOptions = {}): string {
  return linkForwardPass(buildKernel4BglPbrProgram(options), options.passShadowFilter === true)
    .code;
}

export const WGSL_KERNEL_4BGL_PBR = buildKernel4BglPbrWgsl();
export const WGSL_KERNEL_4BGL_PBR_SKINNED = buildKernel4BglPbrWgsl({ skinned: true });
export const WGSL_KERNEL_4BGL_PBR_OPAQUE = buildKernel4BglPbrWgsl({ noDiscard: true });
export const WGSL_KERNEL_4BGL_PBR_OPAQUE_SKINNED = buildKernel4BglPbrWgsl({
  skinned: true,
  noDiscard: true,
});
export const WGSL_KERNEL_4BGL_PBR_FORWARD_SUN_SHADOW = buildKernel4BglPbrWgsl({
  forwardScreenMode: 'route-a',
});
export const WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN = buildKernel4BglPbrWgsl({
  forwardScreenMode: 'route-b',
});
export const WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN_SKINNED = buildKernel4BglPbrWgsl({
  skinned: true,
  forwardScreenMode: 'route-b',
});
export const WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN_OPAQUE = buildKernel4BglPbrWgsl({
  noDiscard: true,
  forwardScreenMode: 'route-b',
});
export const WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN_OPAQUE_SKINNED = buildKernel4BglPbrWgsl({
  skinned: true,
  noDiscard: true,
  forwardScreenMode: 'route-b',
});
export const WGSL_KERNEL_4BGL_PBR_NO_EXTRAS = buildKernel4BglPbrWgsl({ forwardExtras: false });
export const WGSL_KERNEL_4BGL_PBR_SKINNED_NO_EXTRAS = buildKernel4BglPbrWgsl({
  skinned: true,
  forwardExtras: false,
});
export const WGSL_KERNEL_4BGL_PBR_OPAQUE_NO_EXTRAS = buildKernel4BglPbrWgsl({
  noDiscard: true,
  forwardExtras: false,
});
export const WGSL_KERNEL_4BGL_PBR_OPAQUE_SKINNED_NO_EXTRAS = buildKernel4BglPbrWgsl({
  skinned: true,
  noDiscard: true,
  forwardExtras: false,
});
export const WGSL_KERNEL_4BGL_PBR_FORWARD_SUN_SHADOW_NO_EXTRAS = buildKernel4BglPbrWgsl({
  forwardExtras: false,
  forwardScreenMode: 'route-a',
});
export const WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN_NO_EXTRAS = buildKernel4BglPbrWgsl({
  forwardExtras: false,
  forwardScreenMode: 'route-b',
});
export const WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN_SKINNED_NO_EXTRAS = buildKernel4BglPbrWgsl({
  skinned: true,
  forwardExtras: false,
  forwardScreenMode: 'route-b',
});
export const WGSL_KERNEL_4BGL_PBR_NO_POINT_SHADOW = buildKernel4BglPbrWgsl({ pointShadow: false });
export const WGSL_KERNEL_4BGL_PBR_SKINNED_NO_POINT_SHADOW = buildKernel4BglPbrWgsl({
  skinned: true,
  pointShadow: false,
});
export const WGSL_KERNEL_4BGL_PBR_LTC_MANUAL = buildKernel4BglPbrWgsl({ ltcManualBilinear: true });
export const WGSL_KERNEL_4BGL_PBR_SKINNED_LTC_MANUAL = buildKernel4BglPbrWgsl({
  skinned: true,
  ltcManualBilinear: true,
});
export const WGSL_KERNEL_4BGL_PBR_UNFOGGED = buildKernel4BglPbrWgsl({ unfoggedOpaque: true });
export const WGSL_KERNEL_4BGL_PBR_SKINNED_UNFOGGED = buildKernel4BglPbrWgsl({
  skinned: true,
  unfoggedOpaque: true,
});

const KERNEL_TEMPORAL_GROUP3_STRUCTS_WGSL = CORE_WGSL_ASSETS['core/passes/temporal-group3-structs'];

const KERNEL_TEMPORAL_RIGID_VS_EXTRA_WGSL = CORE_WGSL_ASSETS['core/temporal-rigid-vs-extra'];

const KERNEL_TEMPORAL_SKINNED_VS_EXTRA_WGSL = /* wgsl */ `  out.temporal_flags = 0u;
  out.clip_delta = (u_temporal_view.curr_vp - u_temporal_view.prev_vp) * wp;`;

export const WGSL_KERNEL_4BGL_SCENE_DATA_TEMPORAL_SCENE4BGL = CORE_WGSL_ASSETS[
  'core/passes/4-bgl-scene-data-temporal-scene4-bgl'
]
  .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
  .replaceAll('__FX_TPL_1__', String(kernelPbrBindings(false)))
  .replaceAll('__FX_TPL_2__', String(buildStandardVertexWgsl(false)))
  .replaceAll('__FX_TPL_3__', String(KERNEL_WGSL_LOD_COVERAGE));

export function downgradeDeferredGbufferTemporalToScene4Bgl(code: string): string {
  return code
    .replace(
      '\n@group(3) @binding(1) var<storage, read> s_prev_objects: array<PrevObjectTemporalGpu>;\n@group(3) @binding(2) var<uniform> u_temporal_view: TemporalViewUniform;',
      '',
    )
    .replace(
      KERNEL_TEMPORAL_RIGID_VS_EXTRA_WGSL,
      '  out.temporal_flags = 0u;\n  out.clip_delta = vec4<f32>(0.0);',
    )
    .replace(
      KERNEL_TEMPORAL_SKINNED_VS_EXTRA_WGSL,
      '  out.temporal_flags = 0u;\n  out.clip_delta = vec4<f32>(0.0);',
    )
    .replace(
      CORE_WGSL_ASSETS['core/world-pos'],
      `  let _view_pos_t = u_view.view_mat * vec4<f32>(in.world_pos, 1.0);
  let temporal_out = vec4<f32>(0.0, 0.0, log2(1.0 + max(-_view_pos_t.z, 0.0)), 0.0);`,
    );
}

export const WGSL_KERNEL_4BGL_SCENE_DATA_TEMPORAL = CORE_WGSL_ASSETS[
  'core/passes/4-bgl-scene-data-temporal'
]
  .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
  .replaceAll('__FX_TPL_1__', String(KERNEL_TEMPORAL_GROUP3_STRUCTS_WGSL))
  .replaceAll('__FX_TPL_2__', String(kernelPbrBindings(false)))
  .replaceAll(
    '__FX_TPL_3__',
    String(
      buildStandardVertexWgsl(false, {
        skinned: false,
        extraVec4Count: 0,
        fsSurfaceWgsl: '',
        extraVaryings: [
          { name: 'temporal_flags', type: 'u32', interpolate: 'flat' },
          { name: 'clip_delta', type: 'vec4<f32>' },
        ],
        vsExtraVaryingsWgsl: KERNEL_TEMPORAL_RIGID_VS_EXTRA_WGSL,
      }),
    ),
  )
  .replaceAll('__FX_TPL_4__', String(KERNEL_WGSL_LOD_COVERAGE))
  .replaceAll('__FX_TPL_5__', String(SCENE_TEMPORAL_WGSL));

export function buildDecalGBufferWgsl(skinned: boolean): string {
  return gbufferShader(skinned, true);
}

function gbufferShader(skinned: boolean, decals = false): string {
  return CORE_WGSL_ASSETS['core/passes/g-buffer-out']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(kernelPbrBindings(skinned)))
    .replaceAll('__FX_TPL_2__', String(buildStandardVertexWgsl(skinned)))
    .replaceAll('__FX_TPL_3__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_4__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_5__', String(KERNEL_WGSL_PERTURB_NORMAL_ARB))
    .replaceAll('__FX_TPL_6__', String(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE))
    .replaceAll('__FX_TPL_7__', String(KERNEL_WGSL_SPECULAR_AA))
    .replaceAll('__FX_TPL_8__', String(KERNEL_WGSL_ALPHA_HASH))
    .replaceAll('__FX_TPL_9__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_10__', String(KERNEL_WGSL_LOD_COVERAGE))
    .replaceAll(
      '__FX_TPL_11__',
      decals
        ? `
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
${WGSL_FORWARD_SCREEN_DATA_BASEPASS_HELPERS}`
        : '',
    )
    .replaceAll(
      '__FX_TPL_12__',
      decals
        ? `
  let size = textureDimensions(t_scene_backdrop, 0) / 2u;
  let surface = applyStandardScreenDecals(base, n, roughness,
    sampleStandardScreenData(in.world_pos, u_view.view_proj, size, 1u, t_scene_backdrop),
    sampleStandardScreenData(in.world_pos, u_view.view_proj, size, 2u, t_scene_backdrop),
    sampleStandardScreenData(in.world_pos, u_view.view_proj, size, 3u, t_scene_backdrop));
  base = surface.baseColor;
  n = surface.normalWS;
  roughness = clamp(surface.roughness, 0.045, 1.0);`
        : '',
    );
}

export const WGSL_KERNEL_4BGL_GBUFFER = gbufferShader(false);
export const WGSL_KERNEL_4BGL_GBUFFER_SKINNED = gbufferShader(true);

function gbufferEmissiveShader(skinned: boolean): string {
  return CORE_WGSL_ASSETS['core/passes/g-buffer-emissive']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(kernelPbrBindings(skinned)))
    .replaceAll('__FX_TPL_2__', String(buildStandardVertexWgsl(skinned)))
    .replaceAll('__FX_TPL_3__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_4__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_5__', String(KERNEL_WGSL_ALPHA_HASH))
    .replaceAll('__FX_TPL_6__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_7__', String(KERNEL_WGSL_LOD_COVERAGE));
}

export const WGSL_KERNEL_4BGL_GBUFFER_EMISSIVE = gbufferEmissiveShader(false);
export const WGSL_KERNEL_4BGL_GBUFFER_EMISSIVE_SKINNED = gbufferEmissiveShader(true);

/**
 * Composes a custom 4-BGL surface WGSL program sharing the exact View/Scene/Instance bindings,
 * 48-light Cook-Torrance GGX lighting, shadow PCF, HDR IBL, and fog of `WGSL_KERNEL_4BGL_PBR`.
 */
export function buildKernel4BglCustomSurfaceProgram(
  options: Kernel4BglCustomSurfaceOptions,
): SceneShaderSource {
  return standardPbrShader(
    options.skinned,
    options,
    false,
    options.forwardExtras !== false,
    undefined,
    true,
  );
}

export function buildKernel4BglCustomSurfaceWgsl(options: Kernel4BglCustomSurfaceOptions): string {
  return linkForwardPass(standardPbrShader(options.skinned, options), false).code;
}

/**
 * Composes a 4-BGL G-Buffer MRT WGSL program (`normal`, `diffuse`, `metal_rough`, `roughness`)
 * reusing the exact `@group(1)` bindings, vertex deformation (`positionNode`), and fragment TSL
 * surface evaluation (`colorNode`, `normalNode`, `roughnessNode`, `metalnessNode`, `alphaTestNode`)
 * of a custom 4-BGL surface shader so `standard-gbuffer` writes true TSL surface channels instead
 * of sampling hijacked standard texture slots.
 */
export function buildKernel4BglCustomGBufferWgsl(
  rawOptions: Kernel4BglCustomSurfaceOptions,
): string {
  const options = packCustomSurfaceOptions(rawOptions) ?? rawOptions;
  const skinned = options.skinned === true;
  const customGroup1 = options.customGroup1BindingsWgsl !== undefined;
  const skipStd = options.skipStdSamples;
  const skipAlbedo = customGroup1 || skipStd?.albedo === true;
  const skipNormal = customGroup1 || skipStd?.normal === true;
  const skipMr = customGroup1 || skipStd?.mr === true;
  const skipOcclusion = customGroup1 || skipStd?.occlusion === true;
  const skipLodFade = options.customObjectParamsXY === true;
  const writesFragDepth = options.fsWritesFragDepth === true;
  const bindings = applyCustomGroup1Wgsl(
    kernelPbrBindings(skinned, options.extraVec4Count),
    options,
  );
  const helpers =
    options.helperWgsl !== undefined && options.helperWgsl.length > 0
      ? `${options.helperWgsl}\n`
      : '';
  const vsWgsl = buildStandardVertexWgsl(skinned, options);
  const albedoSampleWgsl = skipAlbedo
    ? '  let tex = vec4<f32>(1.0);'
    : `  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);`;
  const mrSampleWgsl = skipMr
    ? '  let mr_tex = vec4<f32>(1.0);'
    : '  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);';
  const occSampleWgsl = skipOcclusion
    ? '  let occ_tex = 1.0;\n  let eff_tex_a = tex.a;'
    : CORE_WGSL_ASSETS['core/occ-sample'];
  const stdNormalWgsl = skipNormal ? '' : CORE_WGSL_ASSETS['core/std-normal'];
  return CORE_WGSL_ASSETS['core/passes/std-normal']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(bindings))
    .replaceAll('__FX_TPL_2__', String(helpers))
    .replaceAll('__FX_TPL_3__', String(vsWgsl))
    .replaceAll('__FX_TPL_4__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_5__', String(skipNormal ? '' : `${KERNEL_WGSL_PERTURB_NORMAL_ARB}\n`))
    .replaceAll('__FX_TPL_6__', String(KERNEL_WGSL_SPECULAR_AA))
    .replaceAll('__FX_TPL_7__', String(KERNEL_WGSL_ALPHA_HASH))
    .replaceAll('__FX_TPL_8__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_9__', String(skipLodFade ? '' : `${KERNEL_WGSL_LOD_COVERAGE}\n`))
    .replaceAll(
      '__FX_TPL_10__',
      String(writesFragDepth ? '\n  @builtin(frag_depth) depth: f32,' : ''),
    )
    .replaceAll('__FX_TPL_11__', String(albedoSampleWgsl))
    .replaceAll('__FX_TPL_12__', String(mrSampleWgsl))
    .replaceAll('__FX_TPL_13__', String(occSampleWgsl))
    .replaceAll('__FX_TPL_14__', String(stdNormalWgsl))
    .replaceAll(
      '__FX_TPL_15__',
      String(writesFragDepth ? '\n  var frag_depth_out: f32 = in.pos.z;' : ''),
    )
    .replaceAll('__FX_TPL_16__', String(options.fsSurfaceWgsl))
    .replaceAll(
      '__FX_TPL_17__',
      String(skipLodFade ? '' : '\n  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));'),
    )
    .replaceAll('__FX_TPL_18__', String(writesFragDepth ? '\n  out.depth = frag_depth_out;' : ''));
}

/**
 * Composes a 4-BGL Lumen Surface Cache Card Capture MRT WGSL program (`albedo`, `normal`,
 * `emissive`) reusing the exact `@group(1)` bindings, vertex deformation, and fragment
 * `evaluate_surface` hook of any standard or custom 4-BGL surface shader.
 */
export function buildKernel4BglCustomCardCaptureWgsl(
  rawOptions: Kernel4BglCustomSurfaceOptions,
): string {
  const options = packCustomSurfaceOptions(rawOptions) ?? rawOptions;
  const skinned = options.skinned === true;
  const customGroup1 = options.customGroup1BindingsWgsl !== undefined;
  const skipStd = options.skipStdSamples;
  const skipAlbedo = customGroup1 || skipStd?.albedo === true;
  const skipNormal = customGroup1 || skipStd?.normal === true;
  const skipMr = customGroup1 || skipStd?.mr === true;
  const skipOcclusion = customGroup1 || skipStd?.occlusion === true;
  const skipEmissive = customGroup1 || skipStd?.emissive === true;
  const skipLodFade = options.customObjectParamsXY === true;
  const writesFragDepth = options.fsWritesFragDepth === true;
  const bindings = applyCustomGroup1Wgsl(
    kernelPbrBindings(skinned, options.extraVec4Count),
    options,
  );
  const helpers =
    options.helperWgsl !== undefined && options.helperWgsl.length > 0
      ? `${options.helperWgsl}\n`
      : '';
  const vsWgsl = buildStandardVertexWgsl(skinned, options);
  const albedoSampleWgsl = skipAlbedo
    ? '  let tex = vec4<f32>(1.0);'
    : `  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);`;
  const mrSampleWgsl = skipMr
    ? '  let mr_tex = vec4<f32>(1.0);'
    : '  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);';
  const occSampleWgsl = skipOcclusion
    ? '  let occ_tex = 1.0;\n  let eff_tex_a = tex.a;'
    : `  let occ_tex_raw = textureSample(t_occlusion, s_albedo, mat_uv);
  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);`;
  const emissiveSampleWgsl = skipEmissive
    ? '  let em_tex = vec3<f32>(1.0);'
    : '  let em_tex = textureSample(t_emissive, s_albedo, mat_uv).rgb;';
  const stdNormalWgsl = skipNormal
    ? ''
    : `
  let n_sample_raw = textureSample(t_normal, s_albedo, mat_uv).xyz;
  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, mat_uv, duv_dx, duv_dy).r;
  let _bump_hx = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dx, duv_dx, duv_dy).r;
  let _bump_hy = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dy, duv_dx, duv_dy).r;
  let _bump_n = perturbBumpNormal(in.world_pos, geom_n, u_mat.physical2.w * vec2<f32>(_bump_hx - _bump_h0, _bump_hy - _bump_h0), select(-1.0, 1.0, eff_front));
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, duv_dx, duv_dy, eff_front);
  } else if ((mat_flags & 16384u) != 0u) {
    n = _bump_n;
  }`;
  return CORE_WGSL_ASSETS['core/passes/bump-n']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(bindings))
    .replaceAll('__FX_TPL_2__', String(helpers))
    .replaceAll('__FX_TPL_3__', String(vsWgsl))
    .replaceAll('__FX_TPL_4__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_5__', String(skipNormal ? '' : `${KERNEL_WGSL_PERTURB_NORMAL_ARB}\n`))
    .replaceAll('__FX_TPL_6__', String(KERNEL_WGSL_SPECULAR_AA))
    .replaceAll('__FX_TPL_7__', String(KERNEL_WGSL_ALPHA_HASH))
    .replaceAll('__FX_TPL_8__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_9__', String(skipLodFade ? '' : `${KERNEL_WGSL_LOD_COVERAGE}\n`))
    .replaceAll(
      '__FX_TPL_10__',
      String(writesFragDepth ? '\n  @builtin(frag_depth) depth: f32,' : ''),
    )
    .replaceAll('__FX_TPL_11__', String(albedoSampleWgsl))
    .replaceAll('__FX_TPL_12__', String(mrSampleWgsl))
    .replaceAll('__FX_TPL_13__', String(occSampleWgsl))
    .replaceAll('__FX_TPL_14__', String(stdNormalWgsl))
    .replaceAll(
      '__FX_TPL_15__',
      String(writesFragDepth ? '\n  var frag_depth_out: f32 = in.pos.z;' : ''),
    )
    .replaceAll('__FX_TPL_16__', String(options.fsSurfaceWgsl))
    .replaceAll(
      '__FX_TPL_17__',
      String(skipLodFade ? '' : '\n  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));'),
    )
    .replaceAll('__FX_TPL_18__', String(writesFragDepth ? '\n  out.depth = frag_depth_out;' : ''))
    .replaceAll('__FX_TPL_19__', String(emissiveSampleWgsl));
}

export const WGSL_KERNEL_4BGL_CARD_CAPTURE = buildKernel4BglCustomCardCaptureWgsl({
  skinned: false,
  extraVec4Count: 0,
  fsSurfaceWgsl: '',
});

/**
 * Composes a 4-BGL front-layer / secondary Lumen reflection prepass shader (`LAYOUT_FAMILY_SCENE_4BGL`)
 * outputting world-space perturbed normal + effective roughness (`@location(0) rgba16float`) and
 * exact Reverse-Z NDC depth (`@location(1) r32float`). Evaluates full material textures (normal maps,
 * metallic-roughness maps, clearcoat roughness, alpha-cutout, alpha-hash, clip planes, or custom SLW
 * wave displacement/normals via `vsDeformWgsl` + `fsSurfaceWgsl`).
 */
export function buildKernel4BglCustomFrontLayerPrepassWgsl(
  rawOptions: Kernel4BglCustomSurfaceOptions,
): string {
  const options = packCustomSurfaceOptions(rawOptions) ?? rawOptions;
  const skinned = options.skinned === true;
  const customGroup1 = options.customGroup1BindingsWgsl !== undefined;
  const skipStd = options.skipStdSamples;
  const skipAlbedo = customGroup1 || skipStd?.albedo === true;
  const skipNormal = customGroup1 || skipStd?.normal === true;
  const skipMr = customGroup1 || skipStd?.mr === true;
  const skipOcclusion = customGroup1 || skipStd?.occlusion === true;
  const skipLodFade = options.customObjectParamsXY === true;
  const skipAlphaClip = options.skipAlphaClip === true;
  const bindings = applyCustomGroup1Wgsl(
    kernelPbrBindings(skinned, options.extraVec4Count),
    options,
  );
  const helpers =
    options.helperWgsl !== undefined && options.helperWgsl.length > 0
      ? `${options.helperWgsl}\n`
      : '';
  const vsWgsl = buildStandardVertexWgsl(skinned, options);
  const albedoSampleWgsl = skipAlbedo
    ? '  let tex = vec4<f32>(1.0);'
    : `  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);`;
  const mrSampleWgsl = skipMr
    ? '  let mr_tex = vec4<f32>(1.0);'
    : '  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);';
  const occSampleWgsl = skipOcclusion
    ? '  let occ_tex = 1.0;\n  let eff_tex_a = tex.a;'
    : `  let occ_tex_raw = textureSample(t_occlusion, s_albedo, mat_uv);
  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);`;
  const stdNormalWgsl = skipNormal
    ? ''
    : `
  let n_sample_raw = textureSample(t_normal, s_albedo, mat_uv).xyz;
  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, mat_uv, duv_dx, duv_dy).r;
  let _bump_hx = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dx, duv_dx, duv_dy).r;
  let _bump_hy = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dy, duv_dx, duv_dy).r;
  let _bump_n = perturbBumpNormal(in.world_pos, geom_n, u_mat.physical2.w * vec2<f32>(_bump_hx - _bump_h0, _bump_hy - _bump_h0), select(-1.0, 1.0, eff_front));
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, duv_dx, duv_dy, eff_front);
  } else if ((mat_flags & 16384u) != 0u) {
    n = _bump_n;
  }`;
  const alphaClipWgsl = skipAlphaClip
    ? ''
    : `
  if ((mat_flags & 2u) != 0u && alpha <= alpha_cutoff) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }`;
  const ccOverrideWgsl = customGroup1
    ? '  let eff_rough = clamp(roughness, 0.02, 1.0);'
    : `  let cc = saturate(u_mat.physical0.x);
  let cc_rough = clamp(u_mat.physical0.y, 0.04, 1.0);
  let eff_rough = select(clamp(roughness, 0.04, 1.0), cc_rough, cc > 0.001);`;
  return /* wgsl */ `const PI: f32 = 3.141592654;

${KERNEL_STANDARD_VIEW_UNIFORM}
${bindings}
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${helpers}${vsWgsl}
${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}
${skipNormal ? '' : `${KERNEL_WGSL_PERTURB_NORMAL_ARB}\n`}${KERNEL_WGSL_SPECULAR_AA}
${KERNEL_WGSL_ALPHA_HASH}
${KERNEL_MATERIAL_CLIP_HELPER}
${skipLodFade ? '' : `${KERNEL_WGSL_LOD_COVERAGE}\n`}
struct FrontLayerPrepassOut {
  @location(0) normal_rough: vec4<f32>,
  @location(1) front_depth: vec4<f32>,
};

@fragment
fn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> FrontLayerPrepassOut {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
${albedoSampleWgsl}
${mrSampleWgsl}
${occSampleWgsl}
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  var alpha = saturate(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a);
  var alpha_cutoff = u_mat.pbr_params.z;
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  var n = geom_n;${stdNormalWgsl}
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.618033989);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  let normal_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  var roughness = clamp(specularAntiAliasedRoughness(u_mat.pbr_params.x * mr_tex.g, normal_spread), 0.04, 1.0);
  var metallic = saturate(u_mat.pbr_params.y * mr_tex.b);
  var ao = mix(1.0, occ_tex, u_mat.emissive_occ.w);
  var emissive = u_mat.emissive_occ.rgb;
${options.fsSurfaceWgsl}
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
  }
  if (clippedByMaterialPlanes(in.world_pos, false)) {
    discard;
  }${skipLodFade ? '' : '\n  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));'}${alphaClipWgsl}
  let _unused_fl = (base.x + metallic + ao + emissive.x) * 0.0;
  let n_len = length(n);
  let wn = select(vec3<f32>(0.0, 1.0, 0.0), n / n_len, n_len > 1e-5);
${ccOverrideWgsl}
  return FrontLayerPrepassOut(vec4<f32>(wn, eff_rough + _unused_fl), vec4<f32>(in.pos.z, 0.0, 0.0, 1.0));
}
`;
}

export const WGSL_KERNEL_4BGL_FRONT_LAYER_PREPASS = buildKernel4BglCustomFrontLayerPrepassWgsl({
  skinned: false,
  extraVec4Count: 0,
  fsSurfaceWgsl: '',
});

export const WGSL_KERNEL_4BGL_FRONT_LAYER_PREPASS_SKINNED =
  buildKernel4BglCustomFrontLayerPrepassWgsl({
    skinned: true,
    extraVec4Count: 0,
    fsSurfaceWgsl: '',
  });

/**
 * Composes a 4-BGL depth-only shadow shader reusing the exact `@group(1)` material uniform,
 * custom textures/storage buffers, vertex deformation (`positionNode`), and optional fragment
 * alpha-test (`alphaTestNode` / `alphaTest`) of a custom 4-BGL surface shader.
 */
export function buildKernel4BglCustomShadowWgsl(
  rawOptions: Kernel4BglCustomSurfaceOptions & {
    readonly alphaTest?: boolean;
    readonly fsShadowWgsl?: string;
  },
): string {
  const options = packCustomSurfaceOptions(rawOptions) ?? rawOptions;
  const bindings = applyCustomGroup1Wgsl(
    kernelPbrBindings(options.skinned, options.extraVec4Count),
    options,
  );
  const helpers =
    options.helperWgsl !== undefined && options.helperWgsl.length > 0
      ? `${options.helperWgsl}\n`
      : '';
  const vsWgsl = buildStandardVertexWgsl(options.skinned, options)
    .replace('fn vs_main(', 'fn vs_shadow(')
    .replace('out.pos = u_view.view_proj * wp;', CORE_WGSL_ASSETS['core/vs-wgsl']);
  const shadowBody = options.fsShadowWgsl ?? options.fsSurfaceWgsl;
  const fsBlock =
    options.alphaTest === true
      ? CORE_WGSL_ASSETS['core/passes/fs-block-fs-shadow'].replaceAll(
          '__FX_TPL_0__',
          String(shadowBody),
        )
      : '';
  return CORE_WGSL_ASSETS['core/passes/fs-block-build-kernel4-bgl-custom-shadow']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(bindings))
    .replaceAll('__FX_TPL_2__', String(helpers))
    .replaceAll('__FX_TPL_3__', String(vsWgsl))
    .replaceAll('__FX_TPL_4__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_5__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_6__', String(fsBlock));
}

export interface KernelUniformPbrOptions {
  /** Missing layout keeps the generic shared/custom shader. */
  readonly layerBits?: number | undefined;
  readonly coatMap?: UniformCoatMap | undefined;
  /** Custom surfaces consume UV derivatives and mip bias independently of the core maps. */
  readonly surfaceInputs?: boolean | undefined;
  readonly specularAa?: boolean | undefined;
  readonly mobileBrdf?: boolean | undefined;
  readonly shadowFilter?: number | undefined;
  readonly standardPbrOnly?: boolean | undefined;
  readonly nonMetal?: boolean | undefined;
  /** Omit only for a shared program which reads the normal source from the material. */
  readonly flatShading?: boolean | undefined;
  /** The material owner has excluded all optional input and output modes. */
  readonly defaultOpaque?: boolean | undefined;
  /** Canonical material slots. An omitted mask keeps the shared, general program. */
  readonly textureMask?: number | undefined;
  readonly skinned?: boolean | undefined;
  readonly singleMatrix?: boolean | undefined;
  readonly singleWeightVertices?: boolean | undefined;
  readonly instanced?: boolean | undefined;
  /** Use 4-tap `textureLoad` bilinear LTC LUT sampling when `float16-filterable` is unavailable. */
  readonly ltcManualBilinear?: boolean | undefined;
  /** Route B BasePass consumption (`fs_forward_screen`) reading 2x2 atlas from `t_contact_mask`. */
  readonly forwardScreenMode?: 'none' | 'route-b' | undefined;
  /** Always skip inline opaque fog when external `addOpaqueFogPasses` owns opaque fog. */
  readonly unfoggedOpaque?: boolean | undefined;
  /** Demand-driven `UNIFORM_PBR_FLAG_*` variant mask (defaults to `UNIFORM_PBR_FLAGS_ALL`). */
  readonly featureFlags?: number | undefined;
}

function buildUniformPbrOptionalSections(flags: number, ltcManualBilinear: boolean) {
  const hasSsr = (flags & UNIFORM_PBR_FLAG_INLINE_SSR) !== 0;
  const hasPlanar = (flags & UNIFORM_PBR_FLAG_PLANAR_REFLECTION) !== 0;
  const hasLtc = (flags & UNIFORM_PBR_FLAG_RECT_AREA_LTC) !== 0;
  return {
    hzbBinding: hasSsr ? '\n@group(0) @binding(14) var t_hzb: texture_2d<f32>;' : '',
    ltcBindings: hasLtc
      ? '\n@group(0) @binding(24) var t_ltc_lambert: texture_2d<f32>;\n@group(0) @binding(25) var t_ltc_ggx: texture_2d<f32>;'
      : '',
    planarBindings: hasPlanar
      ? '\n@group(0) @binding(26) var t_planar_reflection: texture_2d<f32>;\n@group(0) @binding(27) var<uniform> u_planar_reflection: PlanarReflectionUniform;'
      : '',
    ssrHistoryBinding: hasSsr ? '\n@group(0) @binding(28) var t_ssr_history: texture_2d<f32>;' : '',
    ltcHelper: hasLtc
      ? kernelLtcRectAreaWgsl({ manualBilinear: ltcManualBilinear, samplerIdent: 's_albedo' })
      : '',
    planarHelper: hasPlanar ? KERNEL_PLANAR_REFLECTION_FUNCS_WGSL : '',
    ssrHelper: hasSsr ? kernelWgslInlineSsrHelper('s_albedo') : '',
    ltcEval: hasLtc ? CORE_WGSL_ASSETS['core/ltc-eval'] : '      _ = lt_rect_two_sided;',
    planarEval: hasPlanar ? CORE_WGSL_ASSETS['core/planar-eval'] : '',
    ssrEval: hasSsr ? CORE_WGSL_ASSETS['core/ssr-eval'] : '',
  };
}

function buildUniformPbrVertexSetup(
  skinned: boolean,
  instanced: boolean,
  singleMatrix: boolean,
  singleWeight: boolean,
): {
  readonly skinBinding: string;
  readonly skinInputs: string;
  readonly skinTransform: string;
} {
  if (skinned) {
    const skin = uniformSkinVertex(singleWeight, uniformSkinTransform(singleMatrix));
    return {
      skinBinding: CORE_WGSL_ASSETS['core/passes/skin-binding-fb-load-bone'],
      skinInputs: skin.inputs,
      skinTransform: skin.transform,
    };
  }
  if (instanced) {
    return {
      skinBinding: CORE_WGSL_ASSETS['core/passes/skin-binding-fallback-instance-page'],
      skinInputs: CORE_WGSL_ASSETS['core/passes/skin-inputs'],
      skinTransform: `  let model_mat = u_page.worlds[min(inst, 127u)];`,
    };
  }
  return {
    skinBinding: '',
    skinInputs: '',
    skinTransform: `  let model_mat = u_draw.world;`,
  };
}

function buildUniformPbrForwardScreenSetup(routeB: boolean): {
  readonly fsName: string;
  readonly helperWgsl: string;
  readonly preBrdfDecalWgsl: string;
  readonly screenAoWgsl: string;
  readonly contactVisWgsl: string;
} {
  if (routeB) {
    return {
      fsName: 'fs_forward_screen',
      helperWgsl: `${WGSL_FORWARD_SCREEN_DATA_BASEPASS_HELPERS}\n`,
      preBrdfDecalWgsl: CORE_WGSL_ASSETS['core/pre-brdf-decal'],
      screenAoWgsl: CORE_WGSL_ASSETS['core/screen-ao-world-pos'],
      contactVisWgsl: CORE_WGSL_ASSETS['core/contact-vis-world-pos'],
    };
  }
  return {
    fsName: 'fs_opaque',
    helperWgsl: '',
    preBrdfDecalWgsl: '',
    screenAoWgsl: CORE_WGSL_ASSETS['core/screen-ao-build-uniform-pbr-forward-screen-setup'],
    contactVisWgsl: CORE_WGSL_ASSETS['core/contact-vis-build-uniform-pbr-forward-screen-setup'],
  };
}

function uniformMaterialReads(options: KernelUniformPbrOptions, standardOnly: boolean) {
  const defaultOpaque =
    options.defaultOpaque === true &&
    (standardOnly || options.layerBits !== undefined) &&
    options.flatShading !== undefined &&
    supportsDefaultOpaqueReads(options.textureMask);
  const reads = buildStandardPbrSampleBlocks(
    undefined,
    standardOnly,
    options.textureMask,
    true,
    defaultOpaque,
    options.surfaceInputs,
    options.coatMap !== undefined && options.coatMap !== 'none',
  );
  const spread = 'max(unitNormalSpread(geom_n), shadingNormalSpread(n))';
  const normalSpread =
    options.textureMask === undefined
      ? `select(unitNormalSpread(geom_n), ${spread}, (mat_flags & 16388u) != 0u)`
      : reads.gradient
        ? spread
        : 'unitNormalSpread(geom_n)';
  return { defaultOpaque, reads, normalSpread };
}

function uniformPbrExposureWgsl(defaultOpaque: boolean, sceneColorOnly: boolean): string {
  return defaultOpaque || sceneColorOnly
    ? '  let fb_exposure = u_scene.camera_pos_exposure.w;'
    : `  let fb_direct_flags = u32(max(u_scene.direct_output_params.w, 0.0) + 0.5);
  let fb_skip_tm = (mat_flags & 262144u) != 0u && u_scene.direct_output_params.x >= 0.5 && (fb_direct_flags & 8u) != 0u;
  let fb_exposure = select(u_scene.camera_pos_exposure.w, 1.0, fb_skip_tm);`;
}

function uniformFogSections(defaultOpaque: boolean, unfoggedOpaque: boolean) {
  if (defaultOpaque && unfoggedOpaque) {
    return { helper: '', setup: '', opaqueColor: '  let hdr = lit_raw;' };
  }
  return {
    helper: kernelWgslApplyFog('u_scene', 'fb_apply_fog'),
    setup: unfoggedOpaque
      ? '  let external_opaque_fog = !is_transparent;'
      : `  let fb_filter_flags = u32(max(u_scene.shadow_params.z, 0.0) + 0.5);
  let fb_extra_flags = u32(max(u_scene.shadow_pcss_params.z, 0.0) + 0.5);
  let external_opaque_fog = ((fb_filter_flags & ${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u) != 0u || (fb_extra_flags & 1u) != 0u) && !is_transparent;`,
    opaqueColor: `  var hdr = lit_raw;
  if (!external_opaque_fog) {
    hdr = fb_apply_fog(lit_raw, in.world_pos, false);
  }`,
  };
}

function uniformPbrOutputWgsl(
  defaultOpaque: boolean,
  sceneColorOnly: boolean,
  opaqueColor: string,
): string {
  if (defaultOpaque) {
    return `${opaqueColor}
  return ${
    sceneColorOnly
      ? 'vec4<f32>(kernel_sanitize_hdr(hdr), alpha)'
      : 'kernel_encode_direct_output_rgba(kernel_sanitize_hdr(hdr), alpha, u_scene.direct_output_params, in.pos.xy)'
  };`;
  }
  return CORE_WGSL_ASSETS['core/uniform-material-output'].replaceAll(
    '__FX_MATERIAL_ENCODING__',
    sceneColorOnly
      ? `  const direct_premul = false;
  let enc_rgba = vec4<f32>(lit_safe, alpha);`
      : `  let direct_premul = (fb_direct_flags & 4u) != 0u && u_scene.direct_output_params.x > 0.5;
  let fb_eff_direct_params = select(u_scene.direct_output_params, vec4<f32>(1.0, u_scene.direct_output_params.yzw), fb_skip_tm);
  let enc_rgba = kernel_encode_direct_output_rgba(lit_safe, alpha, fb_eff_direct_params, in.pos.xy);`,
  );
}

function uniformPbrSections(
  defaultOpaque: boolean,
  layerBits: number,
  mobileBrdf: boolean,
  featureFlags: number,
  sceneColorOnly: boolean,
  fsSetup: ReturnType<typeof buildUniformPbrForwardScreenSetup>,
) {
  const screenMasks = uniformUsesScreenMasks(featureFlags);
  const fitted = uniformUsesFittedDfg(featureFlags);
  const exposure = uniformPbrExposureWgsl(defaultOpaque, sceneColorOnly);
  return {
    // Consume the six fit terms together. Only the final DFG pair is
    // needed after shadowing, direct lighting and the environment reads.
    dfg: mobileBrdf ? 'mobile_env_dfg(roughness, ndotv)' : 'fb_ibl_dfg',
    dfgSetup: mobileBrdf
      ? 'let fb_ms_comp = vec3<f32>(1.0);'
      : fitted
        ? UNIFORM_DFG_LOOKUP
        : `let fb_dfg = directDfgTerms(roughness, ndotv);
  let fb_ms_comp = pbr_comp_from_energy(f0, fb_dfg.energy);
  let fb_ibl_dfg = dfgFromTerms(fb_dfg);`,
    alphaHash: defaultOpaque
      ? ''
      : `  let _fb_ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let _fb_ah_t = alphaHashThreshold(in.local_pos, _fb_ah_deriv);`,
    drawBase: defaultOpaque
      ? `  var base = tex.rgb * u_draw.albedo.rgb;
  let alpha = saturate(eff_tex_a * u_draw.albedo.a);
  const is_transparent = false;`
      : CORE_WGSL_ASSETS['core/uniform-material-base'],
    lightBegin: defaultOpaque
      ? `${exposure}
  var lit_raw: vec3<f32>;
  {`
      : `${exposure}
  var lit_raw = base * fb_exposure;
  if (!is_unlit) {`,
    contactBinding: screenMasks
      ? '@group(0) @binding(10) var t_contact_mask: texture_2d<f32>;'
      : fitted
        ? UNIFORM_DFG_BINDINGS
        : '',
    ssaoBinding: screenMasks ? '@group(0) @binding(15) var t_ssao_mask: texture_2d<f32>;' : '',
    screenAo: screenMasks ? fsSetup.screenAoWgsl : '',
    contactVis: screenMasks ? fsSetup.contactVisWgsl : '',
    brdfWgsl: physicalBrdfWgsl(layerBits),
    ...uniformPhysicalSections(layerBits),
    directBrdf:
      (layerBits & DIRECT_UNIFORM_LAYERS) === 0
        ? 'eval_pbr_brdf_standard(n, v, l_dir, l_dir, 1.0, base, f0, spec_f90, roughness, ndotv, fb_ms_comp, fb_kd_f0_d, fb_kd_omm)'
        : 'eval_physical_brdf(n, v, l_dir, l_dir, 1.0, base, f0, spec_f90, roughness, metallic, ndotv, fb_ms_comp, fb_kd_f0_d, fb_kd_omm, fb_clearcoat, fb_cc_rough, fb_sheen, fb_sheen_color, fb_sheen_rough, 0.0, fb_aniso, fb_aniso_t, fb_aniso_b, l_dir, vec4<f32>(0.0))',
  };
}

/**
 * Uniform-buffer 3D PBR shader requiring zero storage buffers (WebGL2 WASM & GLES 3.2):
 * - Reverse-Z 2-typed-array shadows (`t_shadow_csm`, `t_shadow_spot`) with GLES manual compare & `-viewZ` CSM selection
 * - Heitz 64x64 LTC RectArea (`kind == 3u`, `t_ltc_lambert` @24, `t_ltc_ggx` @25, optional manual bilinear)
 * - Inline Stachowiak 2015 glossy Planar Reflection (`t_planar_reflection` @26, `u_planar_reflection` @27)
 * - VTX-P0-4 `v_color: vec4<f32>` preserving vertex alpha, 5-slot `flipY`, `surfaceMipBias`, Route B `fs_forward_screen`,
 *   unfogged opaque gate, and real DirectOutput (`whitePoint`, Display-P3, dither, premul).
 * - Stays strictly within the 16-fragment-texture WebGL2 limit (1,4,5,6,7,8,10,12,13,14,15,22,24,25,26,28).
 */
export function buildKernelUniformPbrWgsl(options: KernelUniformPbrOptions = {}): string {
  const skinned = options.skinned === true;
  const instanced = !skinned && options.instanced === true;
  const ltcManualBilinear = options.ltcManualBilinear === true;
  const routeB = options.forwardScreenMode === 'route-b';
  const featureFlags = options.featureFlags ?? 0;
  const solar = uniformSolarIntegration(featureFlags);
  const opt = buildUniformPbrOptionalSections(
    options.featureFlags ?? UNIFORM_PBR_FLAGS_ALL,
    ltcManualBilinear,
  );
  const vsSetup = buildUniformPbrVertexSetup(
    skinned,
    instanced,
    options.singleMatrix === true,
    options.singleWeightVertices === true,
  );
  const fsSetup = buildUniformPbrForwardScreenSetup(routeB);
  const screenMasks = uniformUsesScreenMasks(featureFlags);
  const sceneColorOnly = (featureFlags & UNIFORM_SCENE_COLOR_ONLY) !== 0;
  const standardOnly = options.standardPbrOnly === true;
  const { defaultOpaque, reads, normalSpread } = uniformMaterialReads(options, standardOnly);
  const unoccluded = !reads.samplesOcclusion && !screenMasks && !options.surfaceInputs;
  const sampling = standardSamplingHelpers(reads, 'u_draw', false);
  const fog = uniformFogSections(
    defaultOpaque,
    options.unfoggedOpaque === true || (featureFlags & UNIFORM_EXTERNAL_OPAQUE_FOG) !== 0,
  );
  const locals =
    ((options.featureFlags ?? UNIFORM_PBR_FLAGS_ALL) & UNIFORM_PBR_FLAG_NO_LOCAL) === 0;
  const coat = uniformCoatReads(options.coatMap);
  const s = uniformPbrSections(
    defaultOpaque,
    standardOnly ? 0 : (options.layerBits ?? -1),
    options.mobileBrdf === true,
    featureFlags,
    sceneColorOnly,
    fsSetup,
  );
  const body = CORE_WGSL_ASSETS['core/passes/ext-opaque-fog-expr']
    .replaceAll('__FX_METALLIC__', metallicExpression(options, 'u_draw'))
    .replaceAll(
      '__FX_CLIP_PLANES__',
      (featureFlags & UNIFORM_NO_CLIP) === 0
        ? CORE_WGSL_ASSETS['core/passes/uniform-clip-planes']
        : '',
    )
    .replaceAll('__FX_UNIFORM_DFG__', s.dfg)
    .replaceAll('__FX_UNIFORM_DFG_SETUP__', s.dfgSetup)
    .replaceAll('__FX_ALPHA_HASH__', s.alphaHash)
    .replaceAll('__FX_DRAW_BASE__', s.drawBase)
    .replaceAll('__FX_LIGHT_BEGIN__', s.lightBegin)
    .replaceAll(
      '__FX_OUTPUT__',
      uniformPbrOutputWgsl(defaultOpaque, sceneColorOnly, fog.opaqueColor),
    )
    .replaceAll('__FX_TPL_0__', String(KERNEL_PLANAR_REFLECTION_STRUCT_WGSL))
    .replaceAll('__FX_TPL_1__', String(vsSetup.skinBinding))
    .replaceAll('__FX_TPL_2__', String(opt.hzbBinding))
    .replaceAll('__FX_TPL_3__', String(opt.ltcBindings))
    .replaceAll('__FX_TPL_4__', String(opt.planarBindings))
    .replaceAll('__FX_TPL_5__', String(opt.ssrHistoryBinding))
    .replaceAll('__FX_TPL_6__', String(vsSetup.skinInputs))
    .replaceAll('__FX_TPL_7__', String(vsSetup.skinTransform))
    .replaceAll('__FX_TPL_8__', sampling.uv)
    .replaceAll('__FX_TPL_9__', sampling.biased)
    .replaceAll('__FX_TPL_10__', sampling.normal)
    .replaceAll('__FX_TPL_11__', sceneColorOnly ? '' : KERNEL_WGSL_DIRECT_OUTPUT_ENCODE)
    .replaceAll('__FX_TPL_12__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_13__', defaultOpaque ? '' : KERNEL_WGSL_ALPHA_HASH)
    .replaceAll('__FX_TPL_14__', String(KERNEL_WGSL_SPECULAR_AA))
    .replaceAll('__FX_TPL_15__', fog.helper)
    .replaceAll(
      '__FX_TPL_16__',
      defaultOpaque
        ? ''
        : kernelWgslApplyTransparentAerial('u_scene', 'fb_apply_transparent_aerial'),
    )
    .replaceAll('__FX_TPL_17__', solar?.functions ?? '')
    .replaceAll('__FX_TPL_18__', unoccluded ? UNIFORM_UNOCCLUDED_IBL : KERNEL_WGSL_IBL_ENERGY_COMP)
    .replaceAll(
      '__FX_MATERIAL_AO__',
      unoccluded ? 'let ao = 1.0;' : 'var ao = mix(1.0, occ_tex, u_draw.emissive_occ.w);',
    )
    .replaceAll('__FX_TPL_19__', s.brdfWgsl)
    .replaceAll('__FX_TPL_20__', String(opt.ltcHelper))
    .replaceAll('__FX_TPL_21__', String(opt.planarHelper))
    .replaceAll('__FX_TPL_22__', String(fsSetup.helperWgsl))
    .replaceAll(
      '__FX_TPL_23__',
      kernelUniformFallbackReverseZShadowWgsl(options.shadowFilter, featureFlags),
    )
    .replaceAll('__FX_TPL_24__', String(opt.ssrHelper))
    .replaceAll('__FX_TPL_25__', String(fsSetup.fsName))
    .replaceAll('__FX_OPAQUE_FOG_SETUP__', fog.setup)
    .replaceAll(
      '__FX_PREFILTERED_PERSPECTIVE__',
      String((featureFlags & UNIFORM_PREFILTERED_PERSPECTIVE) !== 0),
    )
    .replaceAll('__FX_TPL_27__', String(fsSetup.preBrdfDecalWgsl))
    .replaceAll('__FX_CONTACT_BINDING__', s.contactBinding)
    .replaceAll('__FX_SSAO_BINDING__', s.ssaoBinding)
    .replaceAll('__FX_TPL_28__', s.screenAo)
    .replaceAll('__FX_TPL_29__', s.contactVis)
    .replaceAll('__FX_TPL_32__', String(opt.ssrEval))
    .replaceAll('__FX_TPL_33__', String(opt.planarEval))
    .replaceAll(
      '__FX_TPL_34__',
      standardPbrTextureBindings(options.textureMask, true) + coat.bindings,
    )
    .replaceAll('__FX_TPL_35__', reads.uvSetup)
    .replaceAll('__FX_TPL_36__', reads.stdSampleBlock + coat.reads)
    .replaceAll('__FX_TPL_37__', reads.stdNormalBlock)
    .replaceAll(
      '__FX_TPL_38__',
      standardNormalSpread(options.flatShading, normalSpread, options.specularAa),
    )
    .replaceAll(
      '__FX_TPL_44__',
      standardNormalBasis(options.flatShading, 'mat_flags', defaultOpaque),
    )
    .replaceAll('__FX_TPL_39__', s.irid)
    .replaceAll('__FX_TPL_40__', s.physParams)
    .replaceAll('__FX_COAT_FACTOR__', coat.strength)
    .replaceAll('__FX_COAT_ROUGHNESS__', coat.roughness)
    .replaceAll('__FX_TPL_41__', s.physNormal)
    .replaceAll('__FX_TPL_42__', s.physIndirect)
    .replaceAll(
      '__FX_TPL_43__',
      kernelUniformDirectLighting({
        solar,
        locals,
        extraDirectionals: (featureFlags & UNIFORM_PRIMARY_ONLY) === 0,
        contact: screenMasks,
        ltc: opt.ltcEval,
        brdf: s.directBrdf,
      }),
    );
  return options.mobileBrdf ? mobileForwardBrdf(body) : body;
}

export const WGSL_KERNEL_UNIFORM_PBR = buildKernelUniformPbrWgsl({ skinned: false });
export const WGSL_KERNEL_UNIFORM_PBR_INSTANCED = buildKernelUniformPbrWgsl({
  skinned: false,
  instanced: true,
});
export const WGSL_KERNEL_UNIFORM_PBR_SKINNED = buildKernelUniformPbrWgsl({ skinned: true });
export const WGSL_KERNEL_UNIFORM_PBR_LTC_MANUAL = buildKernelUniformPbrWgsl({
  skinned: false,
  ltcManualBilinear: true,
});
export const WGSL_KERNEL_UNIFORM_PBR_FORWARD_SCREEN = buildKernelUniformPbrWgsl({
  skinned: false,
  forwardScreenMode: 'route-b',
});
export const WGSL_KERNEL_UNIFORM_PBR_FORWARD_SCREEN_SKINNED = buildKernelUniformPbrWgsl({
  skinned: true,
  forwardScreenMode: 'route-b',
});
export const WGSL_KERNEL_UNIFORM_PBR_FORWARD_SCREEN_INSTANCED = buildKernelUniformPbrWgsl({
  skinned: false,
  instanced: true,
  forwardScreenMode: 'route-b',
});
export const WGSL_KERNEL_UNIFORM_PBR_UNFOGGED = buildKernelUniformPbrWgsl({
  skinned: false,
  unfoggedOpaque: true,
});

// Canonical #5410 Bloom stages built on @forgeax/engine-shader `bloom-filter.wgsl`
// (`bloomGaussian` + `bloomAttachmentColor` round-to-nearest-even for `rg11b10ufloat`).
export const WGSL_KERNEL_BLOOM_EXTRACT_H = /*#__PURE__*/ (() =>
  BLOOM_WGSL_ASSETS['core/passes/bloom-extract-h']
    .replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_TRIANGLE))
    .replaceAll('__FX_TPL_1__', String(BLOOM_FILTER_WGSL)))();

export const WGSL_KERNEL_BLOOM_BLUR_H = /*#__PURE__*/ (() =>
  BLOOM_WGSL_ASSETS['core/passes/bloom-blur-h']
    .replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_TRIANGLE))
    .replaceAll('__FX_TPL_1__', String(BLOOM_FILTER_WGSL)))();

export const WGSL_KERNEL_BLOOM_BLUR_V = /*#__PURE__*/ (() =>
  BLOOM_WGSL_ASSETS['core/passes/bloom-blur-v']
    .replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_TRIANGLE))
    .replaceAll('__FX_TPL_1__', String(BLOOM_FILTER_WGSL)))();

/** Multi-curve Output Transform composed directly from `@forgeax/engine-shader` `standard-output-v2.wgsl`. */
export const WGSL_KERNEL_TONEMAP_OUTPUT = STANDARD_OUTPUT_V2_WGSL;
export const WGSL_KERNEL_TONEMAP_OUTPUT_LUT = STANDARD_OUTPUT_V2_WGSL;
export const WGSL_KERNEL_TONEMAP_LINEAR_LDR = STANDARD_OUTPUT_V2_WGSL;
export const WGSL_KERNEL_TONEMAP_LINEAR_LDR_LUT = STANDARD_OUTPUT_V2_WGSL;

export const WGSL_KERNEL_FXAA = kernelFxaaShader(true);

export const WGSL_KERNEL_DEBUG_LINES = kernelDebugLinesShader();

export const WGSL_KERNEL_UI_OVERLAY = CORE_WGSL_ASSETS['core/passes/ui-overlay'].replaceAll(
  '__FX_TPL_0__',
  String(KERNEL_FULLSCREEN_TRIANGLE),
);

export const WGSL_KERNEL_UI_OVERLAY_STRAIGHT = CORE_WGSL_ASSETS[
  'core/passes/ui-overlay-straight'
].replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_TRIANGLE));

export const WGSL_KERNEL_UI_LAYER_OVERLAY = CORE_WGSL_ASSETS[
  'core/passes/ui-layer-overlay'
].replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_OUTPUT));

export const WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE = CORE_WGSL_ASSETS[
  'core/passes/4-bgl-unlit-primitive'
]
  .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
  .replaceAll('__FX_TPL_1__', String(KERNEL_STANDARD_MATERIAL_UNIFORM))
  .replaceAll('__FX_TPL_2__', String(KERNEL_SCENE_OBJECT))
  .replaceAll('__FX_TPL_3__', String(KERNEL_MATERIAL_CLIP_HELPER))
  .replaceAll('__FX_TPL_4__', String(KERNEL_WGSL_LOD_COVERAGE));

export const WGSL_KERNEL_4BGL_NORMAL = CORE_WGSL_ASSETS['core/passes/4-bgl-normal']
  .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
  .replaceAll('__FX_TPL_1__', String(KERNEL_SCENE_OBJECT));

export const WGSL_KERNEL_4BGL_DEPTH = CORE_WGSL_ASSETS['core/passes/4-bgl-depth']
  .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
  .replaceAll('__FX_TPL_1__', String(KERNEL_SCENE_OBJECT));

export const WGSL_KERNEL_ENV_BACKGROUND = CORE_WGSL_ASSETS['core/passes/env-background']
  .replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_TRIANGLE))
  .replaceAll('__FX_TPL_1__', String(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE));

// UE 5.8.1 SkyAtmosphere.usf (GetScreenWorldDir): reconstruct world view ray per pixel from
// inverse view-projection, apply environment rotation R^T, and sample cubemap with explicit blur LOD.
export const WGSL_KERNEL_ENV_BACKGROUND_CUBE = CORE_WGSL_ASSETS['core/passes/env-background-cube']
  .replaceAll('__FX_TPL_0__', String(KERNEL_WGSL_HDR_GUARD))
  .replaceAll('__FX_TPL_1__', String(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE));

export const KERNEL_SSAO_COS_SIN_TURNS_WGSL = CORE_WGSL_ASSETS['core/passes/ssao-cos-sin-turns'];

export const WGSL_KERNEL_SSR_HISTORY_COPY = /*#__PURE__*/ (() =>
  SSR_WGSL_ASSETS['core/passes/ssr-history-copy'].replaceAll(
    '__FX_TPL_0__',
    String(KERNEL_FULLSCREEN_TRIANGLE),
  ))();

export const WGSL_KERNEL_MEDIUM_MSAA_PAIRED_RESOLVE = SINGLE_LAYER_MEDIUM_MSAA_PAIRED_WGSL.replace(
  '@group(1) @binding(0) var sourceColor : texture_multisampled_2d<f32>;\n@group(1) @binding(1) var sourceSampler : sampler;\n@group(1) @binding(3) var sourceDepth : texture_depth_multisampled_2d;\n@group(1) @binding(4) var sourceDepthSampler : sampler;',
  '@group(0) @binding(0) var sourceColor : texture_multisampled_2d<f32>;\n@group(0) @binding(1) var sourceDepth : texture_depth_multisampled_2d;',
);

export const WGSL_KERNEL_MEDIUM_MSAA_PAIRED_RESOLVE_WITH_DEPTH =
  WGSL_KERNEL_MEDIUM_MSAA_PAIRED_RESOLVE.replace(
    'struct PairedOutput {\n  @location(0) color: vec4<f32>,\n  @location(1) depth: f32,\n}',
    'struct PairedOutput {\n  @location(0) color: vec4<f32>,\n  @location(1) depth: f32,\n  @builtin(frag_depth) fragDepth: f32,\n}',
  ).replace(
    'return PairedOutput(textureLoad(sourceColor, pixel, selected.index), selected.depth);',
    'return PairedOutput(textureLoad(sourceColor, pixel, selected.index), selected.depth, selected.depth);',
  );

/** Colorless nearest covered Reverse-Z MSAA depth resolve (matches `msaa-depth-resolve.ts`). */
export const WGSL_KERNEL_DEPTH_RESOLVE_MSAA = CORE_WGSL_ASSETS['core/passes/depth-resolve-msaa'];

/** Paired nearest-sample MSAA depth + temporal surface resolve (matches `msaa-depth-resolve.ts`). */
export const WGSL_KERNEL_DEPTH_RESOLVE_MSAA_SURFACE =
  CORE_WGSL_ASSETS['core/passes/depth-resolve-msaa-surface'];

/** Colorless single-sample depth copy into a depth attachment. */
export const WGSL_KERNEL_DEPTH_COPY = CORE_WGSL_ASSETS['core/passes/depth-copy'];

export const WGSL_KERNEL_SHADOW_TILE_EXTRACT = CORE_WGSL_ASSETS['core/passes/shadow-tile-extract'];

export const WGSL_KERNEL_PRESENT_BLIT = CORE_WGSL_ASSETS['core/passes/present-blit']
  .replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_OUTPUT))
  .replaceAll('__FX_TPL_1__', String(KERNEL_FULLSCREEN_VERTEX));

function buildDeferredGbufferSurfaceBlocks(untextured: boolean): {
  readonly textureSamplingBlock: string;
  readonly normalPerturbBlock: string;
  readonly biasedHelperWgsl: string;
  readonly perturbHelperWgsl: string;
} {
  if (untextured) {
    return {
      textureSamplingBlock: POST_SHARED_WGSL_ASSETS['post/shared/gbuffer-untextured-sample'],
      normalPerturbBlock: '',
      biasedHelperWgsl: '',
      perturbHelperWgsl: '',
    };
  }
  return {
    textureSamplingBlock: CORE_WGSL_ASSETS['core/texture-sampling-block'],
    normalPerturbBlock: CORE_WGSL_ASSETS['core/normal-perturb-block'],
    biasedHelperWgsl: KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
    perturbHelperWgsl: KERNEL_WGSL_PERTURB_NORMAL_ARB,
  };
}

function buildDeferredGbufferOutputs(
  compact: boolean,
  compactChannels: boolean,
  withTemporal: boolean,
  surfaceDiffuseTransmission: boolean,
): {
  readonly outStructWgsl: string;
  readonly unlitOutWgsl: string;
  readonly litPackWgsl: string;
} {
  if (compact) {
    const chField = compactChannels ? '\n  @location(5) receiver_channels: u32,' : '';
    const tempField = withTemporal
      ? CORE_WGSL_ASSETS['core/passes/temp-field'].replaceAll(
          '__FX_TPL_0__',
          String(compactChannels ? 6 : 5),
        )
      : '';
    const chZero = compactChannels ? '\n    out.receiver_channels = 0u;' : '';
    const chLit = compactChannels ? '\n  out.receiver_channels = in.obj_meta.y;' : '';
    const tempZero = withTemporal ? '\n    out.temporal = temporal_out;' : '';
    const tempLit = withTemporal ? '\n  out.temporal = temporal_out;' : '';
    return {
      outStructWgsl: CORE_WGSL_ASSETS['core/passes/out-struct-deferred-g-buffer-out']
        .replaceAll('__FX_TPL_0__', String(chField))
        .replaceAll('__FX_TPL_1__', String(tempField)),
      unlitOutWgsl: `    out.gbuffer_a = 0u;
    out.gbuffer_b = 0u;
    out.gbuffer_c = 0u;
    out.gbuffer_d = 0u;${chZero}${tempZero}`,
      litPackWgsl: CORE_WGSL_ASSETS['core/lit-pack-subsurface']
        .replaceAll('__FX_TPL_0__', String(chLit))
        .replaceAll('__FX_TPL_1__', String(tempLit))
        .replaceAll(
          '__FX_TPL_2__',
          surfaceDiffuseTransmission
            ? /* wgsl */ ` else if (_model_code == 0u) {
      let dt = encodeStandardDiffuseTransmission(_fx_surf.diffuseTransmission, true);
      if ((dt >> 24u) != 0u) {
        shading_model = COMPACT_TWO_SIDED_FOLIAGE;
        custom_d = dt;
      }
    }`
            : '',
        ),
    };
  }
  const tempField = withTemporal ? '\n  @location(6) temporal: vec4<f32>,' : '';
  const tempZero = withTemporal ? '\n    out.temporal = temporal_out;' : '';
  const tempLit = withTemporal ? '\n  out.temporal = temporal_out;' : '';
  return {
    outStructWgsl: CORE_WGSL_ASSETS[
      'core/passes/out-struct-build-deferred-gbuffer-outputs'
    ].replaceAll('__FX_TPL_0__', String(tempField)),
    unlitOutWgsl: CORE_WGSL_ASSETS['core/unlit-out'].replaceAll('__FX_TPL_0__', String(tempZero)),
    litPackWgsl: CORE_WGSL_ASSETS['core/lit-pack-transmission'].replaceAll(
      '__FX_TPL_0__',
      String(tempLit),
    ),
  };
}

function resolveDeferredGbufferTemporalWgsl(
  skinned: boolean,
  withTemporal: boolean,
  custom: Kernel4BglCustomSurfaceOptions | undefined,
): {
  readonly effectiveCustom: Kernel4BglCustomSurfaceOptions | undefined;
  readonly structsWgsl: string;
  readonly group3Wgsl: string;
  readonly helperWgsl: string;
  readonly packWgsl: string;
} {
  if (!withTemporal) {
    return {
      effectiveCustom: custom,
      structsWgsl: '',
      group3Wgsl: '',
      helperWgsl: '',
      packWgsl: '',
    };
  }
  const hasDeform = custom?.vsDeformWgsl !== undefined && custom.vsDeformWgsl.length > 0;
  const hasPrevDeform =
    custom?.vsPrevDeformWgsl !== undefined && custom.vsPrevDeformWgsl.length > 0;
  const temporalVsAssign = skinned
    ? hasPrevDeform
      ? `  var prev_local_pos = pos;\n${custom.vsPrevDeformWgsl}\n  let _t_prev_wp = skin_mat * vec4<f32>(prev_local_pos, 1.0);\n  out.temporal_flags = 0u;\n  out.clip_delta = u_temporal_view.curr_vp * wp - u_temporal_view.prev_vp * _t_prev_wp;`
      : KERNEL_TEMPORAL_SKINNED_VS_EXTRA_WGSL
    : hasPrevDeform
      ? `  var prev_local_pos = pos;\n${custom.vsPrevDeformWgsl}\n  let _t_cand = u32(max(obj.params1.w, 0.0) + 0.5);\n  let _t_prev_obj = s_prev_objects[_t_cand];\n  out.temporal_flags = select(0u, _t_prev_obj.temporal_meta.x, _t_cand > 0u);\n  let _t_curr_clip = u_temporal_view.curr_vp * wp;\n  let _t_prev_wp = select(obj.world * vec4<f32>(prev_local_pos, 1.0), _t_prev_obj.prev_world * vec4<f32>(prev_local_pos, 1.0), _t_cand > 0u);\n  let _t_prev_clip = u_temporal_view.prev_vp * _t_prev_wp;\n  out.clip_delta = _t_curr_clip - _t_prev_clip;`
      : hasDeform
        ? KERNEL_TEMPORAL_RIGID_VS_EXTRA_WGSL.replace(
            'vec4<f32>(pos, 1.0)',
            'vec4<f32>(local_pos, 1.0)',
          )
        : KERNEL_TEMPORAL_RIGID_VS_EXTRA_WGSL;
  const prevVsExtra = custom?.vsExtraVaryingsWgsl;
  const vsExtraVaryingsWgsl =
    prevVsExtra !== undefined && prevVsExtra.length > 0
      ? `${prevVsExtra}\n${temporalVsAssign}`
      : temporalVsAssign;
  return {
    effectiveCustom: {
      skinned,
      extraVec4Count: custom?.extraVec4Count ?? 0,
      fsSurfaceWgsl: custom?.fsSurfaceWgsl ?? '',
      ...custom,
      extraVaryings: [
        ...(custom?.extraVaryings ?? []),
        { name: 'temporal_flags', type: 'u32', interpolate: 'flat' },
        { name: 'clip_delta', type: 'vec4<f32>' },
      ],
      vsExtraVaryingsWgsl,
    },
    structsWgsl: KERNEL_TEMPORAL_GROUP3_STRUCTS_WGSL,
    group3Wgsl:
      '\n@group(3) @binding(1) var<storage, read> s_prev_objects: array<PrevObjectTemporalGpu>;\n@group(3) @binding(2) var<uniform> u_temporal_view: TemporalViewUniform;',
    helperWgsl: SCENE_TEMPORAL_WGSL,
    packWgsl: CORE_WGSL_ASSETS['core/pack'],
  };
}

function deferredGbufferShader(
  skinned: boolean,
  untextured: boolean,
  withTemporal: boolean,
  compact = false,
  custom?: Kernel4BglCustomSurfaceOptions,
  compactChannels = false,
  lumenFillOnly = false,
): string {
  const bindings =
    custom !== undefined
      ? applyCustomGroup1Wgsl(kernelPbrBindings(skinned, custom.extraVec4Count), custom)
      : untextured
        ? applyCustomGroup1Wgsl(kernelPbrBindings(skinned), {
            skinned,
            extraVec4Count: 0,
            customGroup1BindingsWgsl: '',
            fsSurfaceWgsl: '',
          })
        : kernelPbrBindings(skinned);
  const skipStandardTextures = untextured || custom?.customGroup1BindingsWgsl !== undefined;
  const { textureSamplingBlock, normalPerturbBlock, biasedHelperWgsl, perturbHelperWgsl } =
    buildDeferredGbufferSurfaceBlocks(skipStandardTextures);
  const baseOutputs = buildDeferredGbufferOutputs(
    compact,
    compactChannels,
    withTemporal,
    custom?.surfaceDiffuseTransmission === true,
  );
  const outStructWgsl = lumenFillOnly
    ? compact
      ? `struct DeferredGBufferOut {\n  @location(0) gbuffer_a: u32,\n  @location(1) gbuffer_b: u32,\n  @location(2) gbuffer_c: u32,\n  @location(3) gbuffer_d: u32,\n};`
      : `struct DeferredGBufferOut {\n  @location(0) normal_packed: vec2<u32>,\n  @location(1) specular_packed: u32,\n  @location(2) albedo_packed: u32,\n  @location(3) context_packed: vec2<u32>,\n};`
    : baseOutputs.outStructWgsl;
  const unlitOutWgsl = lumenFillOnly ? '    discard;' : baseOutputs.unlitOutWgsl;
  const litPackWgsl =
    lumenFillOnly && !compact
      ? baseOutputs.litPackWgsl.replace(/^\s*out\.receiver_packed\s*=[^\n]*\n?/gm, '')
      : baseOutputs.litPackWgsl;
  const customHelperWgsl =
    custom?.helperWgsl !== undefined && custom.helperWgsl.length > 0
      ? `\n${custom.helperWgsl}\n`
      : '';
  const temporalCfg = resolveDeferredGbufferTemporalWgsl(skinned, withTemporal, custom);
  // A custom surface owns coverage. Its writable inputs must precede the hook
  // and both alpha tests. Built-in unlit draws keep their early return.
  const surfaceInputs = CORE_WGSL_ASSETS['core/passes/deferred-surface-inputs'];
  const hook = custom?.fsSurfaceWgsl ?? '';
  const opaqueAfterCoverage = custom?.opaqueAfterCoverage === true;
  let result = CORE_WGSL_ASSETS['core/passes/temporal-cfg']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(temporalCfg.structsWgsl))
    .replaceAll('__FX_TPL_2__', String(bindings))
    .replaceAll('__FX_TPL_3__', String(temporalCfg.group3Wgsl))
    .replaceAll(
      '__FX_TPL_4__',
      String(buildStandardVertexWgsl(skinned, temporalCfg.effectiveCustom)),
    )
    .replaceAll('__FX_TPL_5__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_6__', String(biasedHelperWgsl))
    .replaceAll('__FX_TPL_7__', String(perturbHelperWgsl))
    .replaceAll('__FX_TPL_8__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_9__', String(kernelWgslApplyFog('u_view', 'apply_view_fog', true)))
    .replaceAll('__FX_TPL_10__', String(KERNEL_WGSL_SPECULAR_AA))
    .replaceAll(
      '__FX_TPL_11__',
      opaqueAfterCoverage
        ? `${KERNEL_WGSL_ALPHA_HASH}\n${MATERIAL_OUTPUT_ALPHA_WGSL}`
        : KERNEL_WGSL_ALPHA_HASH,
    )
    .replaceAll('__FX_TPL_12__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_13__', String(KERNEL_WGSL_LOD_COVERAGE))
    .replaceAll('__FX_TPL_14__', String(KERNEL_WGSL_STANDARD_GBUFFER))
    .replaceAll('__FX_TPL_15__', String(temporalCfg.helperWgsl))
    .replaceAll('__FX_TPL_16__', String(customHelperWgsl))
    .replaceAll('__FX_TPL_17__', String(outStructWgsl))
    .replaceAll('__FX_TPL_18__', String(compact ? 'fs_gbuffer_compact' : 'fs_gbuffer'))
    .replaceAll('__FX_TPL_19__', String(textureSamplingBlock))
    .replaceAll('__FX_TPL_20__', String(normalPerturbBlock))
    .replaceAll('__FX_TPL_21__', String(KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG))
    .replaceAll('__FX_TPL_22__', String(temporalCfg.packWgsl))
    .replaceAll('__FX_TPL_23__', String(unlitOutWgsl))
    .replaceAll('__FX_TPL_24__', hook ? `${surfaceInputs}\n${hook}` : '')
    .replaceAll(
      '__FX_DEFERRED_OUTPUT_ALPHA__',
      opaqueAfterCoverage
        ? /* wgsl */ `
  // Only a hard mask. Preserve transparent, hashed, A2C and explicit no-blending output.
  if ((mat_flags & (1u | 2u | 256u | 512u | 2048u)) == 2u) {
    alpha = materialOutputAlpha(alpha, 1.0);
  }`
        : '',
    )
    .replaceAll('__FX_DEFERRED_LIT_INPUTS__', hook ? '' : surfaceInputs)
    .replaceAll('__FX_TPL_25__', String(litPackWgsl));
  if (lumenFillOnly) {
    result = result
      .replace(
        '    out.hdr_emissive = vec4<f32>(kernel_sanitize_signed_hdr(unlit_hdr), alpha);\n',
        '    let _u_hdr_unused = unlit_hdr;\n',
      )
      .replace(
        '  out.hdr_emissive = vec4<f32>(kernel_sanitize_hdr(emissive_hdr), alpha);\n',
        '  let _e_hdr_unused = emissive_hdr;\n',
      );
  }
  return result;
}

export const WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_COMPACT = deferredGbufferShader(
  false,
  false,
  false,
  true,
  undefined,
  false,
  true,
);
export const WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_COMPACT_SKINNED = deferredGbufferShader(
  true,
  false,
  false,
  true,
  undefined,
  false,
  true,
);
export const WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_FULL = deferredGbufferShader(
  false,
  false,
  false,
  false,
  undefined,
  false,
  true,
);
export const WGSL_KERNEL_DEFERRED_FORWARD_ONLY_GBUFFER_FULL_SKINNED = deferredGbufferShader(
  true,
  false,
  false,
  false,
  undefined,
  false,
  true,
);

export const WGSL_KERNEL_DEFERRED_GBUFFER = deferredGbufferShader(false, false, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED = deferredGbufferShader(true, false, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_UNTEXTURED = deferredGbufferShader(false, true, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_UNTEXTURED = deferredGbufferShader(
  true,
  true,
  false,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_TEMPORAL = deferredGbufferShader(false, false, true);
export const WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_TEMPORAL = deferredGbufferShader(
  true,
  false,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_UNTEXTURED_TEMPORAL = deferredGbufferShader(
  false,
  true,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_UNTEXTURED_TEMPORAL = deferredGbufferShader(
  true,
  true,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT = deferredGbufferShader(
  false,
  false,
  false,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SKINNED = deferredGbufferShader(
  true,
  false,
  false,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_UNTEXTURED = deferredGbufferShader(
  false,
  true,
  false,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SKINNED_UNTEXTURED = deferredGbufferShader(
  true,
  true,
  false,
  true,
);
// 24 B/px Compact Deferred always carries GBuffer D (customData / subsurface profile).
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS = WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT;
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS_SKINNED =
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SKINNED;
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS_UNTEXTURED =
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_UNTEXTURED;
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS_SKINNED_UNTEXTURED =
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SKINNED_UNTEXTURED;
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS = deferredGbufferShader(
  false,
  false,
  false,
  true,
  undefined,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_SKINNED = deferredGbufferShader(
  true,
  false,
  false,
  true,
  undefined,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_UNTEXTURED = deferredGbufferShader(
  false,
  true,
  false,
  true,
  undefined,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_SKINNED_UNTEXTURED =
  deferredGbufferShader(true, true, false, true, undefined, true);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_TEMPORAL = deferredGbufferShader(
  false,
  false,
  true,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_TEMPORAL_SKINNED = deferredGbufferShader(
  true,
  false,
  true,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_TEMPORAL_UNTEXTURED = deferredGbufferShader(
  false,
  true,
  true,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_TEMPORAL_SKINNED_UNTEXTURED =
  deferredGbufferShader(true, true, true, true);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_TEMPORAL = deferredGbufferShader(
  false,
  false,
  true,
  true,
  undefined,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_TEMPORAL_SKINNED = deferredGbufferShader(
  true,
  false,
  true,
  true,
  undefined,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_TEMPORAL_UNTEXTURED =
  deferredGbufferShader(false, true, true, true, undefined, true);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_CHANNELS_TEMPORAL_SKINNED_UNTEXTURED =
  deferredGbufferShader(true, true, true, true, undefined, true);

export function buildKernel4BglCustomDeferredGbufferWgsl(
  options: Kernel4BglCustomSurfaceOptions,
  compact = false,
  withTemporal = false,
): string {
  return deferredGbufferShader(options.skinned, false, withTemporal, compact, options);
}

const POINT_SHADOW_STUB_WGSL = CORE_WGSL_ASSETS['core/passes/point-shadow-stub'];

export function stripUnsupportedPointShadowCubeArrayWgsl(code: string): string {
  if (!code.includes('texture_depth_cube_array')) return code;
  return code
    .replace(
      /@group\(2\)\s*@binding\(23\)\s*var\s+t_shadow_point\s*:\s*texture_depth_cube_array\s*;/g,
      '',
    )
    .replace(
      /fn\s+sample_shadow_cube_vogel[\s\S]*?fn\s+sample_point_shadow_pcf[\s\S]*?\n\}/,
      POINT_SHADOW_STUB_WGSL,
    );
}

const INLINE_SSR_FULL_WGSL = kernelWgslInlineSsrHelper('s_env_cube');
const SSR_LINEAR_DEPTH_ONLY_WGSL = CORE_WGSL_ASSETS['core/passes/inline-ssr-helper'];

function stripForwardExtrasScreenAo(code: string): string {
  if (!code.includes('t_ssao_mask') || !code.includes('@binding(19)')) return code;
  // WGSL comment removal preserves source offsets, including nested block comments.
  const mask = /@group\(2\)\s*@binding\(19\)\s*var\s+t_ssao_mask\s*:[^;]+;\n?/.exec(
    stripWgslComments(code),
  );
  if (!mask) return code;
  const stripped = code.slice(0, mask.index) + code.slice(mask.index + mask[0].length);
  // The opaque permutation has no transparency guard. Match only the generated
  // AO block that reads binding 19, without spanning adjacent lighting blocks.
  return stripped.replace(
    /if\s*\(u_view\.ssr_proj_meta\.w\s*>\s*0\.5(?:\s*&&\s*(?:!is_transparent|!_is_tr_mat|\(mat_flags\s*&\s*1u\)\s*==\s*0u))?\s*\)\s*\{[^{}]*?\bao\s*=\s*(?:ao\s*\*|min\(\s*ao\s*,)\s*textureLoad\(t_ssao_mask,[^;]+;\s*\}/g,
    '',
  );
}

export function stripUnsupportedForwardExtrasWgsl(code: string): string {
  if (
    !code.includes('t_ssr_history') &&
    !code.includes('u_reflection_probes') &&
    !code.includes('t_reflection_probes') &&
    !code.includes('t_hzb') &&
    !code.includes('t_ssao_mask') &&
    !code.includes('t_volumetric_fog')
  ) {
    return code;
  }
  let next = code;
  if (next.includes(KERNEL_REFLECTION_PROBE_ARRAY_WGSL)) {
    next = next.replace(
      KERNEL_REFLECTION_PROBE_ARRAY_WGSL,
      KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL,
    );
  } else if (next.includes('t_reflection_probes') || next.includes('u_reflection_probes')) {
    next = next.replace(
      /struct\s+ReflectionProbeGpu[\s\S]*?fn\s+eval_reflection_probes_ibl\([\s\S]*?\n\}/,
      KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL,
    );
  }
  if (next.includes(INLINE_SSR_FULL_WGSL)) {
    next = next.replace(INLINE_SSR_FULL_WGSL, SSR_LINEAR_DEPTH_ONLY_WGSL);
  } else if (next.includes('fn kernel_trace_inline_ssr')) {
    next = next.replace(/fn\s+kernel_trace_inline_ssr\([\s\S]*?\n\}/, '');
  }
  if (next.includes(KERNEL_LUMEN_TRANSLUCENCY_GI_WGSL)) {
    next = next.replace(
      KERNEL_LUMEN_TRANSLUCENCY_GI_WGSL,
      KERNEL_LUMEN_TRANSLUCENCY_GI_DISABLED_WGSL,
    );
  } else if (next.includes(KERNEL_LUMEN_TRANSLUCENCY_GI_ONLY_WGSL)) {
    next = next.replace(
      KERNEL_LUMEN_TRANSLUCENCY_GI_ONLY_WGSL,
      KERNEL_LUMEN_TRANSLUCENCY_GI_DISABLED_WGSL,
    );
  }
  if (next.includes(KERNEL_VOLUMETRIC_FOG_3D_WGSL)) {
    next = next.replace(KERNEL_VOLUMETRIC_FOG_3D_WGSL, KERNEL_VOLUMETRIC_FOG_3D_DISABLED_WGSL);
  }
  next = next
    .replace(/@group\(2\)\s*@binding\(17\)\s*var\s+t_hzb\s*:[^;]+;\n?/g, '')
    .replace(/@group\(2\)\s*@binding\(18\)\s*var\s+t_ssr_history\s*:[^;]+;\n?/g, '')
    .replace(/@group\(2\)\s*@binding\(30\)\s*var\s+t_volumetric_fog\s*:[^;]+;\n?/g, '')
    .replace(
      /var\s+ssr_hit\s*=\s*vec4<f32>\(0\.0\);[\s\S]*?ssr_hit\s*=\s*vec4<f32>\(_?raw_ssr\.rgb[\s\S]*?;\s*\}/g,
      'let ssr_hit = vec4<f32>(0.0);',
    );
  return stripForwardExtrasScreenAo(next);
}
