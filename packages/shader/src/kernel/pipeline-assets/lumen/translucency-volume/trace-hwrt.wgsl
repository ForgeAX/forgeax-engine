
// Pass TV-1: Frustum-Aligned HWRT Translucency Volume Trace (UE 5.9.0
// LumenTranslucencyVolumeHardwareRayTracing.usf:44-162):
//   - Traces 3x3 = 9 equal-area octahedral rays per HZB-visible froxel against scene_tlas + Surface Cache
//   - Cuts off rays at Radiance Cache MinTraceDistanceBeforeInterpolation (2 * sqrt(3) * CellSize)
//   - Falls back to parallax-corrected Radiance Cache on misses (with full-distance continuation on cold frames)
//   - Applies PreExposure + MaxRayIntensity = 20.0 firefly clamp + FP16 stochastic quantization.

enable wgpu_ray_query;
enable wgpu_binding_array;

__FX_TPL_0__

@group(0) @binding(0) var<storage, read> u_lumen: LumenUniforms;
@group(0) @binding(1) var<storage, read> u_rc: RcUniforms;
@group(0) @binding(2) var<storage, read> u_tv: TranslucencyVolumeUniforms;
@group(0) @binding(3) var scene_tlas: acceleration_structure;
@group(0) @binding(4) var<storage, read> rt_instances: array<SceneRtInstance>;
@group(0) @binding(5) var<storage, read> rt_triangles: array<SceneRtTriangle>;
@group(0) @binding(6) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(7) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(8) var t_rc_final_irr: texture_2d<f32>;
@group(0) @binding(9) var t_rc_final_rad: texture_2d<f32>;
@group(0) @binding(10) var t_rc_occ: texture_2d<f32>;
@group(0) @binding(11) var s_lin: sampler;
@group(0) @binding(12) var t_depth: texture_depth_2d;
@group(0) @binding(13) var t_hzb: texture_2d<f32>;
@group(0) @binding(14) var out_vol_trace_rad: texture_storage_3d<rgba16float, write>;
@group(0) @binding(15) var t_rt_textures: binding_array<texture_2d<f32>, 4096>;
@group(0) @binding(16) var<storage, read> s_lights: array<SceneLightGpu>;
@group(0) @binding(17) var<storage, read> s_light_tree: array<LightTreeNode>;
@group(0) @binding(18) var t_sky_env: texture_cube<f32>;
@group(0) @binding(19) var<storage, read> s_mesh_cards: array<GpuMeshCards>;
@group(0) @binding(20) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(21) var<storage, read> s_page_table: array<vec2<u32>>;
@group(0) @binding(22) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(23) var t_sc_final: texture_2d<f32>;
@group(0) @binding(24) var s_rt_rep: sampler;
@group(0) @binding(25) var<storage, read> s_wlg: array<u32>;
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

__FX_TPL_1__
__FX_TPL_2__

fn tv_shade_hit(
  origin: vec3<f32>,
  rd: vec3<f32>,
  hit_t: f32,
  inst_idx: u32,
  prim_idx: u32,
  bary: vec2<f32>,
  max_dist: f32,
  stoch: vec3<f32>,
  ray_seed: u32,
) -> vec3<f32> {
  if (inst_idx >= arrayLength(&rt_instances)) {
    return vec3<f32>(0.0);
  }
  let inst = rt_instances[inst_idx];
  let hit_pos = origin + rd * hit_t;
  let tri_len = arrayLength(&rt_triangles);
  let lighting_mode = u32(u_lumen.prev_cam_pos.w + 0.5);
  if (lighting_mode != 1u) {
    let sc_fast = lumen_eval_surface_cache_fast(inst, prim_idx, rd, hit_pos, tri_len);
    if (sc_fast.w < -0.5) {
      return vec3<f32>(0.0);
    }
    if (sc_fast.w > 0.5) {
      return sc_fast.xyz;
    }
  }
  let surf = rt_eval_hit_surface(inst, prim_idx, bary, rd, hit_t, 0.25, tri_len, false);
  if (surf.invalid_backface > 0.5) {
    return vec3<f32>(0.0);
  }
  return lumen_eval_hit_lighting_cloud(hit_pos, -rd, surf, hit_t, max_dist, stoch, ray_seed, false, true, t_cloud_shadow);
}

fn tv_trace_miss_fallback(
  wp: vec3<f32>,
  rd: vec3<f32>,
  trace_dist: f32,
  max_dist: f32,
  rc_covered: bool,
  clipmap_bias: u32,
  cone_half_angle: f32,
  stoch: vec3<f32>,
  ray_seed: u32,
) -> vec4<f32> {
  if (rc_covered) {
    let rc_s = sample_rc_radiance_parallax_volume_cone(wp, rd, stoch, clipmap_bias, cone_half_angle);
    if (rc_s.a > 0.001) {
      return vec4<f32>(rc_s.rgb, rc_s.a);
    }
    if (trace_dist + 0.05 < max_dist) {
      let cont = rt_trace_primary_masked(wp, rd, trace_dist, max_dist, RT_MASK_OPAQUE_GI);
      if (cont.kind != RAY_QUERY_INTERSECTION_NONE) {
        let ct = clamp(cont.t, trace_dist, max_dist);
        let rad = tv_shade_hit(wp, rd, ct, cont.instance_custom_data, cont.primitive_index, cont.barycentrics, max_dist, stoch, ray_seed);
        return vec4<f32>(rad, ct);
      }
    }
  }
  // UE 5.9.0 BUG-05 parity: Translucency Volume never runs Far-Field continuation.
  return vec4<f32>(lumen_sample_sky(rd, -1.0, t_sky_env, s_lin, u_lumen), max_dist);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let oct_res = max(u_tv.grid_size.w, 1u);
  let grid_coord = vec3<u32>(gid.x / oct_res, gid.y / oct_res, gid.z);
  let texel_coord = vec2<u32>(gid.x - grid_coord.x * oct_res, gid.y - grid_coord.y * oct_res);
  if (any(grid_coord >= u_tv.grid_size.xyz) || any(texel_coord >= vec2<u32>(oct_res))) {
    return;
  }

  let max_dist = max(u_lumen.cam_pos_maxdist.w, 12.0);
  var out_rad = vec3<f32>(0.0);
  var out_dist = max_dist;

  if (u_tv.rc_params.z != 0u && tv_is_froxel_visible(grid_coord, t_hzb)) {
    // Per-froxel 3D Cranley-Patterson shift decorrelates the Halton(2,3,5) temporal offset across
    // neighboring froxels so the 7x7x7 spatial filter cancels sub-froxel lighting gradients instead
    // of shifting every froxel in lockstep across sunlit/shadow boundaries every frame.
    let cell_h = lumen_pcg3d(grid_coord + vec3<u32>(17u, 31u, 53u));
    let cell_shift = vec3<f32>(cell_h & vec3<u32>(0xffffu)) * (1.0 / 65536.0);
    var local_jitter = fract(u_tv.frame_jitter.xyz + cell_shift);
    tv_apply_depth_constraints(grid_coord, t_depth, &local_jitter);
    let wp = tv_cell_world_pos(grid_coord, local_jitter);

    let dir_frame = u32(max(u_tv.frame_jitter.w, 0.0) + 0.5);
    let tv_noise_coord = vec2<i32>(grid_coord.xy) + vec2<i32>(i32(grid_coord.z) * 19, i32(grid_coord.z) * 37);
    let texel_center = lumen_probe_texel_center(tv_noise_coord, dir_frame);
    let probe_uv = (vec2<f32>(texel_coord) + texel_center) / f32(oct_res);
    let rd = rc_equi_area_decode(probe_uv);

    let clipmap_bias = u_tv.rc_params.x;
    let rc_cov = rc_compute_volume_cutoff(wp, clipmap_bias, u_lumen);
    let trace_dist = min(max_dist, rc_cov.x);
    let rc_covered = rc_cov.y > 0.5;

    let ray_seed =
      ((grid_coord.z * u_tv.grid_size.y + grid_coord.y) * u_tv.grid_size.x + grid_coord.x) * (oct_res * oct_res) +
      texel_coord.y * oct_res + texel_coord.x;
    let h = lumen_pcg3d(vec3<u32>(gid.x, gid.y, gid.z * 16u + (u_tv.rc_params.y & 15u)));
    let stoch = vec3<f32>(h & vec3<u32>(0xffffu)) * (1.0 / 65536.0);

    let cone_half_angle = acos(max(1.0 - 1.0 / f32(oct_res * oct_res), -1.0));
    let hit = rt_trace_primary_masked(wp, rd, 0.005, trace_dist, RT_MASK_OPAQUE_GI);
    if (hit.kind != RAY_QUERY_INTERSECTION_NONE) {
      out_dist = clamp(hit.t, 0.005, trace_dist);
      out_rad = tv_shade_hit(wp, rd, out_dist, hit.instance_custom_data, hit.primitive_index, hit.barycentrics, max_dist, stoch, ray_seed);
    } else {
      let miss = tv_trace_miss_fallback(wp, rd, trace_dist, max_dist, rc_covered, clipmap_bias, cone_half_angle, stoch, ray_seed);
      out_rad = miss.rgb;
      out_dist = miss.a;
    }

    // UE 5.9.0 LumenTranslucencyVolumeHardwareRayTracing.usf:145-153:
    // Apply PreExposure and clamp MaxRayIntensity = 20.0 in pre-exposed space.
    let pre_exp = lumen_pre_exposure(u_lumen);
    out_rad = lumen_clamp_ray_intensity(out_rad * pre_exp, 20.0);
  }

  let noise_rnd = lumen_ign(vec2<f32>(gid.xy), f32((gid.z * 8u + (u_tv.rc_params.y & 7u)) & 63u));
  let q_rad = lumen_quantize_fp16(out_rad, noise_rnd);
  textureStore(out_vol_trace_rad, vec3<i32>(gid), vec4<f32>(q_rad, min(out_dist, 65000.0)));
}
