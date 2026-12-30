// Compute Material-Sorted Custom Surface Hit Lighting for DynamicGi HWRT.
//
// WebGPU / wgpu exposes inline `ray_query` without an SBT HitGroup table. Custom `surface_v1`
// materials needing Hit Lighting (in `hit-lighting`, `hit-lighting-for-reflections`, or Surface
// Cache miss / skinned fallback) follow Material-Sort pattern:
//   C0 (clear) -> Trace Pass enqueues compact `RtCustomHitRecord` (96 B) ->
//   C1 (prefix-sum + indirect args) -> C2 (material-contiguous scatter) ->
//   C3 (per-material `dispatchIndirect` `cs_eval_hit_surface` via `BINDING_KIND_MATERIAL_SLOT`) ->
//   C4 (unified `dynamic_gi_eval_hit_lighting` shading pass writing back to refl / sp / rc output).
//
// Zero overhead when no Custom Surface exists in the scene: 0 buffers allocated, 0 passes executed.

import {
  DYNAMIC_GI_GGX_VNDF_WGSL,
  DYNAMIC_GI_RT_HELPERS_WGSL,
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  RT_CUSTOM_HIT_SHARED_WGSL,
} from '../../kernel/dynamic-gi-wgsl.js';
import type {
  KernelAssetApi,
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import {
  type BindingSetId,
  type BufferId,
  type KernelError,
  type MaterialId,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
} from '../kernel-primitives.js';
import { hasPassShaderDescriptor, resolveShaderForPass } from '../pass-shader-resolution.js';
import type {
  DynamicGiCustomHitMaterialEntry,
  KernelStandardCloudShadow,
  KernelStandardPipelineFrame,
} from '../types.js';

export const DYNAMIC_GI_CUSTOM_HIT_MAX_BINS = 64;
export const DYNAMIC_GI_CUSTOM_HIT_CTRL_HEADER_WORDS = 128;
export const DYNAMIC_GI_CUSTOM_HIT_RECORD_STRIDE_BYTES = 96;
export const DYNAMIC_GI_CUSTOM_EVAL_SURFACE_STRIDE_BYTES = 80;
export const DYNAMIC_GI_CUSTOM_INDIRECT_STRIDE_BYTES = 16;
export const DYNAMIC_GI_CUSTOM_HIT_MAX_CAPACITY = 262_144;

const STORAGE_BUF_USAGE = 0x80 | 0x08 | 0x04; // STORAGE | COPY_DST | COPY_SRC
const INDIRECT_BUF_USAGE = 0x100 | STORAGE_BUF_USAGE;

export const DYNAMIC_GI_CUSTOM_HIT_CLEAR_WGSL = /* wgsl */ `
${RT_CUSTOM_HIT_SHARED_WGSL}

@group(0) @binding(0) var<storage, read_write> s_custom_ctrl: array<atomic<u32>>;

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(local_invocation_id) lid: vec3<u32>) {
  let i = lid.x;
  if (i == 0u && arrayLength(&s_custom_ctrl) > 0u) {
    atomicStore(&s_custom_ctrl[0], 0u);
  }
  if (i < RT_CUSTOM_MAX_BINS && (4u + i) < arrayLength(&s_custom_ctrl)) {
    atomicStore(&s_custom_ctrl[4u + i], 0u);
  }
}
`;

export const DYNAMIC_GI_CUSTOM_HIT_RESERVE_WGSL = /* wgsl */ `
${RT_CUSTOM_HIT_SHARED_WGSL}

@group(0) @binding(0) var<storage, read> s_custom_ctrl: array<u32>;
@group(0) @binding(1) var<storage, read_write> s_bin_offsets: array<u32>;
@group(0) @binding(2) var<storage, read_write> s_bin_cursors: array<u32>;
@group(0) @binding(3) var<storage, read_write> s_bin_indirect: array<u32>;
@group(0) @binding(4) var<storage, read_write> s_shade_indirect: array<u32>;

@compute @workgroup_size(1, 1, 1)
fn cs_main() {
  let raw_total = s_custom_ctrl[0];
  let max_hits = s_custom_ctrl[1];
  let total_hits = min(raw_total, max_hits);
  let num_bins = min(s_custom_ctrl[2], RT_CUSTOM_MAX_BINS);
  var cursor: u32 = 0u;
  for (var b: u32 = 0u; b < num_bins; b = b + 1u) {
    let cnt = s_custom_ctrl[4u + b];
    s_bin_offsets[b * 2u] = cursor;
    s_bin_offsets[b * 2u + 1u] = cnt;
    s_bin_cursors[b] = 0u;
    let groups = select(0u, (cnt + 63u) >> 6u, cnt > 0u && cursor < max_hits);
    s_bin_indirect[b * 4u] = groups;
    s_bin_indirect[b * 4u + 1u] = 1u;
    s_bin_indirect[b * 4u + 2u] = 1u;
    s_bin_indirect[b * 4u + 3u] = 0u;
    cursor = min(cursor + cnt, max_hits);
  }
  let total_clamped = min(total_hits, cursor);
  let shade_groups = select(0u, (total_clamped + 63u) >> 6u, total_clamped > 0u);
  s_shade_indirect[0] = shade_groups;
  s_shade_indirect[1] = 1u;
  s_shade_indirect[2] = 1u;
  s_shade_indirect[3] = total_clamped;
}
`;

export const DYNAMIC_GI_CUSTOM_HIT_SCATTER_WGSL = /* wgsl */ `
${RT_CUSTOM_HIT_SHARED_WGSL}

@group(0) @binding(0) var<storage, read> s_shade_indirect: array<u32>;
@group(0) @binding(1) var<storage, read> s_custom_hits: array<RtCustomHitRecord>;
@group(0) @binding(2) var<storage, read> s_bin_offsets: array<u32>;
@group(0) @binding(3) var<storage, read_write> s_bin_cursors: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> s_sorted_indices: array<u32>;

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let hit_idx = gid.x;
  let total = min(s_shade_indirect[3], arrayLength(&s_custom_hits));
  if (hit_idx >= total) {
    return;
  }
  let bin_id = s_custom_hits[hit_idx].meta0.w & 0xffffu;
  if (bin_id >= RT_CUSTOM_MAX_BINS) {
    return;
  }
  let start = s_bin_offsets[bin_id * 2u];
  let cnt = s_bin_offsets[bin_id * 2u + 1u];
  let local_off = atomicAdd(&s_bin_cursors[bin_id], 1u);
  if (local_off < cnt && (start + local_off) < arrayLength(&s_sorted_indices)) {
    s_sorted_indices[start + local_off] = hit_idx;
  }
}
`;

function buildCustomHitShadeConsumerTailWgsl(consumer: 'refl' | 'sp' | 'rc'): string {
  if (consumer === 'refl') {
    return /* wgsl */ `
@group(0) @binding(18) var out_refl_raw: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let hit_idx = gid.x;
  let total = min(s_shade_indirect[3], arrayLength(&s_custom_hits));
  if (hit_idx >= total) {
    return;
  }
  let rec = s_custom_hits[hit_idx];
  let ev = s_eval_surfaces[hit_idx];
  let tp = vec2<i32>(i32(rec.target_info.x), i32(rec.target_info.y));
  let base_seed = rec.target_info.z;
  let jit = unpack2x16unorm(rec.target_info.w);
  let stoch = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));
  let hit_t = rec.origin_hit_t.w;
  let cur_rd = rec.rd_cone.xyz;
  let hit_pos = rec.origin_hit_t.xyz + cur_rd * hit_t;
  let max_dist = rec.accum_rad_maxd.w;
  var traced_rad = rec.accum_rad_maxd.xyz;
  let bounce = (rec.meta0.w >> 16u) & 0xffu;
  let path_rough = clamp(f32((rec.meta0.w >> 24u) & 0xffu) * (1.0 / 255.0), 0.04, 1.0);
  let max_bounces = clamp(u32(u_dynamic_gi.rc_origin1.w + 0.5), 1u, 64u);
  let max_rough = max(u_dynamic_gi.refl_params.y, 0.08);
  let lighting_mode = u32(u_dynamic_gi.prev_cam_pos.w + 0.5);
  let frame_u = u32(u_dynamic_gi.screen_frame.z);

  if (ev.normal_flags.z == 0u) {
    let inst_ok = rec.meta0.x < arrayLength(&rt_instances);
    let mc_idx = select(SC_INVALID_MESH_CARDS, rt_instances[rec.meta0.x].tex_slots.w, inst_ok);
    let shade_n = oct_unpack_snorm2x16(ev.normal_flags.x);
    let geom_n = oct_unpack_snorm2x16(ev.normal_flags.w);
    let cc_val = vec2<f32>(saturate(ev.clearcoat_aniso.x), clamp(ev.clearcoat_aniso.y, 0.04, 1.0));
    let aniso_val = clamp(ev.clearcoat_aniso.z, -1.0, 1.0);
    let aniso_rot = ev.clearcoat_aniso.w;
    var world_tan = vec4<f32>(0.0);
    if (inst_ok && abs(aniso_val) > 0.001) {
      world_tan = rt_decode_world_tangent(rt_instances[rec.meta0.x], rec.meta0.y, shade_n, aniso_rot, arrayLength(&rt_triangles));
    }
    let surf = RtHitSurface(
      rt_effective_albedo(ev.albedo_roughness.rgb),
      clamp(ev.albedo_roughness.w, 0.04, 1.0),
      max(ev.emissive_metallic.rgb, vec3<f32>(0.0)),
      saturate(ev.emissive_metallic.w),
      shade_n,
      0.0,
      ev.subsurface,
      ev.normal_flags.y,
      cc_val,
      mc_idx,
      geom_n,
      aniso_val,
      world_tan,
      rt_extract_lighting_channel_mask(ev.normal_flags.y),
    );

    let hit_v = -cur_rd;
    let hit_rough = select(surf.roughness, cc_val.y, cc_val.x > 0.001);
    let next_path_rough = clamp(1.0 - (1.0 - path_rough) * (1.0 - hit_rough), 0.04, 1.0);
    let f0 = mix(vec3<f32>(0.04), surf.albedo, surf.metallic);
    let ndv = clamp(dot(shade_n, hit_v), 0.001, 1.0);
    let one_m = 1.0 - ndv;
    let f5 = one_m * one_m * one_m * one_m * one_m;
    let base_fresnel = f0 + (vec3<f32>(1.0) - f0) * f5;
    let cc_f = 0.04 + 0.96 * f5;
    let hit_fresnel = base_fresnel * (1.0 - cc_val.x * cc_f) + vec3<f32>(cc_val.x * cc_f);
    let next_throughput = rec.throughput_hitd.xyz * hit_fresnel;
    let can_bounce =
      (lighting_mode != 0u) &&
      (bounce + 1u < max_bounces) &&
      (next_path_rough < min(max_rough, 0.30)) &&
      ((surf.mat_flags & RT_MAT_FLAG_UNLIT) == 0u) &&
      max(next_throughput.x, max(next_throughput.y, next_throughput.z)) >= 0.045;

    let hit_rad = dynamic_gi_eval_hit_lighting_cloud(
      hit_pos, hit_v, surf, hit_t, max_dist, stoch, base_seed, true, !can_bounce, t_cloud_shadow,
    );
    traced_rad += rec.throughput_hitd.xyz * hit_rad;

    // Bounce-2 continuation for glossy custom surface hits (matches refl-trace-hwrt.wgsl).
    if (can_bounce) {
      var next_rd = reflect(cur_rd, shade_n);
      if (hit_rough > 0.045) {
        let rnd = dynamic_gi_pcg3d(vec3<u32>(base_seed, bounce + 1u, frame_u));
        let u2 = vec2<f32>(rnd.xy & vec2<u32>(0xffffu)) * (1.0 / 65536.0);
        let onb = dynamic_gi_onb(shade_n);
        let v_local = vec3<f32>(dot(hit_v, onb[0]), dot(hit_v, onb[1]), ndv);
        let h_local = sample_ggx_vndf(v_local, hit_rough * hit_rough, vec2<f32>(u2.x * 0.9, u2.y));
        let h_world = normalize(onb * h_local);
        let cand_rd = reflect(cur_rd, h_world);
        if (dot(cand_rd, shade_n) > 0.01) {
          next_rd = normalize(cand_rd);
        }
      }
      next_rd = normalize(next_rd);
      let b2_origin = hit_pos + geom_n * (0.012 + hit_t * 0.0008);
      let b2_cone = max(rec.rd_cone.w, hit_rough * hit_rough * 0.5);
      let b2_seed = base_seed ^ 0x9e3779b9u;
      let b2_near_tmax = select(
        max_dist,
        rt_clip_and_dither_near_field(
          b2_origin,
          next_rd,
          vec2<u32>(tp),
          u_dynamic_gi.far_field1.x,
          max_dist,
          u_dynamic_gi.far_field1.y,
          frame_u,
        ),
        u_dynamic_gi.far_field0.x > 0.5,
      );
      let b2_hit = rt_trace_primary_masked(b2_origin, next_rd, 0.006, b2_near_tmax, RT_MASK_OPAQUE_REFLECTION);
      if (b2_hit.kind == RAY_QUERY_INTERSECTION_NONE) {
        let ff = rt_trace_far_field_continuation_cloud(
          b2_origin,
          next_rd,
          b2_near_tmax,
          RT_MASK_OPAQUE_REFLECTION,
          b2_cone,
          b2_seed,
          false,
          stoch,
          t_cloud_shadow,
        );
        if (ff.w >= 0.0) {
          traced_rad += next_throughput * ff.rgb;
        } else {
          traced_rad += next_throughput * dynamic_gi_sample_sky(next_rd, 0.0, t_sky_env, s_lin, u_dynamic_gi);
        }
      } else {
        let b2_inst_idx = b2_hit.instance_custom_data;
        if (b2_inst_idx < arrayLength(&rt_instances)) {
          let b2_inst = rt_instances[b2_inst_idx];
          let b2_hit_pos = b2_origin + next_rd * b2_hit.t;
          let tri_len = arrayLength(&rt_triangles);
          var b2_done = false;
          // Align mode 2 ('hit-lighting-for-reflections') with refl-trace-hwrt.wgsl:
          // evaluate Hit Lighting on bounce 2 for standard meshes; SC fallback only for custom meshes.
          let b2_is_custom = (b2_inst.geom.z & RT_MAT_FLAG_CUSTOM_SURFACE) != 0u;
          if (lighting_mode == 0u || (lighting_mode == 2u && b2_is_custom)) {
            let sc_fast = dynamic_gi_eval_surface_cache_fast_core(b2_inst, b2_hit.primitive_index, next_rd, b2_hit_pos, tri_len, false);
            if (sc_fast.status < -0.5) {
              b2_done = true;
            } else if (sc_fast.status > 0.5) {
              traced_rad += next_throughput * sc_fast.radiance;
              b2_done = true;
            }
          }
          if (!b2_done) {
            let b2_surf = rt_eval_hit_surface(
              b2_inst, b2_hit.primitive_index, b2_hit.barycentrics, next_rd, b2_hit.t, b2_cone, tri_len, true,
            );
            if (b2_surf.invalid_backface <= 0.5) {
              let b2_rad = dynamic_gi_eval_hit_lighting_cloud(
                b2_hit_pos, -next_rd, b2_surf, b2_hit.t, max_dist, stoch, b2_seed, true, true, t_cloud_shadow,
              );
              traced_rad += next_throughput * b2_rad;
            }
          }
        }
      }
    }
  }
  let pre_exp = dynamic_gi_pre_exposure(u_dynamic_gi);
  let hit_dist = min(rec.throughput_hitd.w, 65000.0);
  //apply Exponential Height Fog + Aerial Perspective
  // matching refl-trace-hwrt.wgsl.
  let fogged_rad = dynamic_gi_get_fog_on_luminance(
    traced_rad * pre_exp,
    rec.origin_hit_t.xyz,
    cur_rd,
    hit_dist,
    true,
    pre_exp,
    u_dynamic_gi,
  );
  textureStore(out_refl_raw, tp, vec4<f32>(dynamic_gi_clamp_ray_intensity(fogged_rad, 40.0), hit_dist));
}`;
  }
  if (consumer === 'sp') {
    return /* wgsl */ `
@group(0) @binding(18) var<storage, read_write> sp_trace_rad: array<vec4<f32>>;

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let hit_idx = gid.x;
  let total = min(s_shade_indirect[3], arrayLength(&s_custom_hits));
  if (hit_idx >= total) {
    return;
  }
  let rec = s_custom_hits[hit_idx];
  let ev = s_eval_surfaces[hit_idx];
  let out_slot = rec.target_info.x;
  if (out_slot >= arrayLength(&sp_trace_rad)) {
    return;
  }
  let ray_seed = rec.target_info.y;
  let jit = unpack2x16unorm(rec.target_info.z);
  let moving = (rec.target_info.w & 1u) != 0u;
  let hit_t = rec.origin_hit_t.w;
  let hit_pos = rec.origin_hit_t.xyz + rec.rd_cone.xyz * hit_t;
  let max_dist = rec.accum_rad_maxd.w;
  var rad = vec3<f32>(0.0);
  if (ev.normal_flags.z == 0u) {
    let inst_ok = rec.meta0.x < arrayLength(&rt_instances);
    let mc_idx = select(SC_INVALID_MESH_CARDS, rt_instances[rec.meta0.x].tex_slots.w, inst_ok);
    let shade_n = oct_unpack_snorm2x16(ev.normal_flags.x);
    let geom_n = oct_unpack_snorm2x16(ev.normal_flags.w);
    let cc_val = vec2<f32>(saturate(ev.clearcoat_aniso.x), clamp(ev.clearcoat_aniso.y, 0.04, 1.0));
    let aniso_val = clamp(ev.clearcoat_aniso.z, -1.0, 1.0);
    let surf = RtHitSurface(
      rt_effective_albedo(ev.albedo_roughness.rgb),
      clamp(ev.albedo_roughness.w, 0.04, 1.0),
      max(ev.emissive_metallic.rgb, vec3<f32>(0.0)),
      saturate(ev.emissive_metallic.w),
      shade_n,
      0.0,
      ev.subsurface,
      ev.normal_flags.y,
      cc_val,
      mc_idx,
      geom_n,
      aniso_val,
      vec4<f32>(0.0),
      rt_extract_lighting_channel_mask(ev.normal_flags.y),
    );
    let stoch = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));
    rad = dynamic_gi_eval_hit_lighting_cloud(hit_pos, -rec.rd_cone.xyz, surf, hit_t, max_dist, stoch, ray_seed, false, true, t_cloud_shadow);
  }
  let pre_exp = dynamic_gi_pre_exposure(u_dynamic_gi);
  let scaled_rad = max(rad * pre_exp, vec3<f32>(0.0));
  sp_trace_rad[out_slot] = vec4<f32>(scaled_rad, select(hit_t, -hit_t, moving));
}`;
  }
  return /* wgsl */ `
@group(0) @binding(18) var out_rc_raw_rad: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let hit_idx = gid.x;
  let total = min(s_shade_indirect[3], arrayLength(&s_custom_hits));
  if (hit_idx >= total) {
    return;
  }
  let rec = s_custom_hits[hit_idx];
  let ev = s_eval_surfaces[hit_idx];
  let px = i32(rec.target_info.x);
  let py = i32(rec.target_info.y);
  let ray_seed = rec.target_info.z;
  let downsample = (rec.target_info.w & 1u) != 0u;
  let hit_t = rec.origin_hit_t.w;
  let hit_pos = rec.origin_hit_t.xyz + rec.rd_cone.xyz * hit_t;
  let max_dist = rec.accum_rad_maxd.w;
  var out_val = vec4<f32>(0.0, 0.0, 0.0, -hit_t);
  if (ev.normal_flags.z == 0u) {
    let inst_ok = rec.meta0.x < arrayLength(&rt_instances);
    let mc_idx = select(SC_INVALID_MESH_CARDS, rt_instances[rec.meta0.x].tex_slots.w, inst_ok);
    let shade_n = oct_unpack_snorm2x16(ev.normal_flags.x);
    let geom_n = oct_unpack_snorm2x16(ev.normal_flags.w);
    let cc_val = vec2<f32>(saturate(ev.clearcoat_aniso.x), clamp(ev.clearcoat_aniso.y, 0.04, 1.0));
    let aniso_val = clamp(ev.clearcoat_aniso.z, -1.0, 1.0);
    let surf = RtHitSurface(
      rt_effective_albedo(ev.albedo_roughness.rgb),
      clamp(ev.albedo_roughness.w, 0.04, 1.0),
      max(ev.emissive_metallic.rgb, vec3<f32>(0.0)),
      saturate(ev.emissive_metallic.w),
      shade_n,
      0.0,
      ev.subsurface,
      ev.normal_flags.y,
      cc_val,
      mc_idx,
      geom_n,
      aniso_val,
      vec4<f32>(0.0),
      rt_extract_lighting_channel_mask(ev.normal_flags.y),
    );
    let stoch = rec.throughput_hitd.xyz;
    let rad = dynamic_gi_eval_hit_lighting_cloud(hit_pos, -rec.rd_cone.xyz, surf, hit_t, max_dist, stoch, ray_seed, false, true, t_cloud_shadow);
    let use_cached_pre_exp = (u_rc.params4.w & 1u) != 0u;
    let raw_cached_pre_exp = bitcast<f32>(u_rc.params5.w);
    let cached_pre_exp = select(1.0, raw_cached_pre_exp, use_cached_pre_exp && raw_cached_pre_exp > 0.0);
    let one_over_pre_exp = select(1.0, u_dynamic_gi.pre_exposure.y, u_dynamic_gi.pre_exposure.y > 0.0);
    let max_rc_ray = min(20.0 * one_over_pre_exp * cached_pre_exp, 65000.0);
    out_val = vec4<f32>(dynamic_gi_clamp_ray_intensity(rad * cached_pre_exp, max_rc_ray), hit_t);
  }
  if (downsample) {
    textureStore(out_rc_raw_rad, vec2<i32>(px, py), out_val);
    textureStore(out_rc_raw_rad, vec2<i32>(px + 1, py), out_val);
    textureStore(out_rc_raw_rad, vec2<i32>(px, py + 1), out_val);
    textureStore(out_rc_raw_rad, vec2<i32>(px + 1, py + 1), out_val);
  } else {
    textureStore(out_rc_raw_rad, vec2<i32>(px, py), out_val);
  }
}`;
}

export function buildDynamicGiCustomHitShadeWgsl(consumer: 'refl' | 'sp' | 'rc'): string {
  const vndfWgsl = consumer === 'refl' ? DYNAMIC_GI_GGX_VNDF_WGSL : '';
  return /* wgsl */ `
enable wgpu_ray_query;
enable wgpu_binding_array;

${DYNAMIC_GI_SHARED_COMMON_WGSL}
${RT_CUSTOM_HIT_SHARED_WGSL}
${vndfWgsl}

@group(0) @binding(0) var<storage, read> u_dynamic_gi: DynamicGiUniforms;
@group(0) @binding(1) var scene_tlas: acceleration_structure;
@group(0) @binding(2) var<storage, read> rt_instances: array<SceneRtInstance>;
@group(0) @binding(3) var<storage, read> rt_triangles: array<SceneRtTriangle>;
@group(0) @binding(4) var t_rt_textures: binding_array<texture_2d<f32>, 4096>;
@group(0) @binding(5) var s_rt_rep: sampler;
@group(0) @binding(6) var<storage, read> s_lights: array<SceneLightGpu>;
@group(0) @binding(7) var<storage, read> s_light_tree: array<LightTreeNode>;
@group(0) @binding(8) var<storage, read> s_wlg: array<u32>;
@group(0) @binding(9) var<storage, read> u_rc: RcUniforms;
@group(0) @binding(10) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(11) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(12) var t_rc_final_irr: texture_2d<f32>;
@group(0) @binding(13) var t_rc_occ: texture_2d<f32>;
@group(0) @binding(14) var s_lin: sampler;
@group(0) @binding(15) var<storage, read> s_shade_indirect: array<u32>;
@group(0) @binding(16) var<storage, read> s_custom_hits: array<RtCustomHitRecord>;
@group(0) @binding(17) var<storage, read> s_eval_surfaces: array<RtEvalSurface>;
// Declared for rt-helpers.wgsl module parser visibility; pruned by wgpu auto-BGL when unused.
@group(0) @binding(19) var t_rc_final_rad: texture_2d<f32>;
@group(0) @binding(20) var t_sky_env: texture_cube<f32>;
@group(0) @binding(21) var<storage, read> s_mesh_cards: array<GpuMeshCards>;
@group(0) @binding(22) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(23) var<storage, read> s_page_table: array<vec2<u32>>;
@group(0) @binding(24) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(25) var t_sc_final: texture_2d<f32>;
@group(0) @binding(26) var far_field_tlas: acceleration_structure;
@group(0) @binding(27) var<storage, read> far_field_instances: array<SceneRtInstance>;
@group(0) @binding(28) var t_light_function_atlas: texture_2d<f32>;
@group(0) @binding(29) var<storage, read> s_light_function_info: array<LightFunctionAtlasLightInfo>;
@group(0) @binding(30) var t_light_ies: texture_2d_array<f32>;
@group(0) @binding(31) var t_light_cookie: texture_2d_array<f32>;
@group(0) @binding(32) var<storage, read> s_light_modifiers: array<SceneLightModifier>;
@group(0) @binding(33) var s_light_modifier: sampler;
@group(0) @binding(34) var t_sc_indirect: texture_2d<f32>;
@group(0) @binding(35) var t_cloud_shadow: texture_2d<f32>;

${DYNAMIC_GI_RT_HELPERS_WGSL}
${buildCustomHitShadeConsumerTailWgsl(consumer)}
`;
}

const FRAGMENT_ONLY_RE =
  /\b(?:dpdx|dpdy|dpdxFine|dpdyFine|dpdxCoarse|dpdyCoarse|fwidth|fwidthFine|fwidthCoarse|textureSampleCompare|textureSampleCompareLevel|discard)\b/;

function splitTopLevelArgs(argStr: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < argStr.length; i++) {
    const ch = argStr[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth === 0) {
      args.push(argStr.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = argStr.slice(start).trim();
  if (last.length > 0) args.push(last);
  return args;
}

function findMatchingParen(src: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function rewriteSampleCallsForCompute(
  src: string,
  fnName: 'textureSample' | 'textureSampleBias',
): string {
  const re = new RegExp(`\\b${fnName}\\s*\\(`, 'g');
  let out = '';
  let lastIdx = 0;
  for (let m = re.exec(src); m !== null; m = re.exec(src)) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingParen(src, openIdx);
    if (closeIdx < 0) break;
    const inner = rewriteSampleCallsForCompute(src.slice(openIdx + 1, closeIdx), fnName);
    const args = splitTopLevelArgs(inner);
    out += src.slice(lastIdx, m.index);
    if (fnName === 'textureSample' && args.length >= 3) {
      const rest = args.length > 3 ? `, ${args.slice(3).join(', ')}` : '';
      out += `textureSampleLevel(${args[0]}, ${args[1]}, ${args[2]}, _fx_rt_base_lod${rest})`;
    } else if (fnName === 'textureSampleBias' && args.length >= 4) {
      const rest = args.length > 4 ? `, ${args.slice(4).join(', ')}` : '';
      out += `textureSampleLevel(${args[0]}, ${args[1]}, ${args[2]}, _fx_rt_base_lod + (${args[3]})${rest})`;
    } else {
      out += src.slice(m.index, closeIdx + 1);
    }
    lastIdx = closeIdx + 1;
    re.lastIndex = closeIdx + 1;
  }
  out += src.slice(lastIdx);
  return out;
}

export interface CustomRtHitEvalWgslSpec {
  readonly helperWgsl: string;
  readonly extraTexWgsl?: string | undefined;
  readonly extraVec4Count: number;
  readonly timeSlot?: number | undefined;
  readonly hasFinishSurface: boolean;
  readonly hasSubsurfaceField?: boolean | undefined;
}

function buildExtraBindingAnchorStmts(remappedExtraTex: string): string {
  if (remappedExtraTex.length === 0) return '';
  const stmts: string[] = [];
  const varRe = /@group\(0\)\s*@binding\(\d+\)\s*var(?:<[^>]+>)?\s+(\w+)\s*:\s*([^;]+);/g;
  for (let m = varRe.exec(remappedExtraTex); m !== null; m = varRe.exec(remappedExtraTex)) {
    const name = m[1];
    const ty = (m[2] ?? '').trim();
    if (name === undefined) continue;
    if (ty === 'sampler') {
      stmts.push(`_keep += textureSampleLevel(t_albedo, ${name}, vec2<f32>(0.0), 0.0).x;`);
    } else if (ty.startsWith('texture_')) {
      stmts.push(`_keep += f32(textureDimensions(${name}).x);`);
    }
  }
  return stmts.join('\n    ');
}

/**
 * Lowers a `surface_v1` custom surface module into a standalone `@compute` Hit-Eval shader
 * (`cs_eval_hit_surface`) compatible with `BINDING_KIND_MATERIAL_SLOT` in `@group(0)`.
 * Returns `undefined` when the custom surface relies on fragment-only builtins or `finish_surface`.
 */
export function buildCustomRtHitEvalWgsl(spec: CustomRtHitEvalWgslSpec): string | undefined {
  if (spec.hasFinishSurface || FRAGMENT_ONLY_RE.test(spec.helperWgsl)) {
    return undefined;
  }
  let lowered = rewriteSampleCallsForCompute(spec.helperWgsl, 'textureSampleBias');
  lowered = rewriteSampleCallsForCompute(lowered, 'textureSample');
  const remappedExtraTex =
    spec.extraTexWgsl === undefined
      ? ''
      : `${spec.extraTexWgsl.replace(/@group\(1\)\s*@binding\((\d+)\)/g, (_m, g1) => `@group(0) @binding(${7 + Number(g1)})`)}\n`;
  const extraAnchors = buildExtraBindingAnchorStmts(remappedExtraTex);
  const extraCount = Math.max(1, spec.extraVec4Count);
  const timeExpr =
    spec.timeSlot !== undefined ? `u_mat.extra[${spec.timeSlot}].x` : 'bitcast<f32>(u_eval.z)';
  const sssExpr = spec.hasSubsurfaceField ? 'surf_out.subsurface' : 'inst.subsurface';
  return /* wgsl */ `
${DYNAMIC_GI_SHARED_COMMON_WGSL}
${RT_CUSTOM_HIT_SHARED_WGSL}

struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
  physical1: vec4<f32>,
  physical2: vec4<f32>,
  physical3: vec4<f32>,
  clip_control: vec4<f32>,
  clip_planes: array<vec4<f32>, 6>,
  transmission0: vec4<f32>,
  transmission1: vec4<f32>,
  subsurface: vec4<f32>,
  extra: array<vec4<f32>, ${extraCount}>,
};

@group(0) @binding(0) var<uniform> u_eval: vec4<u32>;
@group(0) @binding(1) var<storage, read> s_bin_offsets: array<u32>;
@group(0) @binding(2) var<storage, read> s_sorted_indices: array<u32>;
@group(0) @binding(3) var<storage, read> s_custom_hits: array<RtCustomHitRecord>;
@group(0) @binding(4) var<storage, read> rt_instances: array<SceneRtInstance>;
@group(0) @binding(5) var<storage, read> rt_triangles: array<SceneRtTriangle>;
@group(0) @binding(6) var<storage, read_write> out_eval_surfaces: array<RtEvalSurface>;
@group(0) @binding(7) var<uniform> u_mat: MaterialUniform;
@group(0) @binding(8) var t_albedo: texture_2d<f32>;
@group(0) @binding(9) var s_albedo: sampler;
@group(0) @binding(10) var t_normal: texture_2d<f32>;
@group(0) @binding(11) var t_metallic_roughness: texture_2d<f32>;
@group(0) @binding(12) var t_emissive: texture_2d<f32>;
@group(0) @binding(13) var t_occlusion: texture_2d<f32>;
${remappedExtraTex}
var<private> _fx_rt_base_lod: f32 = 0.0;

fn _fx_rt_inv_mat3(m: mat3x3<f32>) -> mat3x3<f32> {
  let c0 = m[0];
  let c1 = m[1];
  let c2 = m[2];
  let r0 = cross(c1, c2);
  let r1 = cross(c2, c0);
  let r2 = cross(c0, c1);
  let det = dot(c0, r0);
  if (abs(det) < 1e-12) {
    return mat3x3<f32>(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(0.0, 0.0, 1.0));
  }
  let inv_d = 1.0 / det;
  return transpose(mat3x3<f32>(r0 * inv_d, r1 * inv_d, r2 * inv_d));
}

fn _fx_rt_xform_normal(model: mat4x4<f32>, n: vec3<f32>) -> vec4<f32> {
  let c0 = model[0].xyz;
  let c1 = model[1].xyz;
  let c2 = model[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * n.x + cross(c2, c0) * n.y + cross(c0, c1) * n.z) * det_sign;
  let len2 = dot(wn, wn);
  return vec4<f32>(select(vec3<f32>(0.0, 1.0, 0.0), wn * inverseSqrt(len2), len2 > 1e-12), det_sign);
}

fn _fx_rt_decode_uv(tri: SceneRtTriangle, bary: vec2<f32>) -> vec2<f32> {
  let uv0 = vec2<f32>(bitcast<f32>(tri.w0.x), bitcast<f32>(tri.w0.y));
  let uv1 = vec2<f32>(bitcast<f32>(tri.w0.z), bitcast<f32>(tri.w0.w));
  let uv2 = vec2<f32>(bitcast<f32>(tri.w1.x), bitcast<f32>(tri.w1.y));
  let w0 = 1.0 - bary.x - bary.y;
  return uv0 * w0 + uv1 * bary.x + uv2 * bary.y;
}

fn _fx_rt_apply_uv(uv: vec2<f32>, inst: SceneRtInstance, flip_y: bool) -> vec2<f32> {
  let m = vec2<f32>(
    inst.uv_xform0.x * uv.x + inst.uv_xform0.z * uv.y + inst.uv_xform1.x,
    inst.uv_xform0.y * uv.x + inst.uv_xform0.w * uv.y + inst.uv_xform1.y,
  );
  return select(m, vec2<f32>(m.x, 1.0 - m.y), flip_y);
}

fn _fx_rt_base_mip_lod(tri: SceneRtTriangle, inst: SceneRtInstance, hit_t: f32, cone_spread: f32, ndotv: f32) -> f32 {
  let raw_q = tri.w2.w & 0xffffu;
  let signed_q = select(f32(raw_q), f32(raw_q) - 65536.0, raw_q >= 32768u);
  let tri_lod_bias = signed_q * (1.0 / 256.0);
  let sx2 = max(dot(inst.world[0].xyz, inst.world[0].xyz), 1e-6);
  let sy2 = max(dot(inst.world[1].xyz, inst.world[1].xyz), 1e-6);
  let sz2 = max(dot(inst.world[2].xyz, inst.world[2].xyz), 1e-6);
  let log_inst_scale = max(log2(sx2 * sy2 * sz2) * (1.0 / 6.0), -10.0);
  let uv_det = max(abs(inst.uv_xform0.x * inst.uv_xform0.w - inst.uv_xform0.y * inst.uv_xform0.z), 1e-6);
  let cone_w = max(hit_t * cone_spread, 1e-4);
  return tri_lod_bias + log2(max(cone_w / max(ndotv, 0.2), 1e-5)) + 0.5 * log2(uv_det) - log_inst_scale;
}

${lowered}

@compute @workgroup_size(64, 1, 1)
fn cs_eval_hit_surface(@builtin(global_invocation_id) gid: vec3<u32>) {
  let bin_id = u_eval.x;
  let start = s_bin_offsets[bin_id * 2u];
  let cnt = s_bin_offsets[bin_id * 2u + 1u];
  if (gid.x >= cnt) {
    return;
  }
  let sorted_slot = start + gid.x;
  if (sorted_slot >= arrayLength(&s_sorted_indices)) {
    return;
  }
  let hit_idx = s_sorted_indices[sorted_slot];
  if (hit_idx >= arrayLength(&s_custom_hits) || hit_idx >= arrayLength(&out_eval_surfaces)) {
    return;
  }
  let rec = s_custom_hits[hit_idx];
  let inst_idx = rec.meta0.x;
  if (inst_idx >= arrayLength(&rt_instances)) {
    return;
  }
  let inst = rt_instances[inst_idx];
  let prim_idx = rec.meta0.y;
  let bary = unpack2x16unorm(rec.meta0.z);
  let rd = rec.rd_cone.xyz;
  let hit_t = rec.origin_hit_t.w;
  let cone_spread = max(rec.rd_cone.w, 0.015);
  let hit_pos = rec.origin_hit_t.xyz + rd * hit_t;
  let mat_flags = inst.geom.z;
  let is_double_sided = (mat_flags & (RT_MAT_FLAG_DOUBLE_SIDED | RT_MAT_FLAG_TWO_SIDED_FOLIAGE)) != 0u;
  let tri_off = inst.geom.x;
  let tri_cnt = inst.geom.y;
  let tri_len = arrayLength(&rt_triangles);

  var uv = vec2<f32>(0.5, 0.5);
  var wn = -rd;
  var face_wn = -rd;
  var tan_ws = vec4<f32>(1.0, 0.0, 0.0, 1.0);
  var vcol = vec4<f32>(1.0);
  var has_tri = false;
  var tri = SceneRtTriangle(vec4<u32>(0u), vec4<u32>(0u), vec4<u32>(0u));
  if (prim_idx < tri_cnt && (tri_off + prim_idx) < tri_len) {
    tri = rt_triangles[tri_off + prim_idx];
    uv = _fx_rt_decode_uv(tri, bary);
    let n0 = oct_unpack_snorm2x16(tri.w1.z);
    let n1 = oct_unpack_snorm2x16(tri.w1.w);
    let n2 = oct_unpack_snorm2x16(tri.w2.x);
    let w0 = 1.0 - bary.x - bary.y;
    let ln_raw = n0 * w0 + n1 * bary.x + n2 * bary.y;
    let face_ln = oct_unpack_snorm2x16(tri.w2.y);
    let ln_len2 = dot(ln_raw, ln_raw);
    let ln = select(face_ln, ln_raw * inverseSqrt(ln_len2), ln_len2 > 1e-6);
    let wn4 = _fx_rt_xform_normal(inst.world, ln);
    let fwn4 = _fx_rt_xform_normal(inst.world, face_ln);
    wn = wn4.xyz;
    face_wn = fwn4.xyz;
    let face_t = oct_unpack_snorm2x16(tri.w2.z);
    let wt_raw = (inst.world * vec4<f32>(face_t, 0.0)).xyz;
    let t_proj = wt_raw - wn * dot(wt_raw, wn);
    let t_len = length(t_proj);
    let t_sign = select(1.0, -1.0, ((tri.w2.w >> 16u) & 1u) != 0u) * wn4.w;
    tan_ws = vec4<f32>(select(vec3<f32>(1.0, 0.0, 0.0), t_proj / t_len, t_len > 1e-5), t_sign);
    if ((mat_flags & RT_MAT_FLAG_USE_VERTEX_COLOR) != 0u) {
      let vc = tri.w2.w >> 17u;
      vcol = vec4<f32>(
        f32(vc & 31u) * (1.0 / 31.0),
        f32((vc >> 5u) & 31u) * (1.0 / 31.0),
        f32((vc >> 10u) & 31u) * (1.0 / 31.0),
        1.0,
      );
    }
    has_tri = true;
  }

  let is_backface = has_tri && dot(face_wn, rd) > 0.0;
  if (is_backface && !is_double_sided) {
    let packed_geom_bf = pack2x16snorm(oct_encode(-face_wn));
    out_eval_surfaces[hit_idx] = RtEvalSurface(
      vec4<f32>(0.0, 0.0, 0.0, inst.albedo_roughness.w),
      vec4<f32>(0.0, 0.0, 0.0, inst.emissive_metallic.w),
      vec4<u32>(packed_geom_bf, mat_flags, 1u, packed_geom_bf),
      vec4<f32>(0.0),
      vec4<f32>(0.0),
    );
    return;
  }
  if (is_backface) {
    wn = -wn;
    face_wn = -face_wn;
  }
  if (dot(wn, rd) > 0.0) {
    wn = normalize(wn - rd * (dot(wn, rd) + 0.05));
  }

  let ndotv = clamp(abs(dot(face_wn, -rd)), 0.05, 1.0);
  let base_lod = _fx_rt_base_mip_lod(tri, inst, hit_t, cone_spread, ndotv);
  _fx_rt_base_lod = clamp(base_lod + 8.0, 0.0, 10.0);

  let uv_diam = clamp(exp2(base_lod), 1e-5, 1.0);
  let uv_fp = vec4<f32>(uv_diam, 0.0, 0.0, uv_diam);
  let flip_base = (mat_flags & RT_MAT_FLAG_FLIP_Y_BASE) != 0u;
  let uv0 = _fx_rt_apply_uv(uv, inst, flip_base);
  let obj_to_world = mat3x3<f32>(inst.world[0].xyz, inst.world[1].xyz, inst.world[2].xyz);
  let pos_os = _fx_rt_inv_mat3(obj_to_world) * (hit_pos - inst.world[3].xyz);

  let _fx_in = SurfaceInput(
    pos_os,
    hit_pos,
    face_wn,
    wn,
    tan_ws,
    -rd,
    uv0,
    uv0,
    uv0,
    uv0,
    uv0,
    uv0,
    uv0,
    uv0,
    vcol,
    !is_backface,
    uv_fp,
    uv_fp,
    obj_to_world,
    ${timeExpr},
    0.0,
    0.0,
    vec3<f32>(1.0),
    0u,
    0u,
  );
  let surf_out = evaluate_surface(_fx_in);
  var _keep: f32 = 0.0;
  if (u_eval.w == 0xdeadbeefu) {
    _keep += u_mat.albedo.x;
    _keep += textureSampleLevel(t_albedo, s_albedo, vec2<f32>(0.0), 0.0).x;
    _keep += f32(
      textureDimensions(t_normal).x +
      textureDimensions(t_metallic_roughness).x +
      textureDimensions(t_emissive).x +
      textureDimensions(t_occlusion).x
    );
    ${extraAnchors}
  }
  let out_n_len = length(surf_out.normalWS);
  var out_n = select(wn, surf_out.normalWS / out_n_len, out_n_len > 1e-5);
  if (dot(out_n, rd) > 0.0) {
    out_n = normalize(out_n - rd * (dot(out_n, rd) + 0.05));
  }
  let cc_factor = saturate(u_mat.physical0.x);
  let cc_rough = clamp(u_mat.physical0.y, 0.04, 1.0);
  let inst_cc_packed = inst.tex_slots.z >> 16u;
  let inst_cc = select(
    vec2<f32>(0.0),
    vec2<f32>(
      f32(inst_cc_packed & 0xffu) * (1.0 / 255.0),
      clamp(f32((inst_cc_packed >> 8u) & 0xffu) * (1.0 / 255.0), 0.04, 1.0),
    ),
    inst_cc_packed != 0u && inst_cc_packed != 0xffffu,
  );
  let out_cc = select(inst_cc, vec2<f32>(cc_factor, cc_rough), cc_factor > 0.001);
  let out_aniso = clamp(u_mat.physical2.x, -1.0, 1.0);
  let out_aniso_rot = u_mat.physical2.y;
  out_eval_surfaces[hit_idx] = RtEvalSurface(
    vec4<f32>(max(surf_out.baseColor + vec3<f32>(_keep * 0.0), vec3<f32>(0.0)), clamp(surf_out.roughness, 0.04, 1.0)),
    vec4<f32>(max(surf_out.emissive, vec3<f32>(0.0)), saturate(surf_out.metallic)),
    vec4<u32>(pack2x16snorm(oct_encode(out_n)), mat_flags, 0u, pack2x16snorm(oct_encode(face_wn))),
    ${sssExpr},
    vec4<f32>(out_cc, out_aniso, out_aniso_rot),
  );
}
`;
}

export interface CustomRtWpoDeformWgslSpec {
  readonly vertexHelperWgsl: string;
  readonly extraVec4Count: number;
  readonly timeSlot?: number | undefined;
}

const WPO_UNSUPPORTED_TEX_RE = /\b(?:textureSample|textureLoad|textureDimensions)\s*\(/;

/**
 * Lowers a `surface_v1` `deform_vertex` hook into a standalone `@compute` RT WPO deformation
 * shader (`cs_rt_wpo_deform`) writing 24 B `SkinnedVertex` rows for `ALLOW_UPDATE` BLAS refit.
 * Applies `MakeFinite` NaN/Inf clamping so malformed WPO never corrupts BLAS AABBs.
 */
export function buildCustomRtWpoDeformWgsl(spec: CustomRtWpoDeformWgslSpec): string | undefined {
  if (
    FRAGMENT_ONLY_RE.test(spec.vertexHelperWgsl) ||
    WPO_UNSUPPORTED_TEX_RE.test(spec.vertexHelperWgsl)
  ) {
    return undefined;
  }
  const extraCount = Math.max(1, spec.extraVec4Count);
  const timeExpr =
    spec.timeSlot !== undefined ? `u_mat.extra[${spec.timeSlot}].x` : '(u_mat.albedo.w * 0.0)';
  return /* wgsl */ `
struct WpoDeformParams {
  // x=vertex_count, y=flags (bits0..1=norm_mode, bit2=has_tan, bit3=has_uv), z=pos_base_word, w=pos_stride_words
  meta0: vec4<u32>,
  // x=norm_base_word, y=norm_stride_words, z=uv_base_word, w=uv_stride_words
  meta1: vec4<u32>,
  // x=tan_base_word, y=tan_stride_words, z=vb_word_count, w=0
  meta2: vec4<u32>,
  meta3: vec4<u32>,
};

struct SkinnedVertex {
  px: f32,
  py: f32,
  pz: f32,
  norm_oct: u32,
  tan_oct: u32,
  tan_flags: u32,
};

struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
  physical1: vec4<f32>,
  physical2: vec4<f32>,
  physical3: vec4<f32>,
  clip_control: vec4<f32>,
  clip_planes: array<vec4<f32>, 6>,
  transmission0: vec4<f32>,
  transmission1: vec4<f32>,
  subsurface: vec4<f32>,
  extra: array<vec4<f32>, ${extraCount}>,
};

@group(0) @binding(0) var<uniform> u_wpo: WpoDeformParams;
@group(0) @binding(1) var<storage, read> s_raw_vb: array<u32>;
@group(0) @binding(2) var<storage, read_write> s_deformed_vb: array<SkinnedVertex>;
@group(0) @binding(3) var<uniform> u_mat: MaterialUniform;

fn _fx_wpo_pack_oct(v: vec3<f32>) -> u32 {
  let len2 = dot(v, v);
  let n = select(vec3<f32>(0.0, 1.0, 0.0), v * inverseSqrt(len2), len2 > 1e-12);
  let l1 = max(abs(n.x) + abs(n.y) + abs(n.z), 1e-8);
  var ox = n.x / l1;
  var oy = n.y / l1;
  if (n.z < 0.0) {
    let sx = select(-1.0, 1.0, ox >= 0.0);
    let sy = select(-1.0, 1.0, oy >= 0.0);
    let tx = (1.0 - abs(oy)) * sx;
    let ty = (1.0 - abs(ox)) * sy;
    ox = tx;
    oy = ty;
  }
  return pack2x16snorm(vec2<f32>(clamp(ox, -1.0, 1.0), clamp(oy, -1.0, 1.0)));
}

struct _FxWpoFrame {
  n: vec3<f32>,
  t: vec4<f32>,
};

fn _fx_wpo_decode_tf32(word: u32) -> _FxWpoFrame {
  var nx = (f32(word & 2047u) / 2047.0) * 2.0 - 1.0;
  var ny = (f32((word >> 11u) & 2047u) / 2047.0) * 2.0 - 1.0;
  let nz = 1.0 - abs(nx) - abs(ny);
  let fold = max(-nz, 0.0);
  nx += select(fold, -fold, nx >= 0.0);
  ny += select(fold, -fold, ny >= 0.0);
  let n_raw = vec3<f32>(nx, ny, nz);
  let n = n_raw * inverseSqrt(max(dot(n_raw, n_raw), 1e-24));
  let sign_z = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (sign_z + n.z);
  let b = n.x * n.y * a;
  let ax = vec3<f32>(1.0 + sign_z * n.x * n.x * a, sign_z * b, -sign_z * n.x);
  let bx = vec3<f32>(b, sign_z + n.y * n.y * a, -n.y);
  let diamond = f32((word >> 22u) & 511u) / 512.0;
  let dx = select(4.0 * diamond - 3.0, 1.0 - 4.0 * diamond, diamond < 0.5);
  let dy = (1.0 - abs(dx)) * select(-1.0, 1.0, diamond < 0.5);
  let scale = inverseSqrt(max(dx * dx + dy * dy, 1e-24));
  let t_xyz = (ax * dx + bx * dy) * scale;
  let t_w = select(1.0, -1.0, (word >> 31u) != 0u);
  return _FxWpoFrame(n, vec4<f32>(t_xyz, t_w));
}

fn _fx_wpo_is_finite3(v: vec3<f32>) -> bool {
  let a = abs(v);
  return a.x < 1e30 && a.y < 1e30 && a.z < 1e30 && (v.x == v.x) && (v.y == v.y) && (v.z == v.z);
}

${spec.vertexHelperWgsl}

@compute @workgroup_size(64, 1, 1)
fn cs_rt_wpo_deform(@builtin(global_invocation_id) gid: vec3<u32>) {
  let v = gid.x;
  if (v >= u_wpo.meta0.x) {
    return;
  }
  let flags = u_wpo.meta0.y;
  let norm_mode = flags & 3u;
  let has_tan_attr = (flags & 4u) != 0u;
  let has_uv_attr = (flags & 8u) != 0u;
  let vb_max = max(arrayLength(&s_raw_vb), 1u) - 1u;

  let pb = u_wpo.meta0.z + v * u_wpo.meta0.w;
  let pos = vec3<f32>(
    bitcast<f32>(s_raw_vb[min(pb + 0u, vb_max)]),
    bitcast<f32>(s_raw_vb[min(pb + 1u, vb_max)]),
    bitcast<f32>(s_raw_vb[min(pb + 2u, vb_max)]),
  );

  var n = vec3<f32>(0.0, 1.0, 0.0);
  var raw_t = vec4<f32>(1.0, 0.0, 0.0, 1.0);
  var has_normal = false;
  var has_tangent = false;
  if (norm_mode == 2u) {
    let nb = u_wpo.meta1.x + v * u_wpo.meta1.y;
    let dec = _fx_wpo_decode_tf32(s_raw_vb[min(nb, vb_max)]);
    n = dec.n;
    raw_t = dec.t;
    has_normal = true;
    has_tangent = true;
  } else if (norm_mode == 1u) {
    let nb = u_wpo.meta1.x + v * u_wpo.meta1.y;
    n = vec3<f32>(
      bitcast<f32>(s_raw_vb[min(nb + 0u, vb_max)]),
      bitcast<f32>(s_raw_vb[min(nb + 1u, vb_max)]),
      bitcast<f32>(s_raw_vb[min(nb + 2u, vb_max)]),
    );
    has_normal = dot(n, n) > 1e-8;
    if (has_tan_attr) {
      let tb = u_wpo.meta2.x + v * u_wpo.meta2.y;
      raw_t = vec4<f32>(
        bitcast<f32>(s_raw_vb[min(tb + 0u, vb_max)]),
        bitcast<f32>(s_raw_vb[min(tb + 1u, vb_max)]),
        bitcast<f32>(s_raw_vb[min(tb + 2u, vb_max)]),
        bitcast<f32>(s_raw_vb[min(tb + 3u, vb_max)]),
      );
      has_tangent = dot(raw_t.xyz, raw_t.xyz) > 1e-8 && abs(raw_t.w) <= 1.5;
    }
  }

  var uv = vec2<f32>(0.0, 0.0);
  if (has_uv_attr) {
    let ub = u_wpo.meta1.z + v * u_wpo.meta1.w;
    uv = vec2<f32>(
      bitcast<f32>(s_raw_vb[min(ub + 0u, vb_max)]),
      bitcast<f32>(s_raw_vb[min(ub + 1u, vb_max)]),
    );
  }

  let frame_time = ${timeExpr};
  let vs_in = SurfaceVertexInput(pos, n, uv, uv, uv, uv, uv, uv, uv, uv, frame_time, 0.0, 0u, 0u);
  let vs_out = deform_vertex(vs_in);
  let out_pos = select(pos, vs_out.positionOS, _fx_wpo_is_finite3(vs_out.positionOS));
  let out_n_cand = select(n, vs_out.normalOS, _fx_wpo_is_finite3(vs_out.normalOS));

  var norm_oct = _fx_wpo_pack_oct(vec3<f32>(0.0, 1.0, 0.0));
  var tan_oct = _fx_wpo_pack_oct(vec3<f32>(1.0, 0.0, 0.0));
  var tan_flags = 0u;
  if (has_normal && dot(out_n_cand, out_n_cand) > 1e-8) {
    norm_oct = _fx_wpo_pack_oct(out_n_cand);
    tan_flags |= 2u;
  }
  if (has_tangent) {
    tan_oct = _fx_wpo_pack_oct(raw_t.xyz);
    tan_flags |= 4u | select(0u, 1u, raw_t.w < 0.0);
  }
  s_deformed_vb[v] = SkinnedVertex(out_pos.x, out_pos.y, out_pos.z, norm_oct, tan_oct, tan_flags);
}
`;
}

export interface DynamicGiCustomHitShaders {
  readonly clear: ShaderProgramId;
  readonly reserve: ShaderProgramId;
  readonly scatter: ShaderProgramId;
  readonly shadeRefl: ShaderProgramId;
  readonly shadeSp: ShaderProgramId;
  readonly shadeRc: ShaderProgramId;
}

export interface DynamicGiCustomHitBuffers {
  dummyCtrl: BufferId;
  dummyHits: BufferId;
  ctrl: BufferId;
  ctrlCapacityBytes: number;
  hits: BufferId;
  hitsCapacity: number;
  binOffsets: BufferId;
  binCursors: BufferId;
  sortedIndices: BufferId;
  binIndirect: BufferId;
  shadeIndirect: BufferId;
  evalSurfaces: BufferId;
  lutSig: string;
}

export interface DynamicGiCustomHitGraphHandles {
  readonly ctrl: KernelGraphBufferHandle;
  readonly hits: KernelGraphBufferHandle;
  readonly evalSurfaces: KernelGraphBufferHandle;
  readonly shadeIndirect: KernelGraphBufferHandle;
}

export function createCustomHitBuffers(
  assets: KernelAssetApi,
  name: string,
): Result<DynamicGiCustomHitBuffers, KernelError> {
  const rCtrl = assets.createBuffer({
    size: DYNAMIC_GI_CUSTOM_HIT_CTRL_HEADER_WORDS * 4,
    usage: STORAGE_BUF_USAGE,
    label: `${name}.customHit.dummyCtrl`,
  });
  if (!rCtrl.ok) return rCtrl;
  const rHits = assets.createBuffer({
    size: DYNAMIC_GI_CUSTOM_HIT_RECORD_STRIDE_BYTES,
    usage: STORAGE_BUF_USAGE,
    label: `${name}.customHit.dummyHits`,
  });
  if (!rHits.ok) {
    assets.destroyBuffer(rCtrl.value);
    return rHits;
  }
  const z = 0 as BufferId;
  return ok({
    dummyCtrl: rCtrl.value,
    dummyHits: rHits.value,
    ctrl: z,
    ctrlCapacityBytes: 0,
    hits: z,
    hitsCapacity: 0,
    binOffsets: z,
    binCursors: z,
    sortedIndices: z,
    binIndirect: z,
    shadeIndirect: z,
    evalSurfaces: z,
    lutSig: '',
  });
}

export function destroyCustomHitBuffers(
  assets: KernelAssetApi,
  bufs: DynamicGiCustomHitBuffers,
): void {
  const ids = [
    bufs.dummyCtrl,
    bufs.dummyHits,
    bufs.ctrl,
    bufs.hits,
    bufs.binOffsets,
    bufs.binCursors,
    bufs.sortedIndices,
    bufs.binIndirect,
    bufs.shadeIndirect,
    bufs.evalSurfaces,
  ];
  for (const id of ids) {
    if (id !== 0) assets.destroyBuffer(id);
  }
  const z = 0 as BufferId;
  bufs.dummyCtrl = z;
  bufs.dummyHits = z;
  bufs.ctrl = z;
  bufs.ctrlCapacityBytes = 0;
  bufs.hits = z;
  bufs.hitsCapacity = 0;
  bufs.binOffsets = z;
  bufs.binCursors = z;
  bufs.sortedIndices = z;
  bufs.binIndirect = z;
  bufs.shadeIndirect = z;
  bufs.evalSurfaces = z;
  bufs.lutSig = '';
}

export function destroyCustomHitShaders(
  assets: KernelAssetApi,
  s: DynamicGiCustomHitShaders,
): void {
  assets.destroyShaderProgram(s.clear);
  assets.destroyShaderProgram(s.reserve);
  assets.destroyShaderProgram(s.scatter);
  assets.destroyShaderProgram(s.shadeRefl);
  assets.destroyShaderProgram(s.shadeSp);
  assets.destroyShaderProgram(s.shadeRc);
}

function ensureCtrlAndHitStorage(
  assets: KernelAssetApi,
  bufs: DynamicGiCustomHitBuffers,
  ctrlBytes: number,
  maxHits: number,
): boolean {
  if (bufs.ctrl === 0 || bufs.ctrlCapacityBytes < ctrlBytes) {
    if (bufs.ctrl !== 0) assets.destroyBuffer(bufs.ctrl);
    const cap = Math.max(ctrlBytes, 2048);
    const r = assets.createBuffer({
      size: cap,
      usage: STORAGE_BUF_USAGE,
      label: 'dynamic-gi.customHit.ctrl',
    });
    if (!r.ok) return false;
    bufs.ctrl = r.value;
    bufs.ctrlCapacityBytes = cap;
    bufs.lutSig = '';
  }
  if (bufs.hits === 0 || bufs.hitsCapacity < maxHits) {
    for (const old of [bufs.hits, bufs.sortedIndices, bufs.evalSurfaces]) {
      if (old !== 0) assets.destroyBuffer(old);
    }
    const rH = assets.createBuffer({
      size: maxHits * DYNAMIC_GI_CUSTOM_HIT_RECORD_STRIDE_BYTES,
      usage: STORAGE_BUF_USAGE,
      label: 'dynamic-gi.customHit.records',
    });
    const rS = assets.createBuffer({
      size: maxHits * 4,
      usage: STORAGE_BUF_USAGE,
      label: 'dynamic-gi.customHit.sortedIndices',
    });
    const rE = assets.createBuffer({
      size: maxHits * DYNAMIC_GI_CUSTOM_EVAL_SURFACE_STRIDE_BYTES,
      usage: STORAGE_BUF_USAGE,
      label: 'dynamic-gi.customHit.evalSurfaces',
    });
    if (!rH.ok || !rS.ok || !rE.ok) return false;
    bufs.hits = rH.value;
    bufs.sortedIndices = rS.value;
    bufs.evalSurfaces = rE.value;
    bufs.hitsCapacity = maxHits;
    bufs.lutSig = '';
  }
  return true;
}

function ensureBinFixedBuffers(assets: KernelAssetApi, bufs: DynamicGiCustomHitBuffers): boolean {
  if (bufs.binOffsets !== 0) return true;
  const rO = assets.createBuffer({
    size: DYNAMIC_GI_CUSTOM_HIT_MAX_BINS * 8,
    usage: STORAGE_BUF_USAGE,
    label: 'dynamic-gi.customHit.binOffsets',
  });
  const rC = assets.createBuffer({
    size: DYNAMIC_GI_CUSTOM_HIT_MAX_BINS * 4,
    usage: STORAGE_BUF_USAGE,
    label: 'dynamic-gi.customHit.binCursors',
  });
  const rBi = assets.createBuffer({
    size: DYNAMIC_GI_CUSTOM_HIT_MAX_BINS * DYNAMIC_GI_CUSTOM_INDIRECT_STRIDE_BYTES,
    usage: INDIRECT_BUF_USAGE,
    label: 'dynamic-gi.customHit.binIndirect',
  });
  const rSi = assets.createBuffer({
    size: DYNAMIC_GI_CUSTOM_INDIRECT_STRIDE_BYTES,
    usage: INDIRECT_BUF_USAGE,
    label: 'dynamic-gi.customHit.shadeIndirect',
  });
  if (!rO.ok || !rC.ok || !rBi.ok || !rSi.ok) return false;
  bufs.binOffsets = rO.value;
  bufs.binCursors = rC.value;
  bufs.binIndirect = rBi.value;
  bufs.shadeIndirect = rSi.value;
  return true;
}

export function hasCustomHitEvalMaterials(frame: KernelStandardPipelineFrame): boolean {
  const mats = frame.customHitEvalMaterials;
  if (mats === undefined || mats.length === 0) return false;
  for (let i = 0; i < mats.length; i++) {
    const entry = mats[i];
    if (entry !== undefined && hasPassShaderDescriptor(entry.evalShaderKey, entry.evalShaderId)) {
      return true;
    }
  }
  return false;
}

export function ensureCustomHitBuffers(
  assets: KernelAssetApi,
  bufs: DynamicGiCustomHitBuffers,
  materials: readonly DynamicGiCustomHitMaterialEntry[],
  desiredMaxHits: number,
): boolean {
  const evalMats = materials.filter((m) =>
    hasPassShaderDescriptor(m.evalShaderKey, m.evalShaderId),
  );
  const activeCount = Math.min(evalMats.length, DYNAMIC_GI_CUSTOM_HIT_MAX_BINS);
  if (activeCount === 0) return false;
  const maxHits = Math.max(4096, Math.min(DYNAMIC_GI_CUSTOM_HIT_MAX_CAPACITY, desiredMaxHits));
  let maxMatId = 0;
  let sig = `${maxHits}:${activeCount}:`;
  for (let i = 0; i < activeCount; i++) {
    const id = evalMats[i]?.materialId ?? 0;
    if (id > maxMatId) maxMatId = id;
    sig += `${id},`;
  }
  const lutLen = maxMatId + 1;
  const ctrlBytes = Math.max(1024, (DYNAMIC_GI_CUSTOM_HIT_CTRL_HEADER_WORDS + lutLen) * 4);
  if (!ensureCtrlAndHitStorage(assets, bufs, ctrlBytes, maxHits)) return false;
  if (!ensureBinFixedBuffers(assets, bufs)) return false;
  if (sig !== bufs.lutSig) {
    const headerAndLut = new Uint32Array(DYNAMIC_GI_CUSTOM_HIT_CTRL_HEADER_WORDS + lutLen);
    headerAndLut[0] = 0;
    headerAndLut[1] = bufs.hitsCapacity;
    headerAndLut[2] = activeCount;
    headerAndLut[3] = lutLen;
    headerAndLut.fill(0xffff_ffff, DYNAMIC_GI_CUSTOM_HIT_CTRL_HEADER_WORDS);
    for (let i = 0; i < activeCount; i++) {
      const matId = evalMats[i]?.materialId ?? 0;
      if (matId < lutLen) headerAndLut[DYNAMIC_GI_CUSTOM_HIT_CTRL_HEADER_WORDS + matId] = i;
    }
    assets.writeBuffer(
      bufs.ctrl,
      0,
      new Uint8Array(headerAndLut.buffer, headerAndLut.byteOffset, headerAndLut.byteLength),
    );
    bufs.lutSig = sig;
  }
  return true;
}

export function registerCustomHitShaders(
  assets: KernelAssetApi,
  name: string,
): Result<DynamicGiCustomHitShaders, KernelError> {
  const created: ShaderProgramId[] = [];
  const cleanup = () => {
    for (const id of created) assets.destroyShaderProgram(id);
  };
  const reg = (code: string, tag: string) => {
    const r = assets.registerShaderProgram({
      code,
      computeEntryPoint: 'cs_main',
      layoutFamilyId: 0,
      label: `${name}.customHit.${tag}`,
    });
    if (r.ok) created.push(r.value);
    else cleanup();
    return r;
  };
  const clear = reg(DYNAMIC_GI_CUSTOM_HIT_CLEAR_WGSL, 'clear');
  if (!clear.ok) return clear;
  const reserve = reg(DYNAMIC_GI_CUSTOM_HIT_RESERVE_WGSL, 'reserve');
  if (!reserve.ok) return reserve;
  const scatter = reg(DYNAMIC_GI_CUSTOM_HIT_SCATTER_WGSL, 'scatter');
  if (!scatter.ok) return scatter;
  const shadeRefl = reg(buildDynamicGiCustomHitShadeWgsl('refl'), 'shadeRefl');
  if (!shadeRefl.ok) return shadeRefl;
  const shadeSp = reg(buildDynamicGiCustomHitShadeWgsl('sp'), 'shadeSp');
  if (!shadeSp.ok) return shadeSp;
  const shadeRc = reg(buildDynamicGiCustomHitShadeWgsl('rc'), 'shadeRc');
  if (!shadeRc.ok) return shadeRc;
  return ok({
    clear: clear.value,
    reserve: reserve.value,
    scatter: scatter.value,
    shadeRefl: shadeRefl.value,
    shadeSp: shadeSp.value,
    shadeRc: shadeRc.value,
  });
}

export interface CustomHitPassContext {
  readonly prefix: string;
  readonly consumer: 'refl' | 'sp' | 'rc';
  readonly when: (frame: KernelStandardPipelineFrame) => boolean;
  readonly getShaders: () => DynamicGiCustomHitShaders | undefined;
  readonly bufs: DynamicGiCustomHitBuffers;
  readonly graphBufs: DynamicGiCustomHitGraphHandles;
  readonly getUbo: () => { readonly offset: number; readonly length: number };
  readonly getWlg: () => BufferId;
  readonly rcBufs: {
    readonly ubo: () => BufferId;
    readonly indir: () => BufferId;
    readonly meta: () => BufferId;
  };
  readonly rcTex: {
    readonly finalIrr: KernelGraphTextureHandle;
    readonly occ: KernelGraphTextureHandle;
  };
  readonly linearSampler: SamplerId;
  readonly repeatSampler: SamplerId;
  readonly lightFunctionAtlas?: KernelGraphTextureHandle | undefined;
  readonly cloudShadowMap?: KernelGraphTextureHandle | undefined;
  readonly bindLightMods: (
    frame: KernelStandardPipelineFrame,
    b: import('../kernel-interfaces.js').BindingSetBuilder,
    startSlot: number,
  ) => void;
  readonly bindCloudShadow?:
    | ((
        frame: KernelStandardPipelineFrame,
        b: import('../kernel-interfaces.js').BindingSetBuilder,
        texSlot: number,
      ) => void)
    | undefined;
  readonly targetTex?: KernelGraphTextureHandle | undefined;
  readonly targetBuf?: KernelGraphBufferHandle | undefined;
  readonly targetBufferId?: (() => BufferId) | undefined;
}

export function addCustomHitClearPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: CustomHitPassContext,
): Result<void, KernelError> {
  let bgId: BindingSetId | 0 = 0;
  let clearShader: ShaderProgramId | 0 = 0;
  const p = builder.addComputePass(`${ctx.prefix}.custom-hit-clear`, {
    when: ctx.when,
    bufferWrites: [ctx.graphBufs.ctrl],
    prepare(_frame, res) {
      const sh = ctx.getShaders();
      if (sh === undefined || ctx.bufs.ctrl === 0) {
        bgId = 0;
        return;
      }
      clearShader = sh.clear;
      const b = res.beginBindingSet();
      b.bindBuffer(0, ctx.bufs.ctrl, 0);
      bgId = b.finish();
    },
    encode(pass) {
      if (bgId !== 0 && clearShader !== 0) {
        pass.dispatch(clearShader, bgId, 0, 0, 1, 1, 1);
      }
    },
  });
  return p.ok ? ok(undefined) : p;
}

export function addCustomHitResolvePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: CustomHitPassContext,
): Result<void, KernelError> {
  let reserveBg: BindingSetId | 0 = 0;
  let reserveSh: ShaderProgramId | 0 = 0;
  const pReserve = builder.addComputePass(`${ctx.prefix}.custom-hit-reserve`, {
    when: ctx.when,
    bufferReads: [ctx.graphBufs.ctrl],
    bufferWrites: [ctx.graphBufs.shadeIndirect],
    prepare(_frame, res) {
      const sh = ctx.getShaders();
      if (sh === undefined || ctx.bufs.ctrl === 0) {
        reserveBg = 0;
        return;
      }
      reserveSh = sh.reserve;
      const b = res.beginBindingSet();
      b.bindBuffer(0, ctx.bufs.ctrl, 0);
      b.bindBuffer(1, ctx.bufs.binOffsets, 0);
      b.bindBuffer(2, ctx.bufs.binCursors, 0);
      b.bindBuffer(3, ctx.bufs.binIndirect, 0);
      b.bindBuffer(4, ctx.bufs.shadeIndirect, 0);
      reserveBg = b.finish();
    },
    encode(pass) {
      if (reserveBg !== 0 && reserveSh !== 0) {
        pass.dispatch(reserveSh, reserveBg, 0, 0, 1, 1, 1);
      }
    },
  });
  if (!pReserve.ok) return pReserve;

  let scatterBg: BindingSetId | 0 = 0;
  let scatterSh: ShaderProgramId | 0 = 0;
  const pScatter = builder.addComputePass(`${ctx.prefix}.custom-hit-scatter`, {
    when: ctx.when,
    bufferReads: [ctx.graphBufs.shadeIndirect, ctx.graphBufs.hits],
    bufferWrites: [ctx.graphBufs.evalSurfaces],
    prepare(_frame, res) {
      const sh = ctx.getShaders();
      if (sh === undefined || ctx.bufs.ctrl === 0) {
        scatterBg = 0;
        return;
      }
      scatterSh = sh.scatter;
      const b = res.beginBindingSet();
      b.bindBuffer(0, ctx.bufs.shadeIndirect, 0);
      b.bindBuffer(1, ctx.bufs.hits, 0);
      b.bindBuffer(2, ctx.bufs.binOffsets, 0);
      b.bindBuffer(3, ctx.bufs.binCursors, 0);
      b.bindBuffer(4, ctx.bufs.sortedIndices, 0);
      scatterBg = b.finish();
    },
    encode(pass) {
      if (scatterBg !== 0 && scatterSh !== 0 && ctx.bufs.shadeIndirect !== 0) {
        pass.dispatchIndirect(scatterSh, scatterBg, ctx.bufs.shadeIndirect, 0);
      }
    },
  });
  if (!pScatter.ok) return pScatter;

  const evalUniformScratch = new Uint32Array(4);
  const evalUniformF32 = new Float32Array(evalUniformScratch.buffer);
  const evalUniformBytes = new Uint8Array(evalUniformScratch.buffer);
  const evalDispatches: { shader: ShaderProgramId; bg: BindingSetId; offset: number }[] = [];
  const pEval = builder.addComputePass(`${ctx.prefix}.custom-hit-eval`, {
    when: ctx.when,
    bufferReads: [ctx.graphBufs.hits, ctx.graphBufs.shadeIndirect],
    bufferWrites: [ctx.graphBufs.evalSurfaces],
    prepare(frame, res) {
      evalDispatches.length = 0;
      const mats = frame.customHitEvalMaterials;
      if (ctx.bufs.ctrl === 0 || mats === undefined || mats.length === 0) return;
      let bin = 0;
      for (let i = 0; i < mats.length && bin < DYNAMIC_GI_CUSTOM_HIT_MAX_BINS; i++) {
        const entry = mats[i];
        if (
          entry === undefined ||
          !hasPassShaderDescriptor(entry.evalShaderKey, entry.evalShaderId)
        )
          continue;
        const resolved = resolveShaderForPass(frame, {
          shaderKey: entry.evalShaderKey,
          shaderId: entry.evalShaderId,
        });
        if (resolved.shaderId === undefined) continue;
        const shaderId = resolved.shaderId;
        evalUniformScratch[0] = bin;
        evalUniformScratch[1] = ctx.bufs.hitsCapacity;
        evalUniformF32[2] = frame.elapsedSeconds ?? 0;
        evalUniformScratch[3] = 0;
        const uSlice = res.writeUniform(evalUniformBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, uSlice.offset, uSlice.length);
        b.bindBuffer(1, ctx.bufs.binOffsets, 0);
        b.bindBuffer(2, ctx.bufs.sortedIndices, 0);
        b.bindBuffer(3, ctx.bufs.hits, 0);
        res.bindSceneRtInstances(b, 4);
        res.bindSceneRtTriangles(b, 5);
        b.bindBuffer(6, ctx.bufs.evalSurfaces, 0);
        for (let s = 0; s <= 6; s++) {
          b.bindMaterialSlot(7 + s, entry.materialId as MaterialId, s);
        }
        for (let e = 0; e < entry.extraBindings.length; e++) {
          const eb = entry.extraBindings[e];
          if (eb !== undefined) {
            b.bindMaterialSlot(eb.binding, entry.materialId as MaterialId, eb.sourceGroup1Binding);
          }
        }
        evalDispatches.push({
          shader: shaderId,
          bg: b.finish(),
          offset: bin * DYNAMIC_GI_CUSTOM_INDIRECT_STRIDE_BYTES,
        });
        bin++;
      }
    },
    encode(pass) {
      if (ctx.bufs.binIndirect === 0) return;
      for (let i = 0; i < evalDispatches.length; i++) {
        const d = evalDispatches[i];
        if (d !== undefined) {
          pass.dispatchIndirect(d.shader, d.bg, ctx.bufs.binIndirect, d.offset);
        }
      }
    },
  });
  if (!pEval.ok) return pEval;

  let shadeBg: BindingSetId | 0 = 0;
  let shadeSh: ShaderProgramId | 0 = 0;
  const pShade = builder.addComputePass(`${ctx.prefix}.custom-hit-shade`, {
    when: ctx.when,
    textureReads: [
      ctx.rcTex.finalIrr,
      ctx.rcTex.occ,
      ...(ctx.lightFunctionAtlas !== undefined ? [ctx.lightFunctionAtlas] : []),
      ...(ctx.cloudShadowMap !== undefined ? [ctx.cloudShadowMap] : []),
    ],
    ...(ctx.targetTex !== undefined ? { textureWrites: [ctx.targetTex] } : {}),
    bufferReads: [ctx.graphBufs.shadeIndirect, ctx.graphBufs.hits, ctx.graphBufs.evalSurfaces],
    ...(ctx.targetBuf !== undefined ? { bufferWrites: [ctx.targetBuf] } : {}),
    prepare(frame, res) {
      const sh = ctx.getShaders();
      if (sh === undefined || ctx.bufs.ctrl === 0) {
        shadeBg = 0;
        return;
      }
      shadeSh =
        ctx.consumer === 'refl' ? sh.shadeRefl : ctx.consumer === 'sp' ? sh.shadeSp : sh.shadeRc;
      const u = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindSceneTlas(b, 1);
      res.bindSceneRtInstances(b, 2);
      res.bindSceneRtTriangles(b, 3);
      res.bindSceneRtTexTable(b, 4);
      b.bindSampler(5, ctx.repeatSampler);
      res.bindSceneLights(b, 6);
      res.bindSceneLightTree(b, 7);
      b.bindBuffer(8, ctx.getWlg(), 0);
      b.bindBuffer(9, ctx.rcBufs.ubo(), 0);
      b.bindBuffer(10, ctx.rcBufs.indir(), 0);
      b.bindBuffer(11, ctx.rcBufs.meta(), 0);
      res.bindTexture(b, 12, ctx.rcTex.finalIrr);
      res.bindTexture(b, 13, ctx.rcTex.occ);
      b.bindSampler(14, ctx.linearSampler);
      b.bindBuffer(15, ctx.bufs.shadeIndirect, 0);
      b.bindBuffer(16, ctx.bufs.hits, 0);
      b.bindBuffer(17, ctx.bufs.evalSurfaces, 0);
      if (ctx.targetBufferId !== undefined) {
        b.bindBuffer(18, ctx.targetBufferId(), 0);
      } else if (ctx.targetTex !== undefined) {
        res.bindTexture(b, 18, ctx.targetTex);
      }
      b.bindTextureView(20, frame.envCubeTextureId ?? frame.defaultEnvCubeTexture, {
        dimension: 'cube',
        baseArrayLayer: 0,
      });
      b.bindSceneScMeshCards(21);
      b.bindSceneScCards(22);
      b.bindSceneScPageTable(23);
      b.bindSceneScDepthAtlas(24);
      if (ctx.consumer === 'refl') {
        b.bindSceneScFinalAtlas(25);
      }
      b.bindSceneFarFieldTlas(26);
      if (ctx.consumer === 'refl') {
        b.bindSceneFarFieldRtInstances(27);
      }
      ctx.bindLightMods(frame, b, 28);
      b.bindSceneScIndirectAtlas(34);
      if (ctx.bindCloudShadow !== undefined) {
        ctx.bindCloudShadow(frame, b, 35);
      } else {
        const cs = (frame as { readonly cloudShadow?: KernelStandardCloudShadow | undefined })
          .cloudShadow;
        b.bindTextureView(35, cs?.texture ?? frame.defaultWhiteTexture, { dimension: '2d' });
      }
      shadeBg = b.finish();
    },
    encode(pass) {
      if (shadeBg !== 0 && shadeSh !== 0 && ctx.bufs.shadeIndirect !== 0) {
        pass.dispatchIndirect(shadeSh, shadeBg, ctx.bufs.shadeIndirect, 0);
      }
    },
  });
  return pShade.ok ? ok(undefined) : pShade;
}
