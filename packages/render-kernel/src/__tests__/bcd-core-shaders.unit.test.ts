import {
  buildKernel4BglPbrOitWgsl,
  buildKernelDeferredLightingWgsl,
  buildKernelUniformPbrOitWgsl,
  KERNEL_LTC_CORE_WGSL,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET,
  STANDARD_OUTPUT_V2_WGSL,
  WGSL_KERNEL_4BGL_PBR_OIT,
  WGSL_KERNEL_4BGL_PBR_OIT_LTC_MANUAL,
  WGSL_KERNEL_4BGL_PBR_OIT_NO_EXTRAS,
  WGSL_KERNEL_4BGL_PBR_OIT_NO_POINT_SHADOW,
  WGSL_KERNEL_4BGL_SKINNED_OIT,
  WGSL_KERNEL_4BGL_SKINNED_OIT_LTC_MANUAL,
  WGSL_KERNEL_4BGL_SKINNED_OIT_NO_EXTRAS,
  WGSL_KERNEL_4BGL_SKINNED_OIT_NO_POINT_SHADOW,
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
  WGSL_KERNEL_UNIFORM_PBR_INSTANCED_OIT,
  WGSL_KERNEL_UNIFORM_PBR_OIT,
  WGSL_KERNEL_UNIFORM_PBR_SKINNED_OIT,
  WGSL_KERNEL_UNIFORM_UNLIT_OIT,
} from '@forgeax/engine-shader';
import { describe, expect, it } from 'vitest';
import * as deferredVisibleSurface from '../../../shader/src/kernel-frame/deferred-visible-surface.js';
import * as forwardScreenShadow from '../../../shader/src/kernel-frame/forward-screen-shadow.js';
import * as shaders from '../pipeline/shaders.js';
import {
  buildKernel4BglCustomDeferredGbufferWgsl,
  buildKernel4BglCustomShadowWgsl,
  buildKernel4BglCustomSurfaceWgsl,
  buildKernel4BglPbrWgsl,
  buildKernelUniformPbrWgsl,
  WGSL_KERNEL_4BGL_GBUFFER,
  WGSL_KERNEL_4BGL_PBR,
  WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN,
  WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN_NO_EXTRAS,
  WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN_OPAQUE,
  WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN_OPAQUE_SKINNED,
  WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN_SKINNED,
  WGSL_KERNEL_4BGL_PBR_FORWARD_SUN_SHADOW,
  WGSL_KERNEL_4BGL_PBR_LTC_MANUAL,
  WGSL_KERNEL_4BGL_PBR_NO_EXTRAS,
  WGSL_KERNEL_4BGL_PBR_NO_POINT_SHADOW,
  WGSL_KERNEL_4BGL_PBR_OPAQUE,
  WGSL_KERNEL_4BGL_PBR_SKINNED,
  WGSL_KERNEL_4BGL_PBR_SKINNED_LTC_MANUAL,
  WGSL_KERNEL_4BGL_PBR_SKINNED_NO_POINT_SHADOW,
  WGSL_KERNEL_4BGL_PBR_SKINNED_UNFOGGED,
  WGSL_KERNEL_4BGL_PBR_UNFOGGED,
  WGSL_KERNEL_DEFERRED_GBUFFER,
  WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT,
  WGSL_KERNEL_ENV_BACKGROUND,
  WGSL_KERNEL_ENV_BACKGROUND_CUBE,
  WGSL_KERNEL_TONEMAP_LINEAR_LDR,
  WGSL_KERNEL_TONEMAP_LINEAR_LDR_LUT,
  WGSL_KERNEL_TONEMAP_OUTPUT,
  WGSL_KERNEL_TONEMAP_OUTPUT_LUT,
  WGSL_KERNEL_UNIFORM_PBR,
  WGSL_KERNEL_UNIFORM_PBR_FORWARD_SCREEN,
  WGSL_KERNEL_UNIFORM_PBR_FORWARD_SCREEN_INSTANCED,
  WGSL_KERNEL_UNIFORM_PBR_FORWARD_SCREEN_SKINNED,
  WGSL_KERNEL_UNIFORM_PBR_INSTANCED,
  WGSL_KERNEL_UNIFORM_PBR_LTC_MANUAL,
  WGSL_KERNEL_UNIFORM_PBR_SKINNED,
  WGSL_KERNEL_UNIFORM_PBR_UNFOGGED,
} from '../pipeline/shaders.js';
import * as sharedShaders from '../pipeline/shared-shaders.js';
import {
  buildKernel4BglCustomShadowCasterWgsl,
  KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL,
  KERNEL_WGSL_DIRECT_OUTPUT_ENCODE,
  KERNEL_WGSL_PBR_BRDF,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
  WGSL_KERNEL_CONTACT_SHADOW_MASK,
  WGSL_KERNEL_FALLBACK_DEPTH,
  WGSL_KERNEL_SHADOW_DEPTH,
  WGSL_KERNEL_SHADOW_MASKED,
  WGSL_KERNEL_SHADOW_SKINNED,
  WGSL_KERNEL_SHADOW_TILE_CLEAR,
  WGSL_KERNEL_SKYBOX,
} from '../pipeline/shared-shaders.js';

function countFragmentTextures(code: string): number {
  const matches = code.matchAll(
    /@group\(\d+\)\s*@binding\((\d+)\)\s*var\s+\w+\s*:\s*texture_(?:2d|2d_array|cube|cube_array|depth_2d|depth_2d_array|depth_cube_array)/g,
  );
  let count = 0;
  for (const _m of matches) {
    count += 1;
  }
  return count;
}

function collectExportedWgsl(
  prefix: string,
  ns: Record<string, unknown>,
): { readonly label: string; readonly code: string }[] {
  const out: { readonly label: string; readonly code: string }[] = [];
  for (const [key, value] of Object.entries(ns)) {
    if (key.startsWith('WGSL_') && typeof value === 'string') {
      out.push({ label: `${prefix}.${key}`, code: value });
    }
  }
  return out;
}

describe('Stream BCD Core Shaders: Reverse-Z 3-Typed-Array Shadows & View-Z CSM (DTL-P0-6, E-P0-3/4)', () => {
  it('declares Wave D Group 2 typed shadow arrays and gates point cube-array on pointShadow', () => {
    for (const code of [
      WGSL_KERNEL_4BGL_PBR,
      WGSL_KERNEL_4BGL_PBR_SKINNED,
      WGSL_KERNEL_DEFERRED_LIGHTING,
      WGSL_KERNEL_4BGL_PBR_OIT,
    ]) {
      expect(code).toContain('@group(2) @binding(2) var t_shadow_csm: texture_depth_2d_array;');
      expect(code).toContain('@group(2) @binding(3) var s_shadow: sampler_comparison;');
      expect(code).toContain('@group(2) @binding(22) var t_shadow_spot: texture_depth_2d_array;');
      expect(code).toContain(
        '@group(2) @binding(23) var t_shadow_point: texture_depth_cube_array;',
      );
      expect(code).not.toContain('var t_shadow: texture_depth_2d;');
    }

    for (const noPointCode of [
      WGSL_KERNEL_4BGL_PBR_NO_POINT_SHADOW,
      WGSL_KERNEL_4BGL_PBR_SKINNED_NO_POINT_SHADOW,
      WGSL_KERNEL_DEFERRED_LIGHTING_NO_POINT_SHADOW,
      WGSL_KERNEL_4BGL_PBR_OIT_NO_POINT_SHADOW,
      WGSL_KERNEL_4BGL_SKINNED_OIT_NO_POINT_SHADOW,
    ]) {
      expect(noPointCode).toContain(
        '@group(2) @binding(2) var t_shadow_csm: texture_depth_2d_array;',
      );
      expect(noPointCode).toContain(
        '@group(2) @binding(22) var t_shadow_spot: texture_depth_2d_array;',
      );
      expect(noPointCode).not.toContain('t_shadow_point');
      expect(noPointCode).not.toContain('texture_depth_cube_array');
    }
  });

  it('uses Reverse-Z ortho near pancaking, negative caster bias, z=0 clear, positive receiver bias, and -viewZ CSM selection', () => {
    expect(WGSL_KERNEL_SHADOW_TILE_CLEAR).toContain('return vec4<f32>(x, y, 0.0, 1.0);');
    for (const caster of [
      WGSL_KERNEL_SHADOW_DEPTH,
      WGSL_KERNEL_SHADOW_SKINNED,
      WGSL_KERNEL_SHADOW_MASKED,
      WGSL_KERNEL_FALLBACK_DEPTH,
    ]) {
      expect(caster).toContain('clip.z = min(clip.z, clip.w);');
      expect(caster).toContain('clip.z = clip.z - caster_bias * clip.w;');
    }

    for (const receiver of [
      WGSL_KERNEL_4BGL_PBR,
      WGSL_KERNEL_DEFERRED_LIGHTING,
      WGSL_KERNEL_4BGL_PBR_OIT,
    ]) {
      expect(receiver).toContain(
        'fn shadow_view_depth(world_pos: vec3<f32>, fallback_dist: f32) -> f32',
      );
      expect(receiver).toContain('return max(-view_z, 0.0);');
      expect(receiver).toContain('fn pick_cascade_layer(');
      expect(receiver).toContain('fn shadow_biased_receiver_depth(');
      expect(receiver).toContain(
        'receiver_depth + max(normal_bias * (1.0 - saturate(ndotl)), depth_bias)',
      );
      // Wave A CI projected-deferred-shadow parity (fbd8339d63d)
      expect(receiver).toContain(
        'let projected_receiver = is_directional && (render_flags & 2048u) != 0u && filter_profile == 6u;',
      );
      expect(receiver).toContain(
        'let effective_normal_bias = select(normal_bias, 0.0, projected_receiver);',
      );
      expect(receiver).toContain(
        'let use_plane_grad = (render_flags & 16u) == 0u && !projected_receiver;',
      );
    }
    expect(WGSL_KERNEL_DEFERRED_LIGHTING).toContain('let shadow_n = select(');
    expect(WGSL_KERNEL_DEFERRED_LIGHTING).toContain('(u_view.view_flags.x & 2048u) != 0u');

    // WebGL2 Uniform PBR uses 2 typed arrays + GLES 4-tap textureLoad manual compare + -viewZ CSM
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain(
      '@group(0) @binding(8) var t_shadow_csm: texture_depth_2d_array;',
    );
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain(
      '@group(0) @binding(22) var t_shadow_spot: texture_depth_2d_array;',
    );
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain('fn shadow_sample_compare_2d_array_manual(');
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain('fn fb_shadow_view_depth(');
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain('return max(-view_z, 0.0);');
    expect(KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL).toContain(
      '(vec4<f32>(depth_ref) > stored) | (stored <= vec4<f32>(0.0))',
    );
  });

  it('uses infinite Reverse-Z safe depth linearizer without Infinity/Infinity NaN (DTL-P0-6)', () => {
    const expectedExpr = 'near / max(d + (1.0 - d) * near_over_far, 1e-7)';
    expect(KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL).toContain(expectedExpr);
    expect(WGSL_KERNEL_4BGL_PBR).toContain(expectedExpr);
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain(expectedExpr);
    expect(WGSL_KERNEL_CONTACT_SHADOW_MASK).toContain(expectedExpr);
    expect(WGSL_KERNEL_4BGL_PBR).not.toContain('(near * far) / max(near + d * (far - near)');
    expect(WGSL_KERNEL_CONTACT_SHADOW_MASK).not.toContain(
      '(near * far) / max(near + d * (far - near)',
    );
  });
});

describe('Stream BCD Core Shaders: Heitz 64x64 LTC RectArea & Inline Planar Reflection (E-P0-5, CAP-P0-7, P1-5)', () => {
  it('replaces isotropic roughness hack with authoritative Heitz 64x64 LTC across 4-BGL, Uniform WebGL2, Deferred, and OIT', () => {
    expect(KERNEL_WGSL_PBR_BRDF).not.toContain('d.xy / roughness');
    expect(KERNEL_WGSL_PBR_BRDF).not.toContain('vec3<f32>(d.xy /');
    expect(KERNEL_WGSL_PBR_BRDF).toContain('ltc_evaluate(');
    expect(KERNEL_LTC_CORE_WGSL).toContain('fn ltc_uv(');
    expect(KERNEL_LTC_CORE_WGSL).toContain('let lut_scale = 63.0 / 64.0;');
    expect(KERNEL_LTC_CORE_WGSL).toContain('fn ltc_evaluate(');

    for (const code of [
      WGSL_KERNEL_4BGL_PBR,
      WGSL_KERNEL_DEFERRED_LIGHTING,
      WGSL_KERNEL_4BGL_PBR_OIT,
    ]) {
      expect(code).toContain('@group(2) @binding(24) var t_ltc_lambert: texture_2d<f32>;');
      expect(code).toContain('@group(2) @binding(25) var t_ltc_ggx: texture_2d<f32>;');
      expect(code).toContain('fn eval_rect_area_ltc_standard(');
      expect(code).toContain('eval_rect_area_ltc_standard(');
    }

    // Manual bilinear fallback for `!float16Filterable` devices
    for (const manualCode of [
      WGSL_KERNEL_4BGL_PBR_LTC_MANUAL,
      WGSL_KERNEL_4BGL_PBR_SKINNED_LTC_MANUAL,
      WGSL_KERNEL_DEFERRED_LIGHTING_LTC_MANUAL,
      WGSL_KERNEL_4BGL_PBR_OIT_LTC_MANUAL,
      WGSL_KERNEL_UNIFORM_PBR_LTC_MANUAL,
    ]) {
      expect(manualCode).toContain('fn sample_ltc_lut_2d(tex: texture_2d<f32>, uv: vec2<f32>)');
      expect(manualCode).toContain('textureLoad(tex, lo, 0)');
    }

    // WebGL2 Uniform PBR handles kind == 3u RectArea with right*halfW + up*halfH + twoSidedBit
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain(
      '@group(0) @binding(24) var t_ltc_lambert: texture_2d<f32>;',
    );
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain(
      '@group(0) @binding(25) var t_ltc_ggx: texture_2d<f32>;',
    );
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain('if (kind == 3u)');
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain('lt.meta_inner_decay.yzw');
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain('(lt_rect_two_sided & 1u) != 0u');
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain(
      'fn fb_load_cluster_light_meta(index: u32) -> vec4<u32>',
    );
  });

  it('wires Stachowiak 2015 inline Planar Reflection into Forward 4-BGL, Uniform WebGL2, Deferred, and OIT', () => {
    expect(KERNEL_PLANAR_REFLECTION_STRUCT_WGSL).toContain('struct PlanarReflectionUniform');
    expect(KERNEL_PLANAR_REFLECTION_STRUCT_WGSL).not.toContain('#define_import_path');
    expect(KERNEL_PLANAR_REFLECTION_FUNCS_WGSL).toContain('fn samplePlanarGlossy(');
    expect(KERNEL_PLANAR_REFLECTION_FUNCS_WGSL).toContain('fn samplePlanarReflection(');

    for (const code of [
      WGSL_KERNEL_4BGL_PBR,
      WGSL_KERNEL_DEFERRED_LIGHTING,
      WGSL_KERNEL_4BGL_PBR_OIT,
    ]) {
      expect(code).toContain('@group(2) @binding(26) var t_planar_reflection: texture_2d<f32>;');
      expect(code).toContain(
        '@group(2) @binding(27) var<uniform> u_planar_reflection: PlanarReflectionUniform;',
      );
      expect(code).toContain('samplePlanarReflection(');
      expect(code).toContain('planar_refl.rgb');
    }

    expect(WGSL_KERNEL_UNIFORM_PBR).toContain(
      '@group(0) @binding(26) var t_planar_reflection: texture_2d<f32>;',
    );
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain(
      '@group(0) @binding(27) var<uniform> u_planar_reflection: PlanarReflectionUniform;',
    );
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain('samplePlanarReflection(');
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain(
      'env_rad = planar_refl.rgb + env_rad * (1.0 - planar_refl.a);',
    );
  });
});

describe('Stream BCD Core Shaders: Route A/B Fused Forward Screen Pass & Unfogged Opaque (#5368, E-P0-1/2/13)', () => {
  it('provides Route A (fs_forward_sun_shadow) and Route B (fs_forward_screen) BasePass consumption', () => {
    expect(WGSL_KERNEL_4BGL_PBR_FORWARD_SUN_SHADOW).toContain('fn fs_forward_sun_shadow(');

    for (const routeBCode of [
      WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN,
      WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN_SKINNED,
      WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN_OPAQUE,
      WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN_OPAQUE_SKINNED,
      WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN_NO_EXTRAS,
      WGSL_KERNEL_UNIFORM_PBR_FORWARD_SCREEN,
      WGSL_KERNEL_UNIFORM_PBR_FORWARD_SCREEN_SKINNED,
      WGSL_KERNEL_UNIFORM_PBR_FORWARD_SCREEN_INSTANCED,
    ]) {
      expect(routeBCode).toContain('fn fs_forward_screen(');
      expect(routeBCode).toContain('applyStandardScreenDecals(');
      expect(routeBCode).toContain('sampleStandardContactShadow(');
      expect(routeBCode).toContain('sampleStandardScreenAo(');
      // Ordering invariant: decals apply BEFORE direct BRDF lighting evaluation inside fs_forward_screen
      const fsBody = routeBCode.slice(routeBCode.indexOf('fn fs_forward_screen('));
      const decalIdx = fsBody.indexOf('applyStandardScreenDecals(');
      const brdfIdx = Math.max(
        fsBody.indexOf('eval_physical_brdf('),
        fsBody.indexOf('eval_pbr_brdf('),
      );
      expect(decalIdx).toBeGreaterThan(-1);
      expect(brdfIdx).toBeGreaterThan(decalIdx);
    }

    // Pure-opaque standard and Route B variants preserve TBDR early-Z HSR with zero discard
    expect(WGSL_KERNEL_4BGL_PBR_OPAQUE).not.toContain('discard;');
    expect(WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN_OPAQUE).not.toContain('discard;');
    expect(WGSL_KERNEL_4BGL_PBR_FORWARD_SCREEN_OPAQUE_SKINNED).not.toContain('discard;');
  });

  it('gates inline opaque fog on KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG while preserving solar transmittance & translucent fog', () => {
    expect(KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG).toBe(8192);
    expect(KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE).toBe(16384);

    expect(WGSL_KERNEL_4BGL_PBR).toContain(`${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u`);
    expect(WGSL_KERNEL_4BGL_PBR).toContain('kernel_eval_solar_transmittance(');
    expect(WGSL_KERNEL_4BGL_PBR).toContain('apply_transparent_aerial(');
    expect(WGSL_KERNEL_4BGL_PBR_UNFOGGED).toContain('let external_opaque_fog = true;');
    expect(WGSL_KERNEL_4BGL_PBR_SKINNED_UNFOGGED).toContain('let external_opaque_fog = true;');

    expect(WGSL_KERNEL_DEFERRED_GBUFFER).toContain(`${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u`);
    expect(WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT).toContain(
      `${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u`,
    );

    expect(WGSL_KERNEL_DEFERRED_LIGHTING).toContain(`${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u`);
    expect(WGSL_KERNEL_DEFERRED_LIGHTING).toContain('kernel_eval_solar_transmittance(');
    expect(WGSL_KERNEL_DEFERRED_LIGHTING_UNFOGGED).toContain('let skip_inline_fog = true;');
    expect(WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_UNFOGGED).toContain(
      'let skip_inline_fog = true;',
    );

    expect(WGSL_KERNEL_UNIFORM_PBR).toContain(`${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u`);
    expect(WGSL_KERNEL_UNIFORM_PBR).not.toContain('fb_eval_solar_transmittance(');
    expect(WGSL_KERNEL_UNIFORM_PBR_UNFOGGED).toContain(
      'let external_opaque_fog = !is_transparent;',
    );
  });
});

describe('Stream BCD Core Shaders: Authoritative Deferred Lighting (P1-3) & Real PBR OIT (#5418)', () => {
  it('decodes Wave A compact ShadingModelID, supports optional Direct DFG LUT & capsule shadows, and preserves projector splice', () => {
    for (const code of [
      WGSL_KERNEL_DEFERRED_LIGHTING,
      WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS,
      WGSL_KERNEL_DEFERRED_LIGHTING_SUBSURFACE,
      WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_SUBSURFACE,
    ]) {
      expect(code).toContain('let compact_shading_model = (b_word >> 24u) & 15u;');
      expect(code).toContain('COMPACT_TWO_SIDED_FOLIAGE');
      expect(code).toContain('COMPACT_SUBSURFACE_PROFILE');
      expect(code).toContain(KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL);
      expect(code).toContain('eval_scene_reflection_probes(');
    }

    // Trimmed BGL `_NO_EXTRAS` omits Group 2 bindings 17..21
    for (const trimmed of [
      WGSL_KERNEL_DEFERRED_LIGHTING_NO_EXTRAS,
      WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_NO_EXTRAS,
      WGSL_KERNEL_DEFERRED_LIGHTING_SUBSURFACE_NO_EXTRAS,
      WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_SUBSURFACE_NO_EXTRAS,
      WGSL_KERNEL_4BGL_PBR_NO_EXTRAS,
      WGSL_KERNEL_4BGL_PBR_OIT_NO_EXTRAS,
    ]) {
      expect(trimmed).not.toMatch(/@group\(2\)\s*@binding\((17|18|19|20|21)\)/);
    }

    const withOptIns = buildKernelDeferredLightingWgsl({
      withReflections: true,
      withSubsurface: true,
      directDfgLut: true,
      deferredCapsuleShadows: true,
    });
    expect(withOptIns).toContain('@group(1) @binding(16) var t_direct_dfg_lut: texture_2d<f32>;');
    expect(withOptIns).toContain('@group(1) @binding(13) var<storage, read> s_capsules:');
    expect(withOptIns).toContain('@group(1) @binding(14) var<storage, read> s_capsule_tiles:');
    expect(withOptIns).toContain('capsuleVisibility(');
  });

  it('exports full-PBR 4-BGL and Uniform WebGL2 OIT shaders terminating in OitOutput (accum + weight)', () => {
    for (const oitCode of [
      WGSL_KERNEL_4BGL_PBR_OIT,
      WGSL_KERNEL_4BGL_SKINNED_OIT,
      WGSL_KERNEL_4BGL_PBR_OIT_NO_EXTRAS,
      WGSL_KERNEL_4BGL_SKINNED_OIT_NO_EXTRAS,
      WGSL_KERNEL_4BGL_PBR_OIT_NO_POINT_SHADOW,
      WGSL_KERNEL_4BGL_SKINNED_OIT_NO_POINT_SHADOW,
      WGSL_KERNEL_4BGL_PBR_OIT_LTC_MANUAL,
      WGSL_KERNEL_4BGL_SKINNED_OIT_LTC_MANUAL,
      WGSL_KERNEL_UNIFORM_PBR_OIT,
      WGSL_KERNEL_UNIFORM_PBR_SKINNED_OIT,
      WGSL_KERNEL_UNIFORM_PBR_INSTANCED_OIT,
      WGSL_KERNEL_UNIFORM_UNLIT_OIT,
    ]) {
      expect(oitCode).toContain('struct OitOutput');
      expect(oitCode).toMatch(/@location\(0\)\s+accum\s*:\s*vec4<f32>/);
      expect(oitCode).toMatch(/@location\(1\)\s+weight\s*:\s*vec4<f32>/);
      expect(oitCode).toContain('fn fs_oit(');
      expect(oitCode).toContain('fn fs_oit_premultiplied(');
      expect(oitCode).toContain('oitAccumulate(');
    }

    // OIT PBR shaders keep full translucent fog & aerial perspective
    expect(WGSL_KERNEL_4BGL_PBR_OIT).toContain('apply_transparent_aerial(');
    expect(WGSL_KERNEL_4BGL_PBR_OIT).toContain('apply_view_fog(');
    expect(WGSL_KERNEL_UNIFORM_PBR_OIT).toContain('fb_apply_transparent_aerial(');
    expect(WGSL_KERNEL_UNIFORM_PBR_OIT).toContain('fb_apply_fog(');
  });
});

describe('Stream BCD Core Shaders: VS->PS, Detail Fixes, DirectOutput, WebGL2 Limit, & _AE_TEX Cleanup', () => {
  it('preserves WebGL2 vertex alpha (VTX-P0-4) and enforces <= 16 fragment textures on Uniform PBR & OIT', () => {
    for (const uCode of [
      WGSL_KERNEL_UNIFORM_PBR,
      WGSL_KERNEL_UNIFORM_PBR_SKINNED,
      WGSL_KERNEL_UNIFORM_PBR_INSTANCED,
      WGSL_KERNEL_UNIFORM_PBR_FORWARD_SCREEN,
      WGSL_KERNEL_UNIFORM_PBR_OIT,
      WGSL_KERNEL_UNIFORM_PBR_SKINNED_OIT,
      WGSL_KERNEL_UNIFORM_UNLIT_OIT,
    ]) {
      expect(uCode).toMatch(/@location\(\d+\)\s+v_color:\s*vec4<f32>/);
      expect(uCode).toContain('saturate(tangent.w - 3.0)');
      expect(uCode).toContain('v_col.a');
      expect(countFragmentTextures(uCode)).toBeLessThanOrEqual(16);
    }
    expect(countFragmentTextures(WGSL_KERNEL_UNIFORM_PBR)).toBe(16);
  });

  it('uses Gram-Schmidt TBN re-orthogonalization (V2P-P1-1), 5-slot flipY (DTL-P1-2), and surfaceMipBias (DTL-P0-5)', () => {
    expect(KERNEL_WGSL_PERTURB_NORMAL_ARB).toContain(
      'let t_proj = world_t.xyz - dot(world_t.xyz, geom_n) * geom_n;',
    );
    expect(KERNEL_WGSL_PERTURB_NORMAL_ARB).toContain('let b_vec = cross(geom_n, t0) * b_sign;');
    expect(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL).toContain('textureSampleBias(tex, samp, uv');
    expect(KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET).toBe(182);

    const customShadow = buildKernel4BglCustomShadowWgsl({
      skinned: false,
      alphaTest: true,
      fsSurfaceWgsl: '  alpha = alpha;',
    });
    for (const code of [
      WGSL_KERNEL_4BGL_PBR,
      WGSL_KERNEL_4BGL_GBUFFER,
      WGSL_KERNEL_DEFERRED_GBUFFER,
      WGSL_KERNEL_UNIFORM_PBR,
      WGSL_KERNEL_4BGL_PBR_OIT,
      customShadow,
    ]) {
      expect(code).toContain('sample_material_tex_biased(t_albedo, s_albedo, sample_uv,');
      expect(code).toContain('sample_material_tex_biased(t_normal, s_albedo, sample_uv,');
      expect(code).toContain(
        'sample_material_tex_biased(t_metallic_roughness, s_albedo, sample_uv,',
      );
      expect(code).toContain('sample_material_tex_biased(t_occlusion, s_albedo, sample_uv,');
    }
    expect(WGSL_KERNEL_4BGL_PBR).toContain(
      'sample_material_tex_biased(t_emissive, s_albedo, sample_uv,',
    );
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain(
      'sample_material_tex_biased(t_emissive, s_albedo, sample_uv,',
    );
  });

  it('supports real DirectOutput whitePoint, Display-P3 gamut, dither, and premultipliedAlpha and retires _AE_TEX permutations', () => {
    expect(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE).toContain('fn kernel_encode_direct_output_rgba(');
    expect(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE).toContain(
      'let white_point = select(4.0, direct_params.z, direct_params.z > 0.0);',
    );
    expect(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE).toContain(
      'let gamut = select(OUTPUT_GAMUT_SRGB, OUTPUT_GAMUT_DISPLAY_P3, (flags & 1u) != 0u);',
    );
    expect(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE).toContain('let use_dither = (flags & 2u) != 0u;');
    expect(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE).toContain('let use_premul = (flags & 4u) != 0u;');
    expect(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE).toContain('toOutputGamut(ldr, gamut)');
    expect(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE).toContain('ditherUnorm8(out_rgb, pixel_pos)');

    for (const directConsumer of [
      WGSL_KERNEL_4BGL_PBR,
      WGSL_KERNEL_UNIFORM_PBR,
      WGSL_KERNEL_SKYBOX,
      WGSL_KERNEL_ENV_BACKGROUND,
      WGSL_KERNEL_ENV_BACKGROUND_CUBE,
    ]) {
      expect(directConsumer).toContain('kernel_encode_direct_output_rgba(');
    }

    // All tonemap exports alias canonical STANDARD_OUTPUT_V2_WGSL (uniform candidate on WebGPU & WebGL2)
    expect(WGSL_KERNEL_TONEMAP_OUTPUT).toBe(STANDARD_OUTPUT_V2_WGSL);
    expect(WGSL_KERNEL_TONEMAP_OUTPUT_LUT).toBe(STANDARD_OUTPUT_V2_WGSL);
    expect(WGSL_KERNEL_TONEMAP_LINEAR_LDR).toBe(STANDARD_OUTPUT_V2_WGSL);
    expect(WGSL_KERNEL_TONEMAP_LINEAR_LDR_LUT).toBe(STANDARD_OUTPUT_V2_WGSL);
  });

  it('compiles every new and updated WGSL shader through real Dawn Tint with zero errors', async () => {
    let device: GPUDevice | undefined;
    try {
      const dawn = await import('upstream-webgpu');
      const gpu = dawn.create([]);
      const adapter = await gpu.requestAdapter();
      if (adapter) {
        device = await adapter.requestDevice();
      }
    } catch {
      // Optional on CPU-only environments without Dawn binary.
      return;
    }
    if (!device) {
      return;
    }

    try {
      const spliceModulation = (code: string) =>
        code.replace(
          KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL,
          () =>
            'fn kernel_light_in_range(_idx: u32, _light: SceneLightGpu, _pos: vec3<f32>) -> bool { return true; }\n' +
            'fn kernel_light_is_deferred_screen_space(_idx: u32) -> bool { return false; }\n' +
            'fn kernel_light_modifiers_only(_idx: u32, _light: SceneLightGpu, _pos: vec3<f32>) -> vec3<f32> { return vec3<f32>(1.0); }\n' +
            'fn kernel_light_modulation(_idx: u32, _light: SceneLightGpu, _pos: vec3<f32>) -> vec3<f32> { return vec3<f32>(0.5); }\n' +
            'fn kernel_cloud_shadow(_l: vec3<f32>, _pos: vec3<f32>) -> f32 { return 1.0; }\n' +
            'fn kernel_light_function_uv(_idx: u32, _uv: vec2<f32>) -> vec3<f32> { return vec3<f32>(1.0); }',
        );

      const candidates: { readonly label: string; readonly code: string }[] = [
        ...collectExportedWgsl('shared', sharedShaders as Record<string, unknown>),
        ...collectExportedWgsl('shaders', shaders as Record<string, unknown>),
        ...collectExportedWgsl('fss', forwardScreenShadow as Record<string, unknown>),
        ...collectExportedWgsl('dvs', deferredVisibleSurface as Record<string, unknown>).filter(
          (entry) => !entry.code.includes('enable primitive_index;'),
        ),
        {
          label: 'builder.4bglPbr.allFlags',
          code: buildKernel4BglPbrWgsl({
            skinned: true,
            noDiscard: true,
            forwardExtras: false,
            pointShadow: false,
            ltcManualBilinear: true,
            forwardScreenMode: 'route-b',
            unfoggedOpaque: true,
          }),
        },
        {
          label: 'builder.4bglCustomSurface.routeB',
          code: buildKernel4BglCustomSurfaceWgsl({
            skinned: true,
            extraVec4Count: 1,
            pointShadow: false,
            ltcManualBilinear: true,
            forwardScreenMode: 'route-b',
            unfoggedOpaque: true,
            fsSurfaceWgsl: '  base = base * 0.5;',
          }),
        },
        {
          label: 'builder.4bglCustomShadow.alphaTest',
          code: buildKernel4BglCustomShadowWgsl({
            skinned: true,
            extraVec4Count: 1,
            alphaTest: true,
            fsSurfaceWgsl: '  alpha = alpha * 0.9;',
          }),
        },
        {
          label: 'builder.4bglCustomShadowCaster.alphaTest',
          code: buildKernel4BglCustomShadowCasterWgsl({
            skinned: true,
            extraVec4Count: 1,
            alphaTest: true,
            fsSurfaceWgsl: '  alpha = alpha * 0.9;',
          }),
        },
        {
          label: 'builder.deferred.directDfgLut.capsules.noPoint.ltcManual.unfogged',
          code: buildKernelDeferredLightingWgsl({
            withReflections: true,
            withSubsurface: true,
            forwardExtras: true,
            pointShadow: false,
            ltcManualBilinear: true,
            directDfgLut: true,
            deferredCapsuleShadows: true,
            unfoggedOpaque: true,
          }),
        },
        {
          label: 'builder.4bglPbrOit.allFlags',
          code: buildKernel4BglPbrOitWgsl({
            skinned: true,
            forwardExtras: false,
            pointShadow: false,
            ltcManualBilinear: true,
          }),
        },
        {
          label: 'builder.uniformPbr.allFlags',
          code: buildKernelUniformPbrWgsl({
            skinned: true,
            ltcManualBilinear: true,
            forwardScreenMode: 'route-b',
            unfoggedOpaque: true,
          }),
        },
        {
          label: 'builder.uniformPbrOit.instanced.ltcManual',
          code: buildKernelUniformPbrOitWgsl({
            instanced: true,
            ltcManualBilinear: true,
          }),
        },
        ...Array.from({ length: 8 }, (_, flags) => ({
          label: `builder.uniformPbr.v${flags}.skinned`,
          code: buildKernelUniformPbrWgsl({
            skinned: true,
            ltcManualBilinear: (flags & 1) !== 0,
            forwardScreenMode: (flags & 2) !== 0 ? ('route-b' as const) : ('none' as const),
            featureFlags: flags,
          }),
        })),
        ...[0, 2, 4, 6].map((flags) => ({
          label: `builder.uniformPbrOit.v${flags}.skinned`,
          code: buildKernelUniformPbrOitWgsl({
            skinned: true,
            ltcManualBilinear: true,
            featureFlags: flags,
          }),
        })),
        {
          label: 'builder.deferredGbufferCustom.compact',
          code: buildKernel4BglCustomDeferredGbufferWgsl(
            {
              skinned: true,
              extraVec4Count: 1,
              fsSurfaceWgsl: '  base = base * 0.9;',
            },
            true,
          ),
        },
        {
          label: 'splice.4bglPbr',
          code: spliceModulation(WGSL_KERNEL_4BGL_PBR),
        },
        {
          label: 'splice.deferredLighting',
          code: spliceModulation(WGSL_KERNEL_DEFERRED_LIGHTING),
        },
        {
          label: 'splice.4bglPbrOit',
          code: spliceModulation(WGSL_KERNEL_4BGL_PBR_OIT),
        },
      ];

      // Deduplicate identical shader bodies while preserving coverage of every distinct export
      const seenCodes = new Map<string, string>();
      const uniqueCandidates: { readonly label: string; readonly code: string }[] = [];
      for (const item of candidates) {
        if (!seenCodes.has(item.code)) {
          seenCodes.set(item.code, item.label);
          uniqueCandidates.push(item);
        }
      }

      const failures: string[] = [];
      for (const { label, code } of uniqueCandidates) {
        const mod = device.createShaderModule({ label, code });
        const info = await mod.getCompilationInfo();
        for (const msg of info.messages) {
          if (msg.type === 'error') {
            failures.push(`${label}:${msg.lineNum}:${msg.linePos}: ${msg.message}`);
          }
        }
      }
      expect(uniqueCandidates.length).toBeGreaterThanOrEqual(60);
      expect(failures).toEqual([]);
    } finally {
      device.destroy();
    }
  }, 60_000);

  it('omits apply_transparent_aerial and discard guards on opaque custom 4-BGL surface shaders while keeping them for transparent/masked shaders', () => {
    const opaqueNoDiscardWgsl = shaders.buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      fsSurfaceWgsl: 'base = vec3<f32>(0.5, 0.5, 0.5);',
      opaqueNoDiscard: true,
      noTransparentAerial: true,
    });
    expect(opaqueNoDiscardWgsl).not.toContain('apply_transparent_aerial');
    expect(opaqueNoDiscardWgsl).not.toContain('alphaHashThreshold');
    expect(opaqueNoDiscardWgsl).not.toContain('discard;');

    const opaqueMaskedWgsl = shaders.buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      fsSurfaceWgsl: 'base = vec3<f32>(0.5, 0.5, 0.5);',
      noTransparentAerial: true,
    });
    expect(opaqueMaskedWgsl).not.toContain('apply_transparent_aerial');
    expect(opaqueMaskedWgsl).toContain('discard;');

    const transparentWgsl = shaders.buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      fsSurfaceWgsl: 'base = vec3<f32>(0.5, 0.5, 0.5);',
    });
    expect(transparentWgsl).toContain('apply_transparent_aerial(');
  });
});
