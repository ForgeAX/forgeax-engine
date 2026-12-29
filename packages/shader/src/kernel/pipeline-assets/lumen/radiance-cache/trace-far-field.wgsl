
// Pass RC-8C: Separate Compacted Far-Field Radiance Cache Trace
// (UE 5.9.0 LumenRadianceCacheHardwareRayTracing.cpp:587-662).
// Dispatched indirectly @ offset 48 (ceil(ffMissCount/64), 1, 1) x (64, 1, 1), opaque RC only.
// Traces far_field_tlas ONLY for compacted near-field misses (zero warp divergence with near hits)
// and writes resolved Far-Field hit or sky (alpha = 60000.0) back into out_rc_raw_rad.

enable wgpu_ray_query;
enable wgpu_binding_array;

__FX_TPL_0__

@group(0) @binding(0) var<storage, read> u_lumen: LumenUniforms;
@group(0) @binding(1) var<storage, read> u_rc: RcUniforms;
@group(0) @binding(2) var scene_tlas: acceleration_structure;
@group(0) @binding(3) var<storage, read> rt_instances: array<SceneRtInstance>;
@group(0) @binding(4) var<storage, read> rt_triangles: array<SceneRtTriangle>;
@group(0) @binding(5) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(6) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(7) var<storage, read> rc_trace_list: array<RcTraceEntry>;
@group(0) @binding(8) var t_rc_final_irr: texture_2d<f32>;
@group(0) @binding(9) var t_rc_final_rad: texture_2d<f32>;
@group(0) @binding(10) var t_rc_occ: texture_2d<f32>;
@group(0) @binding(11) var s_lin: sampler;
@group(0) @binding(12) var out_rc_raw_rad: texture_storage_2d<rgba16float, write>;
@group(0) @binding(13) var t_rt_textures: binding_array<texture_2d<f32>, 4096>;
@group(0) @binding(14) var<storage, read> s_lights: array<SceneLightGpu>;
@group(0) @binding(15) var<storage, read> s_light_tree: array<LightTreeNode>;
@group(0) @binding(16) var t_sky_env: texture_cube<f32>;
@group(0) @binding(17) var<storage, read> s_mesh_cards: array<GpuMeshCards>;
@group(0) @binding(18) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(19) var<storage, read> s_page_table: array<vec2<u32>>;
@group(0) @binding(20) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(21) var t_sc_final: texture_2d<f32>;
@group(0) @binding(22) var s_rt_rep: sampler;
@group(0) @binding(23) var<storage, read> s_wlg: array<u32>;
@group(0) @binding(24) var far_field_tlas: acceleration_structure;
@group(0) @binding(25) var<storage, read> far_field_instances: array<SceneRtInstance>;
@group(0) @binding(26) var<storage, read> rc_ff_compact: array<u32>;
@group(0) @binding(27) var<storage, read> rc_ctrl: array<i32>;
@group(0) @binding(28) var t_light_function_atlas: texture_2d<f32>;
@group(0) @binding(29) var<storage, read> s_light_function_info: array<LightFunctionAtlasLightInfo>;
@group(0) @binding(30) var t_light_ies: texture_2d_array<f32>;
@group(0) @binding(31) var t_light_cookie: texture_2d_array<f32>;
@group(0) @binding(32) var<storage, read> s_light_modifiers: array<SceneLightModifier>;
@group(0) @binding(33) var s_light_modifier: sampler;
@group(0) @binding(34) var t_sc_indirect: texture_2d<f32>;
@group(0) @binding(35) var t_cloud_shadow: texture_2d<f32>;

__FX_TPL_1__

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if ((u_rc.params4.w & 4u) != 0u || u_lumen.far_field0.x <= 0.5) {
    return;
  }
  let miss_cnt = min(u32(max(rc_ctrl[13], 0)), arrayLength(&rc_ff_compact));
  let idx = gid.x;
  if (idx >= miss_cnt) {
    return;
  }

  let packed = rc_ff_compact[idx];
  let trace_idx = packed & 0xfffu;
  let oct_coord = vec2<i32>(i32((packed >> 12u) & 0x1fu), i32((packed >> 17u) & 0x1fu));
  let downsample = (packed >> 22u) & 1u;
  if (trace_idx >= u_rc.params1.z) {
    return;
  }
  let entry = rc_trace_list[trace_idx];
  let probe_idx = entry.info.x;
  if (probe_idx >= u_rc.params0.z) {
    return;
  }

  let oct_res_u = max(u_rc.params0.w, 8u);
  let oct_res = i32(oct_res_u);
  let trace_res_u = select(oct_res_u, max(oct_res_u >> 1u, 1u), downsample != 0u);
  let trace_coord = select(vec2<u32>(oct_coord), vec2<u32>(oct_coord) >> vec2<u32>(1u), downsample != 0u);
  let texel_center = select(vec2<f32>(0.5, 0.5), vec2<f32>(0.25, 0.25), downsample != 0u);
  let uv_center = (vec2<f32>(trace_coord) + texel_center) / f32(trace_res_u);
  let rd = rc_equi_area_decode(uv_center);

  let pool_coord = rc_pool_coord(probe_idx, u_rc.params2.z, u_rc.params2.w);
  let pool_base = pool_coord * oct_res;
  let spacing = entry.world_center_spacing.w;
  let probe_pos = entry.world_center_spacing.xyz + rc_meta[probe_idx].world_offset_valid.xyz;
  let max_dist = min(max(u_lumen.cam_pos_maxdist.w, spacing * 24.0), 250.0);

  let raw_cached_pre_exp = bitcast<f32>(u_rc.params5.w);
  let use_cached_pre_exp = (u_rc.params4.w & 1u) != 0u && raw_cached_pre_exp > 0.0;
  let cached_pre_exp = select(1.0, raw_cached_pre_exp, use_cached_pre_exp);
  let one_over_pre_exp = select(1.0, u_lumen.pre_exposure.y, u_lumen.pre_exposure.y > 0.0);
  let max_ray_intensity = min(20.0 * one_over_pre_exp * cached_pre_exp, 65000.0);

  let wc = rc_meta[probe_idx].world_cell_level;
  let wc_hash = bitcast<u32>((wc.x * 73856093) ^ (wc.y * 19349663) ^ (wc.z * 83492791) ^ (wc.w * 265443576));
  let oct_flat = u32(oct_coord.x * oct_res + oct_coord.y);
  let ray_seed = wc_hash ^ oct_flat;
  let h = lumen_pcg3d(vec3<u32>(wc_hash, oct_flat, u_rc.params1.x));
  let stoch = vec3<f32>(h & vec3<u32>(0xffffu)) * (1.0 / 65536.0);

  var out_val = vec4<f32>(lumen_sample_sky(rd, -1.0, t_sky_env, s_lin, u_lumen) * cached_pre_exp, 60000.0);
  let ff = rt_trace_far_field_continuation_cloud(probe_pos, rd, max_dist, RT_MASK_OPAQUE_GI, 0.14, ray_seed, false, stoch, t_cloud_shadow);
  if (ff.w >= 0.0) {
    out_val = vec4<f32>(
      lumen_clamp_ray_intensity(ff.rgb * cached_pre_exp, max_ray_intensity),
      clamp(ff.w, max_dist, 49000.0),
    );
  }

  let q_rnd = lumen_ign(vec2<f32>(pool_base + oct_coord), f32(u_rc.params1.x & 63u));
  out_val = vec4<f32>(lumen_quantize_fp16(out_val.rgb, q_rnd), out_val.a);

  if (downsample != 0u) {
    textureStore(out_rc_raw_rad, pool_base + oct_coord + vec2<i32>(0, 0), out_val);
    textureStore(out_rc_raw_rad, pool_base + oct_coord + vec2<i32>(1, 0), out_val);
    textureStore(out_rc_raw_rad, pool_base + oct_coord + vec2<i32>(0, 1), out_val);
    textureStore(out_rc_raw_rad, pool_base + oct_coord + vec2<i32>(1, 1), out_val);
  } else {
    textureStore(out_rc_raw_rad, pool_base + oct_coord, out_val);
  }
}
