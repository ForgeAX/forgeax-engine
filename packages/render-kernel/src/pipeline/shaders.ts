import { PIPELINE_WGSL_ASSETS, skinDualQuaternionWgsl } from '@forgeax/engine-shader';
// Cross-backend WGSL shader sources for the built-in KernelStandardPipeline.
// Supports Desktop Native (Metal/DX12/Vulkan), WebGPU/Dawn, and
// Browser WebGL2 WASM closure (uniform-buffer PBR fallback + identical Skybox/Bloom/Tonemap/FXAA).

import {
  ALPHA_HASH_WGSL,
  BLOOM_FILTER_WGSL,
  SCENE_TEMPORAL_WGSL,
  SINGLE_LAYER_MEDIUM_MSAA_PAIRED_WGSL,
  SPECULAR_AA_WGSL,
  STANDARD_GBUFFER_WGSL,
  STANDARD_OUTPUT_V2_WGSL,
} from '@forgeax/engine-shader';
import { WGSL_FORWARD_SCREEN_DATA_BASEPASS_HELPERS } from './forward-screen-data.js';
import {
  debugLineVertexLayout,
  KERNEL_CLUSTER_LOOKUP_WGSL,
  KERNEL_FULLSCREEN_OUTPUT,
  KERNEL_FULLSCREEN_TRIANGLE,
  KERNEL_FULLSCREEN_VERTEX,
  KERNEL_MATERIAL_CLIP_HELPER,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SCENE_OBJECT,
  KERNEL_STANDARD_MATERIAL_UNIFORM,
  KERNEL_STANDARD_TRANSMISSION_WGSL,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  KERNEL_WGSL_DIRECT_OUTPUT_ENCODE,
  KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES,
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_IBL_ENERGY_COMP,
  KERNEL_WGSL_PBR_BRDF,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
  type KernelForwardScreenMode,
  kernelDebugLinesShader,
  kernelFxaaShader,
  kernelLtcRectAreaWgsl,
  kernelPbrBindings,
  kernelPbrDirectLighting,
  kernelPbrLighting,
  kernelPbrVertex,
  kernelSolarTransmittanceWgsl,
  kernelUniformFallbackReverseZShadowWgsl,
  kernelWgslApplyFog,
  kernelWgslApplyTransparentAerial,
  kernelWgslInlineSsrHelper,
  kernelWgslTransformUv,
  skinnedVertexLayout,
  standardVertexLayout,
  UNIFORM_PBR_FLAG_INLINE_SSR,
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION,
  UNIFORM_PBR_FLAG_RECT_AREA_LTC,
  UNIFORM_PBR_FLAGS_ALL,
  UNIFORM_PBR_FLAGS_OIT_ALL,
} from './shared-shaders.js';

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
} from './deferred-lighting-shader.js';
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
} from './oit-pbr-shaders.js';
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
} from './shared-shaders.js';
export {
  UNIFORM_PBR_FLAG_INLINE_SSR,
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION,
  UNIFORM_PBR_FLAG_RECT_AREA_LTC,
  UNIFORM_PBR_FLAGS_ALL,
  UNIFORM_PBR_FLAGS_OIT_ALL,
};

export const KERNEL_VERTEX_LAYOUT_STANDARD = standardVertexLayout();

export const KERNEL_VERTEX_LAYOUT_SKINNED = skinnedVertexLayout();

export const KERNEL_VERTEX_LAYOUT_DEBUG_LINES = debugLineVertexLayout();

const PBR_LIGHTING_DEFAULT = kernelPbrLighting('textureSampleCompareLevel', {
  typedShadowArrays: true,
  pointShadow: true,
  ltcManualBilinear: false,
  ltcSamplerIdent: 's_env_cube',
});
const DIRECT_LIGHTING_DEFAULT = kernelPbrDirectLighting(true, true, true, true, {
  typedShadowArrays: true,
  ltcLuts: true,
  forwardScreenMode: 'none',
  solarTransmittance: true,
});

export interface Kernel4BglCustomVarying {
  readonly name: string;
  readonly type: string;
  readonly interpolate?: string;
}

export interface Kernel4BglCustomSurfaceOptions {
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
  /** Optional WGSL snippet appended right before `return out;` in `vs_main` to override `out.pos` / `out.uv` (e.g. fullscreen clip-space custom vertex shaders). */
  readonly vsClipOverrideWgsl?: string;
  readonly extraVaryings?: readonly Kernel4BglCustomVarying[];
  readonly vsExtraVaryingsWgsl?: string;
  readonly fsSurfaceWgsl: string;
  /** Optional WGSL snippet overriding `f0_dielectric`, `spec_f90`, `f0`, `anisotropy`, `aniso_t`, `aniso_b` right before direct/IBL lighting. */
  readonly fsSpecularOverrideWgsl?: string;
  /** Optional WGSL snippet evaluated once right before the direct lighting loop (e.g. hoisted screen-space derivatives of loop-invariant inputs so gradient ops stay outside dynamic loops). */
  readonly fsDirectLightingPreLoopWgsl?: string;
  /** Optional WGSL snippet evaluated inside each active light iteration (`if (atten > 0.0)`) to add custom direct lighting contributions. */
  readonly fsDirectLightingDeltaWgsl?: string;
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
      }
    | undefined;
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
  /** When true, omits the `apply_transparent_aerial` raymarch helper and call sites for opaque custom TSL shaders where `is_transparent` is always false. */
  readonly noTransparentAerial?: boolean | undefined;
}

export function applyCustomGroup1Wgsl(
  bindingsWgsl: string,
  custom?: Kernel4BglCustomSurfaceOptions,
): string {
  if (custom?.customGroup1BindingsWgsl !== undefined) {
    return bindingsWgsl.replace(
      PIPELINE_WGSL_ASSETS['shaders/001'],
      custom.customGroup1BindingsWgsl,
    );
  }
  if (custom?.extraGroup1BindingsWgsl !== undefined && custom.extraGroup1BindingsWgsl.length > 0) {
    return bindingsWgsl.replace(
      '@group(1) @binding(6) var t_occlusion: texture_2d<f32>;',
      PIPELINE_WGSL_ASSETS['shaders/002'].replaceAll(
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
  };
}

export function buildStandardVertexWgsl(
  skinned: boolean,
  custom?: Kernel4BglCustomSurfaceOptions,
): string {
  let vs = kernelPbrVertex(skinned, true, custom?.passVertexIndex === true);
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
  const extraOutFields: string[] = [
    '  @location(7) local_pos: vec3<f32>,',
    '  @location(8) @interpolate(flat) obj_meta: vec4<u32>,',
    '  @location(9) v_alpha: f32,',
  ];
  const customXY = custom?.customObjectParamsXY === true;
  const lightChannelsExpr = customXY ? '0xffffffffu' : '~bitcast<u32>(obj.params1.y)';
  const lodFadeBitsExpr = customXY ? '0u' : 'bitcast<u32>(obj.params1.x)';
  const extraOutAssigns: string[] = [
    `  out.local_pos = ${localExpr};`,
    `  out.obj_meta = vec4<u32>(select(0u, 1u, obj.params1.z > -0.5 && obj.params1.z < 1.5), ${lightChannelsExpr}, ${lodFadeBitsExpr}, s_instance_rows[inst]);`,
    '  out.v_alpha = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);',
  ];
  let nextLoc = 10;
  if (custom?.extraVaryings !== undefined && custom.extraVaryings.length > 0) {
    for (let i = 0; i < custom.extraVaryings.length; i++) {
      const v = custom.extraVaryings[i] as Kernel4BglCustomVarying;
      const interp = v.interpolate !== undefined ? ` @interpolate(${v.interpolate})` : '';
      extraOutFields.push(
        PIPELINE_WGSL_ASSETS['shaders/003']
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
      '  @location(6) world_b: vec3<f32>,\n};',
      PIPELINE_WGSL_ASSETS['shaders/004'].replaceAll(
        '__FX_TPL_0__',
        String(extraOutFields.join('\n')),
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

export const KERNEL_WGSL_LOD_COVERAGE = PIPELINE_WGSL_ASSETS['shaders/005'];

function composeDirectLightingWgsl(
  custom?: Kernel4BglCustomSurfaceOptions,
  forwardScreenMode: KernelForwardScreenMode = 'none',
): string {
  let directLightingWgsl =
    forwardScreenMode === 'none'
      ? DIRECT_LIGHTING_DEFAULT
      : kernelPbrDirectLighting(true, true, true, true, {
          typedShadowArrays: true,
          ltcLuts: true,
          forwardScreenMode,
          solarTransmittance: true,
        });
  const hasFinishHook =
    custom?.fsFinishLightingWgsl !== undefined && custom.fsFinishLightingWgsl.length > 0;
  if (custom?.fsSpecularOverrideWgsl !== undefined && custom.fsSpecularOverrideWgsl.length > 0) {
    directLightingWgsl = directLightingWgsl
      .replace('  let f0_dielectric =', '  var f0_dielectric =')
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
  if (hasFinishHook) {
    directLightingWgsl = directLightingWgsl
      .replace(
        '  var direct = vec3<f32>(0.0);',
        '  var direct = vec3<f32>(0.0);\n  var sheen_direct = vec3<f32>(0.0);',
      )
      .replace(
        '      direct = direct + eval_physical_brdf(n, v, l, spec_l, spec_energy, base, f0, spec_f90, roughness, metallic, ndotv, ms_comp, kd_f0_d, kd_one_minus_m, clearcoat, cc_rough, sheen, sheen_color, sheen_rough, transmission, anisotropy, aniso_t, aniso_b) * radiance;',
        `      let _sheen_e_dir = select(1.0, clamp(1.0 - sheen * max(sheen_color.r, max(sheen_color.g, sheen_color.b)) * max(ibl_sheen_brdf(ndotv, sheen_rough), ibl_sheen_brdf(max(dot(n, l), 0.0), sheen_rough)), 0.0, 1.0), sheen > 0.0);
      direct = direct + eval_physical_brdf(n, v, l, spec_l, spec_energy, base, f0, spec_f90, roughness, metallic, ndotv, ms_comp, kd_f0_d, kd_one_minus_m, clearcoat, cc_rough, 0.0, sheen_color, sheen_rough, transmission, anisotropy, aniso_t, aniso_b) * (radiance * _sheen_e_dir);
      if (sheen > 0.0) {
        sheen_direct = sheen_direct + eval_direct_sheen(n, v, l, ndotv, sheen, sheen_color, sheen_rough) * radiance;
      }`,
      );
  }
  if (
    custom?.fsDirectLightingPreLoopWgsl !== undefined &&
    custom.fsDirectLightingPreLoopWgsl.length > 0
  ) {
    const preLoopAnchor = directLightingWgsl.includes('  let _cl_active = s_cluster_data[0u] > 0u;')
      ? '  let _cl_active = s_cluster_data[0u] > 0u;'
      : '  var i_next: u32 = 0u;';
    directLightingWgsl = directLightingWgsl.replace(
      preLoopAnchor,
      `${custom.fsDirectLightingPreLoopWgsl}\n${preLoopAnchor}`,
    );
  }
  if (
    custom?.fsDirectLightingDeltaWgsl !== undefined &&
    custom.fsDirectLightingDeltaWgsl.length > 0
  ) {
    const anchor = hasFinishHook
      ? '      if (sheen > 0.0) {\n        sheen_direct = sheen_direct + eval_direct_sheen(n, v, l, ndotv, sheen, sheen_color, sheen_rough) * radiance;\n      }'
      : '      direct = direct + eval_physical_brdf(n, v, l, spec_l, spec_energy, base, f0, spec_f90, roughness, metallic, ndotv, ms_comp, kd_f0_d, kd_one_minus_m, clearcoat, cc_rough, sheen, sheen_color, sheen_rough, transmission, anisotropy, aniso_t, aniso_b) * radiance;';
    directLightingWgsl = directLightingWgsl.replace(
      anchor,
      `${anchor}\n${custom.fsDirectLightingDeltaWgsl}`,
    );
  }
  if (custom?.lightsOverrideExtraSlot !== undefined) {
    directLightingWgsl = directLightingWgsl.replace(
      'in.obj_meta.y',
      `(bitcast<u32>(u_mat.extra[${custom.lightsOverrideExtraSlot + 1}].w) & 0x007fffffu)`,
    );
  }
  return directLightingWgsl;
}

function standardPbrFragmentAlphaWgsl(noDiscard: boolean): string {
  if (noDiscard) {
    return /* wgsl */ `
  let is_transparent = false;
  let is_no_blending = (mat_flags & 2048u) != 0u;
  if (!is_no_blending) {
    alpha = 1.0;
  }`;
  }
  return /* wgsl */ `
  let alpha_fw = fwidth(alpha);
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.618033989);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  var _vc_any = false;
  var _vc_all = true;
  var _vc_cnt = 0u;
  if (has_cp0) {
    let _o = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    _vc_any = _vc_any || _o;
    _vc_all = _vc_all && _o;
    _vc_cnt = _vc_cnt + 1u;
  }
  if (has_cp1) {
    let _o = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    _vc_any = _vc_any || _o;
    _vc_all = _vc_all && _o;
    _vc_cnt = _vc_cnt + 1u;
  }
  for (var _vci: u32 = 0u; _vci < 4u; _vci = _vci + 1u) {
    let _vcp = u_view.clip_planes_ext[_vci];
    if (dot(_vcp.xyz, _vcp.xyz) > 0.0) {
      let _o = dot(in.world_pos, _vcp.xyz) + _vcp.w < 0.0;
      _vc_any = _vc_any || _o;
      _vc_all = _vc_all && _o;
      _vc_cnt = _vc_cnt + 1u;
    }
  }
  if (_vc_cnt > 0u && select(_vc_any, _vc_all, u_view.clip_meta.x > 0.5)) {
    discard;
  }
  if ((has_cp0 || has_cp1) && !is_front && u_view.clip_meta.z > 0.5) {
    let d0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w;
    let d1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w;
    let use_cp0 = has_cp0 && (!has_cp1 || d0 <= d1);
    n = -normalize(select(u_view.clip_plane1.xyz, u_view.clip_plane.xyz, use_cp0));
  }
  if (clippedByMaterialPlanes(in.world_pos, false)) {
    discard;
  }
  // UE 5.8.1 BasePassPixelShader.usf (MATERIALBLENDING_MASKED_USING_COVERAGE):
  // alpha-to-coverage requires an MSAA target; single-sampled masked materials use standard alphaTest discard.
  let is_a2c = (mat_flags & 512u) != 0u && (u_view.view_flags.x & 128u) != 0u;
  if ((mat_flags & 2u) != 0u) {
    if (is_a2c) {
      alpha = smoothstep(alpha_cutoff, alpha_cutoff + max(alpha_fw, 1e-4), alpha);
      if (alpha <= 0.0) {
        discard;
      }
    } else if (alpha <= alpha_cutoff) {
      discard;
    }
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }
  let is_transparent = (mat_flags & 1u) != 0u;
  let is_no_blending = (mat_flags & 2048u) != 0u;
  if (!is_transparent && !is_a2c && !is_no_blending) {
    alpha = 1.0;
  }`;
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
    hemiDirExpr: loSlot !== undefined ? `u_mat.extra[${loSlot + 2}].xyz` : 'u_view.fog_params2.yzw',
    skyIrrOnlyExpr: loSlot !== undefined ? 'true' : '((u_view.view_flags.x & 256u) != 0u)',
  };
}

function buildStandardPbrUnlitTailWgsl(noDiscard: boolean, unfoggedOpaque: boolean): string {
  const aerialWgsl = noDiscard
    ? '  let unlit_air = unlit_raw;'
    : `  var unlit_air = unlit_raw;
  if (is_transparent) {
    unlit_air = apply_transparent_aerial(unlit_raw, in.world_pos, is_additive);
  }`;
  const opaqueFogExpr = unfoggedOpaque
    ? 'true'
    : `((u_view.view_flags.x & ${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u) != 0u)`;
  return `
  let unlit_direct_flags = u32(max(u_view.direct_output_params.w, 0.0) + 0.5);
  let unlit_skip_tm = (mat_flags & 262144u) != 0u && u_view.direct_output_params.x >= 0.5 && (unlit_direct_flags & 8u) != 0u;
  let unlit_raw = base * select(u_view.camera_pos_exposure.w, 1.0, unlit_skip_tm);
${aerialWgsl}
  let external_opaque_fog = ${opaqueFogExpr};
  var unlit_hdr = unlit_air;
  if (!skip_fog && (is_transparent || !external_opaque_fog)) {
    unlit_hdr = apply_view_fog(unlit_air, in.world_pos, is_additive);
  }
  let unlit_direct_premul_mask = select(unlit_direct_flags, unlit_direct_flags & ~4u, is_transparent && !is_premul);
  let unlit_direct_params = vec4<f32>(
    select(u_view.direct_output_params.x, 1.0, unlit_skip_tm),
    u_view.direct_output_params.y,
    u_view.direct_output_params.z,
    f32(unlit_direct_premul_mask),
  );
  let unlit_direct = kernel_encode_direct_output_rgba(kernel_sanitize_signed_hdr(unlit_hdr), alpha, unlit_direct_params, in.pos.xy);
  let unlit_direct_premul = u_view.direct_output_params.x >= 0.5 && (unlit_direct_premul_mask & 4u) != 0u;
  let unlit_out = select(unlit_direct.rgb, unlit_direct.rgb * alpha, is_premul && !unlit_direct_premul);
  return vec4<f32>(unlit_out, unlit_direct.a);
}
`;
}

function buildStandardPbrForwardScreenSetupWgsl(
  forwardScreenMode: KernelForwardScreenMode,
): string {
  if (forwardScreenMode === 'route-a') {
    return /* wgsl */ `
  var _fsd_sun_shadow = 1.0;
  var _fsd_ao = 1.0;
  if (!is_transparent) {
    let _fsd_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
    let _fsd_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), _fsd_dims - vec2<i32>(1));
    let _fsd_sample = textureLoad(t_scene_backdrop, _fsd_px, 0);
    _fsd_sun_shadow = _fsd_sample.r;
    _fsd_ao = _fsd_sample.a;
  }`;
  }
  if (forwardScreenMode === 'route-b') {
    return /* wgsl */ `
  var _fsd_contact = 1.0;
  var _fsd_ao = 1.0;
  if (!is_transparent) {
    let _fsd_atlas_dims = textureDimensions(t_scene_backdrop, 0);
    if (_fsd_atlas_dims.x >= 2u && _fsd_atlas_dims.y >= 2u) {
      let _fsd_screen_size = max(_fsd_atlas_dims / vec2<u32>(2u, 2u), vec2<u32>(1u, 1u));
      let _fsd_dcol = sampleStandardScreenData(in.world_pos, u_view.view_proj, _fsd_screen_size, 1u, t_scene_backdrop);
      let _fsd_dnrm = sampleStandardScreenData(in.world_pos, u_view.view_proj, _fsd_screen_size, 2u, t_scene_backdrop);
      let _fsd_drgh = sampleStandardScreenData(in.world_pos, u_view.view_proj, _fsd_screen_size, 3u, t_scene_backdrop);
      let _fsd_dec = applyStandardScreenDecals(base, n, roughness, _fsd_dcol, _fsd_dnrm, _fsd_drgh);
      base = _fsd_dec.baseColor;
      n = _fsd_dec.normalWS;
      roughness = clamp(_fsd_dec.roughness, 0.045, 1.0);
      _fsd_contact = sampleStandardContactShadow(in.world_pos, u_view.view_proj, _fsd_screen_size, t_scene_backdrop);
      _fsd_ao = sampleStandardScreenAo(in.world_pos, u_view.view_proj, _fsd_screen_size, t_scene_backdrop);
    }
  }`;
  }
  return '';
}

function buildStandardPbrForwardExtrasWgsl(
  forwardExtras: boolean,
  forwardScreenMode: KernelForwardScreenMode,
): string {
  const screenAoStmt =
    forwardScreenMode !== 'none'
      ? '  ao = ao * _fsd_ao;'
      : forwardExtras
        ? `  if (u_view.ssr_proj_meta.w > 0.5 && !is_transparent) {
    let ssao_dims = vec2<i32>(textureDimensions(t_ssao_mask, 0));
    let ssao_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), ssao_dims - vec2<i32>(1));
    ao = ao * textureLoad(t_ssao_mask, ssao_px, 0).r;
  }`
        : '';
  if (!forwardExtras) {
    return `${screenAoStmt}\n  let ssr_hit = vec4<f32>(0.0);`;
  }
  return `${screenAoStmt}
  var ssr_hit = vec4<f32>(0.0);
  if (u_view.ssr_params.x > 0.5 && !is_transparent && roughness < u_view.ssr_params.w) {
    let ssr_r = normalize(reflect(-v, n));
    let raw_ssr = kernel_trace_inline_ssr(
      in.world_pos,
      n,
      ssr_r,
      roughness,
      u_view.view_proj,
      u_view.ssr_prev_view_proj,
      u_view.ssr_params,
      u_view.ssr_proj_meta,
    );
    ssr_hit = vec4<f32>(raw_ssr.rgb / max(u_view.camera_pos_exposure.w, 1e-4), raw_ssr.a);
  }`;
}

function buildStandardPbrIndirectEnvWgsl(fsIndirectLightingWgsl: string | undefined): string {
  if (fsIndirectLightingWgsl === undefined || fsIndirectLightingWgsl.length === 0) {
    return `    ambient = ambient + eval_ibl_multiscatter(base_diff, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, ao, env_rad, env_irr, 1.0);`;
  }
  return `    let _dfg = env_approximate_dfg(roughness, ndotv);
    let _ems = clamp(1.0 - _dfg.x - _dfg.y, 0.0, 1.0);
    let _single_d = f0_dielectric * _dfg.x + vec3<f32>(_dfg.y * dielectric_f90);
    let _favg_d = f0_dielectric + (vec3<f32>(1.0) - f0_dielectric) * (1.0 / 21.0);
    let _multi_d = _single_d * _favg_d * _ems / max(vec3<f32>(1.0) - _ems * _favg_d, vec3<f32>(1e-6));
    let _single_m = base * _dfg.x + vec3<f32>(_dfg.y);
    let _favg_m = base + (vec3<f32>(1.0) - base) * (1.0 / 21.0);
    let _multi_m = _single_m * _favg_m * _ems / max(vec3<f32>(1.0) - _ems * _favg_m, vec3<f32>(1e-6));
    let _single = mix(_single_d, _single_m, metallic);
    let _multi = mix(_multi_d, _multi_m, metallic);
    let _spec_ao = clamp(pow(max(ndotv + ao, 0.0), r2) - 1.0 + ao, 0.0, 1.0);
    indirect_specular = env_rad * _single * _spec_ao + env_irr * _multi * ao;
    let _kd = max(vec3<f32>(1.0) - _single_d - _multi_d, vec3<f32>(0.0)) * (1.0 - metallic);
    indirect_diffuse = indirect_diffuse + base_diff * _kd * env_irr * ao;
${fsIndirectLightingWgsl}
    ambient = indirect_diffuse + indirect_specular;`;
}

function buildStandardPbrIndirectSolidWgsl(fsIndirectLightingWgsl: string | undefined): string {
  if (fsIndirectLightingWgsl === undefined || fsIndirectLightingWgsl.length === 0) {
    return `    if ((solid_scale > 0.0 || probe_blend > 0.0 || _rp_base.a > 0.0 || ssr_hit.a > 0.0 || planar_refl.a > 0.0) && !sky_irradiance_only) {
      ambient = eval_ibl_multiscatter(base_diff, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, ao, solid_rad, solid_irr, 1.0);
    }`;
  }
  return `    if ((solid_scale > 0.0 || probe_blend > 0.0 || _rp_base.a > 0.0 || ssr_hit.a > 0.0 || planar_refl.a > 0.0) && !sky_irradiance_only) {
      let _r2 = roughness * roughness;
      let _dfg = env_approximate_dfg(roughness, ndotv);
      let _ems = clamp(1.0 - _dfg.x - _dfg.y, 0.0, 1.0);
      let _single_d = f0_dielectric * _dfg.x + vec3<f32>(_dfg.y * dielectric_f90);
      let _favg_d = f0_dielectric + (vec3<f32>(1.0) - f0_dielectric) * (1.0 / 21.0);
      let _multi_d = _single_d * _favg_d * _ems / max(vec3<f32>(1.0) - _ems * _favg_d, vec3<f32>(1e-6));
      let _single_m = base * _dfg.x + vec3<f32>(_dfg.y);
      let _favg_m = base + (vec3<f32>(1.0) - base) * (1.0 / 21.0);
      let _multi_m = _single_m * _favg_m * _ems / max(vec3<f32>(1.0) - _ems * _favg_m, vec3<f32>(1e-6));
      let _single = mix(_single_d, _single_m, metallic);
      let _multi = mix(_multi_d, _multi_m, metallic);
      let _spec_ao = clamp(pow(max(ndotv + ao, 0.0), _r2) - 1.0 + ao, 0.0, 1.0);
      indirect_specular = solid_rad * _single * _spec_ao + solid_irr * _multi * ao;
      let _kd = max(vec3<f32>(1.0) - _single_d - _multi_d, vec3<f32>(0.0)) * (1.0 - metallic);
      indirect_diffuse = base_diff * _kd * solid_irr * ao;
    } else {
      indirect_diffuse = ambient;
      indirect_specular = vec3<f32>(0.0);
    }
    ${fsIndirectLightingWgsl}
    ambient = indirect_diffuse + indirect_specular;`;
}

function resolveStandardPbrLightingLib(pointShadow: boolean, ltcManualBilinear: boolean): string {
  if (pointShadow && !ltcManualBilinear) return PBR_LIGHTING_DEFAULT;
  return kernelPbrLighting('textureSampleCompareLevel', {
    typedShadowArrays: true,
    pointShadow,
    ltcManualBilinear,
    ltcSamplerIdent: 's_env_cube',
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

function buildStandardPbrPreambles(
  isUnlitOnly: boolean,
  forwardExtras: boolean,
  pointShadow: boolean,
  ltcManualBilinear: boolean,
  forwardScreenMode: KernelForwardScreenMode,
  unfoggedOpaque: boolean,
): {
  readonly iblCompPreamble: string;
  readonly pbrPreamble: string;
  readonly forwardExtrasBindings: string;
  readonly inlineSsrHelperWgsl: string;
  readonly opaqueFogExpr: string;
} {
  const reflectionProbesWgsl = forwardExtras
    ? KERNEL_REFLECTION_PROBE_ARRAY_WGSL
    : KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL;
  const pbrLightingWgsl = resolveStandardPbrLightingLib(pointShadow, ltcManualBilinear);
  const forwardScreenHelpersWgsl =
    forwardScreenMode === 'route-b' ? `${WGSL_FORWARD_SCREEN_DATA_BASEPASS_HELPERS}\n` : '';
  const pbrPreamble = isUnlitOnly
    ? `${KERNEL_CLUSTER_LOOKUP_WGSL}\n`
    : `${pbrLightingWgsl}\n${KERNEL_PLANAR_REFLECTION_FUNCS_WGSL}\n${KERNEL_CLUSTER_LOOKUP_WGSL}\n${reflectionProbesWgsl}\n${KERNEL_STANDARD_TRANSMISSION_WGSL}\n${forwardScreenHelpersWgsl}`;
  const iblCompPreamble = isUnlitOnly ? '' : `${KERNEL_WGSL_IBL_ENERGY_COMP}\n`;
  const forwardExtrasBindings = forwardExtras ? PIPELINE_WGSL_ASSETS['shaders/006'] : '';
  const inlineSsrHelperWgsl = forwardExtras
    ? kernelWgslInlineSsrHelper('s_env_cube')
    : isUnlitOnly
      ? ''
      : PIPELINE_WGSL_ASSETS['shaders/007'];
  const opaqueFogExpr = unfoggedOpaque
    ? 'true'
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

function standardPbrShader(
  skinned: boolean,
  rawCustom?: Kernel4BglCustomSurfaceOptions,
  noDiscard = false,
  forwardExtras = rawCustom?.forwardExtras !== false,
): string {
  const custom = packCustomSurfaceOptions(rawCustom);
  const writesFragDepth = custom?.fsWritesFragDepth === true;
  const skipDiscard = noDiscard || (custom?.opaqueNoDiscard === true && !writesFragDepth);
  const skipTransparentAerial = skipDiscard || custom?.noTransparentAerial === true;
  const pointShadow = custom?.pointShadow !== false;
  const ltcManualBilinear = custom?.ltcManualBilinear === true;
  const unfoggedOpaque = custom?.unfoggedOpaque === true;
  const vsName = custom?.vertexEntryPoint ?? 'vs_main';
  const fsName = custom?.fragmentEntryPoint ?? 'fs_main';
  const forwardScreenMode = resolveForwardScreenMode(custom, fsName);
  const bindings = applyCustomGroup1Wgsl(
    kernelPbrBindings(skinned, custom?.extraVec4Count, pointShadow),
    custom,
  );
  const { helpers, surfaceHook, hasFinishHook, hasIndirectHook } =
    buildStandardPbrCustomHooks(custom);
  const vsWgsl = buildStandardVertexWgsl(skinned, custom);
  const directLightingWgsl = composeDirectLightingWgsl(custom, forwardScreenMode);
  const isUnlitOnly = custom?.unlit === true;
  const unlitCond = isUnlitOnly ? 'true' : '(mat_flags & 8u) != 0u';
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
    forwardExtras,
    pointShadow,
    ltcManualBilinear,
    forwardScreenMode,
    unfoggedOpaque,
  );
  const namedVsWgsl =
    vsName === 'vs_main' ? vsWgsl : vsWgsl.replace('fn vs_main(', `fn ${vsName}(`);
  const forwardScreenSetupWgsl = buildStandardPbrForwardScreenSetupWgsl(forwardScreenMode);
  return PIPELINE_WGSL_ASSETS['shaders/044']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(bindings))
    .replaceAll('__FX_TPL_2__', String(forwardExtrasBindings))
    .replaceAll('__FX_TPL_3__', String(helpers))
    .replaceAll('__FX_TPL_4__', String(namedVsWgsl))
    .replaceAll('__FX_TPL_5__', String(iblCompPreamble))
    .replaceAll('__FX_TPL_6__', String(pbrPreamble))
    .replaceAll('__FX_TPL_7__', String(inlineSsrHelperWgsl))
    .replaceAll('__FX_TPL_8__', String(kernelWgslApplyFog('u_view', 'apply_view_fog', true)))
    .replaceAll(
      '__FX_TPL_9__',
      String(
        skipTransparentAerial
          ? ''
          : kernelWgslApplyTransparentAerial('u_view', 'apply_transparent_aerial'),
      ),
    )
    .replaceAll('__FX_TPL_10__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_11__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_12__', String(KERNEL_WGSL_PERTURB_NORMAL_ARB))
    .replaceAll('__FX_TPL_13__', String(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE))
    .replaceAll('__FX_TPL_14__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_15__', String(skipDiscard ? '' : KERNEL_WGSL_ALPHA_HASH))
    .replaceAll('__FX_TPL_16__', String(KERNEL_WGSL_SPECULAR_AA))
    .replaceAll('__FX_TPL_17__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_18__', String(skipDiscard ? '' : KERNEL_WGSL_LOD_COVERAGE))
    .replaceAll('__FX_TPL_19__', String(KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES))
    .replaceAll('__FX_TPL_20__', String(fsName))
    .replaceAll('__FX_TPL_21__', String(surfaceHook))
    .replaceAll('__FX_TPL_22__', String(standardPbrFragmentAlphaWgsl(skipDiscard)))
    .replaceAll(
      '__FX_TPL_23__',
      String(
        isUnlitOnly
          ? buildStandardPbrUnlitTailWgsl(skipTransparentAerial, unfoggedOpaque)
          : `
  let is_unlit = ${unlitCond};
  let direct_flags = u32(max(u_view.direct_output_params.w, 0.0) + 0.5);
  let skip_direct_tm = (mat_flags & 262144u) != 0u && u_view.direct_output_params.x >= 0.5 && (direct_flags & 8u) != 0u;
  let direct_exposure = select(u_view.camera_pos_exposure.w, 1.0, skip_direct_tm);
  var lit_raw = base * direct_exposure;
  if (!is_unlit) {${forwardScreenSetupWgsl}

${directLightingWgsl}

${buildStandardPbrForwardExtrasWgsl(forwardExtras, forwardScreenMode)}
  let base_diff = base * (1.0 - transmission);
  let hemi_dir = ${hemiDirExpr};
  let hemi_len = length(hemi_dir);
  let hemi_up = select(vec3<f32>(0.0, 1.0, 0.0), hemi_dir / hemi_len, hemi_len > 1e-4);
  let hemi = mix(${groundColorExpr}, ${skyColorIntExpr}.rgb, dot(n, hemi_up) * 0.5 + 0.5);
  let has_env = ${envMetaExpr}.x > 0.0;
  let sky_i = max(${skyColorIntExpr}.w, 0.0);
  let _probe_eval = eval_view_light_probes(in.world_pos, n);
  let probe_blend = _probe_eval.w;
  let probe_irr = _probe_eval.rgb;
  let base_hemi_irr = mix(hemi * sky_i, probe_irr, probe_blend);
  let hemi_kd = eval_dielectric_diffuse_kd(f0_dielectric, dielectric_f90, roughness, metallic, ndotv);
  var ambient = base_diff * hemi_kd * base_hemi_irr * ao;
  var env_irr_out = base_hemi_irr;${
    hasIndirectHook
      ? '\n  var indirect_diffuse = ambient;\n  var indirect_specular = vec3<f32>(0.0);'
      : ''
  }
  let sky_irradiance_only = ${skyIrrOnlyExpr};
  let r2 = roughness * roughness;
  var ibl_n = n;
  // UE 5.8.1 ModifyGGXAnisotropicNormalRoughness / Filament KHR_materials_anisotropy:
  // Bend the IBL reflection normal around the unit geometric anisotropic bitangent (aniso_geom_b)
  // with the fourth-power roughness falloff (1 - anisotropy * (1 - roughness))^4.
  if (has_env && anisotropy > 0.001) {
    let aniso_tangent = cross(aniso_geom_b, v);
    let bent_n_raw = cross(aniso_tangent, aniso_geom_b);
    let bent_n_len2 = dot(bent_n_raw, bent_n_raw);
    let bent_n = select(n, bent_n_raw * inverseSqrt(bent_n_len2), bent_n_len2 > 1e-8);
    let aniso_keep = clamp(1.0 - anisotropy * (1.0 - roughness), 0.0, 1.0);
    let aniso_keep2 = aniso_keep * aniso_keep;
    let ibl_n_raw = mix(bent_n, n, aniso_keep2 * aniso_keep2);
    let ibl_n_len2 = dot(ibl_n_raw, ibl_n_raw);
    ibl_n = select(n, ibl_n_raw * inverseSqrt(ibl_n_len2), ibl_n_len2 > 1e-8);
  }
  // Off-specular peak direction for GGX IBL (UE 5.8.1 GetOffSpecularPeakReflectionDir).
  let off_s_base = clamp(1.0 - r2, 0.0, 1.0);
  let off_lerp = select(
    off_s_base * (sqrt(off_s_base) + r2),
    clamp(1.0 - r2 * r2, 0.0, 1.0),
    has_env && anisotropy > 0.001,
  );
  let r_dir = normalize(mix(ibl_n, reflect(-v, ibl_n), off_lerp));
  let cc_r = max(cc_rough, 0.045);
  let cc_r2 = cc_r * cc_r;
  let cc_off_s = clamp(1.0 - cc_r2, 0.0, 1.0);
  let cc_r_dir = normalize(mix(n, reflect(-v, n), cc_off_s * (sqrt(cc_off_s) + cc_r2)));
  let want_cc_ibl = clearcoat > 0.0 && (has_env || !sky_irradiance_only);
  var _rp_base = vec4<f32>(0.0);
  var _rp_cc = vec4<f32>(0.0);${
    useMatEnv
      ? ''
      : `
  for (var rp_pass: u32 = 0u; rp_pass < 2u; rp_pass = rp_pass + 1u) {
    if (rp_pass == 1u && !want_cc_ibl) {
      break;
    }
    let rp_dir_in = select(cc_r_dir, r_dir, rp_pass == 0u);
    let rp_r_in = select(cc_r, roughness, rp_pass == 0u);
    let rp_val = eval_scene_reflection_probes(in.world_pos, rp_dir_in, rp_r_in);
    if (rp_pass == 0u) {
      _rp_base = rp_val;
    } else {
      _rp_cc = rp_val;
    }
  }`
  }
  let planar_refl = samplePlanarReflection(
    u_planar_reflection, t_planar_reflection, s_env_cube, in.world_pos, n, v, roughness,
  );
  var env_cc = vec3<f32>(0.0);
  if (has_env) {
    let ibl_scale = ${envMetaExpr}.x * max(u_mat.normal_extra.z, 0.0);
    let is_pmrem = ${envMetaExpr}.z > 0.5;
    let spec_max_mip = select(${envMetaExpr}.y, max(${envMetaExpr}.y - 1.0, 0.0), is_pmrem);
    // UE 5.8.1 ComputeReflectionCaptureMipFromRoughness quadratic curve t = r * (1.7 - 0.7 * r)
    // (exact inverse of env-pmrem.ts r = (1.7 - sqrt(2.89 - 2.8 * t)) / 1.4).
    let r_clamped = clamp(roughness, 0.0, 1.0);
    let spec_mip = clamp(r_clamped * (1.7 - 0.7 * r_clamped) * spec_max_mip, 0.0, spec_max_mip);
    let _er = u_view.env_rotation;
    let _eqi = vec3<f32>(-_er.x, -_er.y, -_er.z);
    let _rt = 2.0 * cross(_eqi, r_dir);
    let r_dir_rot = r_dir + _er.w * _rt + cross(_eqi, _rt);
    let _nt = 2.0 * cross(_eqi, n);
    let n_rot = n + _er.w * _nt + cross(_eqi, _nt);
    var env_rad = textureSampleLevel(${envTexIdent}, s_env_cube, r_dir_rot, spec_mip).rgb * ibl_scale;
    if (_rp_base.a > 0.0) {
      env_rad = mix(env_rad, _rp_base.rgb * max(u_mat.normal_extra.z, 0.0), _rp_base.a);
    }
    if (ssr_hit.a > 0.0) {
      env_rad = mix(env_rad, ssr_hit.rgb, ssr_hit.a);
    }
    env_rad = planar_refl.rgb + env_rad * (1.0 - planar_refl.a);
    var env_irr_raw = textureSampleLevel(${envTexIdent}, s_env_cube, n_rot, ${envMetaExpr}.y).rgb * ibl_scale;
    if (u_view.env_sky_sh[6].w > 0.5) {
      let _sh_lin = vec4<f32>(n_rot, 1.0);
      let _sh_quad = n_rot.xyzz * n_rot.yzzx;
      let _sh_diff = n_rot.x * n_rot.x - n_rot.y * n_rot.y;
      let _sh_a = vec3<f32>(
        dot(u_view.env_sky_sh[0], _sh_lin),
        dot(u_view.env_sky_sh[1], _sh_lin),
        dot(u_view.env_sky_sh[2], _sh_lin),
      );
      let _sh_b = vec3<f32>(
        dot(u_view.env_sky_sh[3], _sh_quad),
        dot(u_view.env_sky_sh[4], _sh_quad),
        dot(u_view.env_sky_sh[5], _sh_quad),
      );
      env_irr_raw = max(_sh_a + _sh_b + u_view.env_sky_sh[6].xyz * _sh_diff, vec3<f32>(0.0)) * ibl_scale;
    }
    let env_irr = mix(env_irr_raw, probe_irr, probe_blend);
    env_irr_out = env_irr;
${buildStandardPbrIndirectEnvWgsl(custom?.fsIndirectLightingWgsl)}
    if (want_cc_ibl) {
      let cc_r_c = clamp(cc_r, 0.0, 1.0);
      let cc_mip = clamp(cc_r_c * (1.7 - 0.7 * cc_r_c) * spec_max_mip, 0.0, spec_max_mip);
      let _cct = 2.0 * cross(_eqi, cc_r_dir);
      let cc_r_rot = cc_r_dir + _er.w * _cct + cross(_eqi, _cct);
      env_cc = textureSampleLevel(${envTexIdent}, s_env_cube, cc_r_rot, cc_mip).rgb * ibl_scale;
    }
  } else {
    let solid_scale = sky_i;
    let solid_irr = base_hemi_irr;
    var solid_rad = mix(${skyColorIntExpr}.rgb * solid_scale, _rp_base.rgb * max(u_mat.normal_extra.z, 0.0), _rp_base.a);
    if (ssr_hit.a > 0.0) {
      solid_rad = mix(solid_rad, ssr_hit.rgb, ssr_hit.a);
    }
    solid_rad = planar_refl.rgb + solid_rad * (1.0 - planar_refl.a);
${buildStandardPbrIndirectSolidWgsl(custom?.fsIndirectLightingWgsl)}
    env_cc = ${skyColorIntExpr}.rgb * solid_scale;
  }
  if (want_cc_ibl) {
    // UE 5.8.1 ShadingModels.ush / ReflectionEnvironmentPixelShader.usf:
    // integrate clearcoat IBL with roughness-attenuated EnvBRDFApprox(0.04, cc_rough, NoV)
    // instead of unfiltered Schlick (1 - NoV)^5 which over-brightens grazing rims.
    let cc_dfg = env_approximate_dfg(cc_r, ndotv);
    let f_cc_v = 0.04 * cc_dfg.x + cc_dfg.y;
    if (_rp_cc.a > 0.0) {
      env_cc = mix(env_cc, _rp_cc.rgb * max(u_mat.normal_extra.z, 0.0), _rp_cc.a);
    }
    let cc_spec_ao = clamp(pow(max(ndotv + ao, 0.0), cc_r2) - 1.0 + ao, 0.0, 1.0);
    ambient = ambient * (1.0 - clearcoat * f_cc_v) + env_cc * (clearcoat * f_cc_v) * cc_spec_ao;
  }
  var sheen_indirect = vec3<f32>(0.0);
  if (sheen > 0.0) {
    let sheen_albedo = ibl_sheen_brdf(ndotv, sheen_rough);
    let sheen_max = max(sheen_color.r, max(sheen_color.g, sheen_color.b));
    let sheen_energy_comp = clamp(1.0 - sheen * sheen_max * sheen_albedo, 0.0, 1.0);
    ambient = ambient * sheen_energy_comp;
    let sheen_irr = select(base_hemi_irr, env_irr_out + select(vec3<f32>(0.0), hemi * sky_i * (1.0 - probe_blend), ${skyIrrOnlyExpr}), has_env);
    sheen_indirect = sheen_irr * sheen_color * sheen * sheen_albedo * ao;
  }
  var emissive_out = emissive;
  if (clearcoat > 0.0) {
    let cc_dfg_e = env_approximate_dfg(max(cc_rough, 0.045), ndotv);
    let f_cc_e = 0.04 * cc_dfg_e.x + cc_dfg_e.y;
    emissive_out = emissive_out * (1.0 - clearcoat * f_cc_e);
  }
${
  hasFinishHook && custom !== undefined
    ? `  var outgoing_lit = ambient + direct;
${custom.fsFinishLightingWgsl}
  lit_raw = (outgoing_lit + sheen_direct + sheen_indirect + emissive_out) * direct_exposure;`
    : `  lit_raw = (ambient + sheen_indirect + direct + emissive_out) * direct_exposure;`
}
  if (transmission > 0.0) {
    let trans_eff = clamp(transmission * u_mat.transmission0.z, 0.0, 1.0);
    if (trans_eff > 0.0) {
      let bg_dim = max(vec2<f32>(textureDimensions(t_scene_backdrop, 0)), vec2<f32>(1.0, 1.0));
      let screen_uv = clamp(in.pos.xy / bg_dim, vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0));
      let trans_unflipped_n = select(-n, n, eff_front);
      let view_dot = dot(trans_unflipped_n, v);
      let dielec_f0_s = clamp(ior_r * ior_r, 0.0, 1.0);
      let ray = standardRefraction(
        trans_unflipped_n, v, view_dot, ior, dielec_f0_s, roughness, trans_eff, metallic,
      );
      let obj_w = s_objects[in.obj_meta.w].world;
      let obj_to_world = mat3x3<f32>(obj_w[0].xyz, obj_w[1].xyz, obj_w[2].xyz);
      let world_thickness = standardTransmissionThickness(
        obj_to_world, ray.direction, max(u_mat.transmission0.x, 0.0), max(u_mat.transmission0.w, 0.0),
      );
      let backdrop_mips = textureNumLevels(t_scene_backdrop);
      let backdrop_max_lod = max(f32(backdrop_mips) - 1.0, 0.0);
      let transmitted_backdrop = sampleStandardTransmissionBackdrop(
        t_scene_backdrop, s_env_cube, screen_uv, in.world_pos, u_view.view_proj,
        ray, world_thickness, roughness, backdrop_max_lod,
      );
      let beer = standardBeerAttenuation(
        clamp(u_mat.transmission1.rgb, vec3<f32>(0.0), vec3<f32>(1.0)),
        max(u_mat.transmission0.y, 0.0),
        world_thickness,
      );
      let trans_energy = select(
        ray.energy,
        trans_eff * (1.0 - metallic),
        dielec_f0_s <= 1e-6 && ray.lengthSquared > 1e-6,
      );
      let transmitted = max(transmitted_backdrop, vec3<f32>(0.0)) * trans_energy * base * beer;
      lit_raw = lit_raw + transmitted;
      let bg_alpha = textureSampleLevel(t_scene_backdrop, s_env_cube, screen_uv, 0.0).a;
      let trans_factor = (base.r + base.g + base.b) / 3.0;
      let backdrop_a = 1.0 - (1.0 - bg_alpha) * trans_factor;
      alpha = clamp(alpha * mix(1.0, backdrop_a, trans_eff), 0.0, 1.0);
    }
  }
  }
${
  skipTransparentAerial
    ? '  let lit_air = lit_raw;'
    : `  var lit_air = lit_raw;
  if (is_transparent) {
    lit_air = apply_transparent_aerial(lit_raw, in.world_pos, is_additive);
  }`
}
  let external_opaque_fog = ${opaqueFogExpr};
  var hdr = lit_air;
  if (!skip_fog && (is_transparent || !external_opaque_fog)) {
    hdr = apply_view_fog(lit_air, in.world_pos, is_additive);
  }
  let lit_safe = select(kernel_sanitize_hdr(hdr), kernel_sanitize_signed_hdr(hdr), is_unlit);
  let direct_premul_mask = select(direct_flags, direct_flags & ~4u, is_transparent && !is_premul);
  let eff_direct_params = vec4<f32>(
    select(u_view.direct_output_params.x, 1.0, skip_direct_tm),
    u_view.direct_output_params.y,
    u_view.direct_output_params.z,
    f32(direct_premul_mask),
  );
  let direct_out = kernel_encode_direct_output_rgba(lit_safe, alpha, eff_direct_params, in.pos.xy);
  let direct_premul = u_view.direct_output_params.x >= 0.5 && (direct_premul_mask & 4u) != 0u;
  let lit_out = select(direct_out.rgb, direct_out.rgb * alpha, is_premul && !direct_premul);
  return vec4<f32>(lit_out, direct_out.a);
}
`,
      ),
    );
}

export interface Kernel4BglPbrOptions {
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
export function buildKernel4BglPbrWgsl(options: Kernel4BglPbrOptions = {}): string {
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
      forwardExtras: options.forwardExtras,
      pointShadow: options.pointShadow,
      ltcManualBilinear: options.ltcManualBilinear,
      forwardScreenMode,
      unfoggedOpaque: options.unfoggedOpaque,
    },
    options.noDiscard === true,
    options.forwardExtras !== false,
  );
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

const KERNEL_TEMPORAL_GROUP3_STRUCTS_WGSL = PIPELINE_WGSL_ASSETS['shaders/008'];

const KERNEL_TEMPORAL_RIGID_VS_EXTRA_WGSL = /* wgsl */ `  let _t_cand = u32(max(obj.params1.w, 0.0) + 0.5);
  let _t_prev_obj = s_prev_objects[_t_cand];
  out.temporal_flags = select(0u, _t_prev_obj.temporal_meta.x, _t_cand > 0u);
  let _t_curr_clip = u_temporal_view.curr_vp * wp;
  let _t_prev_wp = select(wp, _t_prev_obj.prev_world * vec4<f32>(pos, 1.0), _t_cand > 0u);
  let _t_prev_clip = u_temporal_view.prev_vp * _t_prev_wp;
  out.clip_delta = _t_curr_clip - _t_prev_clip;`;

const KERNEL_TEMPORAL_SKINNED_VS_EXTRA_WGSL = /* wgsl */ `  out.temporal_flags = 0u;
  out.clip_delta = (u_temporal_view.curr_vp - u_temporal_view.prev_vp) * wp;`;

export const WGSL_KERNEL_4BGL_SCENE_DATA_TEMPORAL_SCENE4BGL = PIPELINE_WGSL_ASSETS['shaders/009']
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
      `  let _curr_clip_f = u_temporal_view.curr_vp * vec4<f32>(in.world_pos, 1.0);
  let temporal_out = packSceneTemporalV1WithValidity(
    _curr_clip_f,
    _curr_clip_f - in.clip_delta,
    u_temporal_view.temporal_projection,
    f32(in.temporal_flags & 1u),
    (in.temporal_flags & 2u) == 0u,
  );`,
      `  let _view_pos_t = u_view.view_mat * vec4<f32>(in.world_pos, 1.0);
  let temporal_out = vec4<f32>(0.0, 0.0, log2(1.0 + max(-_view_pos_t.z, 0.0)), 0.0);`,
    );
}

export const WGSL_KERNEL_4BGL_SCENE_DATA_TEMPORAL = PIPELINE_WGSL_ASSETS['shaders/010']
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

function gbufferShader(skinned: boolean): string {
  return PIPELINE_WGSL_ASSETS['shaders/011']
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
    .replaceAll('__FX_TPL_10__', String(KERNEL_WGSL_LOD_COVERAGE));
}

export const WGSL_KERNEL_4BGL_GBUFFER = gbufferShader(false);
export const WGSL_KERNEL_4BGL_GBUFFER_SKINNED = gbufferShader(true);

/**
 * Composes a custom 4-BGL surface WGSL program sharing the exact View/Scene/Instance bindings,
 * 48-light Cook-Torrance GGX lighting, shadow PCF, HDR IBL, and fog of `WGSL_KERNEL_4BGL_PBR`.
 */
export function buildKernel4BglCustomSurfaceWgsl(options: Kernel4BglCustomSurfaceOptions): string {
  return standardPbrShader(options.skinned, options);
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
  return PIPELINE_WGSL_ASSETS['shaders/045']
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
    .replace(
      'out.pos = u_view.view_proj * wp;',
      `var sh_clip = u_view.cascade_vp[0] * wp;
  let sh_is_ortho = abs(u_view.cascade_vp[0][3].w - 1.0) < 0.01 && abs(u_view.cascade_vp[0][2].w) < 1e-4;
  if (sh_is_ortho) {
    sh_clip.z = min(sh_clip.z, sh_clip.w);
  }
  out.pos = sh_clip;`,
    );
  const shadowBody = options.fsShadowWgsl ?? options.fsSurfaceWgsl;
  const fsBlock =
    options.alphaTest === true
      ? PIPELINE_WGSL_ASSETS['shaders/012'].replaceAll('__FX_TPL_0__', String(shadowBody))
      : '';
  return PIPELINE_WGSL_ASSETS['shaders/013']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(bindings))
    .replaceAll('__FX_TPL_2__', String(helpers))
    .replaceAll('__FX_TPL_3__', String(vsWgsl))
    .replaceAll('__FX_TPL_4__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_5__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_6__', String(fsBlock));
}

export interface KernelUniformPbrOptions {
  readonly skinned?: boolean | undefined;
  readonly instanced?: boolean | undefined;
  /** Use 4-tap `textureLoad` bilinear LTC LUT sampling when `float16-filterable` is unavailable. */
  readonly ltcManualBilinear?: boolean | undefined;
  /** Route B BasePass consumption (`fs_forward_screen`) reading 2x2 atlas from `t_contact_mask`. */
  readonly forwardScreenMode?: 'none' | 'route-b' | undefined;
  /** Always skip inline opaque fog when external `addOpaqueFogPasses` owns opaque fog. */
  readonly unfoggedOpaque?: boolean | undefined;
  /** Demand-driven 3-bit `UNIFORM_PBR_FLAG_*` variant mask (defaults to `UNIFORM_PBR_FLAGS_ALL`). */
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
    ltcEval: hasLtc
      ? `      let rect_col = lt.color_outer_cos.rgb * lt.direction_intensity.w;
      direct = direct + eval_rect_area_ltc_standard(
        n,
        v,
        in.world_pos,
        base,
        f0,
        spec_f90,
        roughness,
        metallic,
        lt.position_range.xyz,
        lt.direction_intensity.xyz,
        lt.meta_inner_decay.yzw,
        rect_col,
        (lt_rect_two_sided & 1u) != 0u,
      );`
      : '      _ = lt_rect_two_sided;',
    planarEval: hasPlanar
      ? `  let planar_refl = samplePlanarReflection(
    u_planar_reflection, t_planar_reflection, s_albedo, in.world_pos, n, v, roughness,
  );
  env_rad = planar_refl.rgb + env_rad * (1.0 - planar_refl.a);\n`
      : '',
    ssrEval: hasSsr
      ? `  if (u_scene.ssr_params.x > 0.5 && !is_transparent && roughness < u_scene.ssr_params.w) {
    let ssr_r = normalize(reflect(-v, n));
    let ssr_hit = kernel_trace_inline_ssr(
      in.world_pos,
      n,
      ssr_r,
      roughness,
      u_scene.view_proj,
      u_scene.ssr_prev_view_proj,
      u_scene.ssr_params,
      u_scene.ssr_proj_meta,
    );
    if (ssr_hit.a > 0.0) {
      let ssr_rad = ssr_hit.rgb / max(u_scene.camera_pos_exposure.w, 1e-4);
      env_rad = mix(env_rad, ssr_rad, ssr_hit.a);
    }
  }\n`
      : '',
  };
}

function buildUniformPbrVertexSetup(
  skinned: boolean,
  instanced: boolean,
): {
  readonly skinBinding: string;
  readonly skinInputs: string;
  readonly skinTransform: string;
} {
  if (skinned) {
    return {
      skinBinding: PIPELINE_WGSL_ASSETS['shaders/014'],
      skinInputs: PIPELINE_WGSL_ASSETS['shaders/015'],
      skinTransform: `  var model_mat = u_draw.world;
  let joint_count = min(u_skin.state.x, 255u);
  if (joint_count > 0u) {
    let wsum = weights.x + weights.y + weights.z + weights.w;
    if (wsum > 1e-5) {
      let max_j = joint_count - 1u;
      var blended =
        fb_load_bone(min(u32(max(joints.x, 0.0) + 0.5), max_j)) * weights.x +
        fb_load_bone(min(u32(max(joints.y, 0.0) + 0.5), max_j)) * weights.y +
        fb_load_bone(min(u32(max(joints.z, 0.0) + 0.5), max_j)) * weights.z +
        fb_load_bone(min(u32(max(joints.w, 0.0) + 0.5), max_j)) * weights.w;
${skinDualQuaternionWgsl(
  [
    'fb_load_bone(min(u32(max(joints.x, 0.0) + 0.5), max_j))',
    'fb_load_bone(min(u32(max(joints.y, 0.0) + 0.5), max_j))',
    'fb_load_bone(min(u32(max(joints.z, 0.0) + 0.5), max_j))',
    'fb_load_bone(min(u32(max(joints.w, 0.0) + 0.5), max_j))',
  ],
  'weights',
  (matrix) => `blended = ${matrix};`,
  '      ',
)}
      if (u_draw.uv_xform1.w > 0.5 || u_skin.state.y != 0u) {
        model_mat = u_draw.world * blended;
      } else {
        model_mat = blended;
      }
    }
  }`,
    };
  }
  if (instanced) {
    return {
      skinBinding: PIPELINE_WGSL_ASSETS['shaders/016'],
      skinInputs: PIPELINE_WGSL_ASSETS['shaders/017'],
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
      preBrdfDecalWgsl: `  let fs_atlas_dims = textureDimensions(t_contact_mask, 0);
  let fs_screen_size = max(fs_atlas_dims / vec2<u32>(2u, 2u), vec2<u32>(1u, 1u));
  let fs_screen_ready = !is_transparent && fs_atlas_dims.x >= 2u && fs_atlas_dims.y >= 2u;
  if (fs_screen_ready) {
    let fs_decal_c = sampleStandardScreenData(in.world_pos, u_scene.view_proj, fs_screen_size, 1u, t_contact_mask);
    let fs_decal_n = sampleStandardScreenData(in.world_pos, u_scene.view_proj, fs_screen_size, 2u, t_contact_mask);
    let fs_decal_r = sampleStandardScreenData(in.world_pos, u_scene.view_proj, fs_screen_size, 3u, t_contact_mask);
    let fs_decal = applyStandardScreenDecals(base, n, roughness, fs_decal_c, fs_decal_n, fs_decal_r);
    base = fs_decal.baseColor;
    n = fs_decal.normalWS;
    roughness = clamp(fs_decal.roughness, 0.045, 1.0);
  }`,
      screenAoWgsl: `  if (fs_screen_ready) {
    ao = ao * sampleStandardScreenAo(in.world_pos, u_scene.view_proj, fs_screen_size, t_contact_mask);
  } else if (u_scene.ssr_proj_meta.w > 0.5 && !is_transparent) {
    let ssao_dims = vec2<i32>(textureDimensions(t_ssao_mask, 0));
    let ssao_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), ssao_dims - vec2<i32>(1));
    ao = ao * textureLoad(t_ssao_mask, ssao_px, 0).r;
  }`,
      contactVisWgsl: `  var fb_contact_vis = 1.0;
  if (recv_shadow && fs_screen_ready) {
    fb_contact_vis = sampleStandardContactShadow(in.world_pos, u_scene.view_proj, fs_screen_size, t_contact_mask);
  }`,
    };
  }
  return {
    fsName: 'fs_opaque',
    helperWgsl: '',
    preBrdfDecalWgsl: '',
    screenAoWgsl: `  if (u_scene.ssr_proj_meta.w > 0.5 && !is_transparent) {
    let ssao_dims = vec2<i32>(textureDimensions(t_ssao_mask, 0));
    let ssao_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), ssao_dims - vec2<i32>(1));
    ao = ao * textureLoad(t_ssao_mask, ssao_px, 0).r;
  }`,
    contactVisWgsl: `  var fb_contact_vis = 1.0;
  if (recv_shadow && !is_transparent && u_scene.shadow_params.w > 0.5) {
    let cm_dims = vec2<i32>(textureDimensions(t_contact_mask, 0));
    let cm_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), cm_dims - vec2<i32>(1));
    fb_contact_vis = textureLoad(t_contact_mask, cm_px, 0).r;
  }`,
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
  const unfoggedOpaque = options.unfoggedOpaque === true;
  const opt = buildUniformPbrOptionalSections(
    options.featureFlags ?? UNIFORM_PBR_FLAGS_ALL,
    ltcManualBilinear,
  );
  const vsSetup = buildUniformPbrVertexSetup(skinned, instanced);
  const fsSetup = buildUniformPbrForwardScreenSetup(routeB);
  const extOpaqueFogExpr = unfoggedOpaque
    ? '!is_transparent'
    : `(((fb_filter_flags & ${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u) != 0u || (fb_extra_flags & 1u) != 0u) && !is_transparent)`;
  return PIPELINE_WGSL_ASSETS['shaders/018']
    .replaceAll('__FX_TPL_0__', String(KERNEL_PLANAR_REFLECTION_STRUCT_WGSL))
    .replaceAll('__FX_TPL_1__', String(vsSetup.skinBinding))
    .replaceAll('__FX_TPL_2__', String(opt.hzbBinding))
    .replaceAll('__FX_TPL_3__', String(opt.ltcBindings))
    .replaceAll('__FX_TPL_4__', String(opt.planarBindings))
    .replaceAll('__FX_TPL_5__', String(opt.ssrHistoryBinding))
    .replaceAll('__FX_TPL_6__', String(vsSetup.skinInputs))
    .replaceAll('__FX_TPL_7__', String(vsSetup.skinTransform))
    .replaceAll('__FX_TPL_8__', String(kernelWgslTransformUv('u_draw', 'fb_transform_uv')))
    .replaceAll('__FX_TPL_9__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_10__', String(KERNEL_WGSL_PERTURB_NORMAL_ARB))
    .replaceAll('__FX_TPL_11__', String(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE))
    .replaceAll('__FX_TPL_12__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_13__', String(KERNEL_WGSL_ALPHA_HASH))
    .replaceAll('__FX_TPL_14__', String(KERNEL_WGSL_SPECULAR_AA))
    .replaceAll('__FX_TPL_15__', String(kernelWgslApplyFog('u_scene', 'fb_apply_fog')))
    .replaceAll(
      '__FX_TPL_16__',
      String(kernelWgslApplyTransparentAerial('u_scene', 'fb_apply_transparent_aerial')),
    )
    .replaceAll(
      '__FX_TPL_17__',
      String(kernelSolarTransmittanceWgsl('u_scene', 'fb_eval_solar_transmittance')),
    )
    .replaceAll('__FX_TPL_18__', String(KERNEL_WGSL_IBL_ENERGY_COMP))
    .replaceAll('__FX_TPL_19__', String(KERNEL_WGSL_PBR_BRDF))
    .replaceAll('__FX_TPL_20__', String(opt.ltcHelper))
    .replaceAll('__FX_TPL_21__', String(opt.planarHelper))
    .replaceAll('__FX_TPL_22__', String(fsSetup.helperWgsl))
    .replaceAll('__FX_TPL_23__', String(kernelUniformFallbackReverseZShadowWgsl()))
    .replaceAll('__FX_TPL_24__', String(opt.ssrHelper))
    .replaceAll('__FX_TPL_25__', String(fsSetup.fsName))
    .replaceAll('__FX_TPL_26__', String(extOpaqueFogExpr))
    .replaceAll('__FX_TPL_27__', String(fsSetup.preBrdfDecalWgsl))
    .replaceAll('__FX_TPL_28__', String(fsSetup.screenAoWgsl))
    .replaceAll('__FX_TPL_29__', String(fsSetup.contactVisWgsl))
    .replaceAll('__FX_TPL_30__', String(opt.ltcEval))
    .replaceAll('__FX_TPL_31__', String(KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE))
    .replaceAll('__FX_TPL_32__', String(opt.ssrEval))
    .replaceAll('__FX_TPL_33__', String(opt.planarEval));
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
export const WGSL_KERNEL_BLOOM_EXTRACT_H = PIPELINE_WGSL_ASSETS['shaders/019']
  .replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_TRIANGLE))
  .replaceAll('__FX_TPL_1__', String(BLOOM_FILTER_WGSL));

export const WGSL_KERNEL_BLOOM_BLUR_H = PIPELINE_WGSL_ASSETS['shaders/020']
  .replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_TRIANGLE))
  .replaceAll('__FX_TPL_1__', String(BLOOM_FILTER_WGSL));

export const WGSL_KERNEL_BLOOM_BLUR_V = PIPELINE_WGSL_ASSETS['shaders/021']
  .replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_TRIANGLE))
  .replaceAll('__FX_TPL_1__', String(BLOOM_FILTER_WGSL));

/** Multi-curve Output Transform composed directly from `@forgeax/engine-shader` `standard-output-v2.wgsl`. */
export const WGSL_KERNEL_TONEMAP_OUTPUT = STANDARD_OUTPUT_V2_WGSL;
export const WGSL_KERNEL_TONEMAP_OUTPUT_LUT = STANDARD_OUTPUT_V2_WGSL;
export const WGSL_KERNEL_TONEMAP_LINEAR_LDR = STANDARD_OUTPUT_V2_WGSL;
export const WGSL_KERNEL_TONEMAP_LINEAR_LDR_LUT = STANDARD_OUTPUT_V2_WGSL;

export const WGSL_KERNEL_FXAA = kernelFxaaShader(true);

export const WGSL_KERNEL_DEBUG_LINES = kernelDebugLinesShader();

export const WGSL_KERNEL_UI_OVERLAY = PIPELINE_WGSL_ASSETS['shaders/022'].replaceAll(
  '__FX_TPL_0__',
  String(KERNEL_FULLSCREEN_TRIANGLE),
);

export const WGSL_KERNEL_UI_OVERLAY_STRAIGHT = PIPELINE_WGSL_ASSETS['shaders/023'].replaceAll(
  '__FX_TPL_0__',
  String(KERNEL_FULLSCREEN_TRIANGLE),
);

export const WGSL_KERNEL_UI_LAYER_OVERLAY = PIPELINE_WGSL_ASSETS['shaders/024'].replaceAll(
  '__FX_TPL_0__',
  String(KERNEL_FULLSCREEN_OUTPUT),
);

export const WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE = PIPELINE_WGSL_ASSETS['shaders/025']
  .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
  .replaceAll('__FX_TPL_1__', String(KERNEL_STANDARD_MATERIAL_UNIFORM))
  .replaceAll('__FX_TPL_2__', String(KERNEL_SCENE_OBJECT))
  .replaceAll('__FX_TPL_3__', String(KERNEL_MATERIAL_CLIP_HELPER))
  .replaceAll('__FX_TPL_4__', String(KERNEL_WGSL_LOD_COVERAGE));

export const WGSL_KERNEL_4BGL_NORMAL = PIPELINE_WGSL_ASSETS['shaders/026']
  .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
  .replaceAll('__FX_TPL_1__', String(KERNEL_SCENE_OBJECT));

export const WGSL_KERNEL_4BGL_DEPTH = PIPELINE_WGSL_ASSETS['shaders/027']
  .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
  .replaceAll('__FX_TPL_1__', String(KERNEL_SCENE_OBJECT));

export const WGSL_KERNEL_ENV_BACKGROUND = PIPELINE_WGSL_ASSETS['shaders/028']
  .replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_TRIANGLE))
  .replaceAll('__FX_TPL_1__', String(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE));

// UE 5.8.1 SkyAtmosphere.usf (GetScreenWorldDir): reconstruct world view ray per pixel from
// inverse view-projection, apply environment rotation R^T, and sample cubemap with explicit blur LOD.
export const WGSL_KERNEL_ENV_BACKGROUND_CUBE = PIPELINE_WGSL_ASSETS['shaders/029']
  .replaceAll('__FX_TPL_0__', String(KERNEL_WGSL_HDR_GUARD))
  .replaceAll('__FX_TPL_1__', String(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE));

export const KERNEL_SSAO_COS_SIN_TURNS_WGSL = PIPELINE_WGSL_ASSETS['shaders/030'];

export const WGSL_KERNEL_SSAO_FULL_DEPTH = PIPELINE_WGSL_ASSETS['shaders/031']
  .replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_OUTPUT))
  .replaceAll('__FX_TPL_1__', String(KERNEL_FULLSCREEN_VERTEX))
  .replaceAll('__FX_TPL_2__', String(KERNEL_SSAO_COS_SIN_TURNS_WGSL));

export const WGSL_KERNEL_HZB_SEED = PIPELINE_WGSL_ASSETS['shaders/032'].replaceAll(
  '__FX_TPL_0__',
  String(KERNEL_FULLSCREEN_TRIANGLE),
);

export const WGSL_KERNEL_HZB_SEED_MSAA = PIPELINE_WGSL_ASSETS['shaders/033'].replaceAll(
  '__FX_TPL_0__',
  String(KERNEL_FULLSCREEN_TRIANGLE),
);

export const WGSL_KERNEL_HZB_REDUCE = PIPELINE_WGSL_ASSETS['shaders/034'].replaceAll(
  '__FX_TPL_0__',
  String(KERNEL_FULLSCREEN_TRIANGLE),
);

export const WGSL_KERNEL_SSR_HISTORY_COPY = PIPELINE_WGSL_ASSETS['shaders/035'].replaceAll(
  '__FX_TPL_0__',
  String(KERNEL_FULLSCREEN_TRIANGLE),
);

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
export const WGSL_KERNEL_DEPTH_RESOLVE_MSAA = PIPELINE_WGSL_ASSETS['shaders/036'];

/** Paired nearest-sample MSAA depth + temporal surface resolve (matches `msaa-depth-resolve.ts`). */
export const WGSL_KERNEL_DEPTH_RESOLVE_MSAA_SURFACE = PIPELINE_WGSL_ASSETS['shaders/037'];

/** Colorless single-sample depth copy into a depth attachment. */
export const WGSL_KERNEL_DEPTH_COPY = PIPELINE_WGSL_ASSETS['shaders/038'];

export const WGSL_KERNEL_SHADOW_TILE_EXTRACT = PIPELINE_WGSL_ASSETS['shaders/039'];

export const WGSL_KERNEL_PRESENT_BLIT = PIPELINE_WGSL_ASSETS['shaders/040']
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
      textureSamplingBlock: `  let tex = vec4<f32>(1.0);
  let mr_tex = vec4<f32>(1.0);
  let occ_tex = 1.0;
  let eff_tex_a = 1.0;
  let emissive_tex = vec3<f32>(1.0);`,
      normalPerturbBlock: '',
      biasedHelperWgsl: '',
      perturbHelperWgsl: '',
    };
  }
  return {
    textureSamplingBlock: `  let flip_y = (mat_flags & 16u) != 0u;
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), flip_y);
  let sample_duv_dx = select(duv_dx, vec2<f32>(duv_dx.x, -duv_dx.y), flip_y);
  let sample_duv_dy = select(duv_dy, vec2<f32>(duv_dy.x, -duv_dy.y), flip_y);
  let surface_mip_bias = clamp(bitcast<f32>(u_view.view_flags.z), -16.0, 15.99);
  let tex = sample_material_tex_biased(t_albedo, s_albedo, sample_uv, surface_mip_bias);
  let n_sample_raw = sample_material_tex_biased(t_normal, s_albedo, sample_uv, surface_mip_bias).xyz;
  let mr_tex = sample_material_tex_biased(t_metallic_roughness, s_albedo, sample_uv, surface_mip_bias);
  let occ_tex_raw = sample_material_tex_biased(t_occlusion, s_albedo, sample_uv, surface_mip_bias);
  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let emissive_tex = sample_material_tex_biased(t_emissive, s_albedo, sample_uv, surface_mip_bias).rgb;`,
    normalPerturbBlock: `  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, sample_uv, sample_duv_dx, sample_duv_dy).r;
  let _bump_hx = textureSampleGrad(t_normal, s_albedo, sample_uv + sample_duv_dx, sample_duv_dx, sample_duv_dy).r;
  let _bump_hy = textureSampleGrad(t_normal, s_albedo, sample_uv + sample_duv_dy, sample_duv_dx, sample_duv_dy).r;
  let _bump_n = perturbBumpNormal(in.world_pos, geom_n, u_mat.physical2.w * vec2<f32>(_bump_hx - _bump_h0, _bump_hy - _bump_h0), select(-1.0, 1.0, eff_front));
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, sample_duv_dx, sample_duv_dy, eff_front);
  } else if ((mat_flags & 16384u) != 0u) {
    n = _bump_n;
  }`,
    biasedHelperWgsl: KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
    perturbHelperWgsl: KERNEL_WGSL_PERTURB_NORMAL_ARB,
  };
}

function buildDeferredGbufferOutputs(
  compact: boolean,
  compactChannels: boolean,
  withTemporal: boolean,
): {
  readonly outStructWgsl: string;
  readonly unlitOutWgsl: string;
  readonly litPackWgsl: string;
} {
  if (compact) {
    const chField = compactChannels ? '\n  @location(5) receiver_channels: u32,' : '';
    const tempField = withTemporal
      ? PIPELINE_WGSL_ASSETS['shaders/041'].replaceAll(
          '__FX_TPL_0__',
          String(compactChannels ? 6 : 5),
        )
      : '';
    const chZero = compactChannels ? '\n    out.receiver_channels = 0u;' : '';
    const chLit = compactChannels ? '\n  out.receiver_channels = in.obj_meta.y;' : '';
    const tempZero = withTemporal ? '\n    out.temporal = temporal_out;' : '';
    const tempLit = withTemporal ? '\n  out.temporal = temporal_out;' : '';
    return {
      outStructWgsl: PIPELINE_WGSL_ASSETS['shaders/042']
        .replaceAll('__FX_TPL_0__', String(chField))
        .replaceAll('__FX_TPL_1__', String(tempField)),
      unlitOutWgsl: `    out.gbuffer_a = 0u;
    out.gbuffer_b = 0u;
    out.gbuffer_c = 0u;
    out.gbuffer_d = 0u;${chZero}${tempZero}`,
      litPackWgsl: `  let _mat_meta = u32(max(u_mat.uv_xform1.w, 0.0) + 0.5);
  let _model_code = _mat_meta & 255u;
  let _compact_prof_id = max((_mat_meta >> 8u) & 255u, 1u);
  let obj_flags = select(0u, 1u, in.obj_meta.x != 0u) | select(0u, 2u, skip_fog);
  let dielectric_f0_s = dot(f0_dielectric, vec3<f32>(0.2126, 0.7152, 0.0722));
  if (_model_code == 10u) {
    let _w_ab = encodeCompactWaterGBuffer(n, alpha, 0.02, roughness, 3u);
    out.gbuffer_a = _w_ab.x;
    out.gbuffer_b = _w_ab.y;
    out.gbuffer_c = encodeCompactBaseColor(base, ao);
    out.gbuffer_d = 0u;
  } else {
    var shading_model = COMPACT_DEFAULT_LIT;
    var custom_d = 0u;
    if (_model_code == 2u) {
      shading_model = COMPACT_SUBSURFACE;
      custom_d = encodeSubsurfaceMaterial(u_mat.subsurface.rgb, u_mat.subsurface.a);
    } else if (_model_code == 3u) {
      shading_model = COMPACT_PREINTEGRATED_SKIN;
      custom_d = encodeSubsurfaceMaterial(u_mat.subsurface.rgb, u_mat.subsurface.a);
    } else if (_model_code == 6u || u_mat.clip_control.w > 0.0) {
      shading_model = COMPACT_TWO_SIDED_FOLIAGE;
      let _dt_rgb = select(vec3<f32>(1.0), u_mat.subsurface.rgb, any(u_mat.subsurface.rgb > vec3<f32>(0.0)));
      custom_d = encodeStandardDiffuseTransmission(vec4<f32>(_dt_rgb, clamp(u_mat.clip_control.w, 0.0, 1.0)), true);
    } else if (u_mat.subsurface.a > 0.1 && any(u_mat.subsurface.rgb > vec3<f32>(0.0))) {
      shading_model = COMPACT_SUBSURFACE_PROFILE;
      custom_d = (u32(round(clamp(u_mat.subsurface.a, 0.0, 1.0) * 255.0)) << 24u) | _compact_prof_id;
    }
    let compact_words = encodeCompactGBuffer(n, metallic, dielectric_f0_s, roughness, base, ao, shading_model, obj_flags);
    out.gbuffer_a = compact_words.x;
    out.gbuffer_b = compact_words.y;
    out.gbuffer_c = compact_words.z;
    out.gbuffer_d = custom_d;
  }${chLit}${tempLit}`,
    };
  }
  const tempField = withTemporal ? '\n  @location(6) temporal: vec4<f32>,' : '';
  const tempZero = withTemporal ? '\n    out.temporal = temporal_out;' : '';
  const tempLit = withTemporal ? '\n  out.temporal = temporal_out;' : '';
  return {
    outStructWgsl: PIPELINE_WGSL_ASSETS['shaders/043'].replaceAll(
      '__FX_TPL_0__',
      String(tempField),
    ),
    unlitOutWgsl: `    out.normal_packed = vec2<u32>(0u, 0u);
    out.specular_packed = 0u;
    out.albedo_packed = 0u;
    out.context_packed = vec2<u32>(0u, 0u);
    out.receiver_packed = vec2<u32>(0u, 0u);${tempZero}`,
    litPackWgsl: `  let _mat_meta = u32(max(u_mat.uv_xform1.w, 0.0) + 0.5);
  let _model_code = _mat_meta & 255u;
  let probe_row = 0u;
  let skip_fog_bit = select(0u, 0x100000u, skip_fog);
  let ctx_word = probe_row | skip_fog_bit | select(STANDARD_GBUFFER_NO_RECEIVE_BIT, 0u, in.obj_meta.x != 0u);
  if (_model_code == 10u) {
    out.normal_packed = encodeFullWaterGBufferNormal(n, roughness, alpha, 3u);
    out.specular_packed = encodeFullWaterGBufferSpecular(0.02, alpha);
    out.albedo_packed = encodeStandardReflectance(base, 0.0);
    out.context_packed = vec2<u32>(ctx_word, 0u);
    out.receiver_packed = vec2<u32>(encodeStandardReceiverNormal(geom_n), in.obj_meta.y);
  } else {
    var nr_packed = encodeStandardGBufferNormal(n, roughness, ao, false);
    var custom_d = 0u;
    if (_model_code == 2u || _model_code == 3u) {
      nr_packed.y = nr_packed.y | STANDARD_GBUFFER_SUBSURFACE_BIT | select(0u, STANDARD_GBUFFER_PREINTEGRATED_SKIN_BIT, _model_code == 3u);
      custom_d = encodeSubsurfaceMaterial(u_mat.subsurface.rgb, u_mat.subsurface.a);
    } else if (u_mat.subsurface.a > 0.1 && any(u_mat.subsurface.rgb > vec3<f32>(0.0))) {
      custom_d = pack4x8unorm(clamp(u_mat.subsurface, vec4<f32>(0.0), vec4<f32>(1.0)));
    } else if (_model_code == 6u || u_mat.clip_control.w > 0.0) {
      let _dt_f = clamp(u_mat.clip_control.w, 0.0, 1.0);
      let _dt_rgb = select(vec3<f32>(1.0), u_mat.subsurface.rgb, any(u_mat.subsurface.rgb > vec3<f32>(0.0)));
      nr_packed.y = nr_packed.y | (u32(round(_dt_f * 255.0)) << STANDARD_GBUFFER_DIFFUSE_TRANSMISSION_SHIFT);
      custom_d = encodeStandardDiffuseTransmission(vec4<f32>(_dt_rgb, _dt_f), false);
    }
    out.normal_packed = nr_packed;
    out.specular_packed = encodeStandardReflectance(f0_dielectric, spec_f90);
    out.albedo_packed = encodeStandardReflectance(base, metallic);
    out.context_packed = vec2<u32>(ctx_word, custom_d);
    out.receiver_packed = vec2<u32>(encodeStandardReceiverNormal(geom_n), in.obj_meta.y);
  }${tempLit}`,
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
  const temporalVsAssign = skinned
    ? KERNEL_TEMPORAL_SKINNED_VS_EXTRA_WGSL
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
    packWgsl: `\n  let _curr_clip_f = u_temporal_view.curr_vp * vec4<f32>(in.world_pos, 1.0);
  let temporal_out = packSceneTemporalV1WithValidity(
    _curr_clip_f,
    _curr_clip_f - in.clip_delta,
    u_temporal_view.temporal_projection,
    f32(in.temporal_flags & 1u),
    (in.temporal_flags & 2u) == 0u,
  );`,
  };
}

function deferredGbufferShader(
  skinned: boolean,
  untextured: boolean,
  withTemporal: boolean,
  compact = false,
  custom?: Kernel4BglCustomSurfaceOptions,
  compactChannels = false,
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
  const { textureSamplingBlock, normalPerturbBlock, biasedHelperWgsl, perturbHelperWgsl } =
    buildDeferredGbufferSurfaceBlocks(untextured);
  const { outStructWgsl, unlitOutWgsl, litPackWgsl } = buildDeferredGbufferOutputs(
    compact,
    compactChannels,
    withTemporal,
  );
  const customHelperWgsl =
    custom?.helperWgsl !== undefined && custom.helperWgsl.length > 0
      ? `\n${custom.helperWgsl}\n`
      : '';
  const temporalCfg = resolveDeferredGbufferTemporalWgsl(skinned, withTemporal, custom);
  return PIPELINE_WGSL_ASSETS['shaders/046']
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
    .replaceAll('__FX_TPL_11__', String(KERNEL_WGSL_ALPHA_HASH))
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
    .replaceAll(
      '__FX_TPL_24__',
      String(
        custom !== undefined && custom.fsSurfaceWgsl.length > 0 ? `\n${custom.fsSurfaceWgsl}` : '',
      ),
    )
    .replaceAll('__FX_TPL_25__', String(litPackWgsl));
}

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
): string {
  return deferredGbufferShader(options.skinned, false, false, compact, options);
}
