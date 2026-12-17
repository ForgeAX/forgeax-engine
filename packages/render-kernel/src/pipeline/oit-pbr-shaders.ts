import { PIPELINE_WGSL_ASSETS, skinDualQuaternionWgsl } from '@forgeax/engine-shader';
// Real ECS PBR & Unlit Weighted Blended OIT shaders (#5418, E-P0-12):
// - 4-BGL WebGPU/Native PBR OIT (`WGSL_KERNEL_4BGL_PBR_OIT`, `WGSL_KERNEL_4BGL_SKINNED_OIT`,
//   `_NO_EXTRAS`, `_NO_POINT_SHADOW`, `_LTC_MANUAL`)
// - WebGL2 Uniform PBR & Unlit OIT (`WGSL_KERNEL_UNIFORM_PBR_OIT`, `WGSL_KERNEL_UNIFORM_PBR_SKINNED_OIT`,
//   `WGSL_KERNEL_UNIFORM_PBR_INSTANCED_OIT`, `WGSL_KERNEL_UNIFORM_UNLIT_OIT`)
// Full PBR lighting (5-slot textures with `flipY` + `surfaceMipBias`, skinning, Gram-Schmidt TBN,
// Reverse-Z typed shadow arrays, Heitz 64x64 LTC RectArea, inline Planar Reflection, IBL + probes,
// translucent aerial + view fog) terminating in `OitOutput { @location(0) accum, @location(1) weight }`.

import { ALPHA_HASH_WGSL, SPECULAR_AA_WGSL } from '@forgeax/engine-shader';
import { OIT_ACCUMULATE_WGSL_HELPER } from './features/oit-composite-feature.js';
import {
  KERNEL_CLUSTER_LOOKUP_WGSL,
  KERNEL_MATERIAL_CLIP_HELPER,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES,
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_IBL_ENERGY_COMP,
  KERNEL_WGSL_PBR_BRDF,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
  kernelLtcRectAreaWgsl,
  kernelPbrBindings,
  kernelPbrDirectLighting,
  kernelPbrLighting,
  kernelPbrVertex,
  kernelSolarTransmittanceWgsl,
  kernelUniformFallbackReverseZShadowWgsl,
  kernelWgslApplyFog,
  kernelWgslApplyTransparentAerial,
  kernelWgslTransformUv,
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION,
  UNIFORM_PBR_FLAG_RECT_AREA_LTC,
  UNIFORM_PBR_FLAGS_OIT_ALL,
} from './shared-shaders.js';

const OIT_SPECULAR_AA_WGSL = SPECULAR_AA_WGSL.replace(/^\s*#define_import_path\s+[^\n]*\n?/, '');

const OIT_LOD_COVERAGE_WGSL = PIPELINE_WGSL_ASSETS['oit_pbr_shaders/001'];

const OIT_DISPATCH_HELPER_WGSL = PIPELINE_WGSL_ASSETS['oit_pbr_shaders/002'];

export interface Kernel4BglPbrOitOptions {
  readonly skinned?: boolean | undefined;
  readonly forwardExtras?: boolean | undefined;
  readonly pointShadow?: boolean | undefined;
  readonly ltcManualBilinear?: boolean | undefined;
  readonly vertexEntryPoint?: string | undefined;
}

function buildOit4BglVertexWgsl(skinned: boolean, vertexEntryPoint: string): string {
  const base = kernelPbrVertex(skinned, true, false)
    .replace('  @location(6) world_b: vec3<f32>,\n};', PIPELINE_WGSL_ASSETS['oit_pbr_shaders/003'])
    .replace(
      '  return out;\n}',
      `  out.local_pos = pos;
  out.obj_meta = vec4<u32>(select(0u, 1u, obj.params1.z > -0.5 && obj.params1.z < 1.5), ~bitcast<u32>(obj.params1.y), bitcast<u32>(obj.params1.x), s_instance_rows[inst]);
  out.v_alpha = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);
  return out;
}`,
    );
  return vertexEntryPoint === 'vs_main'
    ? base
    : base.replace('fn vs_main(', `fn ${vertexEntryPoint}(`);
}

/**
 * Builds a real ECS 4-BGL PBR WBOIT shader publishing BOTH `@fragment fn fs_oit` (straight over)
 * and `@fragment fn fs_oit_premultiplied` (premultiplied over) returning `OitOutput`.
 */
export function buildKernel4BglPbrOitWgsl(options: Kernel4BglPbrOitOptions = {}): string {
  const skinned = options.skinned === true;
  const forwardExtras = options.forwardExtras !== false;
  const pointShadow = options.pointShadow !== false;
  const ltcManualBilinear = options.ltcManualBilinear === true;
  const vsName = options.vertexEntryPoint ?? (skinned ? 'vs_main' : 'vs_scene_index');

  const bindings = kernelPbrBindings(skinned, 0, pointShadow);
  const vsWgsl = buildOit4BglVertexWgsl(skinned, vsName);
  const pbrLighting = kernelPbrLighting('textureSampleCompareLevel', {
    typedShadowArrays: true,
    pointShadow,
    ltcManualBilinear,
    ltcSamplerIdent: 's_env_cube',
  });
  const directLighting = kernelPbrDirectLighting(true, true, true, true, {
    typedShadowArrays: true,
    ltcLuts: true,
    forwardScreenMode: 'none',
    solarTransmittance: true,
  });
  const reflectionProbesWgsl = forwardExtras
    ? KERNEL_REFLECTION_PROBE_ARRAY_WGSL
    : KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL;

  return PIPELINE_WGSL_ASSETS['oit_pbr_shaders/004']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(bindings))
    .replaceAll('__FX_TPL_2__', String(vsWgsl))
    .replaceAll('__FX_TPL_3__', String(KERNEL_WGSL_IBL_ENERGY_COMP))
    .replaceAll('__FX_TPL_4__', String(pbrLighting))
    .replaceAll('__FX_TPL_5__', String(KERNEL_PLANAR_REFLECTION_FUNCS_WGSL))
    .replaceAll('__FX_TPL_6__', String(KERNEL_CLUSTER_LOOKUP_WGSL))
    .replaceAll('__FX_TPL_7__', String(reflectionProbesWgsl))
    .replaceAll('__FX_TPL_8__', String(kernelWgslApplyFog('u_view', 'apply_view_fog', true)))
    .replaceAll(
      '__FX_TPL_9__',
      String(kernelWgslApplyTransparentAerial('u_view', 'apply_transparent_aerial')),
    )
    .replaceAll('__FX_TPL_10__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_11__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_12__', String(KERNEL_WGSL_PERTURB_NORMAL_ARB))
    .replaceAll('__FX_TPL_13__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_14__', String(ALPHA_HASH_WGSL))
    .replaceAll('__FX_TPL_15__', String(OIT_SPECULAR_AA_WGSL))
    .replaceAll('__FX_TPL_16__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_17__', String(OIT_LOD_COVERAGE_WGSL))
    .replaceAll('__FX_TPL_18__', String(KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES))
    .replaceAll('__FX_TPL_19__', String(OIT_ACCUMULATE_WGSL_HELPER))
    .replaceAll('__FX_TPL_20__', String(OIT_DISPATCH_HELPER_WGSL))
    .replaceAll('__FX_TPL_21__', String(directLighting));
}

export interface KernelUniformPbrOitOptions {
  readonly skinned?: boolean | undefined;
  readonly instanced?: boolean | undefined;
  readonly unlitOnly?: boolean | undefined;
  readonly ltcManualBilinear?: boolean | undefined;
  /** Demand-driven WebGL2 OIT variant mask (`inlineSsr` bit 0 is always masked off in OIT). */
  readonly featureFlags?: number | undefined;
}

function buildUniformOitOptionalSections(flags: number, ltcManualBilinear: boolean) {
  const hasPlanar = (flags & UNIFORM_PBR_FLAG_PLANAR_REFLECTION) !== 0;
  const hasLtc = (flags & UNIFORM_PBR_FLAG_RECT_AREA_LTC) !== 0;
  return {
    ltcBindings: hasLtc
      ? '\n@group(0) @binding(24) var t_ltc_lambert: texture_2d<f32>;\n@group(0) @binding(25) var t_ltc_ggx: texture_2d<f32>;'
      : '',
    planarBindings: hasPlanar
      ? '\n@group(0) @binding(26) var t_planar_reflection: texture_2d<f32>;\n@group(0) @binding(27) var<uniform> u_planar_reflection: PlanarReflectionUniform;'
      : '',
    ltcHelper: hasLtc
      ? kernelLtcRectAreaWgsl({ manualBilinear: ltcManualBilinear, samplerIdent: 's_albedo' })
      : '',
    planarHelper: hasPlanar ? KERNEL_PLANAR_REFLECTION_FUNCS_WGSL : '',
    ltcEval: hasLtc
      ? `        let half_w = lt.direction_intensity.xyz;
        let half_h = lt.meta_inner_decay.yzw;
        let lcol = lt.color_outer_cos.rgb * lt.direction_intensity.w;
        direct = direct + eval_rect_area_ltc_standard(
          n, v, in.world_pos, base, f0, spec_f90, roughness, metallic,
          lt.position_range.xyz, half_w, half_h, lcol, (lt_meta.z & 1u) != 0u,
        );`
      : '',
    planarEval: hasPlanar
      ? `    let planar_refl = samplePlanarReflection(
      u_planar_reflection, t_planar_reflection, s_albedo, in.world_pos, n, v, roughness,
    );
    env_rad = planar_refl.rgb + env_rad * (1.0 - planar_refl.a);\n`
      : '',
  };
}

function buildUniformOitSkinHeader(
  skinned: boolean,
  instanced: boolean,
): {
  readonly binding: string;
  readonly inputs: string;
  readonly transform: string;
} {
  if (skinned) {
    return {
      binding: PIPELINE_WGSL_ASSETS['oit_pbr_shaders/005'],
      inputs: PIPELINE_WGSL_ASSETS['oit_pbr_shaders/006'],
      transform: `  var model_mat = u_draw.world;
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
      binding: PIPELINE_WGSL_ASSETS['oit_pbr_shaders/007'],
      inputs: PIPELINE_WGSL_ASSETS['oit_pbr_shaders/008'],
      transform: '  let model_mat = u_page.worlds[min(inst, 127u)];',
    };
  }
  return { binding: '', inputs: '', transform: '  let model_mat = u_draw.world;' };
}

const UNIFORM_OIT_SHARED_STRUCTS_WGSL = PIPELINE_WGSL_ASSETS['oit_pbr_shaders/009'].replaceAll(
  '__FX_TPL_0__',
  String(KERNEL_PLANAR_REFLECTION_STRUCT_WGSL),
);

function buildUniformUnlitOitWgsl(): string {
  return PIPELINE_WGSL_ASSETS['oit_pbr_shaders/010']
    .replaceAll('__FX_TPL_0__', String(UNIFORM_OIT_SHARED_STRUCTS_WGSL))
    .replaceAll('__FX_TPL_1__', String(kernelWgslTransformUv('u_draw', 'fb_transform_uv')))
    .replaceAll('__FX_TPL_2__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_3__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_4__', String(kernelWgslApplyFog('u_scene', 'fb_apply_fog')))
    .replaceAll(
      '__FX_TPL_5__',
      String(kernelWgslApplyTransparentAerial('u_scene', 'fb_apply_transparent_aerial')),
    )
    .replaceAll('__FX_TPL_6__', String(OIT_ACCUMULATE_WGSL_HELPER))
    .replaceAll('__FX_TPL_7__', String(OIT_DISPATCH_HELPER_WGSL));
}

/**
 * Builds a WebGL2 Uniform-Buffer PBR or Unlit WBOIT shader publishing BOTH `fs_oit` and
 * `fs_oit_premultiplied` returning `OitOutput`.
 */
export function buildKernelUniformPbrOitWgsl(options: KernelUniformPbrOitOptions = {}): string {
  if (options.unlitOnly === true) {
    return buildUniformUnlitOitWgsl();
  }
  const skinned = options.skinned === true;
  const instanced = options.instanced === true;
  const flags = (options.featureFlags ?? UNIFORM_PBR_FLAGS_OIT_ALL) & UNIFORM_PBR_FLAGS_OIT_ALL;
  const opt = buildUniformOitOptionalSections(flags, options.ltcManualBilinear === true);
  const skin = buildUniformOitSkinHeader(skinned, instanced);
  return PIPELINE_WGSL_ASSETS['oit_pbr_shaders/011']
    .replaceAll('__FX_TPL_0__', String(UNIFORM_OIT_SHARED_STRUCTS_WGSL))
    .replaceAll('__FX_TPL_1__', String(skin.binding))
    .replaceAll('__FX_TPL_2__', String(opt.ltcBindings))
    .replaceAll('__FX_TPL_3__', String(opt.planarBindings))
    .replaceAll('__FX_TPL_4__', String(skin.inputs))
    .replaceAll('__FX_TPL_5__', String(skin.transform))
    .replaceAll('__FX_TPL_6__', String(kernelWgslTransformUv('u_draw', 'fb_transform_uv')))
    .replaceAll('__FX_TPL_7__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_8__', String(KERNEL_WGSL_PERTURB_NORMAL_ARB))
    .replaceAll('__FX_TPL_9__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_10__', String(kernelWgslApplyFog('u_scene', 'fb_apply_fog')))
    .replaceAll(
      '__FX_TPL_11__',
      String(kernelWgslApplyTransparentAerial('u_scene', 'fb_apply_transparent_aerial')),
    )
    .replaceAll(
      '__FX_TPL_12__',
      String(kernelSolarTransmittanceWgsl('u_scene', 'fb_eval_solar_transmittance')),
    )
    .replaceAll('__FX_TPL_13__', String(KERNEL_WGSL_IBL_ENERGY_COMP))
    .replaceAll('__FX_TPL_14__', String(KERNEL_WGSL_PBR_BRDF))
    .replaceAll('__FX_TPL_15__', String(opt.ltcHelper))
    .replaceAll('__FX_TPL_16__', String(opt.planarHelper))
    .replaceAll('__FX_TPL_17__', String(kernelUniformFallbackReverseZShadowWgsl()))
    .replaceAll('__FX_TPL_18__', String(OIT_ACCUMULATE_WGSL_HELPER))
    .replaceAll('__FX_TPL_19__', String(OIT_DISPATCH_HELPER_WGSL))
    .replaceAll('__FX_TPL_20__', String(opt.ltcEval))
    .replaceAll('__FX_TPL_21__', String(opt.planarEval));
}

export const WGSL_KERNEL_4BGL_PBR_OIT = buildKernel4BglPbrOitWgsl({ skinned: false });
export const WGSL_KERNEL_4BGL_SKINNED_OIT = buildKernel4BglPbrOitWgsl({ skinned: true });
export const WGSL_KERNEL_4BGL_PBR_OIT_NO_EXTRAS = buildKernel4BglPbrOitWgsl({
  skinned: false,
  forwardExtras: false,
});
export const WGSL_KERNEL_4BGL_SKINNED_OIT_NO_EXTRAS = buildKernel4BglPbrOitWgsl({
  skinned: true,
  forwardExtras: false,
});
export const WGSL_KERNEL_4BGL_PBR_OIT_NO_POINT_SHADOW = buildKernel4BglPbrOitWgsl({
  skinned: false,
  pointShadow: false,
});
export const WGSL_KERNEL_4BGL_SKINNED_OIT_NO_POINT_SHADOW = buildKernel4BglPbrOitWgsl({
  skinned: true,
  pointShadow: false,
});
export const WGSL_KERNEL_4BGL_PBR_OIT_LTC_MANUAL = buildKernel4BglPbrOitWgsl({
  skinned: false,
  ltcManualBilinear: true,
});
export const WGSL_KERNEL_4BGL_SKINNED_OIT_LTC_MANUAL = buildKernel4BglPbrOitWgsl({
  skinned: true,
  ltcManualBilinear: true,
});

export const WGSL_KERNEL_UNIFORM_PBR_OIT = buildKernelUniformPbrOitWgsl({ skinned: false });
export const WGSL_KERNEL_UNIFORM_PBR_SKINNED_OIT = buildKernelUniformPbrOitWgsl({ skinned: true });
export const WGSL_KERNEL_UNIFORM_PBR_INSTANCED_OIT = buildKernelUniformPbrOitWgsl({
  skinned: false,
  instanced: true,
});
export const WGSL_KERNEL_UNIFORM_UNLIT_OIT = buildKernelUniformPbrOitWgsl({ unlitOnly: true });
