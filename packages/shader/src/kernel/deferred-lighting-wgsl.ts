import { composeWgslModules } from '../wgsl-slice-helpers.js';
import { DEFERRED_LIGHTING_WGSL_ASSETS } from './wgsl-slices/deferred-lighting.js';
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
  getPhysicalMaterialWgsl,
  STANDARD_GBUFFER_WGSL,
} from './shader-deps.js';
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
} from './shared-pbr-wgsl.js';

const DEFERRED_STANDARD_GBUFFER_WGSL = /*#__PURE__*/ (() =>
  STANDARD_GBUFFER_WGSL.replace(/^\s*#define_import_path\s+[^\n]*\n?/, ''))();

export interface KernelDeferredLightingOptions {
  readonly directionalShadow?: 'virtual' | 'cascaded' | undefined;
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
  /**
   * Path A unbatched single-light mode: reads `light_index` from `@builtin(instance_index)`,
   * multiplies light modulation by the full-resolution screen-space Light Function mask bound at
   * `@group(1) @binding(6)` (`t_screen_ao`), skips IBL/indirect lighting, and outputs direct light additively.
   */
  readonly singleLightScreenMask?: boolean | undefined;
  /** Optional custom fragment entry point override. */
  readonly fragmentEntryPoint?: string | undefined;
  /** Optional explicit preintegrated skin WGSL override (defaults to registered physical extension). */
  readonly preintegratedSkinWgsl?: string | undefined;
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
  overrideEntry?: string,
): DeferredOutputSignature {
  const entryName = resolveDeferredEntryName(withReflections, withSubsurface, overrideEntry);

  if (withReflections && withSubsurface) {
    return {
      entryName,
      returnType: 'DeferredLightingReflSssOut',
      zeroReturn:
        'DeferredLightingReflSssOut(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0))',
      outStruct:
        DEFERRED_LIGHTING_WGSL_ASSETS[
          'lighting/deferred/out-struct-deferred-lighting-refl-sss-out'
        ],
      finalReturn: DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/final-return-subsurface'],
    };
  }
  if (withSubsurface) {
    return {
      entryName,
      returnType: 'DeferredLightingSssOut',
      zeroReturn: 'DeferredLightingSssOut(vec4<f32>(0.0), vec4<f32>(0.0))',
      outStruct:
        DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/out-struct-deferred-lighting-sss-out'],
      finalReturn: DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/final-return-world-pos'],
    };
  }
  if (withReflections) {
    return {
      entryName,
      returnType: 'DeferredLightingReflOut',
      zeroReturn: 'DeferredLightingReflOut(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0))',
      outStruct:
        DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/out-struct-deferred-lighting-refl-out'],
      finalReturn:
        DEFERRED_LIGHTING_WGSL_ASSETS[
          'lighting/deferred/final-return-build-deferred-output-signature'
        ],
    };
  }
  return {
    entryName,
    returnType: '@location(0) vec4<f32>',
    zeroReturn: 'vec4<f32>(0.0)',
    outStruct: '',
    finalReturn: DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/final-return-deferred-lighting'],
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
  const singleLightScreenMask = options.singleLightScreenMask === true;
  const virtualShadow = options.directionalShadow === 'virtual';

  const sig = buildDeferredOutputSignature(
    withReflections,
    withSubsurface,
    options.fragmentEntryPoint,
  );
  const pbrLighting = kernelPbrLighting('textureSampleCompareLevel', {
    directionalShadow: options.directionalShadow,
    typedShadowArrays: true,
    pointShadow,
    ltcManualBilinear,
    ltcSamplerIdent: 's_env_cube',
  });
  const reflectionProbesWgsl = forwardExtras
    ? KERNEL_REFLECTION_PROBE_ARRAY_WGSL
    : KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL;
  const skinWgsl = String(
    options.preintegratedSkinWgsl ?? getPhysicalMaterialWgsl().preintegratedSkin ?? '',
  );

  return composeWgslModules(
    [
      KERNEL_STANDARD_VIEW_UNIFORM,
      KERNEL_SCENE_OBJECT,
      KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
      !singleLightScreenMask && KERNEL_FULLSCREEN_OUTPUT,
      KERNEL_WGSL_IBL_ENERGY_COMP,
      pbrLighting,
      KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
      KERNEL_CLUSTER_LOOKUP_WGSL,
      KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES,
      reflectionProbesWgsl,
      DEFERRED_STANDARD_GBUFFER_WGSL,
      skinWgsl,
      KERNEL_WGSL_HDR_GUARD,
      kernelWgslApplyFog('u_view', 'apply_view_fog', true),
      deferredCapsuleShadows && CAPSULE_SHADOW_WGSL,
      deferredCapsuleShadows &&
        DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/capsule-shadow-call'],
      directDfgLut && DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/direct-dfg'],
      sig.outStruct,
      DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/point-shadow-binding'],
    ],
    {
      defines: {
        DEFERRED_CAPSULE_SHADOWS: deferredCapsuleShadows,
        DEFERRED_DIRECT_DFG_LUT: directDfgLut,
        DEFERRED_DIRECTIONAL_VSM: virtualShadow,
        DEFERRED_POINT_SHADOW: pointShadow,
        DEFERRED_SINGLE_LIGHT_SCREEN_MASK: singleLightScreenMask,
        DEFERRED_UNFOGGED_OPAQUE: unfoggedOpaque,
        DEFERRED_PREINTEGRATED_SKIN: skinWgsl.length > 0,
      },
      constants: {
        DEFERRED_EXTERNAL_OPAQUE_FOG_FLAG: `${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u`,
        DEFERRED_SOLAR_TRANSMITTANCE_FLAG: `${KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE}u`,
      },
      macros: {
        DEFERRED_FRAGMENT_ENTRY: sig.entryName,
        DEFERRED_VS_INPUT: singleLightScreenMask ? 'DeferredSingleLightVsOut' : 'VsOut',
        DEFERRED_RETURN_TYPE: sig.returnType,
        DEFERRED_ZERO_RETURN: sig.zeroReturn,
        DEFERRED_DIRECTIONAL_SHADOW_BODY: virtualShadow
          ? DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/directional-vsm']
          : DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/directional-csm'],
        DEFERRED_CAPSULE_SHADOW_CALL: deferredCapsuleShadows
          ? DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/world-pos']
          : '',
        DEFERRED_FINAL_RETURN_BODY: sig.finalReturn,
      },
    },
  );
}

export const WGSL_KERNEL_DEFERRED_LIGHTING = /*#__PURE__*/ buildKernelDeferredLightingWgsl({
  withReflections: false,
  withSubsurface: false,
});
export const WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS =
  /*#__PURE__*/ buildKernelDeferredLightingWgsl({
    withReflections: true,
    withSubsurface: false,
  });
export const WGSL_KERNEL_DEFERRED_LIGHTING_SUBSURFACE =
  /*#__PURE__*/ buildKernelDeferredLightingWgsl({
    withReflections: false,
    withSubsurface: true,
  });
export const WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_SUBSURFACE =
  /*#__PURE__*/ buildKernelDeferredLightingWgsl({
    withReflections: true,
    withSubsurface: true,
  });
export const WGSL_KERNEL_DEFERRED_LIGHTING_NO_EXTRAS =
  /*#__PURE__*/ buildKernelDeferredLightingWgsl({
    withReflections: false,
    withSubsurface: false,
    forwardExtras: false,
  });
export const WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_NO_EXTRAS =
  /*#__PURE__*/ buildKernelDeferredLightingWgsl({
    withReflections: true,
    withSubsurface: false,
    forwardExtras: false,
  });
export const WGSL_KERNEL_DEFERRED_LIGHTING_SUBSURFACE_NO_EXTRAS =
  /*#__PURE__*/ buildKernelDeferredLightingWgsl({
    withReflections: false,
    withSubsurface: true,
    forwardExtras: false,
  });
export const WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_SUBSURFACE_NO_EXTRAS =
  /*#__PURE__*/ buildKernelDeferredLightingWgsl({
    withReflections: true,
    withSubsurface: true,
    forwardExtras: false,
  });

export const WGSL_KERNEL_DEFERRED_LIGHTING_NO_POINT_SHADOW =
  /*#__PURE__*/ buildKernelDeferredLightingWgsl({
    withReflections: false,
    withSubsurface: false,
    pointShadow: false,
  });
export const WGSL_KERNEL_DEFERRED_LIGHTING_LTC_MANUAL =
  /*#__PURE__*/ buildKernelDeferredLightingWgsl({
    withReflections: false,
    withSubsurface: false,
    ltcManualBilinear: true,
  });
export const WGSL_KERNEL_DEFERRED_LIGHTING_UNFOGGED = /*#__PURE__*/ buildKernelDeferredLightingWgsl(
  {
    withReflections: false,
    withSubsurface: false,
    unfoggedOpaque: true,
  },
);
export const WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_UNFOGGED =
  /*#__PURE__*/ buildKernelDeferredLightingWgsl({
    withReflections: true,
    withSubsurface: false,
    unfoggedOpaque: true,
  });
