import { composeWgslModules } from '../wgsl-slice-helpers.js';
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
  KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_WGSL,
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

  return composeWgslModules(
    [
      KERNEL_STANDARD_VIEW_UNIFORM,
      bindings,
      forwardExtras && CORE_WGSL_ASSETS['core/passes/forward-extras-bindings'],
      vsWgsl,
      KERNEL_WGSL_IBL_ENERGY_COMP,
      pbrLighting,
      KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
      KERNEL_CLUSTER_LOOKUP_WGSL,
      reflectionProbesWgsl,
      kernelWgslApplyFog('u_view', 'apply_view_fog', true),
      kernelWgslApplyTransparentAerial('u_view', 'apply_transparent_aerial'),
      kernelWgslTransformUv('u_mat', 'transform_mat_uv'),
      KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
      KERNEL_WGSL_PERTURB_NORMAL_ARB,
      KERNEL_WGSL_HDR_GUARD,
      ALPHA_HASH_WGSL,
      OIT_SPECULAR_AA_WGSL,
      KERNEL_MATERIAL_CLIP_HELPER,
      OIT_LOD_COVERAGE_WGSL,
      KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES,
      OIT_ACCUMULATE_WGSL_HELPER,
      OIT_DISPATCH_HELPER_WGSL,
      forwardExtras && kernelWgslInlineSsrHelper('s_env_cube'),
      forwardExtras && KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_WGSL,
      forwardExtras ? KERNEL_VOLUMETRIC_FOG_3D_WGSL : KERNEL_VOLUMETRIC_FOG_3D_DISABLED_WGSL,
      OIT_WGSL_ASSETS['material/oit/dynamic-gi-eval-fs-oit'],
    ],
    {
      defines: { OIT_FORWARD_EXTRAS: forwardExtras },
      macros: {
        OIT_DIRECT_LIGHTING_BODY: directLighting,
        OIT_DYNAMIC_GI_EVAL_BODY: OIT_WGSL_ASSETS['material/oit/dynamic-gi-eval-subsurface'],
      },
    },
  );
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
  composeWgslModules([
    OIT_WGSL_ASSETS['material/oit/uniform-oit-shared-structs'],
    KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  ]))();

function buildUniformUnlitOitWgsl(): string {
  return composeWgslModules([
    UNIFORM_OIT_SHARED_STRUCTS_WGSL,
    kernelWgslTransformUv('u_draw', 'fb_transform_uv'),
    KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
    KERNEL_WGSL_HDR_GUARD,
    kernelWgslApplyFog('u_scene', 'fb_apply_fog'),
    kernelWgslApplyTransparentAerial('u_scene', 'fb_apply_transparent_aerial'),
    OIT_ACCUMULATE_WGSL_HELPER,
    OIT_DISPATCH_HELPER_WGSL,
    OIT_WGSL_ASSETS['material/oit/fs-oit'],
  ]);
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
  const hasPlanar = (flags & UNIFORM_PBR_FLAG_PLANAR_REFLECTION) !== 0;
  const hasLtc = (flags & UNIFORM_PBR_FLAG_RECT_AREA_LTC) !== 0;
  const solar = uniformSolarIntegration(features);
  const skin = buildUniformOitSkinHeader(skinned, options.singleWeightVertices === true, instanced);
  return composeWgslModules(
    [
      UNIFORM_OIT_SHARED_STRUCTS_WGSL,
      skin.binding,
      kernelWgslTransformUv('u_draw', 'fb_transform_uv'),
      KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
      KERNEL_WGSL_PERTURB_NORMAL_ARB,
      KERNEL_WGSL_HDR_GUARD,
      kernelWgslApplyFog('u_scene', 'fb_apply_fog'),
      kernelWgslApplyTransparentAerial('u_scene', 'fb_apply_transparent_aerial'),
      solar?.functions,
      KERNEL_WGSL_IBL_ENERGY_COMP,
      physicalBrdfWgsl(-1),
      hasLtc &&
        kernelLtcRectAreaWgsl({
          manualBilinear: options.ltcManualBilinear === true,
          samplerIdent: 's_albedo',
        }),
      hasPlanar && KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
      kernelUniformFallbackReverseZShadowWgsl(0, features),
      OIT_ACCUMULATE_WGSL_HELPER,
      OIT_DISPATCH_HELPER_WGSL,
      OIT_WGSL_ASSETS['material/oit/skin'],
    ],
    {
      defines: {
        OIT_HAS_RECT_AREA_LTC: hasLtc,
        OIT_HAS_PLANAR_REFLECTION: hasPlanar,
      },
      macros: {
        OIT_VERTEX_EXTRA_INPUTS: skin.inputs,
        OIT_VERTEX_MODEL_MATRIX: skin.transform,
        OIT_UNIFORM_DIRECT_LIGHTING_BODY: kernelUniformDirectLighting({
          solar,
          brdf: 'eval_pbr_brdf(n, v, l_dir, base, f0, 1.0, roughness, metallic, ndotv)',
          ltc: hasLtc ? OIT_WGSL_ASSETS['material/oit/ltc-eval'] : '',
          contact: false,
          extraDirectionals: true,
          locals: true,
        }),
        OIT_PLANAR_REFLECTION_EVAL: OIT_WGSL_ASSETS['material/oit/planar-eval'],
      },
    },
  );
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
