
// Pass RC-8: Budgeted Indirect HWRT Radiance Cache Trace (UE 5.8.1 Clarberg 16x16 equal-area oct).
// Dispatched indirectly with (4, numTraced, 1) x (8, 8, 1):
//   - Full resolution (downsample == 0): all 4 quadrants trace 16x16 = 256 rays per probe.
//   - Cold-start burst (downsample == 1): quadrant 0 traces 8x8 = 64 rays and fills 2x2 blocks.
// Negative alpha encodes backface hit distance so rc-finalize computes UE ProbeValid cleanly.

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
@group(0) @binding(26) var<storage, read_write> s_custom_ctrl: array<atomic<u32>>;
@group(0) @binding(27) var<storage, read_write> s_custom_hits: array<RtCustomHitRecord>;
@group(0) @binding(28) var t_light_function_atlas: texture_2d<f32>;
@group(0) @binding(29) var<storage, read> s_light_function_info: array<LightFunctionAtlasLightInfo>;
@group(0) @binding(30) var t_light_ies: texture_2d_array<f32>;
@group(0) @binding(31) var t_light_cookie: texture_2d_array<f32>;
@group(0) @binding(32) var<storage, read> s_light_modifiers: array<SceneLightModifier>;
@group(0) @binding(33) var s_light_modifier: sampler;
@group(0) @binding(34) var t_sc_indirect: texture_2d<f32>;

__FX_TPL_1__

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let quad_idx = wid.x;
  let trace_idx = wid.y;
  if (trace_idx >= u_rc.params1.z || quad_idx >= 4u) {
    return;
  }
  let entry = rc_trace_list[trace_idx];
  let probe_idx = entry.info.x;
  let downsample = entry.info.z;
  if (probe_idx >= u_rc.params0.z) {
    return;
  }
  if (downsample != 0u && quad_idx != 0u) {
    return;
  }

  let oct_res = i32(u_rc.params0.w); // 16
  let pool_coord = rc_pool_coord(probe_idx, u_rc.params2.z, u_rc.params2.w);
  let pool_base = pool_coord * oct_res;
  let spacing = entry.world_center_spacing.w;
  let probe_pos = entry.world_center_spacing.xyz + rc_meta[probe_idx].world_offset_valid.xyz;

  let quad_ox = i32(quad_idx & 1u) * 8;
  let quad_oy = i32(quad_idx >> 1u) * 8;
  let oct_coord = select(
    vec2<i32>(quad_ox + i32(lid.x), quad_oy + i32(lid.y)),
    vec2<i32>(i32(lid.x) * 2, i32(lid.y) * 2),
    downsample != 0u,
  );
  let uv_center = select(
    (vec2<f32>(oct_coord) + vec2<f32>(0.5)) / f32(oct_res),
    (vec2<f32>(oct_coord) + vec2<f32>(1.0)) / f32(oct_res),
    downsample != 0u,
  );
  let rd = rc_equi_area_decode(uv_center);

  let max_dist = min(max(u_lumen.cam_pos_maxdist.w, spacing * 24.0), 250.0);
  // Pure-HWRT thin-wall integrity: trace from 0.006m (with UE 5.9.0 AvoidSelfIntersections=3
  // inside rt_trace_primary_masked skipping <0.05m backfaces and <0.01m two-sided self-hits)
  // so t_rc_occ, filter.wgsl bidirectional occlusion, and sample_rc_probe_visibility preserve
  // exact blocking across 0.15m thin partition walls without skipping through them.
  let probe_tmin = 0.006;
  // UE 5.9.0 LumenTracingCommon.ush:120-128 & LumenRadianceCacheHardwareRayTracing.usf:437:
  // Scale MaxRayIntensity by OneOverPreExposure so firefly clamp operates in pre-exposed space.
  let one_over_pre_exp = select(1.0, u_lumen.pre_exposure.y, u_lumen.pre_exposure.y > 0.0);
  let max_ray_intensity = 20.0 * one_over_pre_exp;

  var out_val = vec4<f32>(lumen_sample_sky(rd, -1.0, t_sky_env, s_lin, u_lumen), max_dist);

  let hit = rt_trace_primary_masked(probe_pos, rd, probe_tmin, max_dist, RT_MASK_OPAQUE_GI);

  if (hit.kind != RAY_QUERY_INTERSECTION_NONE) {
    let hit_t = clamp(hit.t, 0.005, max_dist);
    let inst_idx = hit.instance_custom_data;
    if (inst_idx < arrayLength(&rt_instances)) {
      let inst = rt_instances[inst_idx];
      let hit_pos = probe_pos + rd * hit.t;
      let tri_len = arrayLength(&rt_triangles);
      let lighting_mode = u32(u_lumen.prev_cam_pos.w + 0.5);
      // Mode 0 ('surface-cache') and Mode 2 ('hit-lighting-for-reflections') evaluate Sparse RC hits via Surface Cache.
      var used_sc = false;
      if (lighting_mode != 1u) {
        let sc_fast = lumen_eval_surface_cache_fast(inst, hit.primitive_index, rd, hit_pos, tri_len);
        if (sc_fast.w < -0.5) {
          out_val = vec4<f32>(0.0, 0.0, 0.0, -hit_t);
          used_sc = true;
        } else if (sc_fast.w > 0.5) {
          out_val = vec4<f32>(lumen_clamp_ray_intensity(sc_fast.xyz, max_ray_intensity), hit_t);
          used_sc = true;
        }
      }
      if (lighting_mode == 1u && !used_sc && (inst.geom.z & RT_MAT_FLAG_CUSTOM_SURFACE) != 0u) {
        let custom_bin = rt_lookup_custom_bin(inst.ids.w);
        if (custom_bin != RT_CUSTOM_BIN_NONE) {
          let wc = rc_meta[probe_idx].world_cell_level;
          let wc_hash = bitcast<u32>((wc.x * 73856093) ^ (wc.y * 19349663) ^ (wc.z * 83492791) ^ (wc.w * 265443576));
          let ray_seed = wc_hash ^ u32(oct_coord.x * 16 + oct_coord.y);
          let h = lumen_pcg3d(vec3<u32>(wc_hash, u32(oct_coord.x * 16 + oct_coord.y), u_rc.params1.x));
          let stoch = vec3<f32>(h & vec3<u32>(0xffffu)) * (1.0 / 65536.0);
          let out_p = pool_base + oct_coord;
          let rec = RtCustomHitRecord(
            vec4<f32>(probe_pos, hit_t),
            vec4<f32>(rd, 0.14),
            vec4<u32>(inst_idx, hit.primitive_index, pack2x16unorm(hit.barycentrics), custom_bin),
            vec4<u32>(u32(out_p.x), u32(out_p.y), ray_seed, select(0u, 1u, downsample != 0u)),
            vec4<f32>(stoch, hit_t),
            vec4<f32>(0.0, 0.0, 0.0, max_dist),
          );
          if (rt_enqueue_custom_hit(custom_bin, rec)) {
            return;
          }
        }
      }
      if (!used_sc) {
        let surf = rt_eval_hit_surface(inst, hit.primitive_index, hit.barycentrics, rd, hit_t, 0.14, tri_len, false);
        if (surf.invalid_backface > 0.5) {
          // Backface hit: negative alpha signals backface to rc-finalize ProbeValid test.
          out_val = vec4<f32>(0.0, 0.0, 0.0, -hit_t);
        } else {
          // Multi-bounce & soft shadow seeded on world cell (pool-order-independent determinism).
          let wc = rc_meta[probe_idx].world_cell_level;
          let wc_hash = bitcast<u32>((wc.x * 73856093) ^ (wc.y * 19349663) ^ (wc.z * 83492791) ^ (wc.w * 265443576));
          let ray_seed = wc_hash ^ u32(oct_coord.x * 16 + oct_coord.y);
          let h = lumen_pcg3d(vec3<u32>(wc_hash, u32(oct_coord.x * 16 + oct_coord.y), u_rc.params1.x));
          let stoch = vec3<f32>(h & vec3<u32>(0xffffu)) * (1.0 / 65536.0);
          let hit_rad = lumen_eval_hit_lighting(hit_pos, -rd, surf, hit_t, max_dist, stoch, ray_seed, false, true);
          let rad = lumen_clamp_ray_intensity(hit_rad, max_ray_intensity);
          out_val = vec4<f32>(rad, hit_t);
        }
      }
    } else {
      out_val = vec4<f32>(0.0, 0.0, 0.0, hit_t);
    }
  } else if (u_lumen.far_field0.x > 0.5) {
    let wc = rc_meta[probe_idx].world_cell_level;
    let wc_hash = bitcast<u32>((wc.x * 73856093) ^ (wc.y * 19349663) ^ (wc.z * 83492791) ^ (wc.w * 265443576));
    let ray_seed = wc_hash ^ u32(oct_coord.x * 16 + oct_coord.y);
    let h = lumen_pcg3d(vec3<u32>(wc_hash, u32(oct_coord.x * 16 + oct_coord.y), u_rc.params1.x));
    let stoch = vec3<f32>(h & vec3<u32>(0xffffu)) * (1.0 / 65536.0);
    let ff = rt_trace_far_field_continuation(probe_pos, rd, max_dist, RT_MASK_OPAQUE_GI, 0.14, ray_seed, false, stoch);
    if (ff.w >= 0.0) {
      out_val = vec4<f32>(lumen_clamp_ray_intensity(ff.rgb, max_ray_intensity), ff.w);
    }
  }

  if (downsample != 0u) {
    textureStore(out_rc_raw_rad, pool_base + oct_coord + vec2<i32>(0, 0), out_val);
    textureStore(out_rc_raw_rad, pool_base + oct_coord + vec2<i32>(1, 0), out_val);
    textureStore(out_rc_raw_rad, pool_base + oct_coord + vec2<i32>(0, 1), out_val);
    textureStore(out_rc_raw_rad, pool_base + oct_coord + vec2<i32>(1, 1), out_val);
  } else {
    textureStore(out_rc_raw_rad, pool_base + oct_coord, out_val);
  }
}
