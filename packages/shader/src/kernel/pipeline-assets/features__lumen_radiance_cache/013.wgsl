
// Pass RC-8: Budgeted Indirect HWRT Radiance Cache Trace (UE 5.8.1 Clarberg 16x16 equal-area oct).
// Dispatched indirectly with (4, numTraced, 1) x (8, 8, 1):
//   - Full resolution (downsample == 0): all 4 quadrants trace 16x16 = 256 rays per probe.
//   - Cold-start burst (downsample == 1): quadrant 0 traces 8x8 = 64 rays and fills 2x2 blocks.
// Negative alpha encodes backface hit distance so rc-finalize computes UE ProbeValid cleanly.

enable wgpu_ray_query;

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var<uniform> u_rc: RcUniforms;
@group(0) @binding(2) var scene_tlas: acceleration_structure;
@group(0) @binding(3) var<storage, read> rt_instances: array<SceneRtInstance>;
@group(0) @binding(4) var<storage, read> rt_triangles: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(6) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(7) var<storage, read> rc_trace_list: array<RcTraceEntry>;
@group(0) @binding(8) var t_rc_final_irr: texture_2d<f32>;
@group(0) @binding(9) var t_rc_final_rad: texture_2d<f32>;
@group(0) @binding(10) var t_rc_occ: texture_2d<f32>;
@group(0) @binding(11) var s_lin: sampler;
@group(0) @binding(12) var out_rc_raw_rad: texture_storage_2d<rgba16float, write>;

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
  let sun_dir = normalize(u_lumen.sun_dir_intensity.xyz);
  let sun_int = max(u_lumen.sun_dir_intensity.w, 0.0);
  let sun_col = u_lumen.sun_color_bounce.rgb;
  let sky_col = u_lumen.sky_color_intensity.rgb;
  let sky_int = u_lumen.sky_color_intensity.w;

  var out_val = vec4<f32>(lumen_sky_radiance(rd, sky_col, sky_int, sun_dir, sun_col), max_dist);

  if (u_lumen.probe_grid.z > 0.5) {
    var rq: ray_query;
    rayQueryInitialize(
      &rq,
      scene_tlas,
      RayDesc(0x00u, 0xffu, 0.006, max_dist, probe_pos, rd),
    );
    rayQueryProceed(&rq);
    let hit = rayQueryGetCommittedIntersection(&rq);

    if (hit.kind != RAY_QUERY_INTERSECTION_NONE) {
      let hit_t = clamp(hit.t, 0.005, max_dist);
      let inst_idx = hit.instance_custom_data;
      if (inst_idx < arrayLength(&rt_instances)) {
        let inst = rt_instances[inst_idx];
        let albedo = rt_effective_albedo(inst.albedo_roughness.rgb);
        let emissive = inst.emissive_metallic.rgb;
        let hit_pos = probe_pos + rd * hit.t;
        let hit_ns = fetch_hit_world_normal_sided(inst, hit.primitive_index, rd, arrayLength(&rt_triangles));
        let hit_n = hit_ns.xyz;
        if (hit_ns.w > 0.5) {
          // Backface hit: negative alpha signals backface to rc-finalize ProbeValid test.
          out_val = vec4<f32>(0.0, 0.0, 0.0, -hit_t);
        } else {
          let ndl = max(dot(hit_n, sun_dir), 0.0);
          var direct = vec3<f32>(0.0);
          if (ndl > 0.002 && sun_int > 0.001) {
            let sh_vis = trace_hwrt_shadow(hit_pos + hit_n * 0.012, sun_dir, max_dist);
            direct = (albedo / PI) * sun_col * sun_int * ndl * sh_vis;
          }
          // Multi-bounce from previous-frame finalized 6x6+2 Sparse RC irradiance atlas.
          // Seed on world cell (not physical pool slot) for pool-order-independent determinism.
          let wc = rc_meta[probe_idx].world_cell_level;
          let wc_hash = bitcast<u32>((wc.x * 73856093) ^ (wc.y * 19349663) ^ (wc.z * 83492791) ^ (wc.w * 265443576));
          let h = lumen_pcg3d(vec3<u32>(wc_hash, u32(oct_coord.x * 16 + oct_coord.y), u_rc.params1.x));
          let stoch = vec3<f32>(h & vec3<u32>(0xffffu)) * (1.0 / 65536.0);
          let rc_mb = sample_rc_sh_stoch_fast(hit_pos, hit_n, -rd, min(hit.t * 0.45, 0.75), stoch);
          let rad = lumen_clamp_ray_intensity(emissive + direct + albedo * rc_mb.rgb, 20.0);
          out_val = vec4<f32>(rad, hit_t);
        }
      } else {
        out_val = vec4<f32>(0.0, 0.0, 0.0, hit_t);
      }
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
