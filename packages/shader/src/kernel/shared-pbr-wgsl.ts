import { CLOUD_SHADOW_WGSL } from '../embedded/cloud-shadow.js';
import { HEIGHT_FOG_INTEGRAL_WGSL } from '../embedded/core.js';
import {
  FORWARD_NO_EXTRA_DIRECTIONALS,
  FORWARD_NO_LOCALS,
  FORWARD_PASS_LIGHTING_WGSL,
  FORWARD_PRIMARY_ONLY,
  UNIFORM_CSM_MASK,
  UNIFORM_EXTERNAL_OPAQUE_FOG,
  UNIFORM_FITTED_DFG,
  UNIFORM_GATHER_CSM,
  UNIFORM_NO_CLIP,
  UNIFORM_NO_SCREEN_MASKS,
  UNIFORM_PER_PIXEL_SUN,
  UNIFORM_PREFILTERED_PERSPECTIVE,
  UNIFORM_PRIMARY_ONLY,
  UNIFORM_SCENE_COLOR_ONLY,
} from './forward-pass-variant.js';
import {
  directionalCascadeReceiver,
  KERNEL_LTC_CORE_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_DISABLED_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_ONLY_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_WGSL,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  KERNEL_VIEW_LUMEN_OPAQUE_GI_BIT,
  KERNEL_VIEW_LUMEN_OPAQUE_REFL_BIT,
  KERNEL_VIEW_LUMEN_TRANSLUCENCY_GI_BIT,
  KERNEL_VIEW_LUMEN_TRANSLUCENCY_SSR_BIT,
  KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET,
  KERNEL_VIEW_TRANSMISSION_BACKDROP_BIT,
  KERNEL_VIEW_VOLUMETRIC_FOG_3D_BIT,
  KERNEL_VIEW_VSM_PROJECTED_SHADOW_BIT,
  KERNEL_VOLUMETRIC_FOG_3D_DISABLED_WGSL,
  KERNEL_VOLUMETRIC_FOG_3D_WGSL,
  kernelLtcRectAreaWgsl,
  kernelReverseZTypedShadowWgsl,
  kernelSolarTransmittanceWgsl,
  kernelUniformFallbackReverseZShadowWgsl,
} from './ltc-planar-wgsl.js';
import {
  ALPHA_HASH_WGSL,
  APPROXIMATE_DIRECT_DFG_WGSL,
  BRDF_SUN_DISC_WGSL,
  CAPSULE_SHADOW_WGSL,
  DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL,
  ENVIRONMENT_MULTI_SCATTERING_WGSL,
  EVAL_DISTANCE_ATTENUATION_WGSL,
  getPhysicalMaterialWgsl,
  HORIZON_SPECULAR_OCCLUSION_WGSL,
  IBL_BOX_PROJECT_WGSL,
  PMREM_ARRAY_SAMPLING_WGSL,
  STANDARD_TONEMAP_CORE_WGSL,
  skinDualQuaternionWgsl,
  TANGENT_FRAME32_WGSL,
  TBN_NORMAL_BUMP_WGSL,
} from './shader-deps.js';
import { StandardMaterialLayer as Layer } from './standard-material-slots.js';
import { uniformSkinVertex } from './uniform-skin-wgsl.js';
import { CORE_WGSL_ASSETS } from './wgsl-slices/core.js';
import { DEBUG_DRAW_WGSL_ASSETS } from './wgsl-slices/debug-draw.js';
import { FORWARD_CONTACT_SHADOW_TEMPLATE_WGSL } from './wgsl-slices/forward-contact-shadow.js';
import { FORWARD_SCREEN_SHADOW_WGSL_ASSETS } from './wgsl-slices/forward-screen-shadow.js';
import { PBR_SHARED_WGSL_ASSETS } from './wgsl-slices/pbr-shared.js';
import { STANDARD_MATERIAL_WGSL_ASSETS } from './wgsl-slices/standard-material.js';

export {
  KERNEL_LTC_CORE_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_DISABLED_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_ONLY_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_WGSL,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  KERNEL_VIEW_LUMEN_OPAQUE_GI_BIT,
  KERNEL_VIEW_LUMEN_OPAQUE_REFL_BIT,
  KERNEL_VIEW_LUMEN_TRANSLUCENCY_GI_BIT,
  KERNEL_VIEW_LUMEN_TRANSLUCENCY_SSR_BIT,
  KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET,
  KERNEL_VIEW_TRANSMISSION_BACKDROP_BIT,
  KERNEL_VIEW_VOLUMETRIC_FOG_3D_BIT,
  KERNEL_VIEW_VSM_PROJECTED_SHADOW_BIT,
  KERNEL_VOLUMETRIC_FOG_3D_DISABLED_WGSL,
  KERNEL_VOLUMETRIC_FOG_3D_WGSL,
  kernelLtcRectAreaWgsl,
  kernelReverseZTypedShadowWgsl,
  kernelSolarTransmittanceWgsl,
  kernelUniformFallbackReverseZShadowWgsl,
};

// Shared shader programs and vertex input layouts for the desktop and Standard pipelines.

// Each pipeline owns its descriptor arrays, including the public Standard layouts.
export function standardVertexLayout(): readonly GPUVertexBufferLayout[] {
  return [
    {
      arrayStride: 48,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' },
        { shaderLocation: 3, offset: 32, format: 'float32x4' },
      ],
    },
  ];
}

export function skinnedVertexLayout(): readonly GPUVertexBufferLayout[] {
  return [
    {
      arrayStride: 80,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' },
        { shaderLocation: 3, offset: 32, format: 'float32x4' },
        { shaderLocation: 4, offset: 48, format: 'float32x4' },
        { shaderLocation: 5, offset: 64, format: 'float32x4' },
      ],
    },
  ];
}

export function debugLineVertexLayout(): readonly GPUVertexBufferLayout[] {
  return [
    {
      arrayStride: 28,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x4' },
      ],
    },
  ];
}

export const KERNEL_FULLSCREEN_OUTPUT = PBR_SHARED_WGSL_ASSETS['pbr/shared/fullscreen-output'];

export const KERNEL_FULLSCREEN_VERTEX = PBR_SHARED_WGSL_ASSETS['pbr/shared/fullscreen-vertex'];

export const KERNEL_FULLSCREEN_TRIANGLE = /* wgsl */ `${KERNEL_FULLSCREEN_OUTPUT}
${KERNEL_FULLSCREEN_VERTEX}`;

const KERNEL_VIEW_FIELDS = PBR_SHARED_WGSL_ASSETS['pbr/shared/view-fields'];

export const KERNEL_STANDARD_VIEW_UNIFORM = PBR_SHARED_WGSL_ASSETS[
  'pbr/shared/standard-view-uniform'
].replaceAll('__FX_TPL_0__', String(KERNEL_VIEW_FIELDS));

export function kernelWgslInlineSsrHelper(samplerIdent: string): string {
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/ssr-linear-depth'].replaceAll(
    '__FX_TPL_0__',
    String(samplerIdent),
  );
}

export const KERNEL_WGSL_DIRECT_OUTPUT_ENCODE = PBR_SHARED_WGSL_ASSETS[
  'pbr/shared/direct-output-encode'
].replaceAll('__FX_TPL_0__', String(STANDARD_TONEMAP_CORE_WGSL));

export const KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES =
  PBR_SHARED_WGSL_ASSETS['pbr/shared/eval-view-light-probes'];

export const KERNEL_SCENE_OBJECT = PBR_SHARED_WGSL_ASSETS['pbr/shared/scene-object'];

export const KERNEL_STANDARD_MATERIAL_UNIFORM =
  PBR_SHARED_WGSL_ASSETS['pbr/shared/standard-material-uniform'];

export const KERNEL_MATERIAL_CLIP_HELPER =
  PBR_SHARED_WGSL_ASSETS['pbr/shared/material-clip-helper'];

// Vertex-only Reverse-Z depth=0.0 fullscreen triangle for clearing individual dirty tiles in a
// persistent shadow map without wiping cached neighbor layers or tiles.
export const WGSL_KERNEL_SHADOW_TILE_CLEAR = PBR_SHARED_WGSL_ASSETS['pbr/shared/shadow-tile-clear'];

const KERNEL_PBR_BINDINGS_BODY = PBR_SHARED_WGSL_ASSETS['pbr/shared/bindings-body']
  .replaceAll('__FX_TPL_0__', String(KERNEL_SCENE_OBJECT))
  .replaceAll('__FX_TPL_1__', String(KERNEL_PLANAR_REFLECTION_STRUCT_WGSL));

const KERNEL_POINT_SHADOW_BINDING = PBR_SHARED_WGSL_ASSETS['pbr/shared/point-shadow-binding'];

const KERNEL_SKIN_BINDING = PBR_SHARED_WGSL_ASSETS['pbr/shared/skin-binding'];

export function kernelPbrBindings(
  skinned: boolean,
  extraVec4Count?: number,
  pointShadow = true,
): string {
  const matStruct =
    extraVec4Count !== undefined && extraVec4Count > 0
      ? PBR_SHARED_WGSL_ASSETS['pbr/shared/mat-struct'].replaceAll(
          '__FX_TPL_0__',
          String(extraVec4Count),
        )
      : KERNEL_STANDARD_MATERIAL_UNIFORM;
  const pointB = pointShadow ? KERNEL_POINT_SHADOW_BINDING : '';
  const skinB = skinned ? KERNEL_SKIN_BINDING : '';
  return `${matStruct}\n${KERNEL_PBR_BINDINGS_BODY}${pointB}${skinB}`;
}

export const KERNEL_STANDARD_TRANSMISSION_WGSL = '';

export function getKernelStandardTransmissionWgsl(): string {
  return getPhysicalMaterialWgsl().transmission ?? '';
}

export const KERNEL_REFLECTION_PROBE_ARRAY_WGSL = PBR_SHARED_WGSL_ASSETS[
  'pbr/shared/reflection-probe-array'
]
  .replaceAll('__FX_TPL_0__', String(PMREM_ARRAY_SAMPLING_WGSL))
  .replaceAll('__FX_TPL_1__', String(IBL_BOX_PROJECT_WGSL));

export const KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL =
  PBR_SHARED_WGSL_ASSETS['pbr/shared/reflection-probe-array-disabled'];

export const KERNEL_WGSL_PERTURB_NORMAL_ARB = PBR_SHARED_WGSL_ASSETS[
  'pbr/shared/perturb-normal-arb'
].replaceAll('__FX_TPL_0__', String(TBN_NORMAL_BUMP_WGSL));

export const KERNEL_WGSL_IBL_MULTISCATTER = ENVIRONMENT_MULTI_SCATTERING_WGSL;

const IBL_ENERGY_TEMPLATE = PBR_SHARED_WGSL_ASSETS['pbr/shared/ibl-energy-comp']
  .replaceAll('__FX_TPL_0__', String(KERNEL_WGSL_IBL_MULTISCATTER))
  .replaceAll('__FX_TPL_1__', String(APPROXIMATE_DIRECT_DFG_WGSL))
  .replaceAll('__FX_TPL_2__', String(HORIZON_SPECULAR_OCCLUSION_WGSL));

export const KERNEL_WGSL_IBL_ENERGY_COMP = IBL_ENERGY_TEMPLATE.replaceAll(
  '__FX_IBL_UNOCCLUDED__',
  'false',
);
export const UNIFORM_UNOCCLUDED_IBL = IBL_ENERGY_TEMPLATE.replaceAll(
  '__FX_IBL_UNOCCLUDED__',
  'true',
);

export const KERNEL_WGSL_HDR_GUARD = PBR_SHARED_WGSL_ASSETS['pbr/shared/hdr-guard-sanitize-hdr'];

const [BRDF_STD_TPL, BRDF_PHYS_TPL = ''] =
  PBR_SHARED_WGSL_ASSETS['pbr/shared/hdr-guard-d-ggx'].split('__FX_TPL_4__');

export const KERNEL_WGSL_PBR_BRDF_STANDARD = (BRDF_STD_TPL ?? '')
  .replaceAll('__FX_TPL_1__', String(BRDF_SUN_DISC_WGSL))
  .replaceAll('__FX_TPL_2__', String(EVAL_DISTANCE_ATTENUATION_WGSL))
  .replaceAll('__FX_TPL_3__', String(KERNEL_LTC_CORE_WGSL));

// Use the same isotropic evaluation as Standard. Only anisotropic
// materials require the extended distribution and visibility functions.
export function physicalBrdfWgsl(bits: number): string {
  const aniso = (bits & Layer.anisotropy) !== 0;
  const sheen = (bits & Layer.sheen) !== 0;
  const coat = (bits & Layer.clearcoat) !== 0;
  const irid = (bits & Layer.iridescence) !== 0;
  const common = irid
    ? `${String(getPhysicalMaterialWgsl().iridescence ?? '')}\n${KERNEL_WGSL_PBR_BRDF_STANDARD}`
    : KERNEL_WGSL_PBR_BRDF_STANDARD;
  if (!aniso && !sheen && !coat) return common;
  const physical = BRDF_PHYS_TPL.replace(
    '__FX_BRDF_ANISOTROPY__',
    aniso ? PBR_SHARED_WGSL_ASSETS['pbr/shared/brdf-anisotropy'] : '',
  )
    .replace(
      '__FX_BRDF_EXTENDED__',
      aniso ? PBR_SHARED_WGSL_ASSETS['pbr/shared/brdf-extended'] : '',
    )
    .replace('__FX_BRDF_SHEEN__', sheen ? PBR_SHARED_WGSL_ASSETS['pbr/shared/brdf-sheen'] : '')
    .replace(
      '__FX_BRDF_SHEEN_LIGHTING__',
      sheen ? PBR_SHARED_WGSL_ASSETS['pbr/shared/brdf-sheen-lighting'] : '',
    )
    .replace(
      '__FX_BRDF_BASE__',
      aniso
        ? PBR_SHARED_WGSL_ASSETS['pbr/shared/brdf-base']
        : '  var out = eval_pbr_brdf_standard(n,v,l,spec_l,spec_energy,base_diff,f0,spec_f90,roughness,ndotv,ms_comp,kd_f0_d,kd_one_minus_m);',
    )
    .replace(
      '__FX_BRDF_DIRECT_SHEEN__',
      sheen ? PBR_SHARED_WGSL_ASSETS['pbr/shared/brdf-direct-sheen'] : '',
    )
    .replace(
      '__FX_BRDF_DIRECT_COAT__',
      coat ? PBR_SHARED_WGSL_ASSETS['pbr/shared/brdf-direct-coat'] : '',
    );
  return `${common}\n${physical}`;
}
export const KERNEL_WGSL_PBR_BRDF = physicalBrdfWgsl(-1);

export function kernelWgslTransformUv(matUniform: string, fnName = 'transform_mat_uv'): string {
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/fx-tpl-0']
    .replaceAll('__FX_TPL_0__', String(fnName))
    .replaceAll('__FX_TPL_1__', String(matUniform))
    .replaceAll('__FX_TPL_2__', String(matUniform))
    .replaceAll('__FX_TPL_3__', String(matUniform))
    .replaceAll('__FX_TPL_4__', String(matUniform))
    .replaceAll('__FX_TPL_5__', String(matUniform))
    .replaceAll('__FX_TPL_6__', String(matUniform));
}

export function kernelWgslApplyFog(
  viewUniform: string,
  fnName = 'apply_view_fog',
  hasViewMat = false,
): string {
  const mirrorOriginBlock =
    viewUniform === 'u_view'
      ? PBR_SHARED_WGSL_ASSETS['pbr/shared/mirror-origin-block']
          .replaceAll('__FX_TPL_0__', String(viewUniform))
          .replaceAll('__FX_TPL_1__', String(viewUniform))
          .replaceAll('__FX_TPL_2__', String(viewUniform))
      : '';
  const distExpr = hasViewMat
    ? `let radial_dist = length(delta);
  let ortho_dist = abs((${viewUniform}.view_mat * vec4<f32>(world_pos, 1.0)).z);
  let dist = select(radial_dist, ortho_dist, ${viewUniform}.clip_meta.w > 0.5);`
    : `let dist = length(delta);`;
  return (
    HEIGHT_FOG_INTEGRAL_WGSL +
    '\n' +
    PBR_SHARED_WGSL_ASSETS['pbr/shared/dist']
      .replaceAll('__FX_TPL_0__', String(fnName))
      .replaceAll('__FX_TPL_1__', String(viewUniform))
      .replaceAll('__FX_TPL_2__', String(viewUniform))
      .replaceAll('__FX_TPL_3__', String(mirrorOriginBlock))
      .replaceAll('__FX_TPL_4__', String(distExpr))
      .replaceAll('__FX_TPL_5__', String(viewUniform))
      .replaceAll('__FX_TPL_6__', String(viewUniform))
      .replaceAll('__FX_TPL_7__', String(viewUniform))
      .replaceAll('__FX_TPL_8__', String(viewUniform))
      .replaceAll('__FX_TPL_9__', String(viewUniform))
      .replaceAll('__FX_TPL_10__', String(viewUniform))
      .replaceAll('__FX_TPL_11__', String(viewUniform))
  );
}

export function kernelWgslApplyTransparentAerial(viewUniform: string, fnName: string): string {
  const pvtExpr =
    viewUniform === 'u_view'
      ? `select(vec3<f32>(0.0), ${viewUniform}.translated_world_origin.xyz, ${viewUniform}.subsurface_profile_meta.z != 0u)`
      : `${viewUniform}.translated_world_origin.xyz`;
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/pvt-expr']
    .replaceAll('__FX_TPL_0__', String(fnName))
    .replaceAll('__FX_TPL_1__', String(fnName))
    .replaceAll('__FX_TPL_2__', String(fnName))
    .replaceAll('__FX_TPL_3__', String(viewUniform))
    .replaceAll('__FX_TPL_4__', String(viewUniform))
    .replaceAll('__FX_TPL_5__', String(viewUniform))
    .replaceAll('__FX_TPL_6__', String(viewUniform))
    .replaceAll('__FX_TPL_7__', String(pvtExpr))
    .replaceAll('__FX_TPL_8__', String(viewUniform))
    .replaceAll('__FX_TPL_9__', String(viewUniform))
    .replaceAll('__FX_TPL_10__', String(viewUniform))
    .replaceAll('__FX_TPL_11__', String(viewUniform))
    .replaceAll('__FX_TPL_12__', String(viewUniform))
    .replaceAll('__FX_TPL_13__', String(viewUniform))
    .replaceAll('__FX_TPL_14__', String(viewUniform))
    .replaceAll('__FX_TPL_15__', String(viewUniform))
    .replaceAll('__FX_TPL_16__', String(viewUniform))
    .replaceAll('__FX_TPL_17__', String(viewUniform))
    .replaceAll('__FX_TPL_18__', String(viewUniform))
    .replaceAll('__FX_TPL_19__', String(viewUniform))
    .replaceAll('__FX_TPL_20__', String(viewUniform))
    .replaceAll('__FX_TPL_21__', String(viewUniform))
    .replaceAll('__FX_TPL_22__', String(viewUniform))
    .replaceAll('__FX_TPL_23__', String(viewUniform))
    .replaceAll('__FX_TPL_24__', String(viewUniform))
    .replaceAll('__FX_TPL_25__', String(viewUniform))
    .replaceAll('__FX_TPL_26__', String(fnName))
    .replaceAll('__FX_TPL_27__', String(fnName))
    .replaceAll('__FX_TPL_28__', String(fnName))
    .replaceAll('__FX_TPL_29__', String(viewUniform));
}

export const KERNEL_SKIN_INPUTS = PBR_SHARED_WGSL_ASSETS['pbr/shared/skin-inputs'];

export const KERNEL_SKIN_MATRIX = PBR_SHARED_WGSL_ASSETS['pbr/shared/skin-matrix'].replaceAll(
  '__FX_TPL_0__',
  skinDualQuaternionWgsl(
    [
      's_skin_joints[base_j + u32(joints.x + 0.5)]',
      's_skin_joints[base_j + u32(joints.y + 0.5)]',
      's_skin_joints[base_j + u32(joints.z + 0.5)]',
      's_skin_joints[base_j + u32(joints.w + 0.5)]',
    ],
    'weights',
    (matrix) => `blended = ${matrix};`,
    '    ',
  ),
);

export function kernelPbrVertex(
  skinned: boolean,
  withVertexColor = false,
  withVertexIndex = false,
  opaqueInputs?: { readonly uv: boolean; readonly gradient: boolean },
): string {
  const uv = opaqueInputs?.uv ?? true;
  const tangent = opaqueInputs?.gradient ?? true;
  const color = withVertexColor && !opaqueInputs;
  const transform = skinned ? 'skin_mat' : 'obj.world';
  const tangentBlock = !tangent
    ? ''
    : withVertexColor
      ? PBR_SHARED_WGSL_ASSETS['pbr/shared/tangent-block-with-vertex-color']
          .replaceAll(
            '__FX_VERTEX_COLOR__',
            color
              ? '  out.v_color = select(vec3<f32>(1.0, 1.0, 1.0), tangent.xyz, has_vcolor);'
              : '',
          )
          .replaceAll('__FX_TPL_0__', String(transform))
      : PBR_SHARED_WGSL_ASSETS['pbr/shared/tangent-block-without-vertex-color'].replaceAll(
          '__FX_TPL_0__',
          String(transform),
        );
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/tangent-block-vs-out']
    .replaceAll('__FX_UV_OUT__', uv ? '  @location(2) uv: vec2<f32>,' : '')
    .replaceAll('__FX_UV_IN__', uv ? '  @location(2) uv: vec2<f32>,' : '')
    .replaceAll('__FX_UV_ASSIGN__', uv ? '  out.uv = uv;' : '')
    .replaceAll('__FX_TAN_OUT__', tangent ? '  @location(3) world_t: vec4<f32>,' : '')
    .replaceAll('__FX_TAN_IN__', tangent ? '  @location(3) tangent: vec4<f32>,' : '')
    .replaceAll(
      '__FX_TPL_0__',
      String(
        !tangent
          ? ''
          : color
            ? '\n  @location(5) v_color: vec3<f32>,\n  @location(6) world_b: vec3<f32>,'
            : '\n  @location(5) world_b: vec3<f32>,',
      ),
    )
    .replaceAll('__FX_TPL_1__', String(skinned ? KERNEL_SKIN_INPUTS : ''))
    .replaceAll(
      '__FX_TPL_2__',
      String(withVertexIndex ? '\n  @builtin(vertex_index) vertex_idx: u32,' : ''),
    )
    .replaceAll('__FX_TPL_3__', String(skinned ? KERNEL_SKIN_MATRIX : ''))
    .replaceAll('__FX_TPL_4__', String(transform))
    .replaceAll('__FX_TPL_5__', String(transform))
    .replaceAll('__FX_TPL_6__', String(transform))
    .replaceAll('__FX_TPL_7__', String(transform))
    .replaceAll('__FX_TPL_8__', String(tangentBlock));
}

export const KERNEL_CLUSTER_LOOKUP_WGSL = PBR_SHARED_WGSL_ASSETS['pbr/shared/cluster-lookup'];

export const KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL =
  PBR_SHARED_WGSL_ASSETS['pbr/shared/light-function-fallback'];

/**
 * Replacement for {@link KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL} on an executor whose mesh-scene
 * group carries the light-function atlas and light-modifier bindings (8 to 13). `wgsl` supplies
 * the projection helpers the modulation calls.
 */
export function kernelSceneLightModulationWgsl(wgsl: string): string {
  return [wgsl, CLOUD_SHADOW_WGSL, PBR_SHARED_WGSL_ASSETS['pbr/shared/cloud-shadow']].join('\n');
}

export interface KernelPbrLightingOptions {
  readonly passShadowFilter?: boolean | undefined;
  readonly directionalShadow?: 'virtual' | 'cascaded' | undefined;
  /** Emit Wave D 3-typed-array shadow sampling (`t_shadow_csm`, `t_shadow_spot`, gated `t_shadow_point`) + Heitz 64x64 LTC LUTs. */
  readonly typedShadowArrays?: boolean | undefined;
  /** Include `@group(2) @binding(23) t_shadow_point` cube-array sampling (default `true`). */
  readonly pointShadow?: boolean | undefined;
  /** Use 4-tap manual `textureLoad` bilinear filtering for `64x64 rgba16float` LTC LUTs (`!float16Filterable`). */
  readonly ltcManualBilinear?: boolean | undefined;
  /** Sampler identifier for hardware-filtered LTC LUT lookups (default `'s_env_cube'`). */
  readonly ltcSamplerIdent?: string | undefined;
  /** Use 4-tap manual `textureLoad` compare on `texture_depth_2d_array` for GLES compatibility. */
  readonly manualCompare2dArray?: boolean | undefined;
  readonly standardPbrOnly?: boolean | undefined;
}

export function kernelPbrLighting(
  compare: 'textureSampleCompareLevel' | 'textureSampleCompare',
  options?: KernelPbrLightingOptions,
): string {
  const brdfWgsl =
    options?.standardPbrOnly === true ? KERNEL_WGSL_PBR_BRDF_STANDARD : physicalBrdfWgsl(-1);
  if (options?.typedShadowArrays === true) {
    const typedShadows = kernelReverseZTypedShadowWgsl({
      passShadowFilter: options.passShadowFilter,
      directionalShadow: options.directionalShadow,
      compare,
      pointShadow: options.pointShadow !== false,
      manualCompare2dArray: options.manualCompare2dArray === true,
    });
    const ltcWgsl = kernelLtcRectAreaWgsl({
      manualBilinear: options.ltcManualBilinear === true,
      samplerIdent: options.ltcSamplerIdent ?? 's_env_cube',
    });
    const solarWgsl = kernelSolarTransmittanceWgsl('u_view');
    return /* wgsl */ `${KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL}
${typedShadows}
${brdfWgsl}
${ltcWgsl}
${solarWgsl}`;
  }
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/solar']
    .replaceAll('__FX_CASCADE_RECEIVER__', directionalCascadeReceiver(options?.passShadowFilter))
    .replaceAll(
      '__FX_CHANNELS_MATCH__',
      PBR_SHARED_WGSL_ASSETS['pbr/shared/lighting-channels-match'],
    )
    .replaceAll('__FX_TPL_0__', String(KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL))
    .replaceAll('__FX_TPL_1__', String(DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL))
    .replaceAll(
      '__FX_TPL_2__',
      String(
        compare === 'textureSampleCompareLevel'
          ? PBR_SHARED_WGSL_ASSETS['pbr/shared/shadow-dir-point-compare']
          : '',
      ),
    )
    .replaceAll('__FX_TPL_3__', String(compare))
    .replaceAll('__FX_TPL_4__', String(compare))
    .replaceAll('__FX_TPL_5__', String(compare))
    .replaceAll('__FX_TPL_6__', String(compare))
    .replaceAll('__FX_TPL_7__', String(compare))
    .replaceAll(
      '__FX_TPL_8__',
      String(
        compare === 'textureSampleCompareLevel'
          ? PBR_SHARED_WGSL_ASSETS['pbr/shared/lighting'].replaceAll(
              '__FX_TPL_0__',
              String(compare),
            )
          : PBR_SHARED_WGSL_ASSETS['pbr/shared/lighting-compare-sampler']
              .replaceAll('__FX_TPL_0__', String(compare))
              .replaceAll('__FX_TPL_1__', String(compare)),
      ),
    )
    .replaceAll('__FX_TPL_9__', String(compare))
    .replaceAll('__FX_TPL_10__', String(compare))
    .replaceAll('__FX_TPL_11__', String(compare))
    .replaceAll('__FX_TPL_12__', String(compare))
    .replaceAll('__FX_TPL_13__', String(compare))
    .replaceAll('__FX_TPL_14__', String(compare))
    .replaceAll('__FX_TPL_15__', String(compare))
    .replaceAll('__FX_TPL_16__', String(compare))
    .replaceAll('__FX_TPL_17__', String(compare))
    .replaceAll('__FX_TPL_18__', String(compare))
    .replaceAll('__FX_TPL_19__', String(brdfWgsl));
}

function buildKernelPunctualShadowWgsl(typedShadowArrays: boolean): string {
  const pointCall = typedShadowArrays
    ? `let p_layer = u32(p_cast.x);
            let p_sh = sample_point_shadow_pcf(p_layer, light.position_range.xyz, p_near, p_far, _sh_world_pos, geom_n, p_bias, p_nbias, in.pos.xy);`
    : `let p_slot = u32(p_cast.y);
            let p_sh = sample_point_shadow_pcf(p_slot, light.position_range.xyz, p_near, p_far, _sh_world_pos, geom_n, p_bias, p_nbias);`;
  const spotCall = typedShadowArrays
    ? 'let sp = sample_spot_shadow_pcf(u32(spot_slot), _sh_world_pos, geom_n, l, sp_sh.y, sp_sh.z, in.pos.xy);'
    : 'let sp = sample_spot_shadow_pcf(u32(spot_slot), _sh_world_pos, geom_n, l, sp_sh.y, sp_sh.z);';
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/spot-call']
    .replaceAll('__FX_TPL_0__', String(pointCall))
    .replaceAll('__FX_TPL_1__', String(spotCall));
}

export type KernelForwardScreenMode = 'none' | 'route-a' | 'route-b';

export interface KernelPbrDirectLightingOptions {
  /** The owning forward material declares the pass override. */
  readonly passLighting?: boolean | undefined;
  /** The stock opaque entry has no custom light hooks or alternate channel mask. */
  readonly defaultOpaque?: boolean | undefined;
  /** A custom surface can replace F0 after the dielectric/metallic mix. */
  readonly mixedF0Override?: boolean | undefined;
  readonly preLoopWgsl?: string | undefined;
  readonly directDeltaWgsl?: string | undefined;
  readonly separateSheen?: boolean | undefined;
  readonly projectedLocalShadow?: string | undefined;
  /** Use Wave D 3-typed-array shadow signatures (`t_shadow_csm`, `t_shadow_spot`, gated `t_shadow_point`). */
  readonly typedShadowArrays?: boolean | undefined;
  /** Evaluate RectArea lights with 64x64 Heitz LTC LUTs (`eval_rect_area_ltc_standard`). */
  readonly ltcLuts?: boolean | undefined;
  /** Fused Forward screen-surface consumption mode (`'route-a'` = `fs_forward_sun_shadow`, `'route-b'` = `fs_forward_screen`). */
  readonly forwardScreenMode?: KernelForwardScreenMode | undefined;
  /** Apply per-pixel solar transmittance on primary directional sun when `KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE` is set. */
  readonly solarTransmittance?: boolean | undefined;
  readonly standardPbrOnly?: boolean | undefined;
  /** Skip the `dot(n, l) <= 0` early-out so volumetric/backlit direct lighting hooks (e.g. SingleLayerWater) evaluate continuously across wave slopes. */
  readonly allowBacklitDirectLighting?: boolean | undefined;
}

function buildKernelRectAreaBranchWgsl(
  physical: boolean,
  extendedLights: boolean,
  ltcLuts: boolean,
  standardPbrOnly = false,
  localShadows = false,
  typedShadowArrays = false,
): string {
  if (!physical || !extendedLights) {
    return `\n    {`;
  }
  const rectBase = standardPbrOnly ? 'base' : 'base * (1.0 - transmission)';
  const rectCall = ltcLuts
    ? `eval_rect_area_ltc_standard(
        n, v, in.world_pos, ${rectBase}, f0, spec_f90, roughness, metallic,
        light.position_range.xyz, half_w, half_h, lcol, (light.flags_meta.z & 1u) != 0u,
      )`
    : `eval_rect_area_light(
        n, v, in.world_pos, ${rectBase}, f0, spec_f90, roughness, metallic, ndotv,
        light.position_range.xyz, half_w, half_h, lcol,
      )`;
  const rectShadowBlock = localShadows
    ? `\n      if (in.obj_meta.x != 0u && (light.flags_meta.y & 1u) != 0u && u_view.light_meta.y != 0u) {
        let r_slot = spot_shadow_for(i);
        if (r_slot >= 0) {
          let r_to = light.position_range.xyz - in.world_pos;
          let r_dir = r_to * inverseSqrt(max(dot(r_to, r_to), 1e-8));
          let rp = ${
            typedShadowArrays
              ? 'sample_spot_shadow_pcf(u32(r_slot), in.world_pos, geom_n, r_dir, u_view.ground_color_bias.w, 0.04, in.pos.xy)'
              : 'sample_spot_shadow_pcf(u32(r_slot), in.world_pos, geom_n, r_dir, u_view.ground_color_bias.w, 0.04)'
          };
          if (rp.y > 0.5) {
            rect_color = rect_color * rp.x;
          }
        }
      }`
    : '';
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/rect-call']
    .replaceAll('__FX_TPL_0__', String(rectCall))
    .replaceAll('__FX_TPL_1__', rectShadowBlock);
}

function buildKernelDirShadowBranchWgsl(
  localShadows: boolean,
  physical: boolean,
  extendedLights: boolean,
  forwardScreenMode: KernelForwardScreenMode,
): string {
  if (!localShadows) {
    const legacyContact =
      physical && extendedLights
        ? PBR_SHARED_WGSL_ASSETS['pbr/shared/legacy-contact-build-kernel-dir-shadow-branch']
        : '';
    return PBR_SHARED_WGSL_ASSETS['pbr/shared/legacy-contact-world-pos'].replaceAll(
      '__FX_TPL_0__',
      String(legacyContact),
    );
  }
  const primaryCheck =
    forwardScreenMode === 'route-a'
      ? PBR_SHARED_WGSL_ASSETS['pbr/shared/primary-check']
      : forwardScreenMode === 'route-b'
        ? `        if (is_primary_dir && !is_transparent && u_view.shadow_pcss_params.z > 0.5) {
          let dir_sh = decode_light_shadow_params(light.extra);
          atten = mix(1.0, _fsd_contact, dir_sh.x);
          contact_applied = true;
        } else if (is_primary_dir || light.flags_meta.z > 0u) {`
        : forwardScreenMode === 'none' && physical && extendedLights
          ? `        if (!/*__FX_SIMPLE_VIEW__*/false && is_primary_dir && !is_transparent && u_view.shadow_pcss_params.z > 0.5) {
          let dir_sh = decode_light_shadow_params(light.extra);
          let dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
          let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), dims - vec2<i32>(1));
          atten = mix(1.0, textureLoad(t_scene_backdrop, px, 0).r, dir_sh.x);
          contact_applied = true;
        } else if (is_primary_dir || light.flags_meta.z > 0u) {`
          : `        if (is_primary_dir || light.flags_meta.z > 0u) {`;
  const contactBlock =
    forwardScreenMode === 'route-b'
      ? PBR_SHARED_WGSL_ASSETS['pbr/shared/contact-shadow-route-b']
      : forwardScreenMode === 'route-a'
        ? PBR_SHARED_WGSL_ASSETS['pbr/shared/contact-shadow-route-a']
        : physical && extendedLights
          ? PBR_SHARED_WGSL_ASSETS['pbr/shared/legacy-contact-build-kernel-dir-shadow-branch']
          : '';
  const vsmProjectedFallback =
    forwardScreenMode === 'none' && physical && extendedLights
      ? ` else if (!/*__FX_SIMPLE_VIEW__*/false && is_primary_dir && !is_transparent && (u_view.subsurface_profile_meta.w & ${KERNEL_VIEW_VSM_PROJECTED_SHADOW_BIT}u) != 0u) {
          let dir_sh = decode_light_shadow_params(light.extra);
          let _vsm_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
          let _vsm_proj = textureLoad(t_scene_backdrop, clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), _vsm_dims - vec2<i32>(1)), 0);
          let _vsm_vis = dot(round(_vsm_proj.gb * 255.0), vec2<f32>(256.0, 1.0)) * (1.0 / 65535.0);
          atten = mix(1.0, _vsm_vis, dir_sh.x);
        }`
      : '';
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/contact-block']
    .replaceAll('__FX_TPL_0__', String(primaryCheck))
    .replaceAll('__FX_TPL_1__', String(contactBlock))
    .replaceAll('__FX_TPL_2__', vsmProjectedFallback);
}

/**
 * Opens the loop over the lights that can reach `position`, declaring `index` and `light`.
 * The body may `continue`; the caller closes the loop with `}`. Lights without a finite range
 * come first in light-table order, then local lights in tree order.
 */
export function kernelLightWalkOpen(index: string, light: string, position: string): string {
  const node = `${index}_node`;
  const next = `${index}_next`;
  const at = `${index}_at`;
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/light-walk-open']
    .replaceAll('__FX_TPL_0__', String(next))
    .replaceAll('__FX_TPL_1__', String(at))
    .replaceAll('__FX_TPL_2__', String(at))
    .replaceAll('__FX_TPL_3__', String(at))
    .replaceAll('__FX_TPL_4__', String(next))
    .replaceAll('__FX_TPL_5__', String(node))
    .replaceAll('__FX_TPL_6__', String(at))
    .replaceAll('__FX_TPL_7__', String(node))
    .replaceAll('__FX_TPL_8__', String(position))
    .replaceAll('__FX_TPL_9__', String(node))
    .replaceAll('__FX_TPL_10__', String(position))
    .replaceAll('__FX_TPL_11__', String(node))
    .replaceAll('__FX_TPL_12__', String(next))
    .replaceAll('__FX_TPL_13__', String(node))
    .replaceAll('__FX_TPL_14__', String(at))
    .replaceAll('__FX_TPL_15__', String(node))
    .replaceAll('__FX_TPL_16__', String(node))
    .replaceAll('__FX_TPL_17__', String(next))
    .replaceAll('__FX_TPL_18__', String(at))
    .replaceAll('__FX_TPL_19__', String(next))
    .replaceAll('__FX_TPL_20__', String(node))
    .replaceAll('__FX_TPL_21__', String(node))
    .replaceAll('__FX_TPL_22__', String(index))
    .replaceAll('__FX_TPL_23__', String(node))
    .replaceAll('__FX_TPL_24__', String(light))
    .replaceAll('__FX_TPL_25__', String(index));
}

/** Route all scene-indexed forward materials through the same view spans. */
export function kernelForwardLightTraversal(
  directional: string,
  local: string,
  passLighting = false,
): string {
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/world-pos']
    .replaceAll(
      '__FX_TPL_5__',
      passLighting ? `  let _light_variant = ${FORWARD_PASS_LIGHTING_WGSL};\n` : '',
    )
    .replaceAll(
      '__FX_TPL_0__',
      passLighting ? `(_light_variant & ${FORWARD_PRIMARY_ONLY}u) != 0u` : 'false',
    )
    .replaceAll(
      '__FX_TPL_3__',
      passLighting ? `(_light_variant & ${FORWARD_NO_EXTRA_DIRECTIONALS}u) != 0u` : 'false',
    )
    .replaceAll(
      '__FX_TPL_4__',
      passLighting ? `(_light_variant & ${FORWARD_NO_LOCALS}u) != 0u` : 'false',
    )
    .replaceAll('__FX_TPL_1__', directional)
    .replaceAll('__FX_TPL_2__', local);
}

// The geometry and normal inputs have been sampled by the material fragment.
function selectKernelPbrBrdfWgsl(
  physical: boolean,
  standardPbrOnly: boolean,
): { readonly physicalSetup: string; readonly brdfCall: string } {
  if (!physical) {
    return {
      physicalSetup: `  let f0 = mix(vec3<f32>(0.04), base, metallic);`,
      brdfCall: `eval_pbr_brdf(n, v, l, base, f0, 1.0, roughness, metallic, ndotv)`,
    };
  }
  if (standardPbrOnly) {
    return {
      physicalSetup: PBR_SHARED_WGSL_ASSETS['pbr/shared/physical-setup-standard'],
      brdfCall: `eval_pbr_brdf_standard(n, v, l, spec_l, spec_energy, base, f0, spec_f90, roughness, ndotv, ms_comp, kd_f0_d, kd_one_minus_m)`,
    };
  }
  const rawSetup = PBR_SHARED_WGSL_ASSETS['pbr/shared/physical-setup-clearcoat'];
  const physicalSetup = getPhysicalMaterialWgsl().iridescence
    ? rawSetup
    : rawSetup.replace(
        /let _ir_packed = [\s\S]*?let f0_irid_d = [^;]+;/,
        'let f0_irid_d = f0_dielectric;',
      );
  return {
    physicalSetup,
    brdfCall: `eval_physical_brdf(n, v, l, spec_l, spec_energy, base, f0, spec_f90, roughness, metallic, ndotv, ms_comp, kd_f0_d, kd_one_minus_m, clearcoat, cc_rough, sheen, sheen_color, sheen_rough, transmission, anisotropy, aniso_t, aniso_b, cc_to_light, cc_source_ext)`,
  };
}

interface ForwardLightInputs {
  readonly localShadows: boolean;
  readonly extendedLights: boolean;
  readonly physical: boolean;
  readonly options: KernelPbrDirectLightingOptions | undefined;
  readonly radiance: string;
  readonly allowBacklitDirectLighting: boolean;
  readonly standardPbrOnly: boolean;
}

function forwardDirectionalContribution({
  localShadows,
  extendedLights,
  physical,
  options,
  radiance,
  allowBacklitDirectLighting,
}: ForwardLightInputs): string {
  const forwardScreenMode = options?.forwardScreenMode ?? 'none';
  const solarTransmittance = options?.solarTransmittance === true;
  const dirShadowBranch = buildKernelDirShadowBranchWgsl(
    localShadows,
    physical,
    extendedLights,
    forwardScreenMode,
  );
  const solarModBlock = solarTransmittance
    ? PBR_SHARED_WGSL_ASSETS['pbr/shared/solar-mod-block'].replaceAll(
        '__FX_TPL_0__',
        String(KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE),
      )
    : '';
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/forward-directional']
    .replaceAll('__FX_DIRECTION_KIND__', options?.directDeltaWgsl ? '    const kind = 0u;\n' : '')
    .replaceAll(
      '__FX_TPL_5__',
      extendedLights ? 'lightingChannelsMatch(light.flags_meta.w, in.obj_meta.y) && ' : '',
    )
    .replaceAll('__FX_DIRECTION_FACING__', allowBacklitDirectLighting ? 'true' : 'dot(n, l) > 0.0')
    .replaceAll('__FX_TPL_7__', dirShadowBranch)
    .replaceAll('__FX_TPL_8__', solarModBlock)
    .replaceAll('__FX_TPL_16__', radiance);
}

function forwardLocalContribution({
  localShadows,
  extendedLights,
  physical,
  options,
  radiance,
  allowBacklitDirectLighting,
  standardPbrOnly,
}: ForwardLightInputs): string {
  const typedShadowArrays = options?.typedShadowArrays === true;
  const ltcLuts = options?.ltcLuts === true;
  const frontFaceLightGuard = allowBacklitDirectLighting
    ? ''
    : '\n      if (dot(n, l) <= 0.0) {\n        continue;\n      }';
  const punctualShadowBlock = localShadows ? buildKernelPunctualShadowWgsl(typedShadowArrays) : '';
  const rectAreaBranch = buildKernelRectAreaBranchWgsl(
    physical,
    extendedLights,
    ltcLuts,
    standardPbrOnly,
    localShadows,
    typedShadowArrays,
  );
  const decayBlock = extendedLights
    ? PBR_SHARED_WGSL_ASSETS['pbr/shared/decay-block']
    : `      let inv_rng_sq = select(0.0, 1.0 / (rng * rng), rng > 0.0 && rng < 1e8);
      atten = evalDistanceAttenuation(raw_dist_sq, inv_rng_sq, 2.0, 1e-4);`;
  const spotBlock = extendedLights
    ? `        let inner_cos = max(extra.x, outer_cos + 0.001);
        let cone = smoothstep(outer_cos, inner_cos, cos_theta);`
    : `        let inner_cos = min(1.0, outer_cos + (1.0 - outer_cos) * 0.35);
        let cone = smoothstep(outer_cos, max(inner_cos, outer_cos + 0.001), cos_theta);`;
  const channelFilter = extendedLights ? PBR_SHARED_WGSL_ASSETS['pbr/shared/channel-filter'] : '';
  const sourceExtentBlock =
    physical && extendedLights ? PBR_SHARED_WGSL_ASSETS['pbr/shared/source-extent-block'] : '';
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/forward-local']
    .replaceAll('__FX_FRONT_GUARD__', frontFaceLightGuard)
    .replaceAll('__FX_TPL_5__', channelFilter)
    .replaceAll('__FX_TPL_16__', (options?.projectedLocalShadow ?? '') + radiance)
    .replaceAll('__FX_TPL_6__', String(rectAreaBranch))
    .replaceAll('__FX_TPL_9__', String(sourceExtentBlock))
    .replaceAll('__FX_TPL_10__', String(decayBlock))
    .replaceAll('__FX_TPL_11__', String(spotBlock))
    .replaceAll('__FX_TPL_12__', String(punctualShadowBlock))
    .replaceAll(
      '__FX_TPL_13__',
      String(
        physical && extendedLights
          ? PBR_SHARED_WGSL_ASSETS['pbr/shared/forward-sun-shadow-eval']
          : '',
      ),
    );
  // Screen-space projection also has a tree-only entry without a view grid.
}

export function kernelPbrDirectLighting(
  localShadows: boolean,
  extendedLights = false,
  physical = false,
  clustered = false,
  options?: KernelPbrDirectLightingOptions,
): string {
  const standardPbrOnly = options?.standardPbrOnly === true;
  const allowBacklitDirectLighting = options?.allowBacklitDirectLighting === true;
  const { physicalSetup, brdfCall } = selectKernelPbrBrdfWgsl(physical, standardPbrOnly);
  // Reuse the input to mix. Undoing it loses precision for near-metals.
  const dielectric = options?.mixedF0Override
    ? '(f0 - base * metallic) / max(kd_one_minus_m, 1e-4)'
    : standardPbrOnly
      ? 'f0_dielectric'
      : 'f0_irid_d';
  const precompPhysical = physical
    ? PBR_SHARED_WGSL_ASSETS['pbr/shared/precomp-physical']
        .replaceAll('__FX_TPL_0__', dielectric)
        .replaceAll(
          '__FX_COMPENSATION__',
          standardPbrOnly
            ? 'pbr_comp_from_energy(f0, shared_dfg.energy)'
            : 'pbr_multiscatter_comp(f0, roughness, ndotv)',
        )
    : '';
  const passLighting = clustered && options?.passLighting === true;
  const dirShadowSetup = localShadows
    ? `  var dir_shadow = 1.0;`
    : `  let dir_shadow = select(1.0, eval_shadow(in.world_pos, geom_n, cam_dist, in.pos.xy), in.obj_meta.x != 0u);`;
  const evaluation = options?.separateSheen
    ? CORE_WGSL_ASSETS['core/clearcoat']
    : `      direct = direct + ${brdfCall} * radiance;`;
  const radiance = PBR_SHARED_WGSL_ASSETS['pbr/shared/direct-radiance']
    .replaceAll('__FX_DIRECT_EVAL__', evaluation)
    .replaceAll(
      '__FX_DIRECT_DELTA__',
      options?.directDeltaWgsl ? `\n${options.directDeltaWgsl}` : '',
    );
  const inputs = {
    localShadows,
    extendedLights,
    physical,
    options,
    radiance,
    allowBacklitDirectLighting,
    standardPbrOnly,
  };
  const directional = forwardDirectionalContribution(inputs);
  const local = forwardLocalContribution(inputs);
  const accumulation = clustered
    ? kernelForwardLightTraversal(directional, local, passLighting)
    : `${kernelLightWalkOpen('i', 'light', 'in.world_pos')}
    if (light.flags_meta.x == 0u) {
${directional}
    } else {
${local}
    }
  }`;
  // Keep the shared Fresnel terms live for IBL even when no direct light can
  // contribute. Direct-only BRDF preparation and traversal have the same scope.
  const guardDirect = standardPbrOnly && extendedLights && options?.defaultOpaque === true;
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/dir-shadow-setup']
    .replaceAll(
      '__FX_SHEEN_ACCUMULATOR__',
      options?.separateSheen ? '\n  var sheen_direct = vec3<f32>(0.0);' : '',
    )
    .replaceAll('__FX_PRE_LOOP__', options?.preLoopWgsl ? `${options.preLoopWgsl}\n` : '')
    .replaceAll(
      '__FX_DIRECT_BEGIN__',
      guardDirect ? '  if (u_view.light_meta.x > 0u && in.obj_meta.y != 0u) {\n' : '',
    )
    .replaceAll('__FX_DIRECT_END__', guardDirect ? '\n  }' : '')
    .replaceAll('__FX_TPL_5__', String(KERNEL_VIEW_FLAG_IS_ORTHO))
    .replaceAll('__FX_TPL_0__', physicalSetup)
    .replaceAll('__FX_TPL_1__', dirShadowSetup)
    .replaceAll('__FX_TPL_2__', precompPhysical)
    .replaceAll(
      '__FX_TPL_3__',
      physical && extendedLights ? '\n  var contact_applied = false;' : '',
    )
    .replaceAll('__FX_TPL_4__', accumulation);
}

export const KERNEL_SHADOW_CASTER_PROJECT = PBR_SHARED_WGSL_ASSETS[
  'pbr/shared/shadow-caster-project'
].replaceAll('__FX_TPL_0__', String(DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL));

function kernelShadowShader(
  skinned: boolean,
  matrixField: 'light_vp' | 'view_proj' = 'light_vp',
): string {
  const isShadow = matrixField === 'light_vp';
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/is-shadow']
    .replaceAll('__FX_TPL_0__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_1__', String(skinned ? KERNEL_SKIN_BINDING : ''))
    .replaceAll('__FX_TPL_2__', String(isShadow ? KERNEL_SHADOW_CASTER_PROJECT : ''))
    .replaceAll('__FX_TPL_3__', String(isShadow ? '\n  @location(1) normal: vec3<f32>,' : ''))
    .replaceAll('__FX_TPL_4__', String(skinned ? KERNEL_SKIN_INPUTS : ''))
    .replaceAll('__FX_TPL_5__', String(skinned ? KERNEL_SKIN_MATRIX : ''))
    .replaceAll('__FX_TPL_6__', String(skinned ? 'skin_mat' : 'obj.world'))
    .replaceAll(
      '__FX_TPL_7__',
      String(
        isShadow
          ? 'let world_n = shadow_transform_normal(model_mat, normal);\n  return project_shadow_clip(u_view.light_vp, u_view.caster_meta, u_view.light_dir_pad, world_pos, world_n);'
          : 'return u_view.view_proj * world_pos;',
      ),
    );
}

export const WGSL_KERNEL_SHADOW_DEPTH = kernelShadowShader(false, 'light_vp');
export const WGSL_KERNEL_SHADOW_SKINNED = kernelShadowShader(true, 'light_vp');
export const WGSL_KERNEL_DEPTH_PREPASS = kernelShadowShader(false, 'view_proj');
export const WGSL_KERNEL_DEPTH_PREPASS_SKINNED = kernelShadowShader(true, 'view_proj');

function buildFallbackDepthSkinParts(
  singleWeight: boolean,
  skinned: boolean,
  instanced: boolean,
): { readonly skinBind: string; readonly skinIn: string; readonly skinMat: string } {
  if (skinned) {
    const skin = uniformSkinVertex(singleWeight, PBR_SHARED_WGSL_ASSETS['pbr/shared/skin-mat']);
    return {
      skinBind: PBR_SHARED_WGSL_ASSETS['pbr/shared/skin-bind-fb-depth-load-bone'],
      skinIn: skin.inputs,
      skinMat: skin.transform,
    };
  }
  if (instanced) {
    return {
      skinBind: PBR_SHARED_WGSL_ASSETS['pbr/shared/skin-bind-fallback-depth-instance-page'],
      skinIn: PBR_SHARED_WGSL_ASSETS['pbr/shared/skin-in'],
      skinMat: `  let model_mat = u_instances.worlds[inst_idx];`,
    };
  }
  return { skinBind: '', skinIn: '', skinMat: `  let model_mat = u_depth.world;` };
}

export function kernelFallbackDepthShader(
  skinned: boolean,
  instanced = false,
  masked = false,
  singleWeight = false,
): string {
  const { skinBind, skinIn, skinMat } = buildFallbackDepthSkinParts(
    singleWeight,
    skinned,
    instanced,
  );
  if (!masked) {
    return PBR_SHARED_WGSL_ASSETS['pbr/shared/vs-shadow-fallback-depth-uniform']
      .replaceAll('__FX_TPL_0__', String(skinBind))
      .replaceAll('__FX_TPL_1__', String(KERNEL_SHADOW_CASTER_PROJECT))
      .replaceAll('__FX_TPL_2__', String(skinIn))
      .replaceAll('__FX_TPL_3__', String(skinMat));
  }
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/vs-shadow-fs-shadow-masked']
    .replaceAll('__FX_TPL_0__', String(skinBind))
    .replaceAll('__FX_TPL_1__', String(kernelWgslTransformUv('u_depth', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_2__', String(KERNEL_SHADOW_CASTER_PROJECT))
    .replaceAll('__FX_TPL_3__', String(skinIn))
    .replaceAll('__FX_TPL_4__', String(skinMat));
}

export const WGSL_KERNEL_FALLBACK_DEPTH = kernelFallbackDepthShader(false);
export const WGSL_KERNEL_FALLBACK_DEPTH_INSTANCED = kernelFallbackDepthShader(false, true);
export const WGSL_KERNEL_FALLBACK_DEPTH_SKINNED = kernelFallbackDepthShader(true);
export const WGSL_KERNEL_FALLBACK_DEPTH_MASKED = kernelFallbackDepthShader(false, false, true);
export const WGSL_KERNEL_FALLBACK_DEPTH_MASKED_SKINNED = kernelFallbackDepthShader(
  true,
  false,
  true,
);

export const WGSL_KERNEL_CONTACT_SHADOW_MASK = PBR_SHARED_WGSL_ASSETS[
  'pbr/shared/contact-shadow-mask'
].replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_TRIANGLE));

function kernelShadowMaskedShader(skinned: boolean): string {
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/vs-shadow-shadow-view-uniform']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_MATERIAL_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_2__', String(skinned ? KERNEL_SKIN_BINDING : ''))
    .replaceAll('__FX_TPL_3__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_4__', String(KERNEL_SHADOW_CASTER_PROJECT))
    .replaceAll('__FX_TPL_5__', String(ALPHA_HASH_WGSL))
    .replaceAll('__FX_TPL_6__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_7__', String(skinned ? KERNEL_SKIN_INPUTS : ''))
    .replaceAll('__FX_TPL_8__', String(skinned ? KERNEL_SKIN_MATRIX : ''))
    .replaceAll('__FX_TPL_9__', String(skinned ? 'skin_mat' : 'obj.world'));
}

/** Texture-only caster used by the Three adapter when shadow culling differs from surface culling. */
export function buildKernelUnbiasedShadowCullWgsl(skinned: boolean, alphaMap: boolean): string {
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/vs-shadow-fs-shadow']
    .replaceAll('__FX_TPL_0__', skinned ? KERNEL_SKIN_BINDING : '')
    .replaceAll('__FX_TPL_1__', skinned ? KERNEL_SKIN_INPUTS : '')
    .replaceAll('__FX_TPL_2__', skinned ? PBR_SHARED_WGSL_ASSETS['pbr/shared/skinned'] : '')
    .replaceAll('__FX_TPL_3__', skinned ? 'skin_mat' : 'obj.world')
    .replaceAll(
      '__FX_TPL_4__',
      alphaMap ? PBR_SHARED_WGSL_ASSETS['pbr/shared/build-kernel-unbiased-shadow-cull'] : '',
    )
    .replaceAll(
      '__FX_TPL_5__',
      alphaMap ? PBR_SHARED_WGSL_ASSETS['pbr/shared/unbiased-shadow-alpha-occlusion'] : '',
    );
}

export const WGSL_KERNEL_SHADOW_MASKED = kernelShadowMaskedShader(false);
export const WGSL_KERNEL_SHADOW_MASKED_SKINNED = kernelShadowMaskedShader(true);

export interface Kernel4BglCustomShadowCasterOptions {
  readonly skinned: boolean;
  readonly extraVec4Count: number;
  readonly extraGroup1BindingsWgsl?: string;
  readonly helperWgsl?: string;
  readonly vsDeformWgsl?: string;
  readonly surfaceCoverage?: { readonly timeSlot?: number | undefined };
}

/** Share the fragment mask between the camera prepass and shadow projection. */
export function composeCustomDepthCoverage(
  template: string,
  depthPass: 'prepass' | 'shadow',
  coverage: Kernel4BglCustomShadowCasterOptions['surfaceCoverage'],
): string {
  const isShadowProjection = depthPass === 'shadow';
  const alpha = coverage
    ? PBR_SHARED_WGSL_ASSETS['pbr/shared/rigid-surface-alpha']
        .replaceAll(
          '__FX_FRAME_TIME__',
          coverage.timeSlot === undefined ? '0.0' : `u_mat.extra[${coverage.timeSlot}].x`,
        )
        .replaceAll(
          '__FX_MIP_BIAS__',
          isShadowProjection ? '0.0' : 'clamp(bitcast<f32>(u_view.view_flags.z), -16.0, 15.99)',
        )
    : PBR_SHARED_WGSL_ASSETS['pbr/shared/depth-material-alpha'].replaceAll(
        '__FX_TINT_ALPHA__',
        isShadowProjection ? 'in.alpha_mul' : 'in.tint_a',
      );
  const localPos = isShadowProjection ? '' : '\n  @location(4) local_pos: vec3<f32>,';
  const varyings = `${localPos}
  @location(5) v_color: vec3<f32>,
  @location(6) @interpolate(flat) obj_idx: u32,`;
  const outputs = `${isShadowProjection ? '' : '\n  out.local_pos = local_pos;'}
  out.v_color = select(vec3<f32>(1.0), tangent.xyz, has_vcolor);
  out.obj_idx = s_instance_rows[inst];`;
  return template
    .replaceAll('__FX_DEPTH_VARYINGS__', coverage ? varyings : '')
    .replaceAll('__FX_DEPTH_OUTPUTS__', coverage ? outputs : '')
    .replaceAll('__FX_DEPTH_FACING__', coverage ? ', @builtin(front_facing) is_front: bool' : '')
    .replaceAll('__FX_DEPTH_ALPHA__', alpha);
}

export function buildKernel4BglCustomShadowCasterWgsl(
  options: Kernel4BglCustomShadowCasterOptions,
): string {
  const { skinned, extraVec4Count, extraGroup1BindingsWgsl, helperWgsl, vsDeformWgsl } = options;
  const matStruct =
    extraVec4Count > 0
      ? PBR_SHARED_WGSL_ASSETS['pbr/shared/mat-struct'].replaceAll(
          '__FX_TPL_0__',
          String(extraVec4Count),
        )
      : KERNEL_STANDARD_MATERIAL_UNIFORM;
  const extraB =
    extraGroup1BindingsWgsl !== undefined && extraGroup1BindingsWgsl.length > 0
      ? `\n${extraGroup1BindingsWgsl}`
      : '';
  const helpers = helperWgsl !== undefined && helperWgsl.length > 0 ? `${helperWgsl}\n` : '';
  const deformBlock =
    vsDeformWgsl !== undefined && vsDeformWgsl.length > 0
      ? `  var local_pos = pos;\n  var local_n = normal;\n${vsDeformWgsl}\n`
      : `  let local_pos = pos;\n`;
  return composeCustomDepthCoverage(
    PBR_SHARED_WGSL_ASSETS['pbr/shared/deform-block'],
    'shadow',
    options.surfaceCoverage,
  )
    .replaceAll('__FX_TPL_0__', String(matStruct))
    .replaceAll('__FX_TPL_1__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_2__', String(extraB))
    .replaceAll('__FX_TPL_3__', String(skinned ? KERNEL_SKIN_BINDING : ''))
    .replaceAll('__FX_TPL_4__', String(helpers))
    .replaceAll('__FX_TPL_5__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_6__', String(KERNEL_SHADOW_CASTER_PROJECT))
    .replaceAll('__FX_TPL_7__', String(ALPHA_HASH_WGSL))
    .replaceAll('__FX_TPL_8__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_9__', String(skinned ? KERNEL_SKIN_INPUTS : ''))
    .replaceAll('__FX_TPL_10__', String(skinned ? KERNEL_SKIN_MATRIX : ''))
    .replaceAll('__FX_TPL_11__', String(skinned ? 'skin_mat' : 'obj.world'))
    .replaceAll('__FX_TPL_12__', String(deformBlock));
}

export const WGSL_KERNEL_SKYBOX = PBR_SHARED_WGSL_ASSETS['pbr/shared/skybox'].replaceAll(
  '__FX_TPL_0__',
  String(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE),
);

/** The portable shader requests mip zero inside its non-uniform edge branch. */
export function kernelFxaaShader(fixedMip: boolean): string {
  const sample = (uv: string) =>
    fixedMip
      ? `textureSampleLevel(t_ldr, s_ldr, ${uv}, 0.0)`
      : `textureSample(t_ldr, s_ldr, ${uv})`;
  return PBR_SHARED_WGSL_ASSETS['pbr/shared/sample']
    .replaceAll('__FX_TPL_0__', String(fixedMip ? '' : ' // x=1/w, y=1/h'))
    .replaceAll('__FX_TPL_1__', String(KERNEL_FULLSCREEN_TRIANGLE))
    .replaceAll('__FX_TPL_2__', String(sample('in.uv + dir * (1.0 / 3.0 - 0.5)')))
    .replaceAll('__FX_TPL_3__', String(sample('in.uv + dir * (2.0 / 3.0 - 0.5)')))
    .replaceAll('__FX_TPL_4__', String(sample('in.uv + dir * -0.5')))
    .replaceAll('__FX_TPL_5__', String(sample('in.uv + dir * 0.5')));
}

export function kernelDebugLinesShader(): string {
  return DEBUG_DRAW_WGSL_ASSETS['pbr/shared/debug-view-uniform'];
}

// Ground attenuation is already in the light row. Only an explicitly
// position-dependent sun needs the optical integration in the fragment stage.
export function uniformSolarIntegration(flags: number) {
  if ((flags & UNIFORM_PER_PIXEL_SUN) === 0) return undefined;
  return {
    functions: kernelSolarTransmittanceWgsl('u_scene', 'fb_eval_solar_transmittance'),
    modulate: `      if (li == (u32(u_scene.shadow_pcss_params.z) >> 2u)) {
        radiance *= fb_eval_solar_transmittance(in.world_pos, l_dir);
      }`,
  };
}

/** Both opaque and OIT consume the same UBO order and the same clustered index spans. */
export function kernelUniformDirectLighting(options: {
  readonly solar: ReturnType<typeof uniformSolarIntegration>;
  readonly brdf: string;
  readonly ltc: string;
  readonly contact: boolean;
  readonly locals: boolean;
  readonly extraDirectionals: boolean;
}): string {
  const directional = CORE_WGSL_ASSETS['core/passes/uniform-directional']
    .replaceAll('__FX_TPL_0__', options.contact ? '        atten = atten * fb_contact_vis;' : '')
    .replaceAll('__FX_SOLAR__', options.solar?.modulate ?? '')
    .replaceAll('__FX_TPL_2__', options.brdf);
  const local = options.locals
    ? CORE_WGSL_ASSETS['core/passes/uniform-local']
        .replaceAll('__FX_TPL_0__', options.ltc)
        .replaceAll('__FX_TPL_1__', options.brdf)
    : '';
  const extra = options.extraDirectionals
    ? CORE_WGSL_ASSETS['core/passes/uniform-extra-directionals']
    : '';
  return CORE_WGSL_ASSETS['core/passes/uniform-direct']
    .replaceAll('__FX_EXTRA_DIRECTIONALS__', extra)
    .replaceAll('__FX_TPL_0__', options.locals ? 'u_scene.cluster_grid.x > 0u' : 'false')
    .replaceAll('__FX_TPL_1__', directional)
    .replaceAll('__FX_TPL_2__', local);
}

/** Demand-driven WebGL2 Uniform PBR texture flags (base = 11 textures, max all-on = 16/16). */
export const UNIFORM_PBR_FLAG_INLINE_SSR = 1;
export const UNIFORM_PBR_FLAG_PLANAR_REFLECTION = 2;
export const UNIFORM_PBR_FLAG_RECT_AREA_LTC = 4;
/** Inverse flag: the default full program must retain local lighting. */
export const UNIFORM_PBR_FLAG_NO_LOCAL = 8;
export const UNIFORM_PBR_FLAGS_OIT_ALL =
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION | UNIFORM_PBR_FLAG_RECT_AREA_LTC;
export const UNIFORM_PBR_FLAGS_ALL = UNIFORM_PBR_FLAG_INLINE_SSR | UNIFORM_PBR_FLAGS_OIT_ALL;
export const UNIFORM_PBR_PROGRAM_MASK =
  UNIFORM_PBR_FLAGS_ALL |
  UNIFORM_PBR_FLAG_NO_LOCAL |
  UNIFORM_CSM_MASK |
  UNIFORM_GATHER_CSM |
  UNIFORM_PER_PIXEL_SUN |
  UNIFORM_FITTED_DFG |
  UNIFORM_NO_SCREEN_MASKS |
  UNIFORM_PRIMARY_ONLY |
  UNIFORM_NO_CLIP |
  UNIFORM_EXTERNAL_OPAQUE_FOG |
  UNIFORM_PREFILTERED_PERSPECTIVE |
  UNIFORM_SCENE_COLOR_ONLY;
export const UNIFORM_OIT_PROGRAM_MASK =
  UNIFORM_PBR_FLAGS_OIT_ALL | UNIFORM_GATHER_CSM | UNIFORM_PER_PIXEL_SUN;

export const KERNEL_VIEW_FLAG_IS_ORTHO = 32768;

export function collectEntryRequiredVertexLocations(
  wgslCode: string,
  entryPoint: string,
): Set<number> {
  const cleanWgsl = wgslCode.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const required = new Set<number>();
  const structs = new Map<string, string>();
  const structRe = /struct\s+([A-Za-z_]\w*)\s*\{([^}]*)\}/g;
  for (const m of cleanWgsl.matchAll(structRe)) {
    structs.set(m[1] ?? '', m[2] ?? '');
  }
  const fnRe = new RegExp(`fn\\s+${entryPoint}\\s*\\(([\\s\\S]*?)\\)\\s*(?:->|\\{)`);
  const fnMatch = cleanWgsl.match(fnRe);
  const paramsSrc = fnMatch ? (fnMatch[1] ?? '') : cleanWgsl;
  for (const lm of paramsSrc.matchAll(/@location\(\s*(\d+)\s*\)/g)) {
    required.add(Number(lm[1]));
  }
  for (const pm of paramsSrc.matchAll(/:\s*([A-Za-z_]\w*)/g)) {
    const body = structs.get(pm[1] ?? '');
    if (body !== undefined) {
      for (const sm of body.matchAll(/@location\(\s*(\d+)\s*\)/g)) {
        required.add(Number(sm[1]));
      }
    }
  }
  return required;
}

export function formatMissingVertexLocationFailure(
  loc: number,
  vertexEntryPoint: string,
): { readonly expected: string; readonly actual: string } {
  return {
    expected: STANDARD_MATERIAL_WGSL_ASSETS['material/standard/expected'].replaceAll(
      '__FX_TPL_0__',
      String(loc),
    ),
    actual: STANDARD_MATERIAL_WGSL_ASSETS['material/standard/actual']
      .replaceAll('__FX_TPL_0__', String(loc))
      .replaceAll('__FX_TPL_1__', String(vertexEntryPoint)),
  };
}

export interface CompactVsOutConfig {
  readonly structName?: string | undefined;
  readonly includeWorldPos?: boolean | undefined;
  readonly includeTangent?: boolean | undefined;
  readonly includeVertexColor?: boolean | undefined;
  readonly includeLocalPos?: boolean | undefined;
  readonly extraUvPairs?: 0 | 1 | 2 | 3 | undefined;
  readonly includeVelocityClipDelta?: boolean | undefined;
}

export function computeCompactVsOutVaryingCount(cfg: CompactVsOutConfig = {}): number {
  let count = 3;
  if (cfg.includeWorldPos === true) count += 1;
  if (cfg.includeTangent === true) count += 1;
  if (cfg.includeVertexColor === true) count += 1;
  if (cfg.includeLocalPos === true) count += 1;
  count += cfg.extraUvPairs ?? 0;
  if (cfg.includeVelocityClipDelta === true) count += 1;
  return count;
}

export function buildCompactVsOutStructWgsl(cfg: CompactVsOutConfig = {}): string {
  const count = computeCompactVsOutVaryingCount(cfg);
  if (count > 14) {
    throw new RangeError(`Compact VsOut varying count ${count} exceeds WebGL2 14-varying cap`);
  }
  const name = cfg.structName ?? 'CompactVsOut';
  const lines: string[] = [
    `struct ${name} {`,
    '  @builtin(position) @invariant clip: vec4<f32>,',
    '  @location(0) world_n_fog: vec4<f32>,',
    '  @location(1) @interpolate(flat) obj_meta: vec4<u32>,',
    '  @location(2) uv_pair0: vec4<f32>,',
  ];
  let loc = 3;
  if (cfg.includeWorldPos === true) {
    lines.push(
      STANDARD_MATERIAL_WGSL_ASSETS['material/standard/loc-world-pos'].replaceAll(
        '__FX_TPL_0__',
        String(loc++),
      ),
    );
  }
  if (cfg.includeTangent === true) {
    lines.push(
      STANDARD_MATERIAL_WGSL_ASSETS['material/standard/loc-build-compact-vs-out-struct'].replaceAll(
        '__FX_TPL_0__',
        String(loc++),
      ),
    );
  }
  if (cfg.includeVertexColor === true) {
    lines.push(
      STANDARD_MATERIAL_WGSL_ASSETS['material/standard/build-compact-vs-out-struct'].replaceAll(
        '__FX_TPL_0__',
        String(loc++),
      ),
    );
  }
  if (cfg.includeLocalPos === true) {
    lines.push(
      STANDARD_MATERIAL_WGSL_ASSETS['material/standard/vs-out-local-pos'].replaceAll(
        '__FX_TPL_0__',
        String(loc++),
      ),
    );
  }
  const extraUvs = cfg.extraUvPairs ?? 0;
  for (let i = 1; i <= extraUvs; i++) {
    lines.push(
      STANDARD_MATERIAL_WGSL_ASSETS['material/standard/extra-uvs-build-compact-vs-out-struct']
        .replaceAll('__FX_TPL_0__', String(loc++))
        .replaceAll('__FX_TPL_1__', String(i)),
    );
  }
  if (cfg.includeVelocityClipDelta === true) {
    lines.push(
      STANDARD_MATERIAL_WGSL_ASSETS['material/standard/extra-uvs-velocity'].replaceAll(
        '__FX_TPL_0__',
        String(loc++),
      ),
    );
  }
  lines.push('};');
  return lines.join('\n');
}

export function buildTangentFrame32VertexDecodeWgsl(): string {
  return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/reconstruct-world-bitangent'].replaceAll(
    '__FX_TPL_0__',
    String(TANGENT_FRAME32_WGSL),
  );
}

export function buildCompressedSkinningVertexWgsl(jointArrayIdent = 'skin_joints'): string {
  return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/eval-compressed-skin-matrix']
    .replaceAll('__FX_TPL_0__', String(jointArrayIdent))
    .replaceAll('__FX_TPL_1__', String(jointArrayIdent))
    .replaceAll('__FX_TPL_2__', String(jointArrayIdent))
    .replaceAll('__FX_TPL_3__', String(jointArrayIdent));
}

const FSD_FULLSCREEN_TRIANGLE_WGSL =
  FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/fsd-fullscreen-triangle'];
const FSD_DEPTH_SURFACE_RECONSTRUCT_WGSL =
  FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/fsd-depth-surface-reconstruct'];

export const WGSL_FORWARD_CONTACT_SHADOW = /*#__PURE__*/ (() =>
  FORWARD_CONTACT_SHADOW_TEMPLATE_WGSL.replaceAll(
    '__FX_TPL_0__',
    String(FSD_FULLSCREEN_TRIANGLE_WGSL),
  )
    .replaceAll('__FX_TPL_1__', String(FSD_DEPTH_SURFACE_RECONSTRUCT_WGSL))
    .replaceAll('__FX_TPL_2__', String(CAPSULE_SHADOW_WGSL)))();

export const WGSL_FORWARD_SCREEN_COMPOSE = /*#__PURE__*/ (() =>
  FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/compose'].replaceAll(
    '__FX_TPL_0__',
    String(FSD_FULLSCREEN_TRIANGLE_WGSL),
  ))();

export const WGSL_FORWARD_SCREEN_DATA_BASEPASS_HELPERS =
  FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/data-basepass-helpers'];
