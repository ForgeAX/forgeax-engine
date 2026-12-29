import { uniformSkinTransform, uniformSkinVertex } from './uniform-skin-wgsl.js';
import { CORE_WGSL_ASSETS } from './wgsl-slices/core.js';
import { OIT_WGSL_ASSETS } from './wgsl-slices/oit.js';
// Real ECS PBR & Unlit Weighted Blended OIT shaders (#5418, E-P0-12):
// - 4-BGL WebGPU/Native PBR OIT (`WGSL_KERNEL_4BGL_PBR_OIT`, `WGSL_KERNEL_4BGL_SKINNED_OIT`,
//   `_NO_EXTRAS`, `_NO_POINT_SHADOW`, `_LTC_MANUAL`)
// - WebGL2 Uniform PBR & Unlit OIT (`WGSL_KERNEL_UNIFORM_PBR_OIT`, `WGSL_KERNEL_UNIFORM_PBR_SKINNED_OIT`,
//   `WGSL_KERNEL_UNIFORM_PBR_INSTANCED_OIT`, `WGSL_KERNEL_UNIFORM_UNLIT_OIT`)
// Full PBR lighting (5-slot textures with `flipY` + `surfaceMipBias`, skinning, Gram-Schmidt TBN,
// Reverse-Z typed shadow arrays, Heitz 64x64 LTC RectArea, inline Planar Reflection, IBL + probes,
// translucent aerial + view fog) terminating in `OitOutput { @location(0) accum, @location(1) weight }`.

import { ALPHA_HASH_WGSL, OIT_COMMON_WGSL, SPECULAR_AA_WGSL } from './shader-deps.js';

const OIT_ACCUMULATE_HELPERS_WGSL = /*#__PURE__*/ (() =>
  OIT_WGSL_ASSETS['material/oit/accumulate-helpers'])();

/**
 * Authoritative WGSL accumulation snippet wrapping `packages/shader/src/oit.wgsl`
 * (`OIT_WEIGHT_*`, `OIT_STORAGE_SCALE`, `struct OitOutput`, `oitDepthWeight`,
 * `oitLinearizeReverseZDepth`, `oitAccumulateViewDepth`, `oitAccumulateProjected`,
 * and infinite-safe Reverse-Z `oitAccumulate(litColor, alpha, fragDepth)`).
 * Ready to splice directly into `WGSL_KERNEL_4BGL_PBR_OIT`, `WGSL_KERNEL_4BGL_SKINNED_OIT`,
 * `WGSL_KERNEL_UNIFORM_PBR_OIT`, and `WGSL_KERNEL_UNIFORM_UNLIT_OIT`.
 */
export const OIT_ACCUMULATE_WGSL_HELPER: string = /*#__PURE__*/ (() =>
  [OIT_COMMON_WGSL, OIT_ACCUMULATE_HELPERS_WGSL].join('\n'))();

import {
  KERNEL_CLUSTER_LOOKUP_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_WGSL,
  KERNEL_MATERIAL_CLIP_HELPER,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_VOLUMETRIC_FOG_3D_DISABLED_WGSL,
  KERNEL_VOLUMETRIC_FOG_3D_WGSL,
  KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES,
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_IBL_ENERGY_COMP,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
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
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION,
  UNIFORM_PBR_FLAG_RECT_AREA_LTC,
  UNIFORM_PBR_FLAGS_OIT_ALL,
  uniformSolarIntegration,
} from './shared-pbr-wgsl.js';

const OIT_SPECULAR_AA_WGSL = /*#__PURE__*/ (() =>
  SPECULAR_AA_WGSL.replace(/^\s*#define_import_path\s+[^\n]*\n?/, ''))();

const OIT_LOD_COVERAGE_WGSL = /*#__PURE__*/ (() => CORE_WGSL_ASSETS['core/passes/lod-coverage'])();

const OIT_DISPATCH_HELPER_WGSL = /*#__PURE__*/ (() =>
  OIT_WGSL_ASSETS['material/oit/dispatch-helper'])();

export interface Kernel4BglPbrOitOptions {
  readonly skinned?: boolean | undefined;
  readonly forwardExtras?: boolean | undefined;
  readonly pointShadow?: boolean | undefined;
  readonly ltcManualBilinear?: boolean | undefined;
  readonly vertexEntryPoint?: string | undefined;
}

function buildOit4BglVertexWgsl(skinned: boolean, vertexEntryPoint: string): string {
  const base = kernelPbrVertex(skinned, true, false)
    .replace(
      '  @location(6) world_b: vec3<f32>,\n};',
      OIT_WGSL_ASSETS['material/oit/base-build-oit4-bgl-vertex'],
    )
    .replace('  return out;\n}', OIT_WGSL_ASSETS['material/oit/base-tangent']);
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
  const forwardExtrasBindings = forwardExtras
    ? CORE_WGSL_ASSETS['core/passes/forward-extras-bindings']
    : '';
  const oitHelpers = forwardExtras
    ? `${OIT_DISPATCH_HELPER_WGSL}\n${kernelWgslInlineSsrHelper('s_env_cube')}\n${KERNEL_LUMEN_TRANSLUCENCY_GI_WGSL}\n${KERNEL_VOLUMETRIC_FOG_3D_WGSL}`
    : `${OIT_DISPATCH_HELPER_WGSL}\n${KERNEL_VOLUMETRIC_FOG_3D_DISABLED_WGSL}`;
  const oitLumenEval = forwardExtras
    ? OIT_WGSL_ASSETS['material/oit/lumen-eval-subsurface']
    : '    let _lumen_tr_gi = vec4<f32>(0.0);\n    let ssr_hit = vec4<f32>(0.0);';

  return OIT_WGSL_ASSETS['material/oit/lumen-eval-fs-oit']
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
    .replaceAll('__FX_TPL_20__', String(oitHelpers))
    .replaceAll('__FX_TPL_21__', String(directLighting))
    .replaceAll('__FX_TPL_22__', String(forwardExtrasBindings))
    .replaceAll('__FX_TPL_23__', String(oitLumenEval));
}

export interface KernelUniformPbrOitOptions {
  readonly singleWeightVertices?: boolean | undefined;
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
    ltcEval: hasLtc ? OIT_WGSL_ASSETS['material/oit/ltc-eval'] : '',
    planarEval: hasPlanar ? OIT_WGSL_ASSETS['material/oit/planar-eval'] : '',
  };
}

function buildUniformOitSkinHeader(
  skinned: boolean,
  singleWeight: boolean,
  instanced: boolean,
): {
  readonly binding: string;
  readonly inputs: string;
  readonly transform: string;
} {
  if (skinned) {
    return {
      binding: CORE_WGSL_ASSETS['core/passes/skin-binding-fb-load-bone'],
      ...uniformSkinVertex(singleWeight, uniformSkinTransform()),
    };
  }
  if (instanced) {
    return {
      binding: CORE_WGSL_ASSETS['core/passes/skin-binding-fallback-instance-page'],
      inputs: CORE_WGSL_ASSETS['core/passes/skin-inputs'],
      transform: '  let model_mat = u_page.worlds[min(inst, 127u)];',
    };
  }
  return { binding: '', inputs: '', transform: '  let model_mat = u_draw.world;' };
}

const UNIFORM_OIT_SHARED_STRUCTS_WGSL = /*#__PURE__*/ (() =>
  OIT_WGSL_ASSETS['material/oit/uniform-oit-shared-structs'].replaceAll(
    '__FX_TPL_0__',
    String(KERNEL_PLANAR_REFLECTION_STRUCT_WGSL),
  ))();

function buildUniformUnlitOitWgsl(): string {
  return OIT_WGSL_ASSETS['material/oit/fs-oit']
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
  const features = options.featureFlags ?? UNIFORM_PBR_FLAGS_OIT_ALL;
  const flags = features & UNIFORM_PBR_FLAGS_OIT_ALL;
  const solar = uniformSolarIntegration(features);
  const opt = buildUniformOitOptionalSections(flags, options.ltcManualBilinear === true);
  const skin = buildUniformOitSkinHeader(skinned, options.singleWeightVertices === true, instanced);
  return OIT_WGSL_ASSETS['material/oit/skin']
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
    .replaceAll('__FX_TPL_12__', solar?.functions ?? '')
    .replaceAll('__FX_TPL_13__', String(KERNEL_WGSL_IBL_ENERGY_COMP))
    .replaceAll('__FX_TPL_14__', String(physicalBrdfWgsl(-1)))
    .replaceAll('__FX_TPL_15__', String(opt.ltcHelper))
    .replaceAll('__FX_TPL_16__', String(opt.planarHelper))
    .replaceAll('__FX_TPL_17__', kernelUniformFallbackReverseZShadowWgsl(0, features))
    .replaceAll('__FX_TPL_18__', String(OIT_ACCUMULATE_WGSL_HELPER))
    .replaceAll('__FX_TPL_19__', String(OIT_DISPATCH_HELPER_WGSL))
    .replaceAll(
      '__FX_TPL_20__',
      kernelUniformDirectLighting({
        solar,
        brdf: 'eval_pbr_brdf(n, v, l_dir, base, f0, 1.0, roughness, metallic, ndotv)',
        ltc: opt.ltcEval,
        contact: false,
        extraDirectionals: true,
        locals: true,
      }),
    )
    .replaceAll('__FX_TPL_21__', String(opt.planarEval));
}

export const WGSL_KERNEL_4BGL_PBR_OIT = /*#__PURE__*/ buildKernel4BglPbrOitWgsl({ skinned: false });
export const WGSL_KERNEL_4BGL_SKINNED_OIT = /*#__PURE__*/ buildKernel4BglPbrOitWgsl({
  skinned: true,
});
export const WGSL_KERNEL_4BGL_PBR_OIT_NO_EXTRAS = /*#__PURE__*/ buildKernel4BglPbrOitWgsl({
  skinned: false,
  forwardExtras: false,
});
export const WGSL_KERNEL_4BGL_SKINNED_OIT_NO_EXTRAS = /*#__PURE__*/ buildKernel4BglPbrOitWgsl({
  skinned: true,
  forwardExtras: false,
});
export const WGSL_KERNEL_4BGL_PBR_OIT_NO_POINT_SHADOW = /*#__PURE__*/ buildKernel4BglPbrOitWgsl({
  skinned: false,
  pointShadow: false,
});
export const WGSL_KERNEL_4BGL_SKINNED_OIT_NO_POINT_SHADOW = /*#__PURE__*/ buildKernel4BglPbrOitWgsl(
  {
    skinned: true,
    pointShadow: false,
  },
);
export const WGSL_KERNEL_4BGL_PBR_OIT_LTC_MANUAL = /*#__PURE__*/ buildKernel4BglPbrOitWgsl({
  skinned: false,
  ltcManualBilinear: true,
});
export const WGSL_KERNEL_4BGL_SKINNED_OIT_LTC_MANUAL = /*#__PURE__*/ buildKernel4BglPbrOitWgsl({
  skinned: true,
  ltcManualBilinear: true,
});

export const WGSL_KERNEL_UNIFORM_PBR_OIT = /*#__PURE__*/ buildKernelUniformPbrOitWgsl({
  skinned: false,
});
export const WGSL_KERNEL_UNIFORM_PBR_SKINNED_OIT = /*#__PURE__*/ buildKernelUniformPbrOitWgsl({
  skinned: true,
});
export const WGSL_KERNEL_UNIFORM_PBR_INSTANCED_OIT = /*#__PURE__*/ buildKernelUniformPbrOitWgsl({
  skinned: false,
  instanced: true,
});
export const WGSL_KERNEL_UNIFORM_UNLIT_OIT = /*#__PURE__*/ buildKernelUniformPbrOitWgsl({
  unlitOnly: true,
});
