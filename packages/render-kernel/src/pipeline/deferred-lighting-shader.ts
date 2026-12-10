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

import { CAPSULE_SHADOW_WGSL, STANDARD_GBUFFER_WGSL } from '@forgeax/engine-shader';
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
      outStruct: `struct DeferredLightingReflSssOut {
  @location(0) color: vec4<f32>,
  @location(1) reflection_fallback: vec4<f32>,
  @location(2) specular_response: vec4<f32>,
  @location(3) subsurface_diffuse: vec4<f32>,
};`,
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
      outStruct: `struct DeferredLightingSssOut {
  @location(0) color: vec4<f32>,
  @location(1) subsurface_diffuse: vec4<f32>,
};`,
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
      outStruct: `struct DeferredLightingReflOut {
  @location(0) color: vec4<f32>,
  @location(1) reflection_fallback: vec4<f32>,
  @location(2) specular_response: vec4<f32>,
};`,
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
    helpers.push(/* wgsl */ `
${CAPSULE_SHADOW_WGSL}
const DEFERRED_CAPSULE_TILE_SIZE: u32 = 16u;
const DEFERRED_CAPSULE_TILE_COUNT_BITS: u32 = 6u;

fn deferred_directional_capsule_shadow(world_pos: vec3<f32>, pixel: vec2<i32>, to_light: vec3<f32>) -> f32 {
  let tiles_x = (textureDimensions(t_scene_depth, 0).x + DEFERRED_CAPSULE_TILE_SIZE - 1u) / DEFERRED_CAPSULE_TILE_SIZE;
  let tile = vec2<u32>(pixel) / DEFERRED_CAPSULE_TILE_SIZE;
  let header_idx = tile.y * tiles_x + tile.x;
  if (header_idx >= arrayLength(&s_capsule_tiles)) {
    return 1.0;
  }
  let header = s_capsule_tiles[header_idx];
  let count = header & ((1u << DEFERRED_CAPSULE_TILE_COUNT_BITS) - 1u);
  let offset = header >> DEFERRED_CAPSULE_TILE_COUNT_BITS;
  var vis = 1.0;
  for (var ci = 0u; ci < count; ci = ci + 1u) {
    let idx = s_capsule_tiles[offset + ci] * 2u;
    let start_c = s_capsules[idx];
    let end_c = s_capsules[idx + 1u];
    vis = vis * capsuleVisibility(world_pos, to_light, start_c.xyz, start_c.w, end_c.xyz, end_c.w, 0.35);
    if (vis <= 0.001) {
      break;
    }
  }
  return vis;
}
`);
    capsuleShadowCall = `
      if (recv_shadow && atten > 0.0 && dot(n, l) > 0.0) {
        atten = atten * deferred_directional_capsule_shadow(world_pos, px, l);
      }`;
  }

  if (directDfgLut) {
    bindings.push('@group(1) @binding(16) var t_direct_dfg_lut: texture_2d<f32>;');
    helpers.push(/* wgsl */ `
fn deferred_direct_dfg(roughness: f32, ndotv: f32, use_lut: bool) -> vec2<f32> {
  if (use_lut) {
    return textureSampleLevel(t_direct_dfg_lut, s_deferred, vec2<f32>(clamp(ndotv, 0.0, 1.0), clamp(roughness, 0.0, 1.0)), 0.0).rg;
  }
  return env_approximate_dfg(roughness, ndotv);
}
`);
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

  return /* wgsl */ `
const PI: f32 = 3.1415927;

${KERNEL_STANDARD_VIEW_UNIFORM}
${KERNEL_SCENE_OBJECT}
struct SceneLightGpu {
  position_range: vec4<f32>,
  direction_intensity: vec4<f32>,
  color_outer_cos: vec4<f32>,
  flags_meta: vec4<u32>,
  extra: vec4<f32>,
  source_ext: vec4<f32>,
};
struct LightTreeNode {
  box_min: vec3<f32>,
  skip: u32,
  box_max: vec3<f32>,
  light: u32,
};
${KERNEL_PLANAR_REFLECTION_STRUCT_WGSL}

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(1) @binding(0) var t_gbuf_normal: texture_2d<u32>;
@group(1) @binding(1) var t_gbuf_specular: texture_2d<u32>;
@group(1) @binding(2) var t_gbuf_albedo: texture_2d<u32>;
@group(1) @binding(3) var t_gbuf_context: texture_2d<u32>;
@group(1) @binding(4) var t_gbuf_receiver: texture_2d<u32>;
@group(1) @binding(6) var t_screen_ao: texture_2d<f32>;
@group(1) @binding(7) var s_deferred: sampler;
@group(1) @binding(8) var t_scene_depth: texture_depth_2d;${optG1.bindingsWgsl}
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(2) @binding(1) var<storage, read> s_lights: array<SceneLightGpu>;
@group(2) @binding(2) var t_shadow_csm: texture_depth_2d_array;
@group(2) @binding(3) var s_shadow: sampler_comparison;
@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
@group(2) @binding(14) var<storage, read> s_light_tree: array<LightTreeNode>;
@group(2) @binding(16) var<storage, read> s_cluster_data: array<u32>;
@group(2) @binding(22) var t_shadow_spot: texture_depth_2d_array;${pointShadowBinding}
@group(2) @binding(24) var t_ltc_lambert: texture_2d<f32>;
@group(2) @binding(25) var t_ltc_ggx: texture_2d<f32>;
@group(2) @binding(26) var t_planar_reflection: texture_2d<f32>;
@group(2) @binding(27) var<uniform> u_planar_reflection: PlanarReflectionUniform;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${KERNEL_FULLSCREEN_OUTPUT}

@vertex
fn vs_standard_deferred(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}

${KERNEL_WGSL_IBL_ENERGY_COMP}
${pbrLighting}
${KERNEL_PLANAR_REFLECTION_FUNCS_WGSL}
${KERNEL_CLUSTER_LOOKUP_WGSL}
${KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES}
${reflectionProbesWgsl}
${DEFERRED_STANDARD_GBUFFER_WGSL}
${KERNEL_WGSL_HDR_GUARD}
${kernelWgslApplyFog('u_view', 'apply_view_fog', true)}
${optG1.helpersWgsl}

fn deferred_thin_surface_transmission(signed_ndotl: f32, vdotl: f32) -> f32 {
  let back_lit = max(-signed_ndotl, 0.0);
  let wrap = max(0.0, (-signed_ndotl + 0.5) / 1.5);
  let scatter = pow(clamp(-vdotl, 0.0, 1.0), 4.0) * 0.25;
  return (back_lit + wrap * 0.35 + scatter) * (1.0 / PI);
}

${sig.outStruct}

@fragment
fn ${sig.entryName}(in: VsOut) -> ${sig.returnType} {
  let px = vec2<i32>(in.pos.xy);
  let is_compact = (u_view.view_flags.x & 1024u) != 0u;
  let packed_normal = textureLoad(t_gbuf_normal, px, 0).rg;
  let b_word = textureLoad(t_gbuf_specular, px, 0).r;
  let compact_shading_model = (b_word >> 24u) & 15u;
  if (is_compact) {
    if (!compactGBufferLit(b_word)) {
      return ${sig.zeroReturn};
    }
  } else if (!standardGBufferValid(packed_normal)) {
    return ${sig.zeroReturn};
  }
  let depth = textureLoad(t_scene_depth, px, 0);
  if (depth <= 0.0) {
    return ${sig.zeroReturn};
  }
  let dims = vec2<f32>(textureDimensions(t_gbuf_normal, 0));
  let uv_px = in.pos.xy / max(dims, vec2<f32>(1.0));
  let ndc = vec4<f32>(uv_px.x * 2.0 - 1.0, 1.0 - uv_px.y * 2.0, depth, 1.0);
  let world_h = u_view.inv_view_proj * ndc;
  let world_pos = world_h.xyz / max(abs(world_h.w), 1e-6) * select(-1.0, 1.0, world_h.w >= 0.0);

  let compact_no_aux = (u_view.view_flags.x & 4096u) != 0u;
  let ctx_words = textureLoad(t_gbuf_context, px, 0).rg;
  var n: vec3<f32>;
  var roughness: f32;
  var mat_ao: f32;
  var base: vec3<f32>;
  var metallic: f32;
  var f0_dielectric: vec3<f32>;
  var dielectric_f90: f32;
  var spec_f90: f32;
  var f0: vec3<f32>;
  var recv_shadow = true;
  var skip_fog = false;
  var probe_row = 0u;
  var geom_n: vec3<f32>;
  var light_channels = 0xffffffffu;
  var sss_profile = 0u;
  var diffuse_trans = vec4<f32>(0.0);
  var colored_sss_active = false;
  var colored_sss_color = vec3<f32>(0.0);
  var colored_sss_opacity = 0.0;
  if (is_compact) {
    let a_word = packed_normal.x;
    n = decodeStandardGBufferNormal(vec2<u32>(a_word, 0u)).xyz;
    let b_u = unpack4x8unorm(b_word);
    let c_u = unpack4x8unorm(textureLoad(t_gbuf_albedo, px, 0).r);
    metallic = b_u.r;
    f0_dielectric = vec3<f32>(b_u.g * 0.08);
    roughness = max(b_u.b, 0.04);
    base = decodeCompactBaseColor(c_u.rgb);
    mat_ao = c_u.a;
    f0 = mix(f0_dielectric, base, metallic);
    dielectric_f90 = clamp(f0_dielectric.g * 50.0, 0.0, 1.0);
    spec_f90 = mix(dielectric_f90, 1.0, metallic);
    let obj_flags = (a_word >> 30u) & 3u;
    recv_shadow = (obj_flags & 1u) != 0u;
    skip_fog = (obj_flags & 2u) != 0u;
    probe_row = 0u;
    geom_n = n;
    let custom_d = ctx_words.r;
    if (compact_shading_model == COMPACT_SUBSURFACE_PROFILE) {
      sss_profile = custom_d;
    } else if (compact_shading_model == COMPACT_TWO_SIDED_FOLIAGE) {
      diffuse_trans = decodeCompactDiffuseTransmission(b_word, custom_d);
    } else if (compactGBufferColoredSubsurface(b_word)) {
      let sss_u = unpack4x8unorm(custom_d);
      colored_sss_active = true;
      colored_sss_color = sss_u.rgb * sss_u.rgb;
      colored_sss_opacity = sss_u.a;
    }
    if (!compact_no_aux) {
      light_channels = textureLoad(t_gbuf_receiver, px, 0).r;
    }
  } else {
    let nr = decodeStandardGBufferNormal(packed_normal);
    n = nr.xyz;
    roughness = max(nr.w, 0.04);
    mat_ao = standardGBufferOcclusion(packed_normal);
    let albedo_metallic = decodeStandardReflectance(textureLoad(t_gbuf_albedo, px, 0).r);
    base = albedo_metallic.rgb;
    metallic = albedo_metallic.a;
    let refl = decodeStandardGBufferReflectance(albedo_metallic, b_word, packed_normal);
    f0_dielectric = refl.dielectricSpecular.rgb;
    dielectric_f90 = refl.dielectricSpecular.a;
    spec_f90 = mix(dielectric_f90, 1.0, metallic);
    f0 = refl.response.rgb;
    let ctx = ctx_words.r;
    recv_shadow = (ctx & STANDARD_GBUFFER_NO_RECEIVE_BIT) == 0u;
    skip_fog = (ctx & 0x100000u) != 0u;
    probe_row = ctx & 0x0fffffu;
    let recv_raw = textureLoad(t_gbuf_receiver, px, 0).rg;
    geom_n = decodeStandardReceiverNormal(recv_raw.x);
    light_channels = recv_raw.y;
    if ((packed_normal.y & STANDARD_GBUFFER_SUBSURFACE_BIT) != 0u) {
      let sss_u = unpack4x8unorm(ctx_words.g);
      colored_sss_active = true;
      colored_sss_color = sss_u.rgb * sss_u.rgb;
      colored_sss_opacity = sss_u.a;
    } else {
      sss_profile = ctx_words.g;
      diffuse_trans = decodeStandardDiffuseTransmission(packed_normal.y, ctx_words.g);
    }
  }

  let diffuse_to_subsurface = !colored_sss_active && standardSubsurfaceActive(sss_profile);
  let trans_albedo = diffuse_trans.a * (1.0 - metallic) * diffuse_trans.rgb;
  let diffuse_albedo = select(base * (1.0 - diffuse_trans.a), vec3<f32>(1.0), diffuse_to_subsurface);

  let ao_dims = textureDimensions(t_screen_ao, 0);
  let screen_ao = select(
    1.0,
    textureLoad(t_screen_ao, clamp(px, vec2<i32>(0), vec2<i32>(ao_dims) - vec2<i32>(1)), 0).r,
    ao_dims.x > 1u || ao_dims.y > 1u,
  );
  let ao = mat_ao * screen_ao;

  let to_cam = u_view.camera_pos_exposure.xyz - world_pos;
  let cam_dist = length(to_cam);
  let vp_row3 = vec3<f32>(u_view.view_proj[0].w, u_view.view_proj[1].w, u_view.view_proj[2].w);
  let is_ortho = dot(vp_row3, vp_row3) < 1e-8;
  let ortho_raw = vec3<f32>(u_view.view_proj[0].z, u_view.view_proj[1].z, u_view.view_proj[2].z);
  let ortho_len = length(ortho_raw);
  let v_persp = to_cam / max(cam_dist, 1e-5);
  let v_ortho = select(v_persp, ortho_raw / ortho_len, ortho_len > 1e-8);
  let v = select(v_persp, v_ortho, is_ortho);
  let ndotv = max(dot(n, v), 0.001);

  let _dfg = ${optG1.dfgLookupExpr};
  let _ess = max(_dfg.x + _dfg.y, 1e-4);
  let ms_comp = vec3<f32>(1.0) + f0 * (1.0 / _ess - 1.0);
  let kd_one_minus_m = max(1.0 - metallic, 0.0);
  let kd_f0_d = select(
    vec3<f32>(0.04),
    clamp((f0 - base * metallic) / max(kd_one_minus_m, 1e-4), vec3<f32>(0.0), vec3<f32>(1.0)),
    kd_one_minus_m > 1e-3,
  );
  let shadow_idx = u_view.light_meta.z;
  let transmits = diffuse_trans.a > 0.0;

  var direct_diff_irr = vec3<f32>(0.0);
  var direct_spec = vec3<f32>(0.0);
  var direct_area = vec3<f32>(0.0);
  var direct_trans = vec3<f32>(0.0);
  var contact_applied = false;
  let _cl_active = s_cluster_data[0u] > 0u;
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
    let light = s_lights[i];
    if (!lightingChannelsMatch(light.flags_meta.w, light_channels)) {
      continue;
    }
    let kind = light.flags_meta.x;
    var rect_color = vec3<f32>(0.0);
    var l = vec3<f32>(0.0, 1.0, 0.0);
    var spec_l = l;
    var spec_energy = 1.0;
    var atten = 1.0;
    var dir_solar_trans = vec3<f32>(1.0);
    if (kind == 3u) {
      if (!kernel_light_in_range(i, light, world_pos)) {
        continue;
      }
      let half_w = light.direction_intensity.xyz * light.position_range.w;
      let extra_r = light.extra;
      let half_h = extra_r.xyz * extra_r.w;
      let lcol = light.color_outer_cos.rgb * light.direction_intensity.w;
      let two_sided = (light.flags_meta.z & 1u) != 0u;
      rect_color = eval_rect_area_ltc_standard(
        n, v, world_pos, diffuse_albedo, f0, spec_f90, roughness, metallic,
        light.position_range.xyz, half_w, half_h, lcol, two_sided,
      );
      if (transmits) {
        rect_color = rect_color + eval_rect_area_ltc_diffuse(
          -n, v, world_pos, trans_albedo, 0.0,
          light.position_range.xyz, half_w, half_h, lcol, two_sided,
        );
      }
      if (!any(rect_color > vec3<f32>(0.0))) {
        continue;
      }
    } else if (kind == 0u) {
      let d_len = length(light.direction_intensity.xyz);
      l = select(vec3<f32>(0.0, 1.0, 0.0), -light.direction_intensity.xyz / d_len, d_len > 1e-6);
      spec_l = l;
      let dir_recv_n = select(geom_n, -geom_n, transmits && dot(geom_n, l) < 0.0);
      if (recv_shadow && light.flags_meta.y != 0u && u_view.light_meta.y != 0u) {
        let is_primary_dir = i == shadow_idx;
        if (is_primary_dir || light.flags_meta.z > 0u) {
          let dir_sh = decode_light_shadow_params(light.extra);
          let dir_slot = select(min(light.flags_meta.z - 1u, 3u), 0u, is_primary_dir);
          let d_bias = select(dir_sh.y, u_view.ground_color_bias.w, is_primary_dir);
          let n_bias = select(dir_sh.z, u_view.clip_meta.y, is_primary_dir);
          let shadow_n = select(
            dir_recv_n,
            select(n, -n, transmits && dot(n, l) < 0.0),
            (u_view.view_flags.x & 2048u) != 0u,
          );
          let d_vis = eval_dir_shadow_unified(
            world_pos,
            shadow_n,
            cam_dist,
            in.pos.xy,
            is_primary_dir,
            dir_slot,
            d_bias,
            n_bias,
          );
          atten = mix(1.0, d_vis, dir_sh.x);
        }
      }
      if (!contact_applied) {
        contact_applied = true;
        if ((u_view.view_flags.x & 64u) != 0u && recv_shadow) {
          let c_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
          let c_px = clamp(px, vec2<i32>(0), c_dims - vec2<i32>(1));
          atten = atten * textureLoad(t_scene_backdrop, c_px, 0).r;
        }
      }${optG1.capsuleShadowCall}
      if ((u_view.view_flags.x & ${KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE}u) != 0u) {
        dir_solar_trans = kernel_eval_solar_transmittance(world_pos, l);
      }
      atten = atten * kernel_cloud_shadow(l, world_pos);
    } else {
      let to_light = light.position_range.xyz - world_pos;
      let raw_dist_sq = dot(to_light, to_light);
      let range = light.position_range.w;
      if (range > 0.0 && range < 1e8 && raw_dist_sq >= range * range) {
        continue;
      }
      let dist_sq = max(raw_dist_sq, 1e-4);
      let dist = sqrt(dist_sq);
      l = to_light / dist;
      let ps = punctual_specular_source(l, to_light, light.source_ext, n, v, roughness * roughness);
      spec_l = ps.l;
      spec_energy = ps.energy;
      let extra = light.extra;
      let decay = extra.y;
      let inv_rng_sq = select(0.0, 1.0 / (range * range), range > 0.0 && range < 1e8);
      atten = evalDistanceAttenuation(raw_dist_sq, inv_rng_sq, decay, 1e-4);
      if (kind == 2u) {
        let sd_len = length(light.direction_intensity.xyz);
        let spot_dir = select(vec3<f32>(0.0, -1.0, 0.0), light.direction_intensity.xyz / sd_len, sd_len > 1e-6);
        let cos_theta = dot(-l, spot_dir);
        let outer_cos = light.color_outer_cos.w;
        let inner_cos = max(extra.x, outer_cos + 0.001);
        let cone = smoothstep(outer_cos, inner_cos, cos_theta);
        atten = atten * cone;
      }
      if (atten > 0.0 && recv_shadow && light.flags_meta.y != 0u && u_view.light_meta.y != 0u) {
        if (kind == 1u) {
          let p_cast = point_shadow_for(i);
          if (p_cast.x >= 0.0) {
            let p_layer = u32(p_cast.x);
            let p_sh_int = clamp(extra.z, 0.0, 1.0);
            let p_near = max(p_cast.z, 0.02);
            let p_far = max(p_cast.w, p_near + 0.5);
            let p_has_bias = light.direction_intensity.z > 0.5;
            let p_bias = select(u_view.ground_color_bias.w, light.direction_intensity.x, p_has_bias);
            let p_nbias = select(0.04, max(light.direction_intensity.y, 0.0), p_has_bias);
            let p_sh = sample_point_shadow_pcf(p_layer, light.position_range.xyz, p_near, p_far, world_pos, geom_n, p_bias, p_nbias, in.pos.xy);
            atten = atten * mix(1.0, p_sh, p_sh_int);
          }
        } else if (kind == 2u) {
          let spot_slot = spot_shadow_for(i);
          if (spot_slot >= 0) {
            let sp_sh = decode_light_shadow_params(extra);
            let sp = sample_spot_shadow_pcf(u32(spot_slot), world_pos, geom_n, l, sp_sh.y, sp_sh.z, in.pos.xy);
            if (sp.y > 0.5) {
              atten = atten * mix(1.0, sp.x, sp_sh.x);
            }
          }
        }
      }
    }
    if (kind == 3u || (atten > 0.0 && light.direction_intensity.w > 0.0)) {
      let light_mod = kernel_light_modulation(i, light, world_pos);
      if (kind == 3u) {
        direct_area = direct_area + rect_color * light_mod;
      } else if (any(light_mod > vec3<f32>(0.0))) {
        let radiance = light.color_outer_cos.rgb * light.direction_intensity.w * atten * light_mod * dir_solar_trans;
        let brdf = eval_pbr_brdf_split(n, v, l, spec_l, spec_energy, f0, spec_f90, roughness, ndotv, ms_comp, kd_f0_d, kd_one_minus_m);
        direct_diff_irr = direct_diff_irr + brdf.diffuse_irr * radiance;
        direct_spec = direct_spec + brdf.specular * radiance;
        if (transmits) {
          let thin_t = deferred_thin_surface_transmission(dot(n, l), dot(v, l));
          direct_trans = direct_trans + trans_albedo * thin_t * radiance;
        }
        if (colored_sss_active) {
          let sss_wrap = max(0.0, (dot(n, l) + 0.5) / 1.5);
          let sss_back = pow(clamp(dot(v, -l), 0.0, 1.0), 3.0) * (1.0 - colored_sss_opacity);
          direct_trans = direct_trans + colored_sss_color * ((sss_wrap * 0.25 + sss_back * 0.5) * (1.0 / PI)) * radiance;
        }
      }
    }
  }

  let hemi_dir = u_view.fog_params2.yzw;
  let hemi_len = length(hemi_dir);
  let hemi_up = select(vec3<f32>(0.0, 1.0, 0.0), hemi_dir / hemi_len, hemi_len > 1e-4);
  let hemi = mix(u_view.ground_color_bias.rgb, u_view.sky_color_intensity.rgb, dot(n, hemi_up) * 0.5 + 0.5);
  let has_env = u_view.env_meta.x > 0.0;
  let sky_i = max(u_view.sky_color_intensity.w, 0.0);
  let _probe_eval = eval_view_light_probes(world_pos, n);
  let probe_blend = select(0.0, _probe_eval.w, probe_row > 0u);
  let probe_irr = _probe_eval.rgb;
  let base_hemi_irr = mix(hemi * sky_i, probe_irr, probe_blend);
  let _ems = clamp(1.0 - _dfg.x - _dfg.y, 0.0, 1.0);
  let _single_d = f0_dielectric * _dfg.x + vec3<f32>(_dfg.y * dielectric_f90);
  let _multi_d = environmentMultiScattering(_single_d, _ems, f0_dielectric);
  let _single_m = base * _dfg.x + vec3<f32>(_dfg.y);
  let _multi_m = environmentMultiScattering(_single_m, _ems, base);
  let _single = mix(_single_d, _single_m, metallic);
  let _multi = mix(_multi_d, _multi_m, metallic);
  let _r2 = roughness * roughness;
  let _spec_ao = clamp(pow(max(ndotv + ao, 0.0), _r2) - 1.0 + ao, 0.0, 1.0);
  let _kd = max(vec3<f32>(1.0) - _single_d - _multi_d, vec3<f32>(0.0)) * (1.0 - metallic);
  let spec_env_response = _single * _spec_ao + _multi * ao;

  var indirect_diff_irr = _kd * base_hemi_irr * ao;
  var indirect_specular = vec3<f32>(0.0);
  let _def_off_s = clamp(1.0 - _r2, 0.0, 1.0);
  let r_dir = normalize(mix(n, reflect(-v, n), _def_off_s * (sqrt(_def_off_s) + _r2)));
  let _rp_def = eval_scene_reflection_probes(world_pos, r_dir, roughness);
  let planar_refl = samplePlanarReflection(
    u_planar_reflection, t_planar_reflection, s_env_cube, world_pos, n, v, roughness,
  );
  if (has_env) {
    let ibl_scale = u_view.env_meta.x;
    let is_pmrem = u_view.env_meta.z > 0.5;
    let spec_max_mip = select(u_view.env_meta.y, max(u_view.env_meta.y - 1.0, 0.0), is_pmrem);
    let r_clamped = clamp(roughness, 0.0, 1.0);
    let spec_mip = clamp(r_clamped * (1.7 - 0.7 * r_clamped) * spec_max_mip, 0.0, spec_max_mip);
    let _er = u_view.env_rotation;
    let _eqi = vec3<f32>(-_er.x, -_er.y, -_er.z);
    let _rt = 2.0 * cross(_eqi, r_dir);
    let r_dir_rot = r_dir + _er.w * _rt + cross(_eqi, _rt);
    let _nt = 2.0 * cross(_eqi, n);
    let n_rot = n + _er.w * _nt + cross(_eqi, _nt);
    let env_rad_sky = textureSampleLevel(t_env_cube, s_env_cube, r_dir_rot, spec_mip).rgb * ibl_scale;
    var env_rad = mix(env_rad_sky, _rp_def.rgb, _rp_def.a);
    env_rad = planar_refl.rgb + env_rad * (1.0 - planar_refl.a);
    var env_irr_raw = textureSampleLevel(t_env_cube, s_env_cube, n_rot, u_view.env_meta.y).rgb * ibl_scale;
    if (u_view.env_sky_sh[6].w > 0.5) {
      let _sh_lin = vec4<f32>(n_rot, 1.0);
      let _sh_quad = n_rot.xyzz * n_rot.yzzx;
      let _sh_diff = n_rot.x * n_rot.x - n_rot.y * n_rot.y;
      let _sh_a = vec3<f32>(
        dot(u_view.env_sky_sh[0], _sh_lin),
        dot(u_view.env_sky_sh[1], _sh_lin),
        dot(u_view.env_sky_sh[2], _sh_lin),
      );
      let _sh_b = vec3<f32>(
        dot(u_view.env_sky_sh[3], _sh_quad),
        dot(u_view.env_sky_sh[4], _sh_quad),
        dot(u_view.env_sky_sh[5], _sh_quad),
      );
      env_irr_raw = max(_sh_a + _sh_b + u_view.env_sky_sh[6].xyz * _sh_diff, vec3<f32>(0.0)) * ibl_scale;
    }
    let env_irr = mix(env_irr_raw, probe_irr, probe_blend);
    indirect_specular = env_rad * _single * _spec_ao + env_irr * _multi * ao;
    indirect_diff_irr = indirect_diff_irr + _kd * env_irr * ao;
  } else {
    let sky_irradiance_only = (u_view.view_flags.x & 256u) != 0u;
    if ((sky_i > 0.0 || probe_blend > 0.0 || _rp_def.a > 0.0 || planar_refl.a > 0.0) && !sky_irradiance_only) {
      var solid_rad = mix(u_view.sky_color_intensity.rgb * sky_i, _rp_def.rgb, _rp_def.a);
      solid_rad = planar_refl.rgb + solid_rad * (1.0 - planar_refl.a);
      indirect_specular = solid_rad * _single * _spec_ao + base_hemi_irr * _multi * ao;
    }
  }
${sig.finalReturn}
}
`;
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
