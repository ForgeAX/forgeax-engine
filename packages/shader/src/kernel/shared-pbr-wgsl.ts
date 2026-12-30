import { CLOUD_SHADOW_WGSL } from '../embedded/cloud-shadow.js';
import { HEIGHT_FOG_INTEGRAL_WGSL } from '../embedded/core.js';
import {
  composeWgslModules,
  preprocessWgsl,
  preprocessWgslDefines,
} from '../wgsl-slice-helpers.js';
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
  KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_DISABLED_WGSL,
  KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_ONLY_WGSL,
  KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_WGSL,
  KERNEL_LTC_CORE_WGSL,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL,
  KERNEL_VIEW_DYNAMIC_GI_OPAQUE_GI_BIT,
  KERNEL_VIEW_DYNAMIC_GI_OPAQUE_REFL_BIT,
  KERNEL_VIEW_DYNAMIC_GI_TRANSLUCENCY_GI_BIT,
  KERNEL_VIEW_DYNAMIC_GI_TRANSLUCENCY_SSR_BIT,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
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
  KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_DISABLED_WGSL,
  KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_ONLY_WGSL,
  KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_WGSL,
  KERNEL_LTC_CORE_WGSL,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL,
  KERNEL_VIEW_DYNAMIC_GI_OPAQUE_GI_BIT,
  KERNEL_VIEW_DYNAMIC_GI_OPAQUE_REFL_BIT,
  KERNEL_VIEW_DYNAMIC_GI_TRANSLUCENCY_GI_BIT,
  KERNEL_VIEW_DYNAMIC_GI_TRANSLUCENCY_SSR_BIT,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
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

export const KERNEL_FULLSCREEN_TRIANGLE = /*#__PURE__*/ composeWgslModules([
  KERNEL_FULLSCREEN_OUTPUT,
  KERNEL_FULLSCREEN_VERTEX,
]);

export const KERNEL_STANDARD_VIEW_UNIFORM =
  PBR_SHARED_WGSL_ASSETS['pbr/shared/standard-view-uniform'];

export function kernelWgslInlineSsrHelper(samplerIdent: string): string {
  return preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/ssr-linear-depth'], {
    macros: { KERNEL_SSR_HISTORY_SAMPLER: samplerIdent },
  });
}

export const KERNEL_WGSL_DIRECT_OUTPUT_ENCODE = /*#__PURE__*/ composeWgslModules([
  STANDARD_TONEMAP_CORE_WGSL,
  PBR_SHARED_WGSL_ASSETS['pbr/shared/direct-output-encode'],
]);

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

const KERNEL_PBR_BINDINGS_BODY = /*#__PURE__*/ composeWgslModules([
  KERNEL_SCENE_OBJECT,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  PBR_SHARED_WGSL_ASSETS['pbr/shared/bindings-body'],
]);

const KERNEL_POINT_SHADOW_BINDING = PBR_SHARED_WGSL_ASSETS['pbr/shared/point-shadow-binding'];

const KERNEL_SKIN_BINDING = PBR_SHARED_WGSL_ASSETS['pbr/shared/skin-binding'];

export function kernelPbrBindings(
  skinned: boolean,
  extraVec4Count?: number,
  pointShadow = true,
): string {
  const matStruct =
    extraVec4Count !== undefined && extraVec4Count > 0
      ? preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/mat-struct'], {
          macros: { KERNEL_MATERIAL_EXTRA_VEC4_COUNT: extraVec4Count },
        })
      : KERNEL_STANDARD_MATERIAL_UNIFORM;
  return composeWgslModules([
    matStruct,
    KERNEL_PBR_BINDINGS_BODY,
    pointShadow && KERNEL_POINT_SHADOW_BINDING,
    skinned && KERNEL_SKIN_BINDING,
  ]);
}

export const KERNEL_STANDARD_TRANSMISSION_WGSL = '';

export function getKernelStandardTransmissionWgsl(): string {
  return getPhysicalMaterialWgsl().transmission ?? '';
}

export const KERNEL_REFLECTION_PROBE_ARRAY_WGSL = /*#__PURE__*/ composeWgslModules([
  PMREM_ARRAY_SAMPLING_WGSL,
  IBL_BOX_PROJECT_WGSL,
  PBR_SHARED_WGSL_ASSETS['pbr/shared/reflection-probe-array'],
]);

export const KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL =
  PBR_SHARED_WGSL_ASSETS['pbr/shared/reflection-probe-array-disabled'];

export const KERNEL_WGSL_PERTURB_NORMAL_ARB = /*#__PURE__*/ composeWgslModules([
  TBN_NORMAL_BUMP_WGSL,
  PBR_SHARED_WGSL_ASSETS['pbr/shared/perturb-normal-arb'],
]);

export const KERNEL_WGSL_IBL_MULTISCATTER = ENVIRONMENT_MULTI_SCATTERING_WGSL;

function buildKernelIblEnergyComp(unoccluded: boolean): string {
  return composeWgslModules([
    KERNEL_WGSL_IBL_MULTISCATTER,
    APPROXIMATE_DIRECT_DFG_WGSL,
    HORIZON_SPECULAR_OCCLUSION_WGSL,
    preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/ibl-energy-comp'], {
      defines: { KERNEL_IBL_UNOCCLUDED: unoccluded },
    }),
  ]);
}

export const KERNEL_WGSL_IBL_ENERGY_COMP = /*#__PURE__*/ buildKernelIblEnergyComp(false);
export const UNIFORM_UNOCCLUDED_IBL = /*#__PURE__*/ buildKernelIblEnergyComp(true);

export const KERNEL_WGSL_HDR_GUARD = PBR_SHARED_WGSL_ASSETS['pbr/shared/hdr-guard-sanitize-hdr'];

export const KERNEL_WGSL_PBR_BRDF_STANDARD = /*#__PURE__*/ composeWgslModules([
  BRDF_SUN_DISC_WGSL,
  EVAL_DISTANCE_ATTENUATION_WGSL,
  KERNEL_LTC_CORE_WGSL,
  preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/hdr-guard-d-ggx'], { defines: {} }),
]);

// Use the same isotropic evaluation as Standard. Only anisotropic
// materials require the extended distribution and visibility functions.
export function physicalBrdfWgsl(bits: number): string {
  const aniso = (bits & Layer.anisotropy) !== 0;
  const sheen = (bits & Layer.sheen) !== 0;
  const coat = (bits & Layer.clearcoat) !== 0;
  const irid = (bits & Layer.iridescence) !== 0;
  const hasPhysical = aniso || sheen || coat;
  if (!hasPhysical) {
    return composeWgslModules([
      irid && (getPhysicalMaterialWgsl().iridescence ?? ''),
      KERNEL_WGSL_PBR_BRDF_STANDARD,
    ]);
  }
  return composeWgslModules([
    irid && (getPhysicalMaterialWgsl().iridescence ?? ''),
    BRDF_SUN_DISC_WGSL,
    EVAL_DISTANCE_ATTENUATION_WGSL,
    KERNEL_LTC_CORE_WGSL,
    aniso && PBR_SHARED_WGSL_ASSETS['pbr/shared/brdf-anisotropy'],
    sheen && PBR_SHARED_WGSL_ASSETS['pbr/shared/brdf-sheen'],
    aniso && PBR_SHARED_WGSL_ASSETS['pbr/shared/brdf-extended'],
    sheen && PBR_SHARED_WGSL_ASSETS['pbr/shared/brdf-sheen-lighting'],
    preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/hdr-guard-d-ggx'], {
      defines: {
        KERNEL_BRDF_PHYSICAL: true,
        KERNEL_BRDF_ANISOTROPY: aniso,
        KERNEL_BRDF_SHEEN: sheen,
        KERNEL_BRDF_CLEARCOAT: coat,
      },
    }),
  ]);
}
export const KERNEL_WGSL_PBR_BRDF = /*#__PURE__*/ physicalBrdfWgsl(-1);

export function kernelWgslTransformUv(matUniform: string, fnName = 'transform_mat_uv'): string {
  return preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/fx-tpl-0'], {
    macros: {
      KERNEL_TRANSFORM_UV_FN: fnName,
      KERNEL_TRANSFORM_UV_UNIFORM: matUniform,
    },
  });
}

export function kernelWgslApplyFog(
  viewUniform: string,
  fnName = 'apply_view_fog',
  hasViewMat = false,
): string {
  return composeWgslModules([
    HEIGHT_FOG_INTEGRAL_WGSL,
    preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/dist'], {
      defines: {
        KERNEL_FOG_MIRROR_ORIGIN: viewUniform === 'u_view',
        KERNEL_FOG_HAS_VIEW_MAT: hasViewMat,
      },
      macros: {
        KERNEL_FOG_FN: fnName,
        KERNEL_FOG_VIEW_UNIFORM: viewUniform,
      },
    }),
  ]);
}

export function kernelWgslApplyTransparentAerial(viewUniform: string, fnName: string): string {
  return preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/pvt-expr'], {
    defines: { KERNEL_AERIAL_SUBSURFACE_PVT: viewUniform === 'u_view' },
    macros: {
      KERNEL_AERIAL_SPHERE_HIT_FN: `${fnName}_sphere_hit`,
      KERNEL_AERIAL_SEG_INT_FN: `${fnName}_seg_int`,
      KERNEL_AERIAL_FN: fnName,
      KERNEL_AERIAL_VIEW_UNIFORM: viewUniform,
    },
  });
}

export const KERNEL_SKIN_INPUTS = PBR_SHARED_WGSL_ASSETS['pbr/shared/skin-inputs'];

export const KERNEL_SKIN_MATRIX = /*#__PURE__*/ preprocessWgsl(
  PBR_SHARED_WGSL_ASSETS['pbr/shared/skin-matrix'],
  {
    macros: {
      KERNEL_SKIN_DUAL_QUAT_STMT: skinDualQuaternionWgsl(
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
    },
  },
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
  return preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/tangent-block-vs-out'], {
    defines: {
      KERNEL_VS_HAS_UV: uv,
      KERNEL_VS_HAS_TANGENT: tangent,
      KERNEL_VS_WITH_VERTEX_COLOR: withVertexColor,
      KERNEL_VS_HAS_VCOLOR_OUT: color,
      KERNEL_VS_SKINNED: skinned,
      KERNEL_VS_WITH_VERTEX_INDEX: withVertexIndex,
    },
    macros: {
      KERNEL_VS_MODEL_MAT: skinned ? 'skin_mat' : 'obj.world',
      ...(skinned ? { KERNEL_SKIN_MATRIX_STMT: KERNEL_SKIN_MATRIX } : {}),
    },
  });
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
  /** Include PBR BRDF helpers (default `true`). Set `false` for shadow-projection-only shaders. */
  readonly includeBrdf?: boolean | undefined;
  /** Include default light-function fallback helper (default `true`). */
  readonly includeLightFunctionFallback?: boolean | undefined;
}

export function kernelPbrLighting(
  compare: 'textureSampleCompareLevel' | 'textureSampleCompare',
  options?: KernelPbrLightingOptions,
): string {
  const includeBrdf = options?.includeBrdf !== false;
  const includeFallback = options?.includeLightFunctionFallback !== false;
  const brdfWgsl = !includeBrdf
    ? ''
    : options?.standardPbrOnly === true
      ? KERNEL_WGSL_PBR_BRDF_STANDARD
      : physicalBrdfWgsl(-1);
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
    return composeWgslModules([
      includeFallback && KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL,
      typedShadows,
      brdfWgsl,
      ltcWgsl,
      solarWgsl,
    ]);
  }
  const useCompareLevel = compare === 'textureSampleCompareLevel';
  const solarCore = preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/solar'], {
    defines: { KERNEL_SHADOW_COMPARE_LEVEL: useCompareLevel },
    macros: { KERNEL_SHADOW_COMPARE_FN: compare },
  });
  return composeWgslModules([
    includeFallback && KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL,
    PBR_SHARED_WGSL_ASSETS['pbr/shared/lighting-channels-match'],
    DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL,
    useCompareLevel && PBR_SHARED_WGSL_ASSETS['pbr/shared/shadow-dir-point-compare'],
    directionalCascadeReceiver(options?.passShadowFilter),
    solarCore,
    brdfWgsl,
  ]);
}

function buildKernelPunctualShadowWgsl(typedShadowArrays: boolean): string {
  return preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/spot-call'], {
    defines: { KERNEL_TYPED_SHADOW_ARRAYS: typedShadowArrays },
  });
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
  /** Compile-time `#ifdef` defines controlling ShadingModel direct-lighting hooks. */
  readonly shadingModelDefines?: ReadonlySet<string> | undefined;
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
  ltcLuts: boolean,
  standardPbrOnly = false,
  localShadows = false,
  typedShadowArrays = false,
): string {
  return preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/rect-call'], {
    defines: {
      KERNEL_RECT_LTC_LUTS: ltcLuts,
      KERNEL_RECT_STANDARD_PBR_ONLY: standardPbrOnly,
      KERNEL_RECT_LOCAL_SHADOWS: localShadows,
      KERNEL_TYPED_SHADOW_ARRAYS: typedShadowArrays,
    },
  });
}

function buildKernelDirShadowBranchWgsl(
  localShadows: boolean,
  physical: boolean,
  extendedLights: boolean,
  forwardScreenMode: KernelForwardScreenMode,
): string {
  const extendedPhysical = physical && extendedLights;
  const legacyContact =
    PBR_SHARED_WGSL_ASSETS['pbr/shared/legacy-contact-build-kernel-dir-shadow-branch'];
  if (!localShadows) {
    return preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/legacy-contact-world-pos'], {
      defines: { KERNEL_LEGACY_CONTACT: extendedPhysical },
      ...(extendedPhysical ? { macros: { KERNEL_LEGACY_CONTACT_STMT: legacyContact } } : {}),
    });
  }
  const routeNoneExtended = forwardScreenMode === 'none' && extendedPhysical;
  return preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/contact-block'], {
    defines: {
      KERNEL_FSD_ROUTE_A: forwardScreenMode === 'route-a',
      KERNEL_FSD_ROUTE_B: forwardScreenMode === 'route-b',
      KERNEL_EXTENDED_PHYSICAL: routeNoneExtended,
      KERNEL_VSM_PROJECTED_FALLBACK: routeNoneExtended,
    },
    ...(routeNoneExtended
      ? {
          macros: {
            KERNEL_SIMPLE_VIEW_FLAG: '/*__FX_SIMPLE_VIEW__*/false',
            KERNEL_VSM_PROJECTED_SHADOW_BIT: `${KERNEL_VIEW_VSM_PROJECTED_SHADOW_BIT}u`,
            KERNEL_LEGACY_CONTACT_STMT: legacyContact,
          },
        }
      : {}),
  });
}

/**
 * Opens the loop over the lights that can reach `position`, declaring `index` and `light`.
 * The body may `continue`; the caller closes the loop with `}`. Lights without a finite range
 * come first in light-table order, then local lights in tree order.
 */
export function kernelLightWalkOpen(index: string, light: string, position: string): string {
  const node = `${index}_node`;
  return preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/light-walk-open'], {
    macros: {
      KERNEL_WALK_NEXT: `${index}_next`,
      KERNEL_WALK_AT: `${index}_at`,
      KERNEL_WALK_NODE: node,
      KERNEL_WALK_IN: `${node}_in`,
      KERNEL_WALK_POSITION: position,
      KERNEL_WALK_INDEX: index,
      KERNEL_WALK_LIGHT: light,
    },
  });
}

/** Route all scene-indexed forward materials through the same view spans. */
export function kernelForwardLightTraversal(
  directional: string,
  local: string,
  passLighting = false,
): string {
  return preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/world-pos'], {
    defines: { KERNEL_TRAVERSAL_PASS_LIGHTING: passLighting },
    macros: {
      ...(passLighting
        ? {
            KERNEL_TRAVERSAL_PASS_LIGHTING_EXPR: FORWARD_PASS_LIGHTING_WGSL,
            KERNEL_FORWARD_PRIMARY_ONLY: `${FORWARD_PRIMARY_ONLY}u`,
            KERNEL_FORWARD_NO_EXTRA_DIRECTIONALS: `${FORWARD_NO_EXTRA_DIRECTIONALS}u`,
            KERNEL_FORWARD_NO_LOCALS: `${FORWARD_NO_LOCALS}u`,
          }
        : {}),
      KERNEL_TRAVERSAL_DIRECTIONAL_BODY: directional,
      KERNEL_TRAVERSAL_LOCAL_BODY: local,
    },
  });
}

const EMPTY_WGSL_DEFINES: ReadonlySet<string> = new Set();

// The geometry and normal inputs have been sampled by the material fragment.
function selectKernelPbrBrdfWgsl(
  physical: boolean,
  standardPbrOnly: boolean,
  shadingModelDefines: ReadonlySet<string> = EMPTY_WGSL_DEFINES,
): { readonly physicalSetup: string; readonly brdfCall: string } {
  if (!physical) {
    return {
      physicalSetup: `  let f0 = mix(vec3<f32>(0.04), base, metallic);`,
      brdfCall: `eval_pbr_brdf(n, v, l, base, f0, 1.0, roughness, metallic, ndotv)`,
    };
  }
  if (standardPbrOnly) {
    return {
      physicalSetup: preprocessWgslDefines(
        PBR_SHARED_WGSL_ASSETS['pbr/shared/physical-setup-standard'],
        shadingModelDefines,
      ),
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
  return preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/forward-directional'], {
    defines: {
      KERNEL_DIRECTION_KIND: Boolean(options?.directDeltaWgsl),
      KERNEL_EXTENDED_LIGHTS: extendedLights,
      KERNEL_ALLOW_BACKLIT_DIRECT: allowBacklitDirectLighting,
      KERNEL_SOLAR_TRANSMITTANCE: solarTransmittance,
    },
    macros: {
      KERNEL_DIR_SHADOW_BRANCH_STMT: dirShadowBranch,
      KERNEL_DIRECT_RADIANCE_STMT: radiance,
      ...(solarTransmittance
        ? { KERNEL_SOLAR_TRANSMITTANCE_BIT: `${KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE}u` }
        : {}),
    },
  });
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
  const physicalExtended = physical && extendedLights;
  return preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/forward-local'], {
    defines: {
      KERNEL_EXTENDED_LIGHTS: extendedLights,
      KERNEL_PHYSICAL_EXTENDED_LIGHTS: physicalExtended,
      KERNEL_ALLOW_BACKLIT_DIRECT: allowBacklitDirectLighting,
      KERNEL_LOCAL_SHADOWS: localShadows,
    },
    macros: {
      ...(physicalExtended
        ? {
            KERNEL_RECT_AREA_BRANCH_STMT: buildKernelRectAreaBranchWgsl(
              ltcLuts,
              standardPbrOnly,
              localShadows,
              typedShadowArrays,
            ),
          }
        : {}),
      ...(localShadows
        ? { KERNEL_PUNCTUAL_SHADOW_STMT: buildKernelPunctualShadowWgsl(typedShadowArrays) }
        : {}),
      KERNEL_LOCAL_RADIANCE_STMT: `${options?.projectedLocalShadow ?? ''}${radiance}`,
    },
  });
  // Screen-space projection also has a tree-only entry without a view grid.
}

function buildDirectRadianceWgsl(
  evaluation: string,
  directDelta: string,
  smDefines: ReadonlySet<string>,
  branchMacro: 'KERNEL_SM_DIR_LIGHT' | 'KERNEL_SM_LOCAL_LIGHT',
): string {
  const defines = new Set<string>();
  if (smDefines.has(branchMacro)) defines.add(branchMacro);
  if (directDelta.length > 0) defines.add('KERNEL_HAS_DIRECT_DELTA');
  return preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/direct-radiance'], {
    defines,
    macros: {
      KERNEL_DIRECT_EVAL_STMT: evaluation,
      ...(directDelta.length > 0 ? { KERNEL_DIRECT_DELTA_STMT: directDelta } : {}),
    },
  });
}

function buildDirShadowSetupDefines(
  smDefines: ReadonlySet<string>,
  flags: {
    readonly separateSheen: boolean;
    readonly guardDirect: boolean;
    readonly localShadows: boolean;
    readonly physical: boolean;
    readonly physicalExtended: boolean;
    readonly hasPreLoop: boolean;
  },
): Set<string> {
  const defines = new Set<string>(smDefines);
  if (flags.separateSheen) defines.add('KERNEL_SEPARATE_SHEEN');
  if (flags.guardDirect) defines.add('KERNEL_GUARD_DIRECT');
  if (flags.localShadows) defines.add('KERNEL_LOCAL_SHADOWS');
  if (flags.physical) defines.add('KERNEL_PHYSICAL');
  if (flags.physicalExtended) defines.add('KERNEL_PHYSICAL_EXTENDED_LIGHTS');
  if (flags.hasPreLoop) defines.add('KERNEL_HAS_PRE_LOOP');
  return defines;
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
  const smDefines = options?.shadingModelDefines ?? EMPTY_WGSL_DEFINES;
  const { physicalSetup, brdfCall } = selectKernelPbrBrdfWgsl(physical, standardPbrOnly, smDefines);
  // Reuse the input to mix. Undoing it loses precision for near-metals.
  const precompPhysical = physical
    ? preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/precomp-physical'], {
        defines: {
          KERNEL_STANDARD_PBR_ONLY: standardPbrOnly,
          KERNEL_MIXED_F0_OVERRIDE: options?.mixedF0Override === true,
        },
      })
    : '';
  const passLighting = clustered && options?.passLighting === true;
  const evaluation = options?.separateSheen
    ? CORE_WGSL_ASSETS['core/clearcoat']
    : `      direct = direct + ${brdfCall} * radiance;`;
  const directDelta = options?.directDeltaWgsl ?? '';
  const baseInputs = {
    localShadows,
    extendedLights,
    physical,
    options,
    allowBacklitDirectLighting,
    standardPbrOnly,
  };
  const directional = forwardDirectionalContribution({
    ...baseInputs,
    radiance: buildDirectRadianceWgsl(evaluation, directDelta, smDefines, 'KERNEL_SM_DIR_LIGHT'),
  });
  const local = forwardLocalContribution({
    ...baseInputs,
    radiance: buildDirectRadianceWgsl(evaluation, directDelta, smDefines, 'KERNEL_SM_LOCAL_LIGHT'),
  });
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
  const preLoopWgsl = options?.preLoopWgsl ?? '';
  return preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/dir-shadow-setup'], {
    defines: buildDirShadowSetupDefines(smDefines, {
      separateSheen: options?.separateSheen === true,
      guardDirect,
      localShadows,
      physical,
      physicalExtended: physical && extendedLights,
      hasPreLoop: preLoopWgsl.length > 0,
    }),
    macros: {
      KERNEL_VIEW_FLAG_IS_ORTHO_BIT: `${KERNEL_VIEW_FLAG_IS_ORTHO}u`,
      KERNEL_PHYSICAL_SETUP_STMT: physicalSetup,
      ...(physical ? { KERNEL_PRECOMP_PHYSICAL_STMT: precompPhysical } : {}),
      ...(preLoopWgsl.length > 0 ? { KERNEL_PRE_LOOP_STMT: preLoopWgsl } : {}),
      KERNEL_DIRECT_ACCUMULATION_STMT: accumulation,
    },
  });
}

export const KERNEL_SHADOW_CASTER_PROJECT = /*#__PURE__*/ composeWgslModules([
  DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL,
  PBR_SHARED_WGSL_ASSETS['pbr/shared/shadow-caster-project'],
]);

function kernelShadowShader(
  skinned: boolean,
  matrixField: 'light_vp' | 'view_proj' = 'light_vp',
): string {
  const isShadow = matrixField === 'light_vp';
  return composeWgslModules([
    KERNEL_SCENE_OBJECT,
    skinned && KERNEL_SKIN_BINDING,
    isShadow && KERNEL_SHADOW_CASTER_PROJECT,
    preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/is-shadow'], {
      defines: {
        KERNEL_SHADOW_CASTER: isShadow,
        KERNEL_SKINNED: skinned,
      },
      ...(skinned ? { macros: { KERNEL_SKIN_MATRIX_STMT: KERNEL_SKIN_MATRIX } } : {}),
    }),
  ]);
}

export const WGSL_KERNEL_SHADOW_DEPTH = /*#__PURE__*/ kernelShadowShader(false, 'light_vp');
export const WGSL_KERNEL_SHADOW_SKINNED = /*#__PURE__*/ kernelShadowShader(true, 'light_vp');
export const WGSL_KERNEL_DEPTH_PREPASS = /*#__PURE__*/ kernelShadowShader(false, 'view_proj');
export const WGSL_KERNEL_DEPTH_PREPASS_SKINNED = /*#__PURE__*/ kernelShadowShader(
  true,
  'view_proj',
);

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
  const template = masked
    ? PBR_SHARED_WGSL_ASSETS['pbr/shared/vs-shadow-fs-shadow-masked']
    : PBR_SHARED_WGSL_ASSETS['pbr/shared/vs-shadow-fallback-depth-uniform'];
  return composeWgslModules([
    skinBind,
    masked && kernelWgslTransformUv('u_depth', 'transform_mat_uv'),
    KERNEL_SHADOW_CASTER_PROJECT,
    preprocessWgsl(template, {
      defines: { KERNEL_FALLBACK_HAS_SKIN_IN: skinIn.length > 0 },
      macros: {
        ...(skinIn.length > 0 ? { KERNEL_FALLBACK_SKIN_IN_STMT: skinIn } : {}),
        KERNEL_FALLBACK_SKIN_MAT_STMT: skinMat,
      },
    }),
  ]);
}

export const WGSL_KERNEL_FALLBACK_DEPTH = /*#__PURE__*/ kernelFallbackDepthShader(false);
export const WGSL_KERNEL_FALLBACK_DEPTH_INSTANCED = /*#__PURE__*/ kernelFallbackDepthShader(
  false,
  true,
);
export const WGSL_KERNEL_FALLBACK_DEPTH_SKINNED = /*#__PURE__*/ kernelFallbackDepthShader(true);
export const WGSL_KERNEL_FALLBACK_DEPTH_MASKED = /*#__PURE__*/ kernelFallbackDepthShader(
  false,
  false,
  true,
);
export const WGSL_KERNEL_FALLBACK_DEPTH_MASKED_SKINNED = /*#__PURE__*/ kernelFallbackDepthShader(
  true,
  false,
  true,
);

export const WGSL_KERNEL_CONTACT_SHADOW_MASK = /*#__PURE__*/ composeWgslModules([
  KERNEL_FULLSCREEN_TRIANGLE,
  PBR_SHARED_WGSL_ASSETS['pbr/shared/contact-shadow-mask'],
]);

function kernelShadowMaskedShader(skinned: boolean): string {
  return composeWgslModules([
    KERNEL_STANDARD_MATERIAL_UNIFORM,
    KERNEL_SCENE_OBJECT,
    skinned && KERNEL_SKIN_BINDING,
    kernelWgslTransformUv('u_mat', 'transform_mat_uv'),
    KERNEL_SHADOW_CASTER_PROJECT,
    ALPHA_HASH_WGSL,
    KERNEL_MATERIAL_CLIP_HELPER,
    preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/vs-shadow-shadow-view-uniform'], {
      defines: { KERNEL_SKINNED: skinned },
      ...(skinned ? { macros: { KERNEL_SKIN_MATRIX_STMT: KERNEL_SKIN_MATRIX } } : {}),
    }),
  ]);
}

/** Texture-only caster used by the Three adapter when shadow culling differs from surface culling. */
export function buildKernelUnbiasedShadowCullWgsl(skinned: boolean, alphaMap: boolean): string {
  return composeWgslModules([
    skinned && KERNEL_SKIN_BINDING,
    preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/vs-shadow-fs-shadow'], {
      defines: {
        KERNEL_SKINNED: skinned,
        KERNEL_UNBIASED_ALPHA_MAP: alphaMap,
      },
    }),
  ]);
}

export const WGSL_KERNEL_SHADOW_MASKED = /*#__PURE__*/ kernelShadowMaskedShader(false);
export const WGSL_KERNEL_SHADOW_MASKED_SKINNED = /*#__PURE__*/ kernelShadowMaskedShader(true);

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
    ? preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/rigid-surface-alpha'], {
        macros: {
          KERNEL_DEPTH_FRAME_TIME:
            coverage.timeSlot === undefined ? '0.0' : `u_mat.extra[${coverage.timeSlot}].x`,
          KERNEL_DEPTH_MIP_BIAS: isShadowProjection
            ? '0.0'
            : 'clamp(bitcast<f32>(u_view.view_flags.z), -16.0, 15.99)',
        },
      })
    : preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/depth-material-alpha'], {
        macros: { KERNEL_DEPTH_TINT_ALPHA: isShadowProjection ? 'in.alpha_mul' : 'in.tint_a' },
      });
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
      ? preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/mat-struct'], {
          macros: { KERNEL_MATERIAL_EXTRA_VEC4_COUNT: extraVec4Count },
        })
      : KERNEL_STANDARD_MATERIAL_UNIFORM;
  const hasVsDeform = vsDeformWgsl !== undefined && vsDeformWgsl.length > 0;
  const body = preprocessWgsl(
    composeCustomDepthCoverage(
      PBR_SHARED_WGSL_ASSETS['pbr/shared/deform-block'],
      'shadow',
      options.surfaceCoverage,
    ),
    {
      defines: {
        KERNEL_SKINNED: skinned,
        KERNEL_HAS_VS_DEFORM: hasVsDeform,
      },
      macros: {
        ...(skinned ? { KERNEL_SKIN_MATRIX_STMT: KERNEL_SKIN_MATRIX } : {}),
        ...(hasVsDeform ? { KERNEL_VS_DEFORM_STMT: vsDeformWgsl } : {}),
      },
    },
  );
  return composeWgslModules([
    matStruct,
    KERNEL_SCENE_OBJECT,
    extraGroup1BindingsWgsl,
    skinned && KERNEL_SKIN_BINDING,
    helperWgsl,
    kernelWgslTransformUv('u_mat', 'transform_mat_uv'),
    KERNEL_SHADOW_CASTER_PROJECT,
    ALPHA_HASH_WGSL,
    KERNEL_MATERIAL_CLIP_HELPER,
    body,
  ]);
}

export const WGSL_KERNEL_SKYBOX = /*#__PURE__*/ composeWgslModules([
  KERNEL_WGSL_DIRECT_OUTPUT_ENCODE,
  PBR_SHARED_WGSL_ASSETS['pbr/shared/skybox'],
]);

/** The portable shader requests mip zero inside its non-uniform edge branch. */
export function kernelFxaaShader(fixedMip: boolean): string {
  return composeWgslModules([
    KERNEL_FULLSCREEN_TRIANGLE,
    preprocessWgsl(PBR_SHARED_WGSL_ASSETS['pbr/shared/sample'], {
      defines: { KERNEL_FXAA_FIXED_MIP: fixedMip },
    }),
  ]);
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
  const solarMod = options.solar?.modulate ?? '';
  const directional = preprocessWgsl(CORE_WGSL_ASSETS['core/passes/uniform-directional'], {
    defines: {
      KERNEL_UNIFORM_CONTACT: options.contact,
      KERNEL_UNIFORM_SOLAR: solarMod.length > 0,
    },
    macros: {
      ...(solarMod.length > 0 ? { KERNEL_UNIFORM_SOLAR_MOD_STMT: solarMod } : {}),
      KERNEL_UNIFORM_BRDF_EXPR: options.brdf,
    },
  });
  const local = options.locals
    ? preprocessWgsl(CORE_WGSL_ASSETS['core/passes/uniform-local'], {
        macros: {
          KERNEL_UNIFORM_LTC_STMT: options.ltc,
          KERNEL_UNIFORM_BRDF_EXPR: options.brdf,
        },
      })
    : '';
  const extra = options.extraDirectionals
    ? preprocessWgsl(CORE_WGSL_ASSETS['core/passes/uniform-extra-directionals'], {
        macros: { KERNEL_UNIFORM_DIRECTIONAL_BODY: directional },
      })
    : '';
  return preprocessWgsl(CORE_WGSL_ASSETS['core/passes/uniform-direct'], {
    defines: {
      KERNEL_UNIFORM_LOCALS: options.locals,
      KERNEL_UNIFORM_EXTRA_DIRECTIONALS: options.extraDirectionals,
    },
    macros: {
      KERNEL_UNIFORM_DIRECTIONAL_BODY: directional,
      ...(options.extraDirectionals ? { KERNEL_UNIFORM_EXTRA_DIRECTIONALS_STMT: extra } : {}),
      ...(options.locals ? { KERNEL_UNIFORM_LOCAL_BODY: local } : {}),
    },
  });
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
    expected: preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/expected'], {
      macros: { KERNEL_VERTEX_LOCATION: loc },
    }),
    actual: preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/actual'], {
      macros: {
        KERNEL_VERTEX_LOCATION: loc,
        KERNEL_VERTEX_ENTRY_POINT: vertexEntryPoint,
      },
    }),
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
      preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/loc-world-pos'], {
        macros: { KERNEL_VERTEX_LOCATION: loc++ },
      }),
    );
  }
  if (cfg.includeTangent === true) {
    lines.push(
      preprocessWgsl(
        STANDARD_MATERIAL_WGSL_ASSETS['material/standard/loc-build-compact-vs-out-struct'],
        { macros: { KERNEL_VERTEX_LOCATION: loc++ } },
      ),
    );
  }
  if (cfg.includeVertexColor === true) {
    lines.push(
      preprocessWgsl(
        STANDARD_MATERIAL_WGSL_ASSETS['material/standard/build-compact-vs-out-struct'],
        { macros: { KERNEL_VERTEX_LOCATION: loc++ } },
      ),
    );
  }
  if (cfg.includeLocalPos === true) {
    lines.push(
      preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/vs-out-local-pos'], {
        macros: { KERNEL_VERTEX_LOCATION: loc++ },
      }),
    );
  }
  const extraUvs = cfg.extraUvPairs ?? 0;
  for (let i = 1; i <= extraUvs; i++) {
    lines.push(
      preprocessWgsl(
        STANDARD_MATERIAL_WGSL_ASSETS['material/standard/extra-uvs-build-compact-vs-out-struct'],
        {
          macros: {
            KERNEL_VERTEX_LOCATION: loc++,
            KERNEL_UV_PAIR_FIELD: `uv_pair${i}`,
          },
        },
      ),
    );
  }
  if (cfg.includeVelocityClipDelta === true) {
    lines.push(
      preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/extra-uvs-velocity'], {
        macros: { KERNEL_VERTEX_LOCATION: loc++ },
      }),
    );
  }
  lines.push('};');
  return lines.join('\n');
}

export function buildTangentFrame32VertexDecodeWgsl(): string {
  return composeWgslModules([
    TANGENT_FRAME32_WGSL,
    STANDARD_MATERIAL_WGSL_ASSETS['material/standard/reconstruct-world-bitangent'],
  ]);
}

export function buildCompressedSkinningVertexWgsl(jointArrayIdent = 'skin_joints'): string {
  return preprocessWgsl(
    STANDARD_MATERIAL_WGSL_ASSETS['material/standard/eval-compressed-skin-matrix'],
    { macros: { KERNEL_COMPRESSED_SKIN_JOINTS: jointArrayIdent } },
  );
}

const FSD_FULLSCREEN_TRIANGLE_WGSL =
  FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/fsd-fullscreen-triangle'];
const FSD_DEPTH_SURFACE_RECONSTRUCT_WGSL =
  FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/fsd-depth-surface-reconstruct'];

export const WGSL_FORWARD_CONTACT_SHADOW = /*#__PURE__*/ composeWgslModules([
  FSD_FULLSCREEN_TRIANGLE_WGSL,
  FSD_DEPTH_SURFACE_RECONSTRUCT_WGSL,
  CAPSULE_SHADOW_WGSL,
  FORWARD_CONTACT_SHADOW_TEMPLATE_WGSL,
]);

export const WGSL_FORWARD_SCREEN_COMPOSE = /*#__PURE__*/ composeWgslModules([
  FSD_FULLSCREEN_TRIANGLE_WGSL,
  FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/compose'],
]);

export const WGSL_FORWARD_SCREEN_DATA_BASEPASS_HELPERS =
  FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/data-basepass-helpers'];
