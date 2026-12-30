// DynamicGiReflectionPass:SingleLayerWater & DynamicGiReflectionPass:FrontLayerTranslucency.
// Reuses DynamicGi's existing refl-trace-v2 -> sp-setup-indirect -> refl-trace-hwrt -> refl-resolve
// pipeline for secondary water and front-most reflective translucent surfaces, strictly gated at
// zero passes and zero memory when absent or when DynamicGi reflections are disabled.

import {
  DYNAMIC_GI_RC_SAMPLING_WGSL,
  DYNAMIC_GI_SHARED_COMMON_WGSL,
} from '../../kernel/dynamic-gi-wgsl.js';
import { STANDARD_GBUFFER_WGSL } from '../../kernel/shader-deps.js';
import {
  type BindingSetBuilder,
  type KernelAssetApi,
  type KernelGraphBufferHandle,
  type KernelGraphTextureHandle,
  type KernelGraphTextureViewHandle,
  type KernelRenderGraphBuilderLike,
  SORT_FRONT_TO_BACK,
} from '../kernel-interfaces.js';
import {
  type BindingSetId,
  type BufferId,
  type KernelError,
  ok,
  PASS_TAG_GBUFFER,
  type Result,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '../kernel-primitives.js';
import { resolveShaderForPass } from '../pass-shader-resolution.js';
import { applyPassViewportScissor } from '../standard-graph-passes.js';
import type { TemporalHistorySlot } from '../temporal-history.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import {
  addCustomHitClearPass,
  addCustomHitResolvePasses,
  type CustomHitPassContext,
  type DynamicGiCustomHitBuffers,
  type DynamicGiCustomHitGraphHandles,
  type DynamicGiCustomHitShaders,
  hasCustomHitEvalMaterials,
} from './dynamic-gi-custom-hit.js';
import {
  addDynamicGiReflHwrtAndPbrHitPasses,
  computeReflTileCounts,
  computeReflTraceExtent,
  type DynamicGiCloudShadowBinder,
  type DynamicGiReflectionDownsampleFactor,
  type DynamicGiReflPbrHitPassContext,
  type DynamicGiReflTileBuffers,
  type DynamicGiReflTileGraphHandles,
  type DynamicGiReflTileShaders,
} from './dynamic-gi-reflection-passes.js';
import {
  DYNAMIC_GI_REFL_FLAG_SECONDARY,
  DYNAMIC_GI_REFL_FLAG_SKIP_DENOISE,
  DYNAMIC_GI_UNIFORM_BYTES,
} from './dynamic-gi-uniforms.js';

const COLOR_DOMAIN_LINEAR_HDR = 1;
const DRAW_FLAG_INSTANCING = 1;
const PASS_ATTACHMENT_ID_DYNAMIC_GI_FRONT_LAYER = 14;

/**
 * Lightweight 4-BGL `LAYOUT_FAMILY_DEPTH_POSITION_ONLY` prepass shader (zero material texture
 * bindings -> compatible with both standard transparent PBR and custom SLW water materials).
 * Outputs world-space normal + effective roughness in `@location(0)` (`rgba16float`) and exact
 * Reverse-Z NDC depth in `@location(1)` (`r32float`), depth-tested against opaque `mainDepth`.
 */
export const WGSL_DYNAMIC_GI_FRONT_LAYER_PREPASS = /* wgsl */ `
struct FrontLayerViewUniform {
  view_proj: mat4x4<f32>,
};
struct FrontLayerMaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
};
struct FrontLayerSceneObjectGpu {
  model: mat4x4<f32>,
  params0: vec4<f32>,
  params1: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_view: FrontLayerViewUniform;
@group(1) @binding(0) var<uniform> u_mat: FrontLayerMaterialUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<FrontLayerSceneObjectGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) world_n: vec3<f32>,
  @location(1) @interpolate(flat) eff_rough: f32,
};

struct FsOut {
  @location(0) normal_rough: vec4<f32>,
  @location(1) front_depth: vec4<f32>,
};

fn fl_transform_normal(model: mat4x4<f32>, n: vec3<f32>) -> vec3<f32> {
  let c0 = model[0].xyz;
  let c1 = model[1].xyz;
  let c2 = model[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * n.x + cross(c2, c0) * n.y + cross(c0, c1) * n.z) * det_sign;
  let l2 = dot(wn, wn);
  return select(vec3<f32>(0.0, 1.0, 0.0), wn * inverseSqrt(l2), l2 > 1e-12);
}

// Front-layer translucency reads standard PBR material roughness in vertex stage
// (matching LAYOUT_FAMILY_DEPTH_POSITION_ONLY where bgl_mat is VERTEX-visible).
@vertex
fn vs_front_layer(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];
  let wp = obj.model * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_n = fl_transform_normal(obj.model, normal);
  let base_rough = clamp(u_mat.pbr_params.x, 0.04, 1.0);
  let cc = saturate(u_mat.physical0.x);
  let cc_rough = clamp(u_mat.physical0.y, 0.04, 1.0);
  out.eff_rough = select(base_rough, cc_rough, cc > 0.001);
  return out;
}

// Single-Layer Water uses custom water material uniform layouts; trace crisp specular
// water reflections (roughness 0.04) and let fs-surface.wgsl apply water roughness EnvBRDF.
@vertex
fn vs_slw(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];
  let wp = obj.model * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_n = fl_transform_normal(obj.model, normal);
  out.eff_rough = 0.04;
  return out;
}

@fragment
fn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> FsOut {
  let n_len = length(in.world_n);
  var wn = select(vec3<f32>(0.0, 1.0, 0.0), in.world_n / n_len, n_len > 1e-5);
  if (!is_front) {
    wn = -wn;
  }
  return FsOut(vec4<f32>(wn, in.eff_rough), vec4<f32>(in.pos.z, 0.0, 0.0, 1.0));
}
`;

export const WGSL_DYNAMIC_GI_CLEAR_REFL_CTRL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> refl_ctrl: array<u32>;
@compute @workgroup_size(1, 1, 1)
fn cs_main() {
  refl_ctrl[0] = 0u;
  refl_ctrl[1] = 0u;
  refl_ctrl[2] = 0u;
  refl_ctrl[3] = 0u;
}
`;

export const DYNAMIC_GI_TRANSLUCENCY_RC_ATLAS_WIDTH = 256;
export const DYNAMIC_GI_TRANSLUCENCY_RC_ATLAS_HEIGHT = 388;

/**
 * &:
 * Packs a combined 256x388 rgba16float atlas for Forward Transparent & OIT passes (bound at
 * `@group(2) @binding(19) t_ssao_mask` with zero BGL/SSBO changes):
 * - y in [0, 128):   32x32x32 camera-centered diffuse translucency GI volume
 * - y in [128, 256): Clipmap 0 (8x8x8 probes, 3.0m spacing / +-12m, 6x6+2 oct) raw RC radiance
 * - y in [256, 384): Clipmap 1 (8x8x8 probes, 12.0m spacing / +-48m, 6x6+2 oct) raw RC radiance
 * - y == 384, x == 0: live metadata `(maxReflectionRoughness, reflectionsIntensity, rcActive, 0)`
 *
 * Bakes raw un-parallaxed probe radiance from the opaque 4-clipmap RC so forward/OIT consumers
 * (`dynamic-gi-translucency-rc-refl.wgsl`) apply a SINGLE exact parallax correction
 * (`ReprojectionRadiusScale = 10.0 * sqrt(3) * spacing`) with solid-angle `CorrectionFactor`.
 */
export const WGSL_DYNAMIC_GI_TRANSLUCENCY_RC_REFL = /* wgsl */ `
${DYNAMIC_GI_SHARED_COMMON_WGSL}

@group(0) @binding(0) var<uniform> u_dynamic_gi: DynamicGiUniforms;
@group(0) @binding(1) var<uniform> u_rc: RcUniforms;
@group(0) @binding(2) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(3) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(4) var t_rc_final_rad: texture_2d<f32>;
@group(0) @binding(5) var t_rc_occ: texture_2d<f32>;
@group(0) @binding(6) var t_translucency_gi: texture_2d<f32>;
@group(0) @binding(7) var s_lin: sampler;
@group(0) @binding(8) var out_rc_atlas: texture_storage_2d<rgba16float, write>;
// Declared for DYNAMIC_GI_RC_SAMPLING_WGSL parser visibility; pruned by wgpu auto-BGL when unused.
@group(0) @binding(9) var t_rc_final_irr: texture_2d<f32>;

${DYNAMIC_GI_RC_SAMPLING_WGSL}

fn tr_rc_sample_clipmap_radiance(wp: vec3<f32>, rd: vec3<f32>, clipmap: u32) -> vec4<f32> {
  let res = i32(u_rc.params0.x);
  let origin_f = u_rc.clipmap_origin[clipmap];
  let origin_cell = vec3<i32>(round(origin_f.xyz));
  let spacing = origin_f.w;
  let f = wp / spacing - vec3<f32>(origin_cell) - vec3<f32>(0.5);
  let max_c = f32(res - 1);
  if (f.x < 0.0 || f.x > max_c || f.y < 0.0 || f.y > max_c || f.z < 0.0 || f.z > max_c) {
    return vec4<f32>(0.0);
  }
  let base = vec3<i32>(floor(f));
  let frac = fract(f);
  var rad_sum = vec3<f32>(0.0);
  var w_sum = 0.0;
  for (var dz = 0; dz <= 1; dz = dz + 1) {
    let wz = select(1.0 - frac.z, frac.z, dz == 1);
    for (var dy = 0; dy <= 1; dy = dy + 1) {
      let wy = select(1.0 - frac.y, frac.y, dy == 1);
      for (var dx = 0; dx <= 1; dx = dx + 1) {
        let wx = select(1.0 - frac.x, frac.x, dx == 1);
        let trilin = wx * wy * wz;
        if (trilin <= 1e-5) {
          continue;
        }
        let lc = clamp(base + vec3<i32>(dx, dy, dz), vec3<i32>(0), vec3<i32>(res - 1));
        let p_idx = rc_lookup_probe_index(lc, clipmap);
        if (p_idx == RC_INVALID_PROBE_INDEX || rc_meta[p_idx].world_offset_valid.w <= 0.1) {
          continue;
        }
        let probe_pos = rc_probe_world_pos(origin_cell + lc, spacing, p_idx);
        let vis_w = sample_rc_probe_visibility(p_idx, probe_pos, wp, spacing);
        if (vis_w <= 1e-4) {
          continue;
        }
        // Bake raw un-parallaxed probe radiance to eliminate double-parallax distortion;
        // dynamic-gi-translucency-rc-refl.wgsl applies single exact parallax + CorrectionFactor.
        let samp = sample_rc_probe_radiance(p_idx, rd);
        if (samp.a <= 0.0005) {
          continue;
        }
        let w = trilin * vis_w * saturate(rc_meta[p_idx].world_offset_valid.w);
        rad_sum += max(samp.rgb, vec3<f32>(0.0)) * w;
        w_sum += w;
      }
    }
  }
  if (w_sum <= 1e-5) {
    return vec4<f32>(0.0);
  }
  return vec4<f32>(rad_sum / w_sum, 1.0);
}

fn tr_rc_eval_world_radiance(wp: vec3<f32>, rd: vec3<f32>) -> vec4<f32> {
  if (u_rc.params2.y == 0u) {
    return vec4<f32>(0.0);
  }
  let num_clipmaps = u_rc.params0.y;
  for (var c: u32 = 0u; c < num_clipmaps; c = c + 1u) {
    let s = tr_rc_sample_clipmap_radiance(wp, rd, c);
    if (s.a > 0.5) {
      return s;
    }
  }
  return vec4<f32>(0.0);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let px = vec2<i32>(gid.xy);
  let out_dims = vec2<i32>(textureDimensions(out_rc_atlas));
  if (px.x >= out_dims.x || px.y >= out_dims.y) {
    return;
  }
  let gi_dims = vec2<i32>(textureDimensions(t_translucency_gi, 0));
  if (px.y < gi_dims.y) {
    if (px.x < gi_dims.x) {
      textureStore(out_rc_atlas, px, textureLoad(t_translucency_gi, px, 0));
    } else {
      textureStore(out_rc_atlas, px, vec4<f32>(0.0));
    }
    return;
  }
  if (px.y == out_dims.y - 1) {
    if (px.x == 0) {
      let max_r = max(u_dynamic_gi.refl_params.y, 0.08);
      let refl_i = max(u_dynamic_gi.refl_params.x, 0.0);
      let refl_on = u_dynamic_gi.refl_params.z > 0.5;
      let rc_on = select(0.0, 1.0, refl_on && u_rc.params2.y != 0u && u_dynamic_gi.gi_params.z > 0.5);
      textureStore(out_rc_atlas, px, vec4<f32>(max_r, refl_i, rc_on, 1.0));
    } else if (px.x == 1) {
      textureStore(out_rc_atlas, px, vec4<f32>(f32(gi_dims.x), f32(gi_dims.y), 1337.0, 1.0));
    } else {
      textureStore(out_rc_atlas, px, vec4<f32>(0.0));
    }
    return;
  }
  let rc_y = px.y - gi_dims.y;
  let mode_code = u32(u_dynamic_gi.gi_params.z + 0.5);
  let refl_on = u_dynamic_gi.refl_params.z > 0.5;
  if (!refl_on || mode_code == 0u || u_rc.params2.y == 0u || px.x >= 256 || rc_y >= 256) {
    textureStore(out_rc_atlas, px, vec4<f32>(0.0));
    return;
  }
  let is_outer = rc_y >= 128;
  let local_y = select(rc_y, rc_y - 128, is_outer);
  let spacing = select(3.0, 12.0, is_outer);
  let half_ext = spacing * 4.0;
  let origin = floor((u_dynamic_gi.cam_pos_maxdist.xyz - vec3<f32>(half_ext)) / spacing) * spacing;
  let tile_x = px.x >> 3;
  let tile_y = local_y >> 3;
  let p_idx = tile_y * 32 + tile_x;
  let vx = p_idx & 7;
  let vy = (p_idx >> 3) & 7;
  let vz = (p_idx >> 6) & 7;
  let probe_wp = origin + (vec3<f32>(f32(vx), f32(vy), f32(vz)) + vec3<f32>(0.5)) * spacing;
  let ox = (px.x & 7) - 1;
  let oy = (local_y & 7) - 1;
  let wrapped = oct_wrap_n(vec2<i32>(ox, oy), 6);
  let oct_uv = (vec2<f32>(wrapped) + vec2<f32>(0.5)) * (1.0 / 6.0);
  let rd = rc_equi_area_decode(oct_uv);
  let s = tr_rc_eval_world_radiance(probe_wp, rd);
  let rad = min(max(s.rgb * max(u_dynamic_gi.refl_params.x, 0.0), vec3<f32>(0.0)), vec3<f32>(65000.0));
  textureStore(out_rc_atlas, px, vec4<f32>(rad, s.a));
}
`;

/**
 *:
 * Lightweight translucent-surface opaque Radiance Cache marking pass (run BEFORE `rc-update-used`)
 * so transparent surfaces floating in open air mark surrounding opaque RC probes instead of
 * dropping to unshadowed outdoor SkyLight IBL.
 * - `cs_mark_from_depth`: marks opaque RC from a translucent depth map (with HZB occlusion test).
 * - `cs_mark_clipmap_frustum`: 1024-thread (16 WG) fallback marking in-frustum, HZB-visible cells
 *   of the 2 translucency RC clipmaps (3m / 12m) when no pre-RC translucent depth map is available.
 */
export const WGSL_DYNAMIC_GI_TRANSLUCENCY_MARK_RC = /* wgsl */ `
${DYNAMIC_GI_SHARED_COMMON_WGSL}

@group(0) @binding(0) var<uniform> u_dynamic_gi: DynamicGiUniforms;
@group(0) @binding(1) var<uniform> u_rc: RcUniforms;
@group(0) @binding(2) var t_hzb: texture_2d<f32>;
@group(0) @binding(3) var t_tr_depth: texture_2d<f32>;
@group(0) @binding(4) var<storage, read_write> rc_indir_curr: array<u32>;

fn tr_mark_rc_trilinear(wp: vec3<f32>, clipmap: u32) -> f32 {
  let res = i32(u_rc.params0.x);
  let origin_f = u_rc.clipmap_origin[clipmap];
  let origin_cell = vec3<i32>(round(origin_f.xyz));
  let spacing = origin_f.w;
  let f = wp / spacing - vec3<f32>(origin_cell) - vec3<f32>(0.5);
  let max_c = f32(res - 1);
  if (f.x < 0.0 || f.x > max_c || f.y < 0.0 || f.y > max_c || f.z < 0.0 || f.z > max_c) {
    return -1.0;
  }
  let base = vec3<i32>(floor(f));
  for (var dz = 0; dz <= 1; dz = dz + 1) {
    for (var dy = 0; dy <= 1; dy = dy + 1) {
      for (var dx = 0; dx <= 1; dx = dx + 1) {
        let lc = clamp(base + vec3<i32>(dx, dy, dz), vec3<i32>(0), vec3<i32>(res - 1));
        rc_indir_curr[rc_indir_index(lc, clipmap, u_rc.params0.x)] = RC_USED_PROBE_INDEX;
      }
    }
  }
  return min(min(f.x, max_c - f.x), min(min(f.y, max_c - f.y), min(f.z, max_c - f.z)));
}

fn tr_mark_world_pos(wp: vec3<f32>, clipmap_dither: f32) {
  let num_clipmaps = u_rc.params0.y;
  for (var c: u32 = 0u; c < num_clipmaps; c = c + 1u) {
    let edge = tr_mark_rc_trilinear(wp, c);
    if (edge >= 0.0) {
      if (edge < 4.0 * clipmap_dither && c + 1u < num_clipmaps) {
        let _m = tr_mark_rc_trilinear(wp, c + 1u);
      }
      return;
    }
  }
}

@compute @workgroup_size(8, 8, 1)
fn cs_mark_from_depth(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (u_rc.params2.y == 0u || u_dynamic_gi.refl_params.z < 0.5 || u_dynamic_gi.gi_params.z < 0.5) {
    return;
  }
  let dims = vec2<i32>(textureDimensions(t_tr_depth, 0));
  let px = vec2<i32>(gid.xy);
  if (px.x >= dims.x || px.y >= dims.y) {
    return;
  }
  let tr_z = textureLoad(t_tr_depth, px, 0).r;
  if (tr_z <= 0.0) {
    return;
  }
  let uv = (vec2<f32>(px) + vec2<f32>(0.5)) / max(vec2<f32>(dims), vec2<f32>(1.0));
  let hzb_furthest = dynamic_gi_hzb_load_mip(t_hzb, uv, 2).x;
  if (hzb_furthest > 0.0 && tr_z < hzb_furthest * 0.995) {
    return;
  }
  let wp = dynamic_gi_reconstruct_world(uv, tr_z, u_dynamic_gi.inv_view_proj);
  let frame_u = u32(u_dynamic_gi.screen_frame.z);
  let dither = dynamic_gi_ign(vec2<f32>(px) + vec2<f32>(0.5), f32(frame_u & 7u));
  tr_mark_world_pos(wp, dither);
}

@compute @workgroup_size(64, 1, 1)
fn cs_mark_clipmap_frustum(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (u_rc.params2.y == 0u || u_dynamic_gi.refl_params.z < 0.5 || u_dynamic_gi.gi_params.z < 0.5) {
    return;
  }
  let idx = gid.x;
  if (idx >= 1024u) {
    return;
  }
  let is_outer = idx >= 512u;
  let local_idx = idx & 511u;
  let spacing = select(3.0, 12.0, is_outer);
  let half_ext = spacing * 4.0;
  let origin = floor((u_dynamic_gi.cam_pos_maxdist.xyz - vec3<f32>(half_ext)) / spacing) * spacing;
  let vx = local_idx & 7u;
  let vy = (local_idx >> 3u) & 7u;
  let vz = (local_idx >> 6u) & 7u;
  let wp = origin + (vec3<f32>(f32(vx), f32(vy), f32(vz)) + vec3<f32>(0.5)) * spacing;

  let clip = u_dynamic_gi.view_proj * vec4<f32>(wp, 1.0);
  if (clip.w <= 0.05) {
    return;
  }
  let ndc = clip.xyz / clip.w;
  if (abs(ndc.x) > 1.15 || abs(ndc.y) > 1.15 || ndc.z <= 0.0 || ndc.z >= 1.0) {
    return;
  }
  let uv = saturate(vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5));
  let hzb_furthest = dynamic_gi_hzb_load_mip(t_hzb, uv, 3).x;
  // Reverse-Z: mark only probes in front of opaque Furthest-HZB (open air visible to camera).
  if (hzb_furthest > 0.0 && ndc.z < hzb_furthest * 0.95) {
    return;
  }
  tr_mark_world_pos(wp, 0.5);
}
`;

const DYNAMIC_GI_WATER_GBUFFER_DECODE_WGSL = STANDARD_GBUFFER_WGSL.replace(
  /^\s*#define_import_path\s+[^\n]*\n?/gm,
  '',
).replace(
  /@id\(64003\)\s+override\s+standardSceneNormalLayout\s*:\s*u32\s*=\s*0u;/,
  'const standardSceneNormalLayout : u32 = 1u;',
);

/**
 * Unpacks Deferred SLW Water GBuffer (`normalPacked` + `specular`) into DynamicGi's secondary-surface
 * `normalRough` (`rgba16float`: world normal + roughness on SLW reflection pixels, `(0,0,0,1)` elsewhere).
 * Reuses `water-slw-inner-color` rasterization directly, eliminating the redundant `vs_slw` prepass
 * and supporting CPU Quadtree `WaterMesh` + Gerstner WPO natively.
 */
export const WGSL_DYNAMIC_GI_UNPACK_WATER_GBUFFER = /* wgsl */ `
${DYNAMIC_GI_WATER_GBUFFER_DECODE_WGSL}

@group(0) @binding(0) var gbufferA : texture_2d<u32>;
@group(0) @binding(1) var gbufferB : texture_2d<u32>;
@group(0) @binding(2) var out_normal_rough : texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_unpack_compact(@builtin(global_invocation_id) gid : vec3<u32>) {
  let dims = textureDimensions(out_normal_rough);
  if (gid.x >= dims.x || gid.y >= dims.y) { return; }
  let px = vec2<i32>(gid.xy);
  let gbA = textureLoad(gbufferA, px, 0).r;
  let gbB = textureLoad(gbufferB, px, 0).r;
  let flags = (gbA >> 30u) & 3u;
  if (!compactGBufferSingleLayerWater(gbB) || (flags & COMPACT_WATER_FLAG_REFLECTIONS) == 0u) {
    textureStore(out_normal_rough, px, vec4<f32>(0.0, 0.0, 0.0, 1.0));
    return;
  }
  let n = decodeStandardGBufferNormal(vec2<u32>(gbA, 0u)).xyz;
  let unpackedB = unpack4x8unorm(gbB);
  textureStore(out_normal_rough, px, vec4<f32>(n, clamp(unpackedB.z, 0.04, 1.0)));
}

@compute @workgroup_size(8, 8, 1)
fn cs_unpack_full(@builtin(global_invocation_id) gid : vec3<u32>) {
  let dims = textureDimensions(out_normal_rough);
  if (gid.x >= dims.x || gid.y >= dims.y) { return; }
  let px = vec2<i32>(gid.xy);
  let gbA = textureLoad(gbufferA, px, 0).rg;
  let gbB = textureLoad(gbufferB, px, 0).r;
  let coverage = unpack4x8unorm(gbB).w;
  if (!fullGBufferSingleLayerWater(gbA) || (gbA.y & STANDARD_GBUFFER_WATER_REFLECTIONS_BIT) == 0u || coverage <= 0.0) {
    textureStore(out_normal_rough, px, vec4<f32>(0.0, 0.0, 0.0, 1.0));
    return;
  }
  let nr = decodeStandardGBufferNormal(gbA);
  textureStore(out_normal_rough, px, vec4<f32>(nr.xyz, clamp(nr.w, 0.04, 1.0)));
}
`;

export interface DynamicGiSlwDeferredGbufferSource {
  readonly normalPacked: KernelGraphTextureHandle;
  readonly specular: KernelGraphTextureHandle;
  readonly isCompact: boolean;
}

export interface DynamicGiSecondaryReflResult {
  readonly reflTex: KernelGraphTextureHandle;
  readonly frontDepthTex: KernelGraphTextureHandle;
  readonly isActive?: ((frame?: KernelStandardPipelineFrame) => boolean) | undefined;
}

export type DynamicGiSecondaryReflInstaller = (
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  kind: 'slw' | 'front-layer',
  mainDepth: KernelGraphTextureHandle,
  queueRange: readonly [number, number],
  renderScale?: number,
  waterGbuffer?: DynamicGiSlwDeferredGbufferSource,
) => Result<DynamicGiSecondaryReflResult, KernelError>;

export type DynamicGiSecondarySizeDesc =
  | { readonly width: number; readonly height: number }
  | { readonly scale: number }
  | Record<string, never>;

export interface DynamicGiSecondaryReflContext {
  readonly name: string;
  readonly assets: KernelAssetApi;
  readonly isReflActive: (frame?: KernelStandardPipelineFrame) => boolean;
  readonly isFarFieldEnabled?: ((frame?: KernelStandardPipelineFrame) => boolean) | undefined;
  readonly fullSizeDesc?: DynamicGiSecondarySizeDesc | undefined;
  readonly halfSizeDesc?: DynamicGiSecondarySizeDesc | undefined;
  readonly getUbo: () => { readonly offset: number; readonly length: number };
  /**
   * Optional primary `DynamicGiUniforms` backing bytes (944 B). When provided, each secondary pass
   * (`slw` / `front-layer`) uploads its own UBO slice with exact `refl_extra.x = downsampleFactor`,
   * `refl_extra.y = maxReflRays`, and `refl_extra.w = reflFlags` (fixing shared-UBO mismatch).
   */
  readonly getUboBytes?: (() => Uint8Array) | undefined;
  /** Optional secondary downsample factor (`1` = full-res, `2` = half-res). Defaults to `2`. */
  readonly getDownsampleFactor?:
    | ((kind: 'slw' | 'front-layer') => DynamicGiReflectionDownsampleFactor)
    | undefined;
  /**
   * Optional denoising enable toggle (config parameter).
   * Defaults to `false` for 1x1 full-res `slw` mirror water, `true` otherwise.
   */
  readonly isDenoisingEnabled?:
    | ((
        kind: 'slw' | 'front-layer',
        downsampleFactor: DynamicGiReflectionDownsampleFactor,
      ) => boolean)
    | undefined;
  /** Optional render dimensions resolver for secondary tile classification and UBO ray cap. */
  readonly getRenderDims?:
    | ((frame: KernelStandardPipelineFrame) => { readonly rw: number; readonly rh: number })
    | undefined;
  /**
   * Optional 8x8 tile classification shaders and buffers shared sequentially with primary
   * reflections so secondary trace/resolve/denoise/spatial execute only on active water/glass tiles.
   */
  readonly tiles?:
    | {
        readonly shaders: DynamicGiReflTileShaders;
        readonly bufs: DynamicGiReflTileBuffers;
        readonly graphBufs: DynamicGiReflTileGraphHandles;
      }
    | undefined;
  /** Optional two-stage Standard PBR Hit Lighting bookmark/compaction context. */
  readonly pbrHit?: DynamicGiReflPbrHitPassContext | undefined;
  readonly getHalfGroups: (frame: KernelStandardPipelineFrame) => readonly [number, number];
  readonly getFullGroups: (frame: KernelStandardPipelineFrame) => readonly [number, number];
  readonly shaders: {
    readonly reflTrace: ShaderProgramId;
    readonly reflTraceSecondary?: ShaderProgramId | undefined;
    readonly spSetupIndirect: ShaderProgramId;
    readonly reflTraceHwrt: ShaderProgramId;
    readonly reflResolve: ShaderProgramId;
    readonly reflDenoise: ShaderProgramId;
    readonly reflSpatial: ShaderProgramId;
    readonly clearReflCtrl: ShaderProgramId;
    readonly linearSampler: SamplerId;
    readonly repeatSampler: SamplerId;
  };
  readonly handles: {
    readonly hzb: KernelGraphTextureHandle;
    readonly srcColor: KernelGraphTextureHandle;
    readonly prevSceneColor?: KernelGraphTextureHandle | undefined;
    readonly gbufDiffuse: KernelGraphTextureHandle;
    readonly giRead: KernelGraphTextureHandle;
    readonly giGeomRead: KernelGraphTextureHandle;
    readonly sceneVelocity: KernelGraphTextureHandle;
    readonly dummyReflRead: KernelGraphTextureHandle;
    readonly opaqueGbufNormal?: KernelGraphTextureHandle | undefined;
    readonly opaqueDepthView?: KernelGraphTextureViewHandle | undefined;
    readonly rcFinalIrr: KernelGraphTextureHandle;
    readonly rcFinalRad?: KernelGraphTextureHandle | undefined;
    readonly rcOcc: KernelGraphTextureHandle;
    readonly rcUbo: KernelGraphBufferHandle;
    readonly rcIndir: KernelGraphBufferHandle;
    readonly rcMeta: KernelGraphBufferHandle;
    readonly scUpdateCtx: KernelGraphBufferHandle;
    readonly wlgBuf: KernelGraphBufferHandle;
    readonly reflCtrl: KernelGraphBufferHandle;
    readonly reflHwrtRays: KernelGraphBufferHandle;
    readonly reflIndirectArgs: KernelGraphBufferHandle;
    readonly atmoIblCube?: KernelGraphTextureHandle | undefined;
    readonly lightFunctionAtlas?: KernelGraphTextureHandle | undefined;
    readonly cloudShadowMap?: KernelGraphTextureHandle | undefined;
  };
  readonly acquireHistory: (
    key: string,
    frame: KernelStandardPipelineFrame,
  ) => TemporalHistorySlot | undefined;
  readonly getDummyReflTextures: () => {
    readonly read: TextureId;
    readonly write: TextureId;
  };
  readonly getBuffers: () => {
    readonly rcUbo: BufferId;
    readonly rcIndir: BufferId;
    readonly rcMeta: BufferId;
    readonly wlg: BufferId;
    readonly reflCtrl: BufferId;
    readonly reflHwrtRays: BufferId;
    readonly reflIndirectArgs: BufferId;
    readonly dummyCustomCtrl: BufferId;
    readonly dummyCustomHits: BufferId;
  };
  readonly bindLightMods: (
    frame: KernelStandardPipelineFrame,
    b: BindingSetBuilder,
    startSlot: number,
  ) => void;
  readonly bindCloudShadow?: DynamicGiCloudShadowBinder | undefined;
  readonly getPrepassShader: (
    kind: 'slw' | 'front-layer',
    depthFormat: GPUTextureFormat,
    skinned?: boolean,
  ) => ShaderProgramId | 0;
  readonly getWaterGbufferUnpackShader?: ((isCompact: boolean) => ShaderProgramId | 0) | undefined;
  /** Optional Custom Surface Hit Lighting wiring for SLW & Front-Layer secondary reflections (zero cost when absent or no custom surfaces exist). */
  readonly customHit?:
    | {
        readonly isEnabled: (frame: KernelStandardPipelineFrame) => boolean;
        readonly getShaders: () => DynamicGiCustomHitShaders | undefined;
        readonly bufs: DynamicGiCustomHitBuffers;
        readonly graphBufs: DynamicGiCustomHitGraphHandles;
      }
    | undefined;
}

interface SecondaryHistPair {
  readonly read: KernelGraphTextureHandle;
  readonly write: KernelGraphTextureHandle;
}

interface SecondaryReflTextures {
  readonly prepassDepth: KernelGraphTextureHandle | undefined;
  readonly prepassDepthView: ReturnType<
    KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['view']
  >;
  readonly normalRough: SecondaryHistPair;
  readonly frontDepthTex: KernelGraphTextureHandle;
  readonly reflRaw: KernelGraphTextureHandle;
  readonly reflRay: KernelGraphTextureHandle;
  readonly reflOut: KernelGraphTextureHandle;
  readonly reflHist: SecondaryHistPair | undefined;
  readonly reflMeta: SecondaryHistPair | undefined;
  readonly reflFilt: KernelGraphTextureHandle | undefined;
}

type UniformSliceWriter = {
  readonly writeUniform: (bytes: Uint8Array) => {
    readonly offset: number;
    readonly length: number;
  };
};

type SecUboGetter = (
  frame: KernelStandardPipelineFrame,
  res: UniformSliceWriter,
) => { readonly offset: number; readonly length: number };

function resolveSecondaryDims(
  ctx: DynamicGiSecondaryReflContext,
  frame: KernelStandardPipelineFrame,
  scale: number,
): { readonly rw: number; readonly rh: number } {
  if (ctx.getRenderDims !== undefined) return ctx.getRenderDims(frame);
  const [gx, gy] = ctx.getFullGroups(frame);
  if (gx > 0 && gy > 0) return { rw: gx * 8, rh: gy * 8 };
  return {
    rw: Math.max(1, Math.round((frame.width || 1) * scale)),
    rh: Math.max(1, Math.round((frame.height || 1) * scale)),
  };
}

function createSecondaryUboAccessor(
  ctx: DynamicGiSecondaryReflContext,
  scale: number,
  secDs: DynamicGiReflectionDownsampleFactor,
  denoisingEnabled: boolean,
): {
  readonly getForPass: SecUboGetter;
  readonly getLatest: () => { readonly offset: number; readonly length: number };
} {
  const secUboBytes = new Uint8Array(DYNAMIC_GI_UNIFORM_BYTES);
  const secUboF32 = new Float32Array(secUboBytes.buffer);
  let lastFrame: KernelStandardPipelineFrame | undefined;
  let lastSlice = { offset: 0, length: 0 };
  let hasUploaded = false;

  const getForPass: SecUboGetter = (frame, res) => {
    if (ctx.getUboBytes === undefined) {
      lastSlice = ctx.getUbo();
      hasUploaded = true;
      return lastSlice;
    }
    if (lastFrame !== frame || !hasUploaded) {
      const src = ctx.getUboBytes();
      secUboBytes.fill(0);
      secUboBytes.set(src.subarray(0, Math.min(src.byteLength, DYNAMIC_GI_UNIFORM_BYTES)));
      const { rw, rh } = resolveSecondaryDims(ctx, frame, scale);
      const { maxReflRays } = computeReflTraceExtent(rw, rh, secDs);
      const prevFlags =
        Math.round(secUboF32[211] ?? 0) &
        ~(DYNAMIC_GI_REFL_FLAG_SECONDARY | DYNAMIC_GI_REFL_FLAG_SKIP_DENOISE);
      const secFlags =
        prevFlags |
        DYNAMIC_GI_REFL_FLAG_SECONDARY |
        (denoisingEnabled ? 0 : DYNAMIC_GI_REFL_FLAG_SKIP_DENOISE);
      secUboF32[208] = secDs;
      secUboF32[209] = maxReflRays;
      secUboF32[211] = secFlags;
      lastSlice = res.writeUniform(secUboBytes);
      lastFrame = frame;
      hasUploaded = true;
    }
    return lastSlice;
  };

  const getLatest = () => (hasUploaded ? lastSlice : ctx.getUbo());
  return { getForPass, getLatest };
}

function importSecondaryHistPair(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DynamicGiSecondaryReflContext,
  key: string,
  colorDomain?: number,
): Result<SecondaryHistPair, KernelError> {
  const desc =
    colorDomain !== undefined
      ? { format: 'rgba16float' as const, colorDomain }
      : { format: 'rgba16float' as const };
  const rd = builder.importTexture(`${key}-read`, desc, (f) => {
    const slot = ctx.acquireHistory(key, f);
    return (slot?.read ?? ctx.getDummyReflTextures().read) as never;
  });
  if (!rd.ok) return rd;
  const wr = builder.importTexture(`${key}-write`, desc, (f) => {
    const slot = ctx.acquireHistory(key, f);
    return (slot?.write ?? ctx.getDummyReflTextures().write) as never;
  });
  if (!wr.ok) return wr;
  return ok({ read: rd.value, write: wr.value });
}

function createSecondaryReflTextures(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DynamicGiSecondaryReflContext,
  prefix: string,
  mainDepth: KernelGraphTextureHandle,
  depthFormat: GPUTextureFormat,
  scale: number,
  reuseMainDepth: boolean,
  secDs: DynamicGiReflectionDownsampleFactor,
  denoisingEnabled: boolean,
): Result<SecondaryReflTextures, KernelError> {
  const fullOpt: DynamicGiSecondarySizeDesc = ctx.fullSizeDesc ?? (scale !== 1 ? { scale } : {});
  const halfOpt: DynamicGiSecondarySizeDesc = ctx.halfSizeDesc ?? { scale: scale * 0.5 };
  const traceOpt: DynamicGiSecondarySizeDesc = secDs === 1 ? fullOpt : halfOpt;
  let prepassDepth: KernelGraphTextureHandle | undefined;
  let frontDepthTex: KernelGraphTextureHandle = mainDepth;
  if (!reuseMainDepth) {
    const prepassRes = builder.createTexture(`${prefix}.depth`, {
      format: depthFormat,
      ...fullOpt,
    });
    if (!prepassRes.ok) return prepassRes;
    prepassDepth = prepassRes.value;
    const frontRes = builder.createTexture(`${prefix}.front-depth`, {
      format: 'r32float',
      ...fullOpt,
    });
    if (!frontRes.ok) return frontRes;
    frontDepthTex = frontRes.value;
  }
  const normalRough = importSecondaryHistPair(builder, ctx, `${prefix}.normal-rough-history`);
  if (!normalRough.ok) return normalRough;
  const reflRaw = builder.createTexture(`${prefix}.refl-raw`, {
    format: 'rgba16float',
    ...traceOpt,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!reflRaw.ok) return reflRaw;
  const reflRay = builder.createTexture(`${prefix}.refl-ray`, {
    format: 'rgba16float',
    ...traceOpt,
  });
  if (!reflRay.ok) return reflRay;
  const reflOut = builder.createTexture(`${prefix}.refl-resolved`, {
    format: 'rgba16float',
    ...fullOpt,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!reflOut.ok) return reflOut;
  let reflHist: SecondaryHistPair | undefined;
  let reflMeta: SecondaryHistPair | undefined;
  let reflFilt: KernelGraphTextureHandle | undefined;
  if (denoisingEnabled) {
    const histRes = importSecondaryHistPair(
      builder,
      ctx,
      `${prefix}.refl-history`,
      COLOR_DOMAIN_LINEAR_HDR,
    );
    if (!histRes.ok) return histRes;
    reflHist = histRes.value;
    const metaRes = importSecondaryHistPair(builder, ctx, `${prefix}.refl-meta-history`);
    if (!metaRes.ok) return metaRes;
    reflMeta = metaRes.value;
    const filtRes = builder.createTexture(`${prefix}.refl-filt`, {
      format: 'rgba16float',
      ...fullOpt,
      colorDomain: COLOR_DOMAIN_LINEAR_HDR,
    });
    if (!filtRes.ok) return filtRes;
    reflFilt = filtRes.value;
  }
  return ok({
    prepassDepth,
    prepassDepthView: builder.view(prepassDepth ?? mainDepth, { aspect: 'depth-only' }),
    normalRough: normalRough.value,
    frontDepthTex,
    reflRaw: reflRaw.value,
    reflRay: reflRay.value,
    reflOut: reflOut.value,
    reflHist,
    reflMeta,
    reflFilt,
  });
}

function addSecondaryDenoisePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DynamicGiSecondaryReflContext,
  prefix: string,
  tex: SecondaryReflTextures,
  isActive: (frame?: KernelStandardPipelineFrame) => boolean,
  getSecUbo: SecUboGetter,
): Result<void, KernelError> {
  if (tex.reflHist === undefined || tex.reflMeta === undefined || tex.reflFilt === undefined) {
    return ok(undefined);
  }
  const reflHist = tex.reflHist;
  const reflMeta = tex.reflMeta;
  const reflFilt = tex.reflFilt;
  const h = ctx.handles;
  const s = ctx.shaders;
  const tiles = ctx.tiles;
  // 7. DynamicGiReflectionDenoiserTemporal: surface + virtual hit-depth reprojection with
  // 21-tap YCoCg variance clamping (reuses refl-denoise in secondary-surface !has_mr mode).
  let denoiseBg: BindingSetId | 0 = 0;
  const pDenoise = builder.addComputePass(`${prefix}.refl-denoise`, {
    when: isActive,
    textureReads: [
      tex.reflOut,
      reflHist.read,
      reflMeta.read,
      tex.prepassDepthView,
      tex.normalRough.write,
      h.dummyReflRead,
      tex.normalRough.read,
      h.sceneVelocity,
    ],
    ...(tiles !== undefined
      ? { bufferReads: [tiles.graphBufs.activeTileArgs, tiles.graphBufs.activeTiles] }
      : {}),
    textureWrites: [reflHist.write, reflMeta.write],
    prepare(frame, res) {
      if (tiles !== undefined && tiles.bufs.activeTiles === 0) {
        denoiseBg = 0;
        return;
      }
      const u = getSecUbo(frame, res);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, tex.reflOut);
      res.bindTexture(b, 2, reflHist.read);
      res.bindTexture(b, 3, reflMeta.read);
      res.bindTexture(b, 4, tex.prepassDepthView);
      res.bindTexture(b, 5, tex.normalRough.write);
      res.bindTexture(b, 6, h.dummyReflRead);
      res.bindTexture(b, 7, tex.normalRough.read);
      res.bindTexture(b, 8, reflHist.write);
      res.bindTexture(b, 9, reflMeta.write);
      res.bindTexture(b, 10, h.sceneVelocity);
      res.bindTexture(b, 11, h.dummyReflRead);
      if (tiles !== undefined) {
        b.bindBuffer(12, tiles.bufs.activeTiles, 0);
      }
      denoiseBg = b.finish();
    },
    encode(pass, frame) {
      if (denoiseBg === 0) return;
      if (tiles !== undefined) {
        if (tiles.bufs.activeTileArgs !== 0) {
          pass.dispatchIndirect(
            tiles.shaders.reflDenoiseTiled,
            denoiseBg,
            tiles.bufs.activeTileArgs,
            0,
          );
        }
        return;
      }
      const [gx, gy] = ctx.getFullGroups(frame);
      if (gx > 0 && gy > 0) pass.dispatch(s.reflDenoise, denoiseBg, 0, 0, gx, gy, 1);
    },
  });
  if (!pDenoise.ok) return pDenoise;

  // 8. DynamicGiReflectionDenoiserSpatial: variance-guided Hammersley filter for 1-SPP Hit Lighting.
  let spatialBg: BindingSetId | 0 = 0;
  const pSpatial = builder.addComputePass(`${prefix}.refl-spatial`, {
    when: isActive,
    textureReads: [
      reflHist.write,
      reflMeta.write,
      tex.prepassDepthView,
      tex.normalRough.write,
      h.dummyReflRead,
    ],
    ...(tiles !== undefined
      ? { bufferReads: [tiles.graphBufs.activeTileArgs, tiles.graphBufs.activeTiles] }
      : {}),
    textureWrites: [reflFilt],
    prepare(frame, res) {
      if (tiles !== undefined && tiles.bufs.activeTiles === 0) {
        spatialBg = 0;
        return;
      }
      const u = getSecUbo(frame, res);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, reflHist.write);
      res.bindTexture(b, 2, reflMeta.write);
      res.bindTexture(b, 3, tex.prepassDepthView);
      res.bindTexture(b, 4, tex.normalRough.write);
      res.bindTexture(b, 5, h.dummyReflRead);
      res.bindTexture(b, 6, reflFilt);
      res.bindTexture(b, 7, h.dummyReflRead);
      if (tiles !== undefined) {
        b.bindBuffer(8, tiles.bufs.activeTiles, 0);
      }
      spatialBg = b.finish();
    },
    encode(pass, frame) {
      if (spatialBg === 0) return;
      if (tiles !== undefined) {
        if (tiles.bufs.activeTileArgs !== 0) {
          pass.dispatchIndirect(
            tiles.shaders.reflSpatialTiled,
            spatialBg,
            tiles.bufs.activeTileArgs,
            0,
          );
        }
        return;
      }
      const [gx, gy] = ctx.getFullGroups(frame);
      if (gx > 0 && gy > 0) pass.dispatch(s.reflSpatial, spatialBg, 0, 0, gx, gy, 1);
    },
  });
  if (!pSpatial.ok) return pSpatial;
  return ok(undefined);
}

function addSecondarySurfacePreparationPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DynamicGiSecondaryReflContext,
  prefix: string,
  kind: 'slw' | 'front-layer',
  mainDepth: KernelGraphTextureHandle,
  depthFormat: GPUTextureFormat,
  queueRange: readonly [number, number],
  tex: SecondaryReflTextures,
  isActive: (frame?: KernelStandardPipelineFrame) => boolean,
  waterGbuffer?: DynamicGiSlwDeferredGbufferSource,
): Result<void, KernelError> {
  const normalRough = tex.normalRough.write;
  if (waterGbuffer !== undefined) {
    let unpackBg: BindingSetId | 0 = 0;
    return builder.addComputePass(`${prefix}.unpack-water-gbuffer`, {
      when: (frame) => !frame.compositeOnly && isActive(frame),
      textureReads: [waterGbuffer.normalPacked, waterGbuffer.specular],
      textureWrites: [normalRough],
      prepare(_frame, res) {
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, waterGbuffer.normalPacked);
        res.bindTexture(b, 1, waterGbuffer.specular);
        res.bindTexture(b, 2, normalRough);
        unpackBg = b.finish();
      },
      encode(pass, frame) {
        const shader = ctx.getWaterGbufferUnpackShader?.(waterGbuffer.isCompact) ?? 0;
        if (unpackBg === 0 || shader === 0) return;
        const [gx, gy] = ctx.getFullGroups(frame);
        if (gx > 0 && gy > 0) pass.dispatch(shader, unpackBg, 0, 0, gx, gy, 1);
      },
    });
  }
  const prepassDepth = tex.prepassDepth;
  if (prepassDepth === undefined) return ok(undefined);
  const hasStencil = depthFormat.includes('stencil');
  // 1. Copy opaque depth so hardware Z-test rejects occluded water/glass and keeps only front-most layer.
  const copyDepth = builder.addCopyTexturePass(`${prefix}.copy-depth`, {
    source: mainDepth,
    destination: prepassDepth,
    when: (frame) => !frame.compositeOnly && isActive(frame),
  });
  if (!copyDepth.ok) return copyDepth;
  // 2. Rasterize front-most secondary surface normal + roughness + exact Reverse-Z depth.
  return builder.addRasterPass(`${prefix}.prepass`, {
    when: (frame) => !frame.compositeOnly && isActive(frame),
    colorAttachments: [
      { target: normalRough, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
      { target: tex.frontDepthTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    depthAttachment: {
      target: prepassDepth,
      loadOp: 'load',
      storeOp: 'store',
      ...(hasStencil ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const } : {}),
    },
    encode(pass, frame) {
      if (frame.skipScene4BglDraw) return;
      const slwResolved = resolveShaderForPass(frame, {
        needed: kind === 'slw',
        shaderKey: frame.waterSlwDynamicGiPrepassShaderKey,
        shaderId: frame.waterSlwDynamicGiPrepassShaderId,
        fallback: () => ctx.getPrepassShader(kind, depthFormat, false),
      });
      const overrideShader = slwResolved.shaderId ?? ctx.getPrepassShader(kind, depthFormat, false);
      if (overrideShader === 0) return;
      applyPassViewportScissor(pass, frame);
      const mask = frame.camera.cullMask ?? 0xffff_ffff;
      if (kind === 'front-layer' && frame.skinnedObjectCount > 0) {
        const skinnedShader = ctx.getPrepassShader(kind, depthFormat, true);
        const drawRange = (qMin: number, qMax: number, shader: ShaderProgramId) => {
          if (qMin > qMax) return;
          pass.drawRenderers({
            cullId: frame.mainCullId,
            passTag: PASS_TAG_GBUFFER,
            sortMode: SORT_FRONT_TO_BACK,
            drawFlags: DRAW_FLAG_INSTANCING,
            queueMin: qMin,
            queueMax: qMax,
            layerMask: mask,
            viewUniformOffset: frame.viewUniformOffset,
            viewUniformLength: frame.viewUniformLength,
            overrideShader: shader,
            passAttachmentId: PASS_ATTACHMENT_ID_DYNAMIC_GI_FRONT_LAYER,
          });
        };
        const lo = queueRange[0];
        const hi = queueRange[1];
        drawRange(lo, Math.min(hi, 3198), overrideShader);
        if (skinnedShader !== 0 && lo <= 3199 && hi >= 3199) drawRange(3199, 3199, skinnedShader);
        drawRange(Math.max(lo, 3200), Math.min(hi, 3498), overrideShader);
        if (skinnedShader !== 0 && lo <= 3499 && hi >= 3499) drawRange(3499, 3499, skinnedShader);
        drawRange(Math.max(lo, 3500), hi, overrideShader);
        return;
      }
      pass.drawRenderers({
        cullId: frame.mainCullId,
        passTag: PASS_TAG_GBUFFER,
        sortMode: SORT_FRONT_TO_BACK,
        drawFlags: DRAW_FLAG_INSTANCING,
        queueMin: queueRange[0],
        queueMax: queueRange[1],
        layerMask: mask,
        viewUniformOffset: frame.viewUniformOffset,
        viewUniformLength: frame.viewUniformLength,
        overrideShader,
        passAttachmentId: PASS_ATTACHMENT_ID_DYNAMIC_GI_FRONT_LAYER,
      });
    },
  });
}

function addSecondaryTileClassificationPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DynamicGiSecondaryReflContext,
  prefix: string,
  tex: SecondaryReflTextures,
  scale: number,
  secDs: DynamicGiReflectionDownsampleFactor,
  isActive: (frame?: KernelStandardPipelineFrame) => boolean,
  getSecUbo: SecUboGetter,
): Result<void, KernelError> {
  const tiles = ctx.tiles;
  if (tiles === undefined) return ok(undefined);
  const { shaders: ts, bufs: tb, graphBufs: tgh } = tiles;
  const h = ctx.handles;

  let initBg: BindingSetId | 0 = 0;
  const pInit = builder.addComputePass(`${prefix}.refl-tile-init`, {
    when: isActive,
    bufferWrites: [
      tgh.activeTileArgs,
      tgh.clearTileArgs,
      tgh.traceTileArgs,
      tgh.clearTraceTileArgs,
      h.reflCtrl,
    ],
    prepare(frame, res) {
      getSecUbo(frame, res);
      if (tb.activeTileArgs === 0) {
        initBg = 0;
        return;
      }
      const b = res.beginBindingSet();
      b.bindBuffer(5, tb.activeTileArgs, 0);
      b.bindBuffer(7, tb.clearTileArgs, 0);
      b.bindBuffer(10, tb.traceTileArgs, 0);
      b.bindBuffer(12, tb.clearTraceTileArgs, 0);
      b.bindBuffer(14, ctx.getBuffers().reflCtrl, 0);
      initBg = b.finish();
    },
    encode(pass) {
      if (initBg !== 0) pass.dispatch(ts.initIndirect, initBg, 0, 0, 1, 1, 1);
    },
  });
  if (!pInit.ok) return pInit;

  let clsBg: BindingSetId | 0 = 0;
  const pClassify = builder.addComputePass(`${prefix}.refl-classify-tiles`, {
    when: isActive,
    textureReads: [tex.prepassDepthView, tex.normalRough.write, h.dummyReflRead],
    bufferWrites: [
      tgh.activeTileArgs,
      tgh.activeTiles,
      tgh.clearTileArgs,
      tgh.clearTiles,
      tgh.tileMask,
    ],
    prepare(frame, res) {
      if (tb.activeTiles === 0) {
        clsBg = 0;
        return;
      }
      const u = getSecUbo(frame, res);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, tex.prepassDepthView);
      res.bindTexture(b, 2, tex.normalRough.write);
      res.bindTexture(b, 3, h.dummyReflRead);
      res.bindTexture(b, 4, h.dummyReflRead);
      b.bindBuffer(5, tb.activeTileArgs, 0);
      b.bindBuffer(6, tb.activeTiles, 0);
      b.bindBuffer(7, tb.clearTileArgs, 0);
      b.bindBuffer(8, tb.clearTiles, 0);
      b.bindBuffer(9, tb.tileMask, 0);
      clsBg = b.finish();
    },
    encode(pass, frame) {
      if (clsBg === 0) return;
      const { rw, rh } = resolveSecondaryDims(ctx, frame, scale);
      const { resolveTilesX, resolveTilesY } = computeReflTileCounts(rw, rh);
      pass.dispatch(ts.classifyTiles, clsBg, 0, 0, resolveTilesX, resolveTilesY, 1);
    },
  });
  if (!pClassify.ok) return pClassify;

  if (secDs === 2) {
    let cls2Bg: BindingSetId | 0 = 0;
    const pClassify2x2 = builder.addComputePass(`${prefix}.refl-classify-trace-tiles-2x2`, {
      when: isActive,
      bufferReads: [tgh.tileMask],
      bufferWrites: [
        tgh.traceTileArgs,
        tgh.traceTiles,
        tgh.clearTraceTileArgs,
        tgh.clearTraceTiles,
      ],
      prepare(frame, res) {
        if (tb.traceTiles === 0) {
          cls2Bg = 0;
          return;
        }
        const u = getSecUbo(frame, res);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, u.offset, u.length);
        b.bindBuffer(9, tb.tileMask, 0);
        b.bindBuffer(10, tb.traceTileArgs, 0);
        b.bindBuffer(11, tb.traceTiles, 0);
        b.bindBuffer(12, tb.clearTraceTileArgs, 0);
        b.bindBuffer(13, tb.clearTraceTiles, 0);
        cls2Bg = b.finish();
      },
      encode(pass, frame) {
        if (cls2Bg === 0) return;
        const { rw, rh } = resolveSecondaryDims(ctx, frame, scale);
        const { traceTiles2x2X, traceTiles2x2Y } = computeReflTileCounts(rw, rh);
        pass.dispatch(
          ts.classifyTraceTiles2x2,
          cls2Bg,
          0,
          0,
          Math.ceil(traceTiles2x2X / 8),
          Math.ceil(traceTiles2x2Y / 8),
          1,
        );
      },
    });
    if (!pClassify2x2.ok) return pClassify2x2;
  }

  let clearTrBg: BindingSetId | 0 = 0;
  const pClearTr = builder.addComputePass(`${prefix}.refl-clear-unused-trace-tiles`, {
    when: isActive,
    bufferReads:
      secDs === 1
        ? [tgh.clearTileArgs, tgh.clearTiles]
        : [tgh.clearTraceTileArgs, tgh.clearTraceTiles],
    textureWrites: [tex.reflRaw, tex.reflRay],
    prepare(_frame, res) {
      const tileBuf = secDs === 1 ? tb.clearTiles : tb.clearTraceTiles;
      if (tileBuf === 0) {
        clearTrBg = 0;
        return;
      }
      const b = res.beginBindingSet();
      b.bindBuffer(0, tileBuf, 0);
      res.bindTexture(b, 1, tex.reflRaw);
      res.bindTexture(b, 2, tex.reflRay);
      clearTrBg = b.finish();
    },
    encode(pass) {
      if (clearTrBg === 0) return;
      const args = secDs === 1 ? tb.clearTileArgs : tb.clearTraceTileArgs;
      if (args !== 0) pass.dispatchIndirect(ts.clearUnusedTraceTiles, clearTrBg, args, 0);
    },
  });
  return pClearTr;
}

function addSecondaryTracePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DynamicGiSecondaryReflContext,
  prefix: string,
  tex: SecondaryReflTextures,
  secDs: DynamicGiReflectionDownsampleFactor,
  isActive: (frame?: KernelStandardPipelineFrame) => boolean,
  getSecUbo: SecUboGetter,
): Result<void, KernelError> {
  const h = ctx.handles;
  const s = ctx.shaders;
  const tiles = ctx.tiles;
  const normalRough = tex.normalRough.write;
  const useTiled = tiles !== undefined;
  const tiledPrevSc = h.prevSceneColor ?? h.dummyReflRead;
  const secondaryPrevColor =
    s.reflTraceSecondary !== undefined && s.reflTraceSecondary !== 0 ? h.prevSceneColor : undefined;
  const traceShader = useTiled
    ? tiles.shaders.reflTraceTiled
    : secondaryPrevColor !== undefined
      ? (s.reflTraceSecondary as ShaderProgramId)
      : s.reflTrace;
  let traceBg: BindingSetId | 0 = 0;
  return builder.addComputePass(`${prefix}.refl-trace`, {
    when: isActive,
    textureReads: [
      tex.prepassDepthView,
      h.hzb,
      normalRough,
      h.dummyReflRead,
      h.srcColor,
      h.gbufDiffuse,
      h.giRead,
      h.giGeomRead,
      h.rcFinalIrr,
      h.rcOcc,
      h.sceneVelocity,
      ...(useTiled ? [tiledPrevSc] : secondaryPrevColor !== undefined ? [secondaryPrevColor] : []),
    ],
    bufferReads: [
      h.rcUbo,
      h.rcIndir,
      h.rcMeta,
      ...(useTiled
        ? secDs === 1
          ? [tiles.graphBufs.activeTileArgs, tiles.graphBufs.activeTiles]
          : [tiles.graphBufs.traceTileArgs, tiles.graphBufs.traceTiles]
        : []),
    ],
    textureWrites: [tex.reflRaw, tex.reflRay],
    bufferWrites: [h.reflCtrl, h.reflHwrtRays],
    prepare(frame, res) {
      if (useTiled) {
        const tileBuf = secDs === 1 ? tiles.bufs.activeTiles : tiles.bufs.traceTiles;
        if (tileBuf === 0) {
          traceBg = 0;
          return;
        }
      }
      const bufs = ctx.getBuffers();
      const u = getSecUbo(frame, res);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, tex.prepassDepthView);
      res.bindTexture(b, 2, h.hzb);
      res.bindTexture(b, 3, normalRough);
      res.bindTexture(b, 4, h.dummyReflRead);
      res.bindTexture(b, 5, h.srcColor);
      res.bindTexture(b, 6, h.gbufDiffuse);
      res.bindTexture(b, 7, h.giRead);
      res.bindTexture(b, 8, h.giGeomRead);
      b.bindBuffer(9, bufs.rcUbo, 0);
      b.bindBuffer(10, bufs.rcIndir, 0);
      b.bindBuffer(11, bufs.rcMeta, 0);
      res.bindTexture(b, 12, h.rcFinalIrr);
      res.bindTexture(b, 13, h.rcOcc);
      b.bindSampler(14, s.linearSampler);
      res.bindTexture(b, 15, tex.reflRaw);
      res.bindTexture(b, 16, tex.reflRay);
      b.bindBuffer(17, bufs.reflCtrl, 0);
      b.bindBuffer(18, bufs.reflHwrtRays, 0);
      res.bindTexture(b, 19, h.dummyReflRead);
      if (useTiled) {
        res.bindTexture(b, 21, tiledPrevSc);
        const tileBuf = secDs === 1 ? tiles.bufs.activeTiles : tiles.bufs.traceTiles;
        b.bindBuffer(22, tileBuf, 0);
      } else if (secondaryPrevColor !== undefined) {
        res.bindTexture(b, 21, secondaryPrevColor);
      }
      res.bindTexture(b, 23, h.sceneVelocity);
      traceBg = b.finish();
    },
    encode(pass, frame) {
      if (traceBg === 0) return;
      if (useTiled) {
        const args = secDs === 1 ? tiles.bufs.activeTileArgs : tiles.bufs.traceTileArgs;
        if (args !== 0) pass.dispatchIndirect(traceShader, traceBg, args, 0);
        return;
      }
      const [gx, gy] = secDs === 1 ? ctx.getFullGroups(frame) : ctx.getHalfGroups(frame);
      if (gx > 0 && gy > 0) pass.dispatch(traceShader, traceBg, 0, 0, gx, gy, 1);
    },
  });
}

function addSecondaryCtrlAndSetupPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DynamicGiSecondaryReflContext,
  prefix: string,
  tex: SecondaryReflTextures,
  scale: number,
  secDs: DynamicGiReflectionDownsampleFactor,
  isActive: (frame?: KernelStandardPipelineFrame) => boolean,
  secUbo: { readonly getForPass: SecUboGetter },
): Result<void, KernelError> {
  const h = ctx.handles;
  const s = ctx.shaders;
  const tiles = ctx.tiles;
  if (tiles !== undefined) {
    const clsRes = addSecondaryTileClassificationPasses(
      builder,
      ctx,
      prefix,
      tex,
      scale,
      secDs,
      isActive,
      secUbo.getForPass,
    );
    if (!clsRes.ok) return clsRes;
  } else {
    let clearCtrlBg: BindingSetId | 0 = 0;
    const pClearCtrl = builder.addComputePass(`${prefix}.refl-clear-ctrl`, {
      when: isActive,
      bufferWrites: [h.reflCtrl],
      prepare(frame, res) {
        secUbo.getForPass(frame, res);
        const bufs = ctx.getBuffers();
        const b = res.beginBindingSet();
        b.bindBuffer(0, bufs.reflCtrl, 0);
        clearCtrlBg = b.finish();
      },
      encode(pass) {
        if (clearCtrlBg !== 0 && s.clearReflCtrl !== 0) {
          pass.dispatch(s.clearReflCtrl, clearCtrlBg, 0, 0, 1, 1, 1);
        }
      },
    });
    if (!pClearCtrl.ok) return pClearCtrl;
  }

  const pTrace = addSecondaryTracePass(
    builder,
    ctx,
    prefix,
    tex,
    secDs,
    isActive,
    secUbo.getForPass,
  );
  if (!pTrace.ok) return pTrace;

  const setupIndirectShader =
    tiles !== undefined ? tiles.shaders.reflSetupIndirect : s.spSetupIndirect;
  let indBg: BindingSetId | 0 = 0;
  return builder.addComputePass(`${prefix}.refl-setup-indirect`, {
    when: isActive,
    bufferReads: [h.reflCtrl],
    bufferWrites: [h.reflIndirectArgs],
    prepare(frame, res) {
      const bufs = ctx.getBuffers();
      const u = secUbo.getForPass(frame, res);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      b.bindBuffer(1, bufs.reflCtrl, 0);
      b.bindBuffer(2, bufs.reflIndirectArgs, 0);
      indBg = b.finish();
    },
    encode(pass) {
      if (indBg !== 0) pass.dispatch(setupIndirectShader, indBg, 0, 0, 1, 1, 1);
    },
  });
}

function addSecondaryClearEmptyTilesPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  tiles: NonNullable<DynamicGiSecondaryReflContext['tiles']>,
  prefix: string,
  tex: SecondaryReflTextures,
  secDs: DynamicGiReflectionDownsampleFactor,
  denoisingEnabled: boolean,
  isActive: (frame?: KernelStandardPipelineFrame) => boolean,
): Result<void, KernelError> {
  const { shaders: ts, bufs: tb, graphBufs: tgh } = tiles;
  const { reflOut, reflRay } = tex;
  if (
    denoisingEnabled &&
    tex.reflHist !== undefined &&
    tex.reflMeta !== undefined &&
    tex.reflFilt !== undefined
  ) {
    const reflHistW = tex.reflHist.write;
    const reflMetaW = tex.reflMeta.write;
    const reflFiltT = tex.reflFilt;
    let clearEmptyBg: BindingSetId | 0 = 0;
    return builder.addComputePass(`${prefix}.refl-clear-empty-tiles`, {
      when: isActive,
      bufferReads: [tgh.clearTileArgs, tgh.clearTiles],
      textureWrites: [reflOut, reflHistW, reflMetaW, reflFiltT],
      prepare(_frame, res) {
        if (tb.clearTiles === 0) {
          clearEmptyBg = 0;
          return;
        }
        const b = res.beginBindingSet();
        b.bindBuffer(0, tb.clearTiles, 0);
        res.bindTexture(b, 1, reflOut);
        res.bindTexture(b, 2, reflHistW);
        res.bindTexture(b, 3, reflMetaW);
        res.bindTexture(b, 4, reflFiltT);
        clearEmptyBg = b.finish();
      },
      encode(pass) {
        if (clearEmptyBg !== 0 && tb.clearTileArgs !== 0) {
          pass.dispatchIndirect(ts.clearEmptyTiles, clearEmptyBg, tb.clearTileArgs, 0);
        }
      },
    });
  }
  if (secDs === 1) {
    let clearResBg: BindingSetId | 0 = 0;
    return builder.addComputePass(`${prefix}.refl-clear-empty-tiles`, {
      when: isActive,
      bufferReads: [tgh.clearTileArgs, tgh.clearTiles],
      textureWrites: [reflOut, reflRay],
      prepare(_frame, res) {
        if (tb.clearTiles === 0) {
          clearResBg = 0;
          return;
        }
        const b = res.beginBindingSet();
        b.bindBuffer(0, tb.clearTiles, 0);
        res.bindTexture(b, 1, reflOut);
        res.bindTexture(b, 2, reflRay);
        clearResBg = b.finish();
      },
      encode(pass) {
        if (clearResBg !== 0 && tb.clearTileArgs !== 0) {
          pass.dispatchIndirect(ts.clearUnusedTraceTiles, clearResBg, tb.clearTileArgs, 0);
        }
      },
    });
  }
  return ok(undefined);
}

function addSecondaryResolveAndDenoisePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DynamicGiSecondaryReflContext,
  prefix: string,
  tex: SecondaryReflTextures,
  secDs: DynamicGiReflectionDownsampleFactor,
  denoisingEnabled: boolean,
  isActive: (frame?: KernelStandardPipelineFrame) => boolean,
  secUbo: { readonly getForPass: SecUboGetter },
): Result<void, KernelError> {
  const h = ctx.handles;
  const s = ctx.shaders;
  const tiles = ctx.tiles;
  const { prepassDepthView, reflRaw, reflRay, reflOut } = tex;
  const normalRough = tex.normalRough.write;
  const useTiledResolve = tiles !== undefined && (denoisingEnabled || secDs === 1);
  if (useTiledResolve) {
    const pClear = addSecondaryClearEmptyTilesPass(
      builder,
      tiles,
      prefix,
      tex,
      secDs,
      denoisingEnabled,
      isActive,
    );
    if (!pClear.ok) return pClear;
  }

  let resBg: BindingSetId | 0 = 0;
  const pResolve = builder.addComputePass(`${prefix}.refl-resolve`, {
    when: isActive,
    textureReads: [reflRaw, reflRay, prepassDepthView, normalRough, h.dummyReflRead],
    ...(useTiledResolve
      ? { bufferReads: [tiles.graphBufs.activeTileArgs, tiles.graphBufs.activeTiles] }
      : {}),
    textureWrites: [reflOut],
    prepare(frame, res) {
      if (useTiledResolve && tiles.bufs.activeTiles === 0) {
        resBg = 0;
        return;
      }
      const u = secUbo.getForPass(frame, res);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, reflRaw);
      res.bindTexture(b, 2, reflRay);
      res.bindTexture(b, 3, prepassDepthView);
      res.bindTexture(b, 4, normalRough);
      res.bindTexture(b, 5, h.dummyReflRead);
      res.bindTexture(b, 6, reflOut);
      res.bindTexture(b, 7, h.dummyReflRead);
      if (useTiledResolve) {
        b.bindBuffer(8, tiles.bufs.activeTiles, 0);
      }
      resBg = b.finish();
    },
    encode(pass, frame) {
      if (resBg === 0) return;
      if (useTiledResolve) {
        if (tiles.bufs.activeTileArgs !== 0) {
          pass.dispatchIndirect(
            tiles.shaders.reflResolveTiled,
            resBg,
            tiles.bufs.activeTileArgs,
            0,
          );
        }
        return;
      }
      const [gx, gy] = ctx.getFullGroups(frame);
      if (gx > 0 && gy > 0) pass.dispatch(s.reflResolve, resBg, 0, 0, gx, gy, 1);
    },
  });
  if (!pResolve.ok) return pResolve;

  if (!denoisingEnabled) return ok(undefined);
  return addSecondaryDenoisePasses(builder, ctx, prefix, tex, isActive, secUbo.getForPass);
}

function buildSecondaryHwrtOptionalFields(
  ctx: DynamicGiSecondaryReflContext,
  tex: SecondaryReflTextures,
): Pick<
  Parameters<typeof addDynamicGiReflHwrtAndPbrHitPasses>[1],
  'farField' | 'screenColor' | 'customHitWriteBufs'
> {
  const h = ctx.handles;
  const customHitWriteBufs =
    ctx.customHit !== undefined
      ? ([ctx.customHit.graphBufs.ctrl, ctx.customHit.graphBufs.hits] as const)
      : undefined;
  if (ctx.tiles === undefined) {
    return { customHitWriteBufs };
  }
  return {
    customHitWriteBufs,
    farField: {
      shaders: ctx.tiles.shaders,
      bufs: ctx.tiles.bufs,
      graphBufs: ctx.tiles.graphBufs,
    },
    screenColor: {
      depthView: h.opaqueDepthView ?? tex.prepassDepthView,
      hzb: h.hzb,
      normal: h.opaqueGbufNormal ?? h.dummyReflRead,
      prevSceneColor: h.prevSceneColor ?? h.dummyReflRead,
      giGeomRead: h.giGeomRead,
      sceneVelocity: h.sceneVelocity,
    },
  };
}

function buildSecondaryCustomHitContext(
  ctx: DynamicGiSecondaryReflContext,
  prefix: string,
  reflRaw: KernelGraphTextureHandle,
  isActive: (frame?: KernelStandardPipelineFrame) => boolean,
  secUbo: { readonly getLatest: () => { readonly offset: number; readonly length: number } },
): CustomHitPassContext | undefined {
  const secCustom = ctx.customHit;
  if (secCustom === undefined) return undefined;
  const h = ctx.handles;
  const s = ctx.shaders;
  return {
    prefix: `${prefix}.refl`,
    consumer: 'refl',
    when: (frame) =>
      isActive(frame) && secCustom.isEnabled(frame) && hasCustomHitEvalMaterials(frame),
    getShaders: secCustom.getShaders,
    bufs: secCustom.bufs,
    graphBufs: secCustom.graphBufs,
    getUbo: secUbo.getLatest,
    getWlg: () => ctx.getBuffers().wlg,
    rcBufs: {
      ubo: () => ctx.getBuffers().rcUbo,
      indir: () => ctx.getBuffers().rcIndir,
      meta: () => ctx.getBuffers().rcMeta,
    },
    rcTex: {
      finalIrr: h.rcFinalIrr,
      occ: h.rcOcc,
    },
    linearSampler: s.linearSampler,
    repeatSampler: s.repeatSampler,
    lightFunctionAtlas: h.lightFunctionAtlas,
    cloudShadowMap: h.cloudShadowMap,
    bindLightMods: ctx.bindLightMods,
    bindCloudShadow: ctx.bindCloudShadow,
    targetTex: reflRaw,
  };
}

/**
 * Installs a secondary-surface DynamicGi reflection sub-pipeline (`SingleLayerWater` or
 * `FrontLayerTranslucency`) into the active `KernelRenderGraph`. Reuses DynamicGi's reflection
 * shaders with a dedicated per-secondary `DynamicGiUniforms` UBO slice, optional 8x8 tile
 * classification indirect dispatch, 1x1 full-res / skip-denoise support, and optional two-stage
 * Standard PBR Hit Lighting compaction.
 */
export function addDynamicGiSecondaryReflPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DynamicGiSecondaryReflContext,
  kind: 'slw' | 'front-layer',
  mainDepth: KernelGraphTextureHandle,
  queueRange: readonly [number, number],
  renderScale?: number,
  waterGbuffer?: DynamicGiSlwDeferredGbufferSource,
): Result<DynamicGiSecondaryReflResult, KernelError> {
  const prefix = `${ctx.name}.${kind}`;
  const scale = renderScale !== undefined && renderScale > 0 ? renderScale : 1;
  const depthFormat = mainDepth.format as GPUTextureFormat;
  const isActive = (frame?: KernelStandardPipelineFrame) => ctx.isReflActive(frame);
  const secDs: DynamicGiReflectionDownsampleFactor = ctx.getDownsampleFactor?.(kind) ?? 2;
  // Disable temporal/spatial denoising for SLW water at both full-res (1x1) and half-res (2x2):
  // water surfaces do not populate opaque GBuffer/velocity, so denoising against opaque buffers
  // causes ghosting/smearing against the seabed behind the water.
  const denoisingEnabled = ctx.isDenoisingEnabled?.(kind, secDs) ?? kind !== 'slw';
  const secUbo = createSecondaryUboAccessor(ctx, scale, secDs, denoisingEnabled);

  const texRes = createSecondaryReflTextures(
    builder,
    ctx,
    prefix,
    mainDepth,
    depthFormat,
    scale,
    waterGbuffer !== undefined,
    secDs,
    denoisingEnabled,
  );
  if (!texRes.ok) return texRes;
  const tex = texRes.value;
  const { frontDepthTex, reflRaw, reflOut } = tex;

  const prepRes = addSecondarySurfacePreparationPasses(
    builder,
    ctx,
    prefix,
    kind,
    mainDepth,
    depthFormat,
    queueRange,
    tex,
    isActive,
    waterGbuffer,
  );
  if (!prepRes.ok) return prepRes;

  const pSetup = addSecondaryCtrlAndSetupPasses(
    builder,
    ctx,
    prefix,
    tex,
    scale,
    secDs,
    isActive,
    secUbo,
  );
  if (!pSetup.ok) return pSetup;

  const h = ctx.handles;
  const s = ctx.shaders;
  const secCustom = ctx.customHit;
  const secCustomCtx = buildSecondaryCustomHitContext(ctx, prefix, reflRaw, isActive, secUbo);
  if (secCustomCtx !== undefined) {
    const pCustomClear = addCustomHitClearPass(builder, secCustomCtx);
    if (!pCustomClear.ok) return pCustomClear;
  }

  const pHwrt = addDynamicGiReflHwrtAndPbrHitPasses(builder, {
    prefix,
    isActive,
    isFarFieldEnabled: ctx.isFarFieldEnabled,
    getUbo: secUbo.getForPass,
    reflTraceHwrtShader: s.reflTraceHwrt,
    linearSampler: s.linearSampler,
    repeatSampler: s.repeatSampler,
    reflRaw,
    rcFinalIrr: h.rcFinalIrr,
    rcFinalRad: h.rcFinalRad,
    rcOcc: h.rcOcc,
    atmoIblCube: h.atmoIblCube,
    lightFunctionAtlas: h.lightFunctionAtlas,
    cloudShadowMap: h.cloudShadowMap,
    reflCtrl: h.reflCtrl,
    reflHwrtRays: h.reflHwrtRays,
    reflIndirectArgs: h.reflIndirectArgs,
    rcUbo: h.rcUbo,
    rcIndir: h.rcIndir,
    rcMeta: h.rcMeta,
    scUpdateCtx: h.scUpdateCtx,
    wlgBuf: h.wlgBuf,
    getBuffers: (frame) => {
      const bufs = ctx.getBuffers();
      const useRealCustom =
        secCustom?.isEnabled(frame) === true &&
        hasCustomHitEvalMaterials(frame) &&
        secCustom.bufs.ctrl !== 0 &&
        secCustom.bufs.hits !== 0;
      return {
        rcUbo: bufs.rcUbo,
        rcIndir: bufs.rcIndir,
        rcMeta: bufs.rcMeta,
        wlg: bufs.wlg,
        reflCtrl: bufs.reflCtrl,
        reflHwrtRays: bufs.reflHwrtRays,
        reflIndirectArgs: bufs.reflIndirectArgs,
        customCtrl: useRealCustom ? secCustom.bufs.ctrl : bufs.dummyCustomCtrl,
        customHits: useRealCustom ? secCustom.bufs.hits : bufs.dummyCustomHits,
      };
    },
    bindLightMods: ctx.bindLightMods,
    bindCloudShadow: ctx.bindCloudShadow,
    pbrHit: ctx.pbrHit,
    ...buildSecondaryHwrtOptionalFields(ctx, tex),
  });
  if (!pHwrt.ok) return pHwrt;

  if (secCustomCtx !== undefined) {
    const pCustomResolve = addCustomHitResolvePasses(builder, secCustomCtx);
    if (!pCustomResolve.ok) return pCustomResolve;
  }

  const pFinish = addSecondaryResolveAndDenoisePasses(
    builder,
    ctx,
    prefix,
    tex,
    secDs,
    denoisingEnabled,
    isActive,
    secUbo,
  );
  if (!pFinish.ok) return pFinish;

  return ok({
    reflTex: tex.reflFilt ?? reflOut,
    frontDepthTex,
    isActive: (frame?: KernelStandardPipelineFrame) => isActive(frame),
  });
}

export {
  installOptionalDynamicGiSecondaryRefl,
  installOptionalDynamicGiTranslucencyRcRefl,
} from '../feature-keys.js';

export interface DynamicGiTranslucencyRcReflContext {
  readonly name: string;
  readonly isActive: (frame: KernelStandardPipelineFrame) => boolean;
  readonly getUbo: () => { readonly offset: number; readonly length: number };
  readonly getShader: () => ShaderProgramId | 0;
  readonly linearSampler: SamplerId;
  readonly getRcAtlasTexture?: ((frame: KernelStandardPipelineFrame) => TextureId) | undefined;
  readonly getRcAtlasExtent?: (() => readonly [number, number]) | undefined;
  readonly handles: {
    readonly translucencyGi: KernelGraphTextureHandle;
    readonly rcFinalRad: KernelGraphTextureHandle;
    readonly rcOcc: KernelGraphTextureHandle;
    readonly rcUbo: KernelGraphBufferHandle;
    readonly rcIndir: KernelGraphBufferHandle;
    readonly rcMeta: KernelGraphBufferHandle;
  };
  readonly getBuffers: () => {
    readonly rcUbo: BufferId;
    readonly rcIndir: BufferId;
    readonly rcMeta: BufferId;
  };
}

export type DynamicGiTranslucencyRcReflInstaller = (
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
) => Result<KernelGraphTextureHandle, KernelError>;

/**
 * Installs the combined Translucency Volume SH GI + 2-Clipmap World-Space Radiance Cache
 * Glossy Reflection Atlas compute pass (`DynamicGiTranslucencyRadianceCache`).
 */
export function addDynamicGiTranslucencyRcReflPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DynamicGiTranslucencyRcReflContext,
): Result<KernelGraphTextureHandle, KernelError> {
  const atlasRes =
    ctx.getRcAtlasTexture !== undefined
      ? builder.importTexture(
          `${ctx.name}.translucency-rc-atlas`,
          { format: 'rgba16float' },
          ctx.getRcAtlasTexture,
        )
      : builder.createTexture(`${ctx.name}.translucency-rc-atlas`, {
          format: 'rgba16float',
          width: DYNAMIC_GI_TRANSLUCENCY_RC_ATLAS_WIDTH,
          height: DYNAMIC_GI_TRANSLUCENCY_RC_ATLAS_HEIGHT,
        });
  if (!atlasRes.ok) return atlasRes;
  const atlas = atlasRes.value;
  const h = ctx.handles;
  let bg: BindingSetId | 0 = 0;
  const passRes = builder.addComputePass(`${ctx.name}.translucency-rc-refl`, {
    when: ctx.isActive,
    textureReads: [h.rcFinalRad, h.rcOcc, h.translucencyGi],
    bufferReads: [h.rcUbo, h.rcIndir, h.rcMeta],
    textureWrites: [atlas],
    prepare(_frame, res) {
      const bufs = ctx.getBuffers();
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      b.bindBuffer(1, bufs.rcUbo, 0);
      b.bindBuffer(2, bufs.rcIndir, 0);
      b.bindBuffer(3, bufs.rcMeta, 0);
      res.bindTexture(b, 4, h.rcFinalRad);
      res.bindTexture(b, 5, h.rcOcc);
      res.bindTexture(b, 6, h.translucencyGi);
      b.bindSampler(7, ctx.linearSampler);
      res.bindTexture(b, 8, atlas);
      bg = b.finish();
    },
    encode(pass) {
      const shader = ctx.getShader();
      if (bg !== 0 && shader !== 0) {
        const [w, ht] =
          ctx.getRcAtlasExtent !== undefined
            ? ctx.getRcAtlasExtent()
            : [DYNAMIC_GI_TRANSLUCENCY_RC_ATLAS_WIDTH, DYNAMIC_GI_TRANSLUCENCY_RC_ATLAS_HEIGHT];
        if (w > 0 && ht > 0) {
          pass.dispatch(shader, bg, 0, 0, Math.ceil(w / 8), Math.ceil(ht / 8), 1);
        }
      }
    },
  });
  if (!passRes.ok) return passRes;
  return ok(atlas);
}

export interface DynamicGiTranslucencyRcMarkContext {
  readonly name: string;
  readonly isActive: (frame: KernelStandardPipelineFrame) => boolean;
  readonly getUbo: () => { readonly offset: number; readonly length: number };
  /** Compiled shader for `WGSL_DYNAMIC_GI_TRANSLUCENCY_MARK_RC` (`cs_mark_clipmap_frustum` or `cs_mark_from_depth`). */
  readonly getMarkShader: () => ShaderProgramId | 0;
  readonly mode?: 'clipmap-frustum' | 'depth' | undefined;
  readonly getDepthDims?:
    | ((frame: KernelStandardPipelineFrame) => readonly [number, number])
    | undefined;
  readonly handles: {
    readonly hzb: KernelGraphTextureHandle;
    readonly trDepth?: KernelGraphTextureHandle | undefined;
    readonly rcUbo: KernelGraphBufferHandle;
    readonly rcIndirCurr: KernelGraphBufferHandle;
  };
  readonly getBuffers: () => {
    readonly rcUbo: BufferId;
    readonly rcIndirCurr: BufferId;
  };
}

/**
 * Installs the lightweight translucent-surface opaque Radiance Cache marking pass
 * (inserted right after `rc-mark-used` and BEFORE `rc-update-used`) so translucent surfaces
 * floating in open air mark opaque RC probes before probe allocation and tracing.
 */
export function addDynamicGiTranslucencyRcMarkPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DynamicGiTranslucencyRcMarkContext,
): Result<void, KernelError> {
  const mode = ctx.mode ?? (ctx.handles.trDepth !== undefined ? 'depth' : 'clipmap-frustum');
  const h = ctx.handles;
  let bg: BindingSetId | 0 = 0;
  const texR: KernelGraphTextureHandle[] =
    mode === 'depth' && h.trDepth !== undefined ? [h.hzb, h.trDepth] : [h.hzb];
  return builder.addComputePass(`${ctx.name}.translucency-rc-mark`, {
    when: ctx.isActive,
    textureReads: texR,
    bufferReads: [h.rcUbo],
    bufferWrites: [h.rcIndirCurr],
    prepare(_frame, res) {
      const bufs = ctx.getBuffers();
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      b.bindBuffer(1, bufs.rcUbo, 0);
      res.bindTexture(b, 2, h.hzb);
      if (mode === 'depth' && h.trDepth !== undefined) {
        res.bindTexture(b, 3, h.trDepth);
      }
      b.bindBuffer(4, bufs.rcIndirCurr, 0);
      bg = b.finish();
    },
    encode(pass, frame) {
      const shader = ctx.getMarkShader();
      if (bg === 0 || shader === 0) return;
      if (mode === 'depth' && ctx.getDepthDims !== undefined) {
        const [dw, dh] = ctx.getDepthDims(frame);
        if (dw > 0 && dh > 0) {
          pass.dispatch(shader, bg, 0, 0, Math.ceil(dw / 8), Math.ceil(dh / 8), 1);
        }
        return;
      }
      // 1024 translucent RC clipmap probes (2 x 8x8x8) / 64 threads = 16 workgroups.
      pass.dispatch(shader, bg, 0, 0, 16, 1, 1);
    },
  });
}
