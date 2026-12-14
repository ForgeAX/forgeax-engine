import { PIPELINE_WGSL_ASSETS } from '@forgeax/engine-shader';
// Authoritative Deferred Lighting WGSL builder (`P1-3`, aligned with
// `packages/shader/src/standard-deferred-lighting.wgsl` and `scene_gpu.rs` Group 1/2):
// - Reverse-Z 3-typed-array shadows (`t_shadow_csm`, `t_shadow_spot`, gated `t_shadow_point`)
//   with signed view-space Z (`-viewZ`) cascade selection (`DTL-P0-6`)
// - Heitz 64x64 LTC RectArea (`t_ltc_lambert`, `t_ltc_ggx`, optional manual bilinear fallback)
// - Inline Stachowiak 2015 glossy Planar Reflection (`t_planar_reflection`, `u_planar_reflection`)
// - Direct DFG (analytic or optional `@group(1) @binding(16) t_direct_dfg_lut`)
// - 16-probe PMREM reflection array (`t_reflection_probes`, `u_reflection_probes`)
// - Contact + capsule shadows (`t_scene_backdrop` fused mask + optional direct `CAPSULE_SHADOW_WGSL`)
// - Projectors / IES / cookies / cloud shadows (`KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL` splice)
// - Wave A compact `r32uint` GBuffer decode (`ShadingModelID = (b_word >> 24u) & 15u`: DefaultLit,
//   Subsurface, PreintegratedSkin, SubsurfaceProfile, TwoSidedFoliage) + Full GBuffer decode
// - Per-pixel solar transmittance + unfogged HDR radiance output (`KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG`).

import {
  CAPSULE_SHADOW_WGSL,
  PREINTEGRATED_SKIN_WGSL,
  STANDARD_GBUFFER_WGSL,
} from '@forgeax/engine-shader';
import {
  KERNEL_CLUSTER_LOOKUP_WGSL,
  KERNEL_FULLSCREEN_OUTPUT,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_WGSL,
  KERNEL_SCENE_OBJECT,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES,
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_IBL_ENERGY_COMP,
  kernelPbrLighting,
  kernelWgslApplyFog,
} from './shared-shaders.js';

const DEFERRED_STANDARD_GBUFFER_WGSL = STANDARD_GBUFFER_WGSL.replace(
  /^\s*#define_import_path\s+[^\n]*\n?/,
  '',
);

export interface KernelDeferredLightingOptions {
  readonly withReflections?: boolean | undefined;
  readonly withSubsurface?: boolean | undefined;
  readonly forwardExtras?: boolean | undefined;
  /** Bind `@group(2) @binding(23) t_shadow_point: texture_depth_cube_array` (default `true`). */
  readonly pointShadow?: boolean | undefined;
  /** Use manual 4-tap `textureLoad` bilinear filtering on `64x64 rgba16float` LTC LUTs. */
  readonly ltcManualBilinear?: boolean | undefined;
  /** Force compile-time unfogged opaque HDR radiance output (in addition to `KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG`). */
  readonly unfoggedOpaque?: boolean | undefined;
  /** Bind `@group(1) @binding(16) t_direct_dfg_lut: texture_2d<f32>` for direct DFG LUT lookup. */
  readonly directDfgLut?: boolean | undefined;
  /** Bind `@group(1) @binding(13..14)` capsule storage buffers for direct capsule shadow evaluation. */
  readonly deferredCapsuleShadows?: boolean | undefined;
  /** Optional custom fragment entry point override. */
  readonly fragmentEntryPoint?: string | undefined;
}

interface DeferredOutputSignature {
  readonly entryName: string;
  readonly returnType: string;
  readonly zeroReturn: string;
  readonly outStruct: string;
  readonly finalReturn: string;
}

function resolveDeferredEntryName(
  withReflections: boolean,
  withSubsurface: boolean,
  override?: string,
): string {
  if (override !== undefined && override.length > 0) return override;
  if (withReflections) {
    return withSubsurface
      ? 'fs_standard_deferred_reflections_sss'
      : 'fs_standard_deferred_reflections';
  }
  return withSubsurface ? 'fs_standard_deferred_sss' : 'fs_standard_deferred';
}

function buildDeferredOutputSignature(
  withReflections: boolean,
  withSubsurface: boolean,
  unfoggedOpaque: boolean,
  overrideEntry?: string,
): DeferredOutputSignature {
  const entryName = resolveDeferredEntryName(withReflections, withSubsurface, overrideEntry);
  const fogGuard = unfoggedOpaque
    ? 'let skip_inline_fog = true;'
    : `let skip_inline_fog = skip_fog || ((u_view.view_flags.x & ${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u) != 0u);`;

  if (withReflections && withSubsurface) {
    return {
      entryName,
      returnType: 'DeferredLightingReflSssOut',
      zeroReturn:
        'DeferredLightingReflSssOut(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0))',
      outStruct: PIPELINE_WGSL_ASSETS['deferred_lighting_shader/001'],
      finalReturn: `  ${fogGuard}
  let sss_active = diffuse_to_subsurface;
  let total_diff_irr = (direct_diff_irr + indirect_diff_irr) * u_view.camera_pos_exposure.w;
  let split_spec_raw = (direct_spec + direct_area + direct_trans) * u_view.camera_pos_exposure.w;
  let full_dd_raw = (diffuse_albedo * (direct_diff_irr + indirect_diff_irr) + direct_spec + direct_area + direct_trans) * u_view.camera_pos_exposure.w;
  let dd_raw = select(full_dd_raw, split_spec_raw, sss_active);
  let lit_diffuse_direct = kernel_sanitize_hdr(select(apply_view_fog(dd_raw, world_pos, true), dd_raw, skip_inline_fog));
  let refl_raw = indirect_specular * u_view.camera_pos_exposure.w;
  let refl_fallback = kernel_sanitize_hdr(select(apply_view_fog(refl_raw, world_pos, true), refl_raw, skip_inline_fog));
  let sss_diff_out = select(vec3<f32>(0.0), kernel_sanitize_hdr(total_diff_irr), sss_active);
  let scatter_row = select(0u, sss_profile & 255u, is_compact && sss_active && packed_normal.x != 0u);
  return DeferredLightingReflSssOut(
    vec4<f32>(lit_diffuse_direct, 0.0),
    vec4<f32>(refl_fallback, 1.0),
    vec4<f32>(spec_env_response, roughness),
    vec4<f32>(sss_diff_out, f32(scatter_row)),
  );`,
    };
  }
  if (withSubsurface) {
    return {
      entryName,
      returnType: 'DeferredLightingSssOut',
      zeroReturn: 'DeferredLightingSssOut(vec4<f32>(0.0), vec4<f32>(0.0))',
      outStruct: PIPELINE_WGSL_ASSETS['deferred_lighting_shader/002'],
      finalReturn: `  ${fogGuard}
  let sss_active = diffuse_to_subsurface;
  let total_diff_irr = (direct_diff_irr + indirect_diff_irr) * u_view.camera_pos_exposure.w;
  let split_spec_raw = (direct_spec + direct_area + direct_trans + indirect_specular) * u_view.camera_pos_exposure.w;
  let full_lit_raw = (diffuse_albedo * (direct_diff_irr + indirect_diff_irr) + direct_spec + direct_area + direct_trans + indirect_specular) * u_view.camera_pos_exposure.w;
  let lit_raw = select(full_lit_raw, split_spec_raw, sss_active);
  let lit_out = kernel_sanitize_hdr(select(apply_view_fog(lit_raw, world_pos, true), lit_raw, skip_inline_fog));
  let sss_diff_out = select(vec3<f32>(0.0), kernel_sanitize_hdr(total_diff_irr), sss_active);
  let scatter_row = select(0u, sss_profile & 255u, is_compact && sss_active && packed_normal.x != 0u);
  return DeferredLightingSssOut(
    vec4<f32>(lit_out, 0.0),
    vec4<f32>(sss_diff_out, f32(scatter_row)),
  );`,
    };
  }
  if (withReflections) {
    return {
      entryName,
      returnType: 'DeferredLightingReflOut',
      zeroReturn: 'DeferredLightingReflOut(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0))',
      outStruct: PIPELINE_WGSL_ASSETS['deferred_lighting_shader/003'],
      finalReturn: `  ${fogGuard}
  let lit_dd_raw = (diffuse_albedo * (direct_diff_irr + indirect_diff_irr) + direct_spec + direct_area + direct_trans) * u_view.camera_pos_exposure.w;
  let lit_diffuse_direct = kernel_sanitize_hdr(select(apply_view_fog(lit_dd_raw, world_pos, true), lit_dd_raw, skip_inline_fog));
  let refl_raw = indirect_specular * u_view.camera_pos_exposure.w;
  let refl_fallback = kernel_sanitize_hdr(select(apply_view_fog(refl_raw, world_pos, true), refl_raw, skip_inline_fog));
  return DeferredLightingReflOut(
    vec4<f32>(lit_diffuse_direct, 0.0),
    vec4<f32>(refl_fallback, 1.0),
    vec4<f32>(spec_env_response, roughness),
  );`,
    };
  }
  return {
    entryName,
    returnType: '@location(0) vec4<f32>',
    zeroReturn: 'vec4<f32>(0.0)',
    outStruct: '',
    finalReturn: `  ${fogGuard}
  let lit_raw = (diffuse_albedo * (direct_diff_irr + indirect_diff_irr) + indirect_specular + direct_spec + direct_area + direct_trans) * u_view.camera_pos_exposure.w;
  let lit_out = kernel_sanitize_hdr(select(apply_view_fog(lit_raw, world_pos, true), lit_raw, skip_inline_fog));
  return vec4<f32>(lit_out, 0.0);`,
  };
}

function buildDeferredOptionalGroup1Wgsl(
  directDfgLut: boolean,
  deferredCapsuleShadows: boolean,
): {
  readonly bindingsWgsl: string;
  readonly helpersWgsl: string;
  readonly dfgLookupExpr: string;
  readonly capsuleShadowCall: string;
} {
  const bindings: string[] = [];
  const helpers: string[] = [];
  let dfgLookupExpr = 'env_approximate_dfg(roughness, ndotv)';
  let capsuleShadowCall = '';

  if (deferredCapsuleShadows) {
    bindings.push(
      '@group(1) @binding(13) var<storage, read> s_capsules: array<vec4<f32>>;',
      '@group(1) @binding(14) var<storage, read> s_capsule_tiles: array<u32>;',
    );
    helpers.push(
      PIPELINE_WGSL_ASSETS['deferred_lighting_shader/004'].replaceAll(
        '__FX_TPL_0__',
        String(CAPSULE_SHADOW_WGSL),
      ),
    );
    capsuleShadowCall = `
      if (recv_shadow && atten > 0.0 && dot(n, l) > 0.0) {
        atten = atten * deferred_directional_capsule_shadow(world_pos, px, l);
      }`;
  }

  if (directDfgLut) {
    bindings.push('@group(1) @binding(16) var t_direct_dfg_lut: texture_2d<f32>;');
    helpers.push(PIPELINE_WGSL_ASSETS['deferred_lighting_shader/005']);
    dfgLookupExpr =
      'deferred_direct_dfg(roughness, ndotv, !is_compact && (packed_normal.x & STANDARD_GBUFFER_V2_DIRECT_DFG_BIT) != 0u)';
  }

  return {
    bindingsWgsl: bindings.length > 0 ? `\n${bindings.join('\n')}` : '',
    helpersWgsl: helpers.join('\n'),
    dfgLookupExpr,
    capsuleShadowCall,
  };
}

/**
 * Builds the authoritative Deferred Lighting WGSL shader aligned with
 * `packages/shader/src/standard-deferred-lighting.wgsl` and Wave A/B/C/D contracts.
 */
export function buildKernelDeferredLightingWgsl(
  options: KernelDeferredLightingOptions = {},
): string {
  const withReflections = options.withReflections === true;
  const withSubsurface = options.withSubsurface === true;
  const forwardExtras = options.forwardExtras !== false;
  const pointShadow = options.pointShadow !== false;
  const ltcManualBilinear = options.ltcManualBilinear === true;
  const unfoggedOpaque = options.unfoggedOpaque === true;
  const directDfgLut = options.directDfgLut === true;
  const deferredCapsuleShadows = options.deferredCapsuleShadows === true;

  const sig = buildDeferredOutputSignature(
    withReflections,
    withSubsurface,
    unfoggedOpaque,
    options.fragmentEntryPoint,
  );
  const optG1 = buildDeferredOptionalGroup1Wgsl(directDfgLut, deferredCapsuleShadows);
  const pbrLighting = kernelPbrLighting('textureSampleCompareLevel', {
    typedShadowArrays: true,
    pointShadow,
    ltcManualBilinear,
    ltcSamplerIdent: 's_env_cube',
  });
  const reflectionProbesWgsl = forwardExtras
    ? KERNEL_REFLECTION_PROBE_ARRAY_WGSL
    : KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL;
  const pointShadowBinding = pointShadow
    ? '\n@group(2) @binding(23) var t_shadow_point: texture_depth_cube_array;'
    : '';

  return PIPELINE_WGSL_ASSETS['deferred_lighting_shader/006']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_2__', String(KERNEL_PLANAR_REFLECTION_STRUCT_WGSL))
    .replaceAll('__FX_TPL_3__', String(optG1.bindingsWgsl))
    .replaceAll('__FX_TPL_4__', String(pointShadowBinding))
    .replaceAll('__FX_TPL_5__', String(KERNEL_FULLSCREEN_OUTPUT))
    .replaceAll('__FX_TPL_6__', String(KERNEL_WGSL_IBL_ENERGY_COMP))
    .replaceAll('__FX_TPL_7__', String(pbrLighting))
    .replaceAll('__FX_TPL_8__', String(KERNEL_PLANAR_REFLECTION_FUNCS_WGSL))
    .replaceAll('__FX_TPL_9__', String(KERNEL_CLUSTER_LOOKUP_WGSL))
    .replaceAll('__FX_TPL_10__', String(KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES))
    .replaceAll('__FX_TPL_11__', String(reflectionProbesWgsl))
    .replaceAll('__FX_TPL_12__', String(DEFERRED_STANDARD_GBUFFER_WGSL))
    .replaceAll('__FX_TPL_13__', String(PREINTEGRATED_SKIN_WGSL))
    .replaceAll('__FX_TPL_14__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_15__', String(kernelWgslApplyFog('u_view', 'apply_view_fog', true)))
    .replaceAll('__FX_TPL_16__', String(optG1.helpersWgsl))
    .replaceAll('__FX_TPL_17__', String(sig.outStruct))
    .replaceAll('__FX_TPL_18__', String(sig.entryName))
    .replaceAll('__FX_TPL_19__', String(sig.returnType))
    .replaceAll('__FX_TPL_20__', String(sig.zeroReturn))
    .replaceAll('__FX_TPL_21__', String(sig.zeroReturn))
    .replaceAll('__FX_TPL_22__', String(sig.zeroReturn))
    .replaceAll('__FX_TPL_23__', String(optG1.dfgLookupExpr))
    .replaceAll('__FX_TPL_24__', String(optG1.capsuleShadowCall))
    .replaceAll('__FX_TPL_25__', String(KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE))
    .replaceAll('__FX_TPL_26__', String(sig.finalReturn));
}

export const WGSL_KERNEL_DEFERRED_LIGHTING = buildKernelDeferredLightingWgsl({
  withReflections: false,
  withSubsurface: false,
});
export const WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS = buildKernelDeferredLightingWgsl({
  withReflections: true,
  withSubsurface: false,
});
export const WGSL_KERNEL_DEFERRED_LIGHTING_SUBSURFACE = buildKernelDeferredLightingWgsl({
  withReflections: false,
  withSubsurface: true,
});
export const WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_SUBSURFACE = buildKernelDeferredLightingWgsl(
  {
    withReflections: true,
    withSubsurface: true,
  },
);
export const WGSL_KERNEL_DEFERRED_LIGHTING_NO_EXTRAS = buildKernelDeferredLightingWgsl({
  withReflections: false,
  withSubsurface: false,
  forwardExtras: false,
});
export const WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_NO_EXTRAS = buildKernelDeferredLightingWgsl({
  withReflections: true,
  withSubsurface: false,
  forwardExtras: false,
});
export const WGSL_KERNEL_DEFERRED_LIGHTING_SUBSURFACE_NO_EXTRAS = buildKernelDeferredLightingWgsl({
  withReflections: false,
  withSubsurface: true,
  forwardExtras: false,
});
export const WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_SUBSURFACE_NO_EXTRAS =
  buildKernelDeferredLightingWgsl({
    withReflections: true,
    withSubsurface: true,
    forwardExtras: false,
  });

export const WGSL_KERNEL_DEFERRED_LIGHTING_NO_POINT_SHADOW = buildKernelDeferredLightingWgsl({
  withReflections: false,
  withSubsurface: false,
  pointShadow: false,
});
export const WGSL_KERNEL_DEFERRED_LIGHTING_LTC_MANUAL = buildKernelDeferredLightingWgsl({
  withReflections: false,
  withSubsurface: false,
  ltcManualBilinear: true,
});
export const WGSL_KERNEL_DEFERRED_LIGHTING_UNFOGGED = buildKernelDeferredLightingWgsl({
  withReflections: false,
  withSubsurface: false,
  unfoggedOpaque: true,
});
export const WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_UNFOGGED = buildKernelDeferredLightingWgsl({
  withReflections: true,
  withSubsurface: false,
  unfoggedOpaque: true,
});
