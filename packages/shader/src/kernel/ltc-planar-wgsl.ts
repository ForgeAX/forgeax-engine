import { composeWgslModules, preprocessWgsl } from '../wgsl-slice-helpers.js';
import {
  FORWARD_PASS_FILTER_WGSL,
  FORWARD_PASS_NO_CSM_WGSL,
  FORWARD_PASS_SINGLE_CSM_WGSL,
  FORWARD_PASS_SKIP_CAPTURES_WGSL,
  MOBILE_PCF3,
  mobilePcf3Shader,
  UNIFORM_CSM_MASK,
  UNIFORM_GATHER_CSM,
  UNIFORM_NO_CSM,
  UNIFORM_SINGLE_CSM,
} from './forward-pass-variant.js';
import { LTC_PLANAR_WGSL_ASSETS } from './wgsl-slices/ltc-planar.js';
import { PBR_SHARED_WGSL_ASSETS } from './wgsl-slices/pbr-shared.js';
// Shared WGSL building blocks for Waves B, C, and D core shaders:
// - Reverse-Z 3-typed-array shadows (CSM 2d-array, Spot 2d-array, gated Point cube-array)
//   with signed view-space Z cascade selection (`DTL-P0-6`) and GLES 4-tap `textureLoad` compare.
// - Authoritative Heitz 64x64 LTC RectArea lighting (`lighting-rect-area.wgsl`) with hardware
//   filtering and `!float16Filterable` manual bilinear `textureLoad` fallback (`E-P0-5`, `CAP-P0-7`).
// - Inline Stachowiak 2015 glossy Planar Reflection (`planar-reflection.wgsl`, `P1-5`).
// - Infinite Reverse-Z safe depth linearizer, per-pixel solar transmittance, and `surfaceMipBias`.

import { DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL, PLANAR_REFLECTION_WGSL } from './shader-deps.js';

function cascadeLayer(splits: 'u_view.cascade_splits' | 'u_scene.cascade_splits'): string {
  return preprocessWgsl(LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/cascade-layer'], {
    macros: { SHADOW_CASCADE_SPLITS: splits },
  });
}

export function directionalCascadeReceiver(specialized = false): string {
  return composeWgslModules(
    [
      cascadeLayer('u_view.cascade_splits'),
      LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/cascade-receiver'],
    ],
    {
      macros: {
        SHADOW_NO_CSM_EXPR: specialized ? FORWARD_PASS_NO_CSM_WGSL : 'false',
        SHADOW_SINGLE_CSM_EXPR: specialized ? FORWARD_PASS_SINGLE_CSM_WGSL : 'false',
      },
    },
  );
}

/** Bit 13 of `ViewUniform.view_flags.x`: external `addOpaqueFogPasses` owns opaque fog (zero double-fogging). */
export const KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG = 8192;

/** Bit 14 of `ViewUniform.view_flags.x`: apply solar transmittance on the selected directional sun. */
export const KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE = 16384;

/** Bit 0 of `ViewUniform.subsurface_profile_meta.w`: DynamicGi RC translucency GI volume bound at `t_ssao_mask`. */
export const KERNEL_VIEW_DYNAMIC_GI_TRANSLUCENCY_GI_BIT = 1;

/** Bit 1 of `ViewUniform.subsurface_profile_meta.w`: DynamicGi HZB + post-DynamicGi color bound for transparent inline SSR. */
export const KERNEL_VIEW_DYNAMIC_GI_TRANSLUCENCY_SSR_BIT = 2;

/** Bit 2 of `ViewUniform.subsurface_profile_meta.w`: DynamicGi HWRT owns opaque diffuse indirect (suppress unoccluded BasePass/Deferred diffuse sky/env IBL). */
export const KERNEL_VIEW_DYNAMIC_GI_OPAQUE_GI_BIT = 4;

/** Bit 3 of `ViewUniform.subsurface_profile_meta.w`: DynamicGi HWRT owns opaque specular indirect (suppress unoccluded BasePass/Deferred specular sky IBL). */
export const KERNEL_VIEW_DYNAMIC_GI_OPAQUE_REFL_BIT = 8;

/** Bit 4 of `ViewUniform.subsurface_profile_meta.w`: 3D integrated volumetric fog volume bound at `@group(2) @binding(30) t_volumetric_fog`. */
export const KERNEL_VIEW_VOLUMETRIC_FOG_3D_BIT = 16;

/** Bit 5 of `ViewUniform.subsurface_profile_meta.w`: current-frame inline SSR override (`screen-ao-stmt-subsurface.wgsl`). */
export const KERNEL_VIEW_CURRENT_FRAME_SSR_BIT = 32;

/** Bit 6 of `ViewUniform.subsurface_profile_meta.w`: `t_scene_backdrop` carries VSM projected shadow (`.r` contact, `.gb` 16-bit VSM visibility). */
export const KERNEL_VIEW_VSM_PROJECTED_SHADOW_BIT = 64;

/** Bit 7 of `ViewUniform.subsurface_profile_meta.w`: `t_scene_backdrop` holds a populated linear-HDR transmission backdrop copy for this view. */
export const KERNEL_VIEW_TRANSMISSION_BACKDROP_BIT = 128;

/** Samples the 3D IntegratedLightScattering froxel volume bound at `@group(2) @binding(30) t_volumetric_fog`. */
// Single-exit, single-branch structure avoids a macOS MTLCompilerService backend crash
// (XPC_ERROR_CONNECTION_INTERRUPTED) on opaque discard-capable 4-BGL fragment shaders
// when multiple early-return guards precede a late texture sample under DemoteToHelper.
export const KERNEL_VOLUMETRIC_FOG_3D_WGSL = `
fn apply_volumetric_fog_3d(hdr_in: vec3<f32>, frag_xy: vec2<f32>, world_pos: vec3<f32>, is_additive: bool) -> vec3<f32> {
  var result = hdr_in;
  let max_dist = bitcast<f32>(u_view.subsurface_profile_meta.x);
  let enabled = select(false, max_dist > 1e-3, (u_view.subsurface_profile_meta.w & 16u) != 0u);
  if (enabled) {
    let vp_w = max(f32(u_view.view_flags.y & 0xffffu), 1.0);
    let vp_h = max(f32((u_view.view_flags.y >> 16u) & 0xffffu), 1.0);
    let uv = clamp((frag_xy - u_view.frame_time_viewport.zw) / vec2<f32>(vp_w, vp_h), vec2<f32>(0.0), vec2<f32>(1.0));
    let clip_v = u_view.view_proj * vec4<f32>(world_pos, 1.0);
    let view_z = select(max(clip_v.w, 0.0), distance(world_pos, u_view.camera_pos_exposure.xyz), u_view.ssr_proj_meta.z >= 0.5);
    let near_z = max(u_view.ssr_proj_meta.x, 0.05);
    let span = max(max_dist - near_z, 1e-3);
    let norm_z = clamp((view_z - near_z) / span, 0.0, 1.0);
    // Inverse of near-weighted froxel Z distribution pow(u, 1.5) -> pow(norm_z, 2/3).
    let slice_u = pow(norm_z, 0.666666667);
    let slice_coord = slice_u * 64.0;
    let tex_z = clamp((slice_coord - 0.5) / 64.0, 0.5 / 64.0, 63.5 / 64.0);
    var sample = textureSampleLevel(t_volumetric_fog, s_env_cube, vec3<f32>(uv, tex_z), 0.0);
    sample = mix(vec4<f32>(0.0, 0.0, 0.0, 1.0), sample, saturate(slice_coord));
    let trans = saturate(sample.a);
    let inscatter = select(sample.rgb * u_view.camera_pos_exposure.w, vec3<f32>(0.0), is_additive);
    result = hdr_in * trans + inscatter;
  }
  return result;
}
`;

/** No-op stub when `forwardExtras` (`t_volumetric_fog`) is unavailable. */
export const KERNEL_VOLUMETRIC_FOG_3D_DISABLED_WGSL = `
fn apply_volumetric_fog_3d(hdr_in: vec3<f32>, _frag_xy: vec2<f32>, _world_pos: vec3<f32>, _is_additive: bool) -> vec3<f32> {
  return hdr_in;
}
`;

/** Float index of `ViewUniform.view_flags.z` carrying optional `surfaceMipBias` (0.0 when unset). */
export const KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET = 182;

/** Samples the 256x128 view-frustum 2-Band SH DynamicGi translucency GI volume from `t_ssao_mask` (without 2-clipmap RC reflections). */
export const KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_ONLY_WGSL: string =
  LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/dynamic-gi-translucency-gi'];

/** Samples the DynamicGi translucency 2-Band SH GI volume plus parallax-corrected 2-clipmap RC reflections from `t_ssao_mask`. */
export const KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_WGSL: string = `${KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_ONLY_WGSL}\n${LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/dynamic-gi-translucency-rc-refl']}`;

/** Zero-returning stub used when `forwardExtras` (`t_ssao_mask`) is unavailable. */
export const KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_DISABLED_WGSL: string =
  LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/dynamic-gi-translucency-gi-disabled'];

const PLANAR_STRUCT_END = PLANAR_REFLECTION_WGSL.indexOf('fn skip_scene_captures(');
const PLANAR_IMPLEMENTATION = PLANAR_REFLECTION_WGSL.indexOf('const PLANAR_GLOSSY_MAX_TAPS');
if (PLANAR_STRUCT_END < 0 || PLANAR_IMPLEMENTATION <= PLANAR_STRUCT_END) {
  throw new Error('Expected the capture policy between the planar uniform and sampling functions');
}

/** Canonical 112-byte `PlanarReflectionUniform` WGSL struct from `packages/shader/src/planar-reflection.wgsl`. */
export const KERNEL_PLANAR_REFLECTION_STRUCT_WGSL = /*#__PURE__*/ (() =>
  PLANAR_REFLECTION_WGSL.slice(0, PLANAR_STRUCT_END).trim())();

/**
 * Authoritative `samplePlanarGlossy` + `samplePlanarReflection` WGSL functions from
 * `packages/shader/src/planar-reflection.wgsl` (struct stripped so bindings can declare it once).
 */
export const KERNEL_PLANAR_REFLECTION_FUNCS_WGSL = /*#__PURE__*/ (() =>
  PLANAR_REFLECTION_WGSL.slice(PLANAR_STRUCT_END).trim())();

// A single pass decision gates both planar and probe lookups. The standalone
// implementation remains available to deferred, OIT and uniform receivers.
export const FORWARD_CAPTURE_FUNCS_WGSL = /*#__PURE__*/ (() =>
  `fn skip_scene_captures() -> bool { return ${FORWARD_PASS_SKIP_CAPTURES_WGSL}; }\n` +
  PLANAR_REFLECTION_WGSL.slice(PLANAR_IMPLEMENTATION).trim())();

/** Infinite Reverse-Z safe depth linearizer (`DTL-P0-6`): `near / max(d + (1 - d) * (near / far), 1e-7)`. */
export const KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL =
  LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/reverse-z-linear-depth'];

/** Material 2D texture sampling helper honoring `View.surfaceMipBias` (`DTL-P0-5`). */
export const KERNEL_SAMPLE_MATERIAL_BIASED_WGSL =
  LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/sample-material-biased'];

/**
 * Authoritative Heitz LTC geometric core (`packages/shader/src/lighting-rect-area.wgsl:42-136`).
 * Preserves the kernel RectArea corner winding (`+half_w - half_h`, `-half_w - half_h`,
 * `-half_w + half_h`, `+half_w + half_h`) shared by Three.js (`direct-camera-env.ts`) and ECS
 * (`ecs-extract.ts`), with optional two-sided hemisphere flip.
 */
export const KERNEL_LTC_CORE_WGSL = LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/ltc-core'];

export interface KernelLtcRectAreaOptions {
  readonly manualBilinear?: boolean | undefined;
  readonly samplerIdent: string;
  readonly lambertTex?: string | undefined;
  readonly ggxTex?: string | undefined;
}

/**
 * Generates authoritative 64x64 Heitz LTC RectArea evaluation WGSL (`eval_rect_area_ltc_standard`
 * and `eval_rect_area_ltc_diffuse`), supporting both hardware filtering and `!float16Filterable`
 * manual bilinear `textureLoad` sampling (`LTC_MANUAL_BILINEAR`).
 */
export function kernelLtcRectAreaWgsl(options: KernelLtcRectAreaOptions): string {
  const lambertTex = options.lambertTex ?? 't_ltc_lambert';
  const ggxTex = options.ggxTex ?? 't_ltc_ggx';
  const sampleHelper =
    options.manualBilinear === true
      ? LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/sample-helper-sample-ltc-lut-2d']
      : LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/sample-helper-ltc'];
  return composeWgslModules(
    [
      sampleHelper,
      LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/sample-helper-eval-rect-area-ltc-diffuse'],
    ],
    {
      macros: {
        LTC_SAMPLER: options.samplerIdent,
        LTC_LAMBERT_TEX: lambertTex,
        LTC_GGX_TEX: ggxTex,
      },
    },
  );
}

/**
 * Generates ground or per-pixel atmospheric solar transmittance (`kernel_eval_solar_transmittance`)
 * evaluated on the primary directional sun light even when opaque fog is owned externally.
 */
export function kernelSolarTransmittanceWgsl(
  viewUniform: string,
  fnName = 'kernel_eval_solar_transmittance',
): string {
  return preprocessWgsl(LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/pvt-expr'], {
    defines: { SOLAR_GATED_PLANET_ORIGIN: viewUniform === 'u_view' },
    macros: {
      SOLAR_TRANSMITTANCE_SPHERE_HIT_FN: `${fnName}_sphere_hit`,
      SOLAR_TRANSMITTANCE_FN: fnName,
      SOLAR_VIEW_UNIFORM: viewUniform,
    },
  });
}

/**
 * WebGL2 / GLES-safe 4-tap `textureLoad` bilinear depth compare on `texture_depth_2d_array`,
 * matching `packages/shader/src/shadow-pcf.wgsl:63-83` for Reverse-Z (`depthRef > stored`).
 */
// A depth array passed through a function parameter becomes a comparison
// sampler in mixed GLSL shaders. Refer to the spot map directly when CSM
// uses Gather, so raw depth loads retain their ordinary sampler type.
function manualShadowCompare(spotOnly: boolean): string {
  return preprocessWgsl(
    LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/shadow-manual-compare-2-d-array'],
    {
      defines: { SHADOW_MANUAL_SPOT_ONLY: spotOnly },
      macros: { SHADOW_MANUAL_DEPTH_MAP: spotOnly ? 't_shadow_spot' : 'shadow_map' },
    },
  );
}

export const KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL = /*#__PURE__*/ manualShadowCompare(false);

export interface KernelReverseZTypedShadowOptions {
  readonly passShadowFilter?: boolean | undefined;
  readonly directionalShadow?: 'virtual' | 'cascaded' | undefined;
  readonly compare: 'textureSampleCompareLevel' | 'textureSampleCompare';
  readonly pointShadow: boolean;
  readonly manualCompare2dArray?: boolean | undefined;
}

/**
 * Authoritative Reverse-Z 3-typed-array shadow receiver WGSL (`t_shadow_csm: texture_depth_2d_array`,
 * `t_shadow_spot: texture_depth_2d_array`, gated `t_shadow_point: texture_depth_cube_array`) with:
 * - Signed view-space Z (`-viewZ`) cascade selection (`pick_cascade_layer`, `DTL-P0-6`)
 * - Positive Reverse-Z receiver bias (`depthRef = proj.z + max(normalBias * (1 - nDotL), depthBias)`)
 * - `CompareFunction::Greater` hardware comparison and Reverse-Z PCSS/Vogel/Soft/Projected PCF.
 */
export function kernelReverseZTypedShadowWgsl(options: KernelReverseZTypedShadowOptions): string {
  const { compare, pointShadow, manualCompare2dArray = false } = options;
  const hasCascaded = options.directionalShadow !== 'virtual';
  const dirSampleBody =
    compare === 'textureSampleCompareLevel'
      ? LTC_PLANAR_WGSL_ASSETS[
          'lighting/ltc-planar/dir-sample-body-compare-texture-sample-compare-level'
        ]
      : LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/dir-sample-compare'];

  // A zero default preserves unmodified draws, custom passes and older executors.
  const profile = 'select(raw_profile, 6u, raw_profile == 0u)';
  return composeWgslModules(
    [
      PBR_SHARED_WGSL_ASSETS['pbr/shared/lighting-channels-match'],
      DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL,
      manualCompare2dArray && KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL,
      hasCascaded &&
        compare === 'textureSampleCompareLevel' &&
        LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/raw-csm-helpers'],
      hasCascaded &&
        // All storage-buffer scene layouts bind raw depth at group 2, slot 28.
        // Pass specialization changes control flow, never the sampling method.
        mobilePcf3Shader(LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/mobile-pcf3'], true),
      hasCascaded && LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/receiver-plane-gradient'],
      hasCascaded && directionalCascadeReceiver(options.passShadowFilter),
      hasCascaded && LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/cascaded-directional'],
      pointShadow
        ? LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/point-shadow-sample-shadow-cube-vogel']
        : LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/point-shadow-sample-point-shadow-pcf'],
      LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/dir-sample-body-lighting-channels-match'],
    ],
    {
      defines: { SHADOW_MANUAL_COMPARE_2D_ARRAY: manualCompare2dArray },
      macros: {
        SHADOW_COMPARE_FN: compare,
        SHADOW_CSM_FILTER_EXPR: options.passShadowFilter
          ? `select(${profile}, ${FORWARD_PASS_FILTER_WGSL}, ${FORWARD_PASS_FILTER_WGSL} != 0u)`
          : profile,
        SHADOW_DIR_SAMPLE_BODY: dirSampleBody,
      },
    },
  );
}

function uniformDirFilterBody(
  filter: number,
  specialized: boolean,
  onlyMobile: boolean,
  includeMobile: boolean,
): string {
  const mobile = `  let mobile_ref = saturate(sh_ndc.z + max(u_scene.shadow_meta.z, 0.0));
  return vec2<f32>(mobile_csm_pcf3(suv * dims_px, dims_px, layer, mobile_ref, u_scene.shadow_pcss_params.x, grad * texel), 1.0);`;
  if (onlyMobile) return mobile;
  const profile = specialized ? `${filter}u` : 'filter_flags & 0xfu';
  const fallback = LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/fb-dir-filter'];
  const mobileBranch = includeMobile
    ? `  if (filter_profile == ${MOBILE_PCF3}u) {\n${mobile}\n  }\n`
    : '';
  return `  let filter_profile = ${profile};\n${mobileBranch}${fallback}`;
}

/**
 * WebGL2 / GLES-safe Reverse-Z 2-typed-array shadow receiver for `uniformPbrShader`
 * (`t_shadow_csm: texture_depth_2d_array` + `t_shadow_spot: texture_depth_2d_array`):
 * - Uses manual depth comparisons, with optional raw gathers for mobile 3x3 PCF.
 * - Selects CSM cascades by signed view-space Z (`-viewZ`, `DTL-P0-6`)
 * - Positive Reverse-Z receiver bias + Reverse-Z PCSS blocker search.
 */
export function kernelUniformFallbackReverseZShadowWgsl(filter = 0, flags = 0): string {
  const specialized =
    filter === 1 || filter === 4 || filter === 5 || filter === 6 || filter === MOBILE_PCF3;
  const enabled = (flags & UNIFORM_NO_CSM) === 0;
  const gather = enabled && (flags & UNIFORM_GATHER_CSM) !== 0;
  const onlyMobile = gather || filter === MOBILE_PCF3;
  const includeMobile = enabled && (!specialized || onlyMobile);
  // Select a single receiver before Naga sees the shader. A constant branch
  // still puts incompatible depth-load and sampling paths in its call graph.
  const filterBody = uniformDirFilterBody(filter, specialized, onlyMobile, includeMobile);
  return composeWgslModules(
    [
      !gather && '@group(0) @binding(9) var s_shadow: sampler_comparison;',
      gather ? manualShadowCompare(true) : KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL,
      includeMobile &&
        mobilePcf3Shader(LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/mobile-pcf3'], gather, 0, 9),
      enabled && LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/receiver-plane-gradient'],
      enabled && !onlyMobile && LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/fb-dir-pcss'],
      enabled && LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/fb-dir-cascade'],
      (flags & UNIFORM_CSM_MASK) === 0 && cascadeLayer('u_scene.cascade_splits'),
      LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/fb-calc-receiver-plane-gradient'],
    ],
    {
      defines: {
        SHADOW_GATHER_CSM: gather,
        SHADOW_UNIFORM_NO_CSM: (flags & UNIFORM_NO_CSM) !== 0,
        SHADOW_UNIFORM_SINGLE_CSM: (flags & UNIFORM_SINGLE_CSM) !== 0,
      },
      macros: {
        SHADOW_FB_DIR_FILTER_BODY: filterBody,
        SHADOW_FB_CASCADE_MULTI_BODY:
          LTC_PLANAR_WGSL_ASSETS['lighting/ltc-planar/fb-cascade-multi'],
      },
    },
  );
}
