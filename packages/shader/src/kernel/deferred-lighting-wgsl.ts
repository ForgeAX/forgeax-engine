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
   * UE 5.9 Path A unbatched single-light mode: reads `light_index` from `@builtin(instance_index)`,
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
      outStruct:
        DEFERRED_LIGHTING_WGSL_ASSETS[
          'lighting/deferred/out-struct-deferred-lighting-refl-sss-out'
        ],
      finalReturn: DEFERRED_LIGHTING_WGSL_ASSETS[
        'lighting/deferred/final-return-subsurface'
      ].replaceAll('__FX_TPL_0__', String(fogGuard)),
    };
  }
  if (withSubsurface) {
    return {
      entryName,
      returnType: 'DeferredLightingSssOut',
      zeroReturn: 'DeferredLightingSssOut(vec4<f32>(0.0), vec4<f32>(0.0))',
      outStruct:
        DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/out-struct-deferred-lighting-sss-out'],
      finalReturn: DEFERRED_LIGHTING_WGSL_ASSETS[
        'lighting/deferred/final-return-world-pos'
      ].replaceAll('__FX_TPL_0__', String(fogGuard)),
    };
  }
  if (withReflections) {
    return {
      entryName,
      returnType: 'DeferredLightingReflOut',
      zeroReturn: 'DeferredLightingReflOut(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0))',
      outStruct:
        DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/out-struct-deferred-lighting-refl-out'],
      finalReturn: DEFERRED_LIGHTING_WGSL_ASSETS[
        'lighting/deferred/final-return-build-deferred-output-signature'
      ].replaceAll('__FX_TPL_0__', String(fogGuard)),
    };
  }
  return {
    entryName,
    returnType: '@location(0) vec4<f32>',
    zeroReturn: 'vec4<f32>(0.0)',
    outStruct: '',
    finalReturn: DEFERRED_LIGHTING_WGSL_ASSETS[
      'lighting/deferred/final-return-deferred-lighting'
    ].replaceAll('__FX_TPL_0__', String(fogGuard)),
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
      DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/capsule-shadow-call'].replaceAll(
        '__FX_TPL_0__',
        String(CAPSULE_SHADOW_WGSL),
      ),
    );
    capsuleShadowCall = DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/world-pos'];
  }

  if (directDfgLut) {
    bindings.push('@group(1) @binding(16) var t_direct_dfg_lut: texture_2d<f32>;');
    helpers.push(DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/direct-dfg']);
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
  const singleLightScreenMask = options.singleLightScreenMask === true;

  const sig = buildDeferredOutputSignature(
    withReflections,
    withSubsurface,
    unfoggedOpaque,
    options.fragmentEntryPoint,
  );
  const optG1 = buildDeferredOptionalGroup1Wgsl(directDfgLut, deferredCapsuleShadows);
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
  const pointShadowBinding = pointShadow
    ? '\n@group(2) @binding(23) var t_shadow_point: texture_depth_cube_array;'
    : '';
  const vertexBlock = singleLightScreenMask
    ? `struct DeferredSingleLightVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) @interpolate(flat) light_index: u32,
};

@vertex
fn vs_standard_deferred_single(@builtin(vertex_index) idx: u32, @builtin(instance_index) inst: u32) -> DeferredSingleLightVsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: DeferredSingleLightVsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  o.light_index = inst;
  return o;
}`
    : `${KERNEL_FULLSCREEN_OUTPUT}

@vertex
fn vs_standard_deferred(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}`;
  const lightLoopHeader = singleLightScreenMask
    ? `  let lf_screen_mask = textureLoad(t_screen_ao, clamp(px, vec2<i32>(0), vec2<i32>(ao_dims) - vec2<i32>(1)), 0).rgb;
  if (!any(lf_screen_mask > vec3<f32>(0.0))) {
    return ${sig.zeroReturn};
  }
  for (var _single_iter: u32 = 0u; _single_iter < 1u; _single_iter = 1u) {
    let i = in.light_index;
    if (i >= arrayLength(&s_lights)) {
      break;
    }
    let light = s_lights[i];`
    : `  let _cl_active = s_cluster_data[0u] > 0u;
  var _cl_dir_count: u32 = 0u;
  var _cl_dir_offset: u32 = 16u;
  var _cl_idx_offset: u32 = 16u;
  var _cl_range = vec2<u32>(0u, 0u);
  if (_cl_active) {
    _cl_dir_count = s_cluster_data[10u];
    _cl_dir_offset = s_cluster_data[9u];
    _cl_idx_offset = s_cluster_data[8u];
    _cl_range = kernel_cluster_cell_range(in.pos.xy, world_pos);
  }
  let _cl_total = _cl_dir_count + _cl_range.y;
  var i_at: u32 = 0u;
  loop {
    var i: u32 = 0u;
    if (_cl_active) {
      if (i_at >= _cl_total) { break; }
      if (i_at < _cl_dir_count) {
        i = s_cluster_data[_cl_dir_offset + i_at];
      } else {
        i = s_cluster_data[_cl_idx_offset + _cl_range.x + (i_at - _cl_dir_count)];
      }
      i_at = i_at + 1u;
    } else {
      if (i_at == 0xffffffffu) { break; }
      let i_node = s_light_tree[i_at];
      let i_node_in = all(world_pos >= i_node.box_min) && all(world_pos <= i_node.box_max);
      var i_next = select(i_node.skip, i_at + 1u, i_node_in && i_node.light == 0xffffffffu);
      if (i_next <= i_at) {
        i_next = 0xffffffffu;
      }
      i_at = i_next;
      if (!i_node_in || i_node.light == 0xffffffffu) {
        continue;
      }
      i = i_node.light;
    }
    if (kernel_light_is_deferred_screen_space(i)) {
      continue;
    }
    let light = s_lights[i];`;
  const lightModExpr = singleLightScreenMask
    ? '(lf_screen_mask * kernel_light_modifiers_only(i, light, world_pos))'
    : 'kernel_light_modulation(i, light, world_pos)';

  const skinWgsl = String(
    options.preintegratedSkinWgsl ?? getPhysicalMaterialWgsl().preintegratedSkin ?? '',
  );
  const rawLighting = DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/point-shadow-binding'];
  const lightingTpl = skinWgsl
    ? rawLighting
    : rawLighting
        .replace(
          'setSubsurfaceMaterial(colored_sss_color, colored_sss_opacity, mat_ao, colored_sss_preintegrated);',
          '/* subsurface plugin disabled */',
        )
        .replace('subsurfaceTransmission(dot(n, l), dot(v, l), sss_optical)', 'vec3<f32>(0.0)');
  return lightingTpl
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_2__', String(KERNEL_PLANAR_REFLECTION_STRUCT_WGSL))
    .replaceAll('__FX_TPL_3__', String(optG1.bindingsWgsl))
    .replaceAll('__FX_TPL_4__', String(pointShadowBinding))
    .replaceAll('__FX_TPL_6__', String(KERNEL_WGSL_IBL_ENERGY_COMP))
    .replaceAll('__FX_TPL_7__', String(pbrLighting))
    .replaceAll('__FX_TPL_8__', String(KERNEL_PLANAR_REFLECTION_FUNCS_WGSL))
    .replaceAll('__FX_TPL_9__', String(KERNEL_CLUSTER_LOOKUP_WGSL))
    .replaceAll('__FX_TPL_10__', String(KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES))
    .replaceAll('__FX_TPL_11__', String(reflectionProbesWgsl))
    .replaceAll('__FX_TPL_12__', String(DEFERRED_STANDARD_GBUFFER_WGSL))
    .replaceAll('__FX_TPL_13__', skinWgsl)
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
    .replaceAll('__FX_TPL_26__', String(sig.finalReturn))
    .replaceAll(
      '__FX_TPL_27__',
      options.directionalShadow === 'virtual'
        ? ''
        : '@group(2) @binding(2) var t_shadow_csm: texture_depth_2d_array;',
    )
    .replaceAll(
      '__FX_TPL_28__',
      options.directionalShadow === 'virtual'
        ? DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/directional-vsm']
        : DEFERRED_LIGHTING_WGSL_ASSETS['lighting/deferred/directional-csm'],
    )
    .replaceAll('__FX_TPL_29__', vertexBlock)
    .replaceAll('__FX_TPL_30__', lightLoopHeader)
    .replaceAll('__FX_TPL_31__', lightModExpr)
    .replaceAll('__FX_TPL_32__', singleLightScreenMask ? 'false' : 'true')
    .replaceAll('__FX_TPL_33__', singleLightScreenMask ? 'DeferredSingleLightVsOut' : 'VsOut');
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
