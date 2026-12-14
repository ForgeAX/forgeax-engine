import { PIPELINE_WGSL_ASSETS } from '@forgeax/engine-shader';
// Shared WGSL building blocks for Waves B, C, and D core shaders:
// - Reverse-Z 3-typed-array shadows (CSM 2d-array, Spot 2d-array, gated Point cube-array)
//   with signed view-space Z cascade selection (`DTL-P0-6`) and GLES 4-tap `textureLoad` compare.
// - Authoritative Heitz 64x64 LTC RectArea lighting (`lighting-rect-area.wgsl`) with hardware
//   filtering and `!float16Filterable` manual bilinear `textureLoad` fallback (`E-P0-5`, `CAP-P0-7`).
// - Inline Stachowiak 2015 glossy Planar Reflection (`planar-reflection.wgsl`, `P1-5`).
// - Infinite Reverse-Z safe depth linearizer, per-pixel solar transmittance, and `surfaceMipBias`.

import {
  DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL,
  PLANAR_REFLECTION_WGSL,
} from '@forgeax/engine-shader';

/** Bit 13 of `ViewUniform.view_flags.x`: external `addOpaqueFogPasses` owns opaque fog (zero double-fogging). */
export const KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG = 8192;

/** Bit 14 of `ViewUniform.view_flags.x`: apply per-pixel solar transmittance on primary directional sun. */
export const KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE = 16384;

/** Float index of `ViewUniform.view_flags.z` carrying optional `surfaceMipBias` (0.0 when unset). */
export const KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET = 182;

const PLANAR_STRUCT_END = PLANAR_REFLECTION_WGSL.indexOf('const PLANAR_GLOSSY_MAX_TAPS');
if (PLANAR_STRUCT_END < 0) {
  throw new Error('PLANAR_REFLECTION_WGSL missing PLANAR_GLOSSY_MAX_TAPS anchor');
}

/** Canonical 112-byte `PlanarReflectionUniform` WGSL struct from `packages/shader/src/planar-reflection.wgsl`. */
export const KERNEL_PLANAR_REFLECTION_STRUCT_WGSL = PLANAR_REFLECTION_WGSL.slice(
  0,
  PLANAR_STRUCT_END,
).trim();

/**
 * Authoritative `samplePlanarGlossy` + `samplePlanarReflection` WGSL functions from
 * `packages/shader/src/planar-reflection.wgsl` (struct stripped so bindings can declare it once).
 */
export const KERNEL_PLANAR_REFLECTION_FUNCS_WGSL =
  PLANAR_REFLECTION_WGSL.slice(PLANAR_STRUCT_END).trim();

/** Infinite Reverse-Z safe depth linearizer (`DTL-P0-6`): `near / max(d + (1 - d) * (near / far), 1e-7)`. */
export const KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL = PIPELINE_WGSL_ASSETS['ltc_planar_wgsl/001'];

/** Material 2D texture sampling helper honoring `View.surfaceMipBias` (`DTL-P0-5`). */
export const KERNEL_SAMPLE_MATERIAL_BIASED_WGSL = PIPELINE_WGSL_ASSETS['ltc_planar_wgsl/002'];

/**
 * Authoritative Heitz LTC geometric core (`packages/shader/src/lighting-rect-area.wgsl:42-136`).
 * Preserves the kernel RectArea corner winding (`+half_w - half_h`, `-half_w - half_h`,
 * `-half_w + half_h`, `+half_w + half_h`) shared by Three.js (`direct-camera-env.ts`) and ECS
 * (`ecs-extract.ts`), with optional two-sided hemisphere flip.
 */
export const KERNEL_LTC_CORE_WGSL = PIPELINE_WGSL_ASSETS['ltc_planar_wgsl/003'];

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
      ? PIPELINE_WGSL_ASSETS['ltc_planar_wgsl/004']
      : PIPELINE_WGSL_ASSETS['ltc_planar_wgsl/005'].replaceAll(
          '__FX_TPL_0__',
          String(options.samplerIdent),
        );
  return PIPELINE_WGSL_ASSETS['ltc_planar_wgsl/006']
    .replaceAll('__FX_TPL_0__', String(sampleHelper))
    .replaceAll('__FX_TPL_1__', String(lambertTex))
    .replaceAll('__FX_TPL_2__', String(ggxTex));
}

/**
 * Generates per-pixel atmospheric solar transmittance (`kernel_eval_solar_transmittance`)
 * evaluated on the primary directional sun light even when opaque fog is owned externally.
 */
export function kernelSolarTransmittanceWgsl(
  viewUniform: string,
  fnName = 'kernel_eval_solar_transmittance',
): string {
  const pvtExpr =
    viewUniform === 'u_view'
      ? `select(vec3<f32>(0.0), ${viewUniform}.translated_world_origin.xyz, ${viewUniform}.subsurface_profile_meta.z != 0u)`
      : `${viewUniform}.translated_world_origin.xyz`;
  return PIPELINE_WGSL_ASSETS['ltc_planar_wgsl/007']
    .replaceAll('__FX_TPL_0__', String(fnName))
    .replaceAll('__FX_TPL_1__', String(fnName))
    .replaceAll('__FX_TPL_2__', String(viewUniform))
    .replaceAll('__FX_TPL_3__', String(viewUniform))
    .replaceAll('__FX_TPL_4__', String(viewUniform))
    .replaceAll('__FX_TPL_5__', String(pvtExpr))
    .replaceAll('__FX_TPL_6__', String(fnName))
    .replaceAll('__FX_TPL_7__', String(fnName))
    .replaceAll('__FX_TPL_8__', String(viewUniform))
    .replaceAll('__FX_TPL_9__', String(viewUniform))
    .replaceAll('__FX_TPL_10__', String(viewUniform))
    .replaceAll('__FX_TPL_11__', String(viewUniform))
    .replaceAll('__FX_TPL_12__', String(viewUniform))
    .replaceAll('__FX_TPL_13__', String(viewUniform))
    .replaceAll('__FX_TPL_14__', String(viewUniform))
    .replaceAll('__FX_TPL_15__', String(viewUniform))
    .replaceAll('__FX_TPL_16__', String(viewUniform))
    .replaceAll('__FX_TPL_17__', String(viewUniform));
}

/**
 * WebGL2 / GLES-safe 4-tap `textureLoad` bilinear depth compare on `texture_depth_2d_array`,
 * matching `packages/shader/src/shadow-pcf.wgsl:63-83` for Reverse-Z (`depthRef > stored`).
 */
export const KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL =
  PIPELINE_WGSL_ASSETS['ltc_planar_wgsl/008'];

export interface KernelReverseZTypedShadowOptions {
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
  const compare2dArrayExpr = manualCompare2dArray
    ? 'shadow_sample_compare_2d_array_manual(shadow_map, uv, layer, depth_ref)'
    : `${compare}(shadow_map, s_shadow, uv, layer, depth_ref)`;
  const pointShadowWgsl = pointShadow
    ? PIPELINE_WGSL_ASSETS['ltc_planar_wgsl/009']
        .replaceAll('__FX_TPL_0__', String(compare))
        .replaceAll('__FX_TPL_1__', String(compare))
    : PIPELINE_WGSL_ASSETS['ltc_planar_wgsl/010'];
  const rawCsmHelpers =
    compare === 'textureSampleCompareLevel' ? PIPELINE_WGSL_ASSETS['ltc_planar_wgsl/011'] : '';
  const dirSampleBody =
    compare === 'textureSampleCompareLevel'
      ? /* wgsl */ `
  if (filter_profile == 4u || filter_profile == 5u) {
    let lit = shadow_dir_pcss(
      origin_px, cascade_idx, base_depth, grad_px, dims_px, world_texel, depth_span, filter_profile,
    );
    return vec2<f32>(lit, select(0.0, 1.0, in_bounds));
  }
  if (filter_profile == 1u && !use_plane_grad) {
    let lit = shadow_sample_compare_2d_array(
      t_shadow_csm, (floor(origin_px) + vec2<f32>(0.5)) / dims_px, layer, base_depth,
    );
    return vec2<f32>(lit, select(0.0, 1.0, in_bounds));
  }
  if (filter_profile == 7u) {
    let phase = fract(origin_px + vec2<f32>(0.5));
    let base_i = vec2<i32>(floor(origin_px + vec2<f32>(0.5)));
    let wx = vec4<f32>(1.0 - phase.x, 1.0, 1.0, phase.x);
    let wy = vec4<f32>(1.0 - phase.y, 1.0, 1.0, phase.y);
    let hi_i = max(vec2<i32>(dims_px) - vec2<i32>(1), vec2<i32>(0));
    var sum_s = 0.0;
    for (var s = 0u; s < 16u; s = s + 1u) {
      let sx = i32(s & 3u);
      let sy = i32(s >> 2u);
      let tc = clamp(base_i + vec2<i32>(sx - 2, sy - 2), vec2<i32>(0), hi_i);
      sum_s = sum_s + shadow_dir_point_compare(tc, layer, origin_px, base_depth, grad_px) * wx[sx] * wy[sy];
    }
    return vec2<f32>(sum_s / 9.0, select(0.0, 1.0, in_bounds));
  }
  let transition = max(0.00001, 2.5 * world_texel / max(depth_span, 0.00001));
  let smooth_scale = select(0.0, mix(0.1, 1.0, clamp(abs_nz_sh, 0.0, 1.0)) / transition, projected_receiver);
  let rot = shadow_vogel_rotation(pixel_xy);
  var tap_count: u32 = 5u;
  var grid_side: u32 = 0u;
  var grid_half: i32 = 0;
  var grid_step = texel;
  if (filter_profile == 1u) {
    tap_count = 1u;
  } else if (filter_profile == 2u) {
    tap_count = 9u;
    grid_side = 3u;
    grid_half = 1;
  } else if (filter_profile == 3u) {
    tap_count = 25u;
    grid_side = 5u;
    grid_half = 2;
    grid_step = texel * select(1.0, 0.5, use_plane_grad);
  }
  let max_px = max(dims_px - vec2<f32>(1.0), vec2<f32>(0.0));
  var sum_t = 0.0;
  for (var ti = 0u; ti < tap_count; ti = ti + 1u) {
    var off = vec2<f32>(0.0);
    if (grid_side > 0u) {
      let gx = i32(ti % grid_side) - grid_half;
      let gy = i32(ti / grid_side) - grid_half;
      off = vec2<f32>(f32(gx), f32(gy)) * grid_step;
    } else if (tap_count > 1u) {
      let pt = SHADOW_VOGEL_OFFSETS[ti];
      off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x) * texel;
    }
    let tap_uv = clamp(layer_uv + off, tile_min_uv, tile_max_uv);
    if (!use_plane_grad && smooth_scale <= 0.0) {
      sum_t = sum_t + shadow_sample_compare_2d_array(t_shadow_csm, tap_uv, layer, base_depth);
      continue;
    }
    let pos = tap_uv * dims_px - vec2<f32>(0.5);
    let base_p = floor(pos);
    let phase_p = fract(pos);
    let lo_p = clamp(base_p, vec2<f32>(0.0), max_px);
    let hi_p = clamp(base_p + vec2<f32>(1.0), vec2<f32>(0.0), max_px);
    let stored = vec4<f32>(
      textureLoad(t_shadow_csm, vec2<i32>(lo_p), layer, 0),
      textureLoad(t_shadow_csm, vec2<i32>(vec2<f32>(hi_p.x, lo_p.y)), layer, 0),
      textureLoad(t_shadow_csm, vec2<i32>(vec2<f32>(lo_p.x, hi_p.y)), layer, 0),
      textureLoad(t_shadow_csm, vec2<i32>(hi_p), layer, 0),
    );
    let x_p = vec4<f32>(lo_p.x, hi_p.x, lo_p.x, hi_p.x) + vec4<f32>(0.5);
    let y_p = vec4<f32>(lo_p.y, lo_p.y, hi_p.y, hi_p.y) + vec4<f32>(0.5);
    let plane = grad_px.x * (x_p - vec4<f32>(origin_px.x)) + grad_px.y * (y_p - vec4<f32>(origin_px.y));
    let reference = clamp(vec4<f32>(base_depth) + max(vec4<f32>(0.0), plane), vec4<f32>(0.0), vec4<f32>(1.0));
    let lit_hard = select(vec4<f32>(0.0), vec4<f32>(1.0), (reference > stored) | (stored <= vec4<f32>(0.0)));
    let lit_proj = select(
      clamp(vec4<f32>(1.0) + (reference - stored) * smooth_scale, vec4<f32>(0.0), vec4<f32>(1.0)),
      vec4<f32>(1.0),
      stored <= vec4<f32>(0.0),
    );
    let lit_v = select(lit_hard, lit_proj, smooth_scale > 0.0);
    let weights = vec4<f32>(
      (1.0 - phase_p.x) * (1.0 - phase_p.y),
      phase_p.x * (1.0 - phase_p.y),
      (1.0 - phase_p.x) * phase_p.y,
      phase_p.x * phase_p.y,
    );
    sum_t = sum_t + dot(lit_v, weights);
  }
  return vec2<f32>(sum_t / f32(tap_count), select(0.0, 1.0, in_bounds));
`
      : /* wgsl */ `
  if (filter_profile == 1u) {
    let lit = shadow_sample_compare_2d_array(t_shadow_csm, layer_uv, layer, base_depth);
    return vec2<f32>(lit, select(0.0, 1.0, in_bounds));
  }
  let rot = shadow_vogel_rotation(pixel_xy);
  var sum_v = 0.0;
  for (var vi = 0u; vi < 5u; vi = vi + 1u) {
    let pt = SHADOW_VOGEL_OFFSETS[vi];
    let off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x) * texel;
    let tap_uv = clamp(layer_uv + off, tile_min_uv, tile_max_uv);
    let plane_dz = dot(grad, tap_uv - layer_uv);
    let tap_d = clamp(base_depth + max(0.0, plane_dz), 0.0, 1.0);
    sum_v = sum_v + shadow_sample_compare_2d_array(t_shadow_csm, tap_uv, layer, tap_d);
  }
  return vec2<f32>(sum_v * 0.2, select(0.0, 1.0, in_bounds));
`;

  return PIPELINE_WGSL_ASSETS['ltc_planar_wgsl/012']
    .replaceAll('__FX_TPL_0__', String(DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL))
    .replaceAll(
      '__FX_TPL_1__',
      String(manualCompare2dArray ? KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL : ''),
    )
    .replaceAll('__FX_TPL_2__', String(compare2dArrayExpr))
    .replaceAll('__FX_TPL_3__', String(rawCsmHelpers))
    .replaceAll('__FX_TPL_4__', String(dirSampleBody))
    .replaceAll('__FX_TPL_5__', String(pointShadowWgsl));
}

/**
 * WebGL2 / GLES-safe Reverse-Z 2-typed-array shadow receiver for `uniformPbrShader`
 * (`t_shadow_csm: texture_depth_2d_array` + `t_shadow_spot: texture_depth_2d_array`):
 * - Uses 4-tap `textureLoad` manual depth compare (`shadow-pcf.wgsl:63-83`)
 * - Selects CSM cascades by signed view-space Z (`-viewZ`, `DTL-P0-6`)
 * - Positive Reverse-Z receiver bias + Reverse-Z PCSS blocker search.
 */
export function kernelUniformFallbackReverseZShadowWgsl(): string {
  return PIPELINE_WGSL_ASSETS['ltc_planar_wgsl/013'].replaceAll(
    '__FX_TPL_0__',
    String(KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL),
  );
}
