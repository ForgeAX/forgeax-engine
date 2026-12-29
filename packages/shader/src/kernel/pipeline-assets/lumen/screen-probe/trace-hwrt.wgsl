
// Pass 4E: Wave-Compacted Indirect 1D Screen Probe HWRT Trace (UE 5.8.1 LumenScreenProbeHardwareRayTracing).
// 100% packed 64-thread waves (zero culled or screen-space-hit lanes!):
//   - TMin = screen-cleared pullback (skip open air cleared by Closest-HZB)
//   - TMax = Sparse RC cutoff 2*sqrt(3)*CellSize (~3.6m in L0) when covered by valid RC probes
//   - On HWRT hit: direct sun + shadow + 1-tap Sparse RC irradiance multi-bounce + IsTraceMoving
//   - On HWRT miss (< max_dist): SampleRadianceCacheProbeWithParallaxCorrection (+ exact CorrectionFactor)
//     writing back RC hit distance for spatial filtering, with full-distance continuation fallback on
//     rare uncovered edges so there is never a blackout cliff.

enable wgpu_ray_query;
enable wgpu_binding_array;

__FX_TPL_0__

@group(0) @binding(0) var<storage, read> u_lumen: LumenUniforms;
@group(0) @binding(1) var scene_tlas: acceleration_structure;
@group(0) @binding(2) var<storage, read> rt_instances: array<SceneRtInstance>;
@group(0) @binding(3) var<storage, read> rt_triangles: array<SceneRtTriangle>;
@group(0) @binding(4) var<storage, read> sp_hwrt_rays: array<SpHwrtRay>;
@group(0) @binding(5) var<storage, read> sp_indirect_args: array<u32>;
@group(0) @binding(6) var<storage, read> sp_probe_hdr0: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read> sp_probe_hdr1: array<vec4<f32>>;
@group(0) @binding(8) var<storage, read_write> sp_trace_rad: array<vec4<f32>>;
@group(0) @binding(9) var<storage, read> u_rc: RcUniforms;
@group(0) @binding(10) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(11) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(12) var t_rc_final_irr: texture_2d<f32>;
@group(0) @binding(13) var t_rc_final_rad: texture_2d<f32>;
@group(0) @binding(14) var t_rc_occ: texture_2d<f32>;
@group(0) @binding(15) var s_lin: sampler;
@group(0) @binding(16) var t_rt_textures: binding_array<texture_2d<f32>, 4096>;
@group(0) @binding(17) var<storage, read> s_lights: array<SceneLightGpu>;
@group(0) @binding(18) var<storage, read> s_light_tree: array<LightTreeNode>;
@group(0) @binding(19) var t_sky_env: texture_cube<f32>;
@group(0) @binding(20) var<storage, read> s_mesh_cards: array<GpuMeshCards>;
@group(0) @binding(21) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(22) var<storage, read> s_page_table: array<vec2<u32>>;
@group(0) @binding(23) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(24) var t_sc_final: texture_2d<f32>;
@group(0) @binding(25) var s_rt_rep: sampler;
@group(0) @binding(26) var<storage, read> s_wlg: array<u32>;
@group(0) @binding(27) var far_field_tlas: acceleration_structure;
@group(0) @binding(28) var<storage, read> far_field_instances: array<SceneRtInstance>;
@group(0) @binding(29) var<storage, read_write> s_custom_ctrl: array<atomic<u32>>;
@group(0) @binding(30) var<storage, read_write> s_custom_hits: array<RtCustomHitRecord>;
@group(0) @binding(31) var t_light_function_atlas: texture_2d<f32>;
@group(0) @binding(32) var<storage, read> s_light_function_info: array<LightFunctionAtlasLightInfo>;
@group(0) @binding(33) var t_light_ies: texture_2d_array<f32>;
@group(0) @binding(34) var t_light_cookie: texture_2d_array<f32>;
@group(0) @binding(35) var<storage, read> s_light_modifiers: array<SceneLightModifier>;
@group(0) @binding(36) var s_light_modifier: sampler;
@group(0) @binding(37) var t_sc_indirect: texture_2d<f32>;
@group(0) @binding(38) var t_cloud_shadow: texture_2d<f32>;

__FX_TPL_1__

fn shade_hwrt_hit(
  origin: vec3<f32>,
  rd: vec3<f32>,
  hit_t: f32,
  inst_idx: u32,
  prim_idx: u32,
  bary: vec2<f32>,
  max_dist: f32,
  cam_d: f32,
  probe_speed: f32,
  jit: vec2<f32>,
  jit_packed: u32,
  ray_seed: u32,
  deferred_custom: ptr<function, bool>,
) -> vec4<f32> {
  var rad = vec3<f32>(0.0);
  var moving = false;
  if (inst_idx < arrayLength(&rt_instances)) {
    let inst = rt_instances[inst_idx];
    let hit_pos = origin + rd * hit_t;
    // UE 5.8.1 LumenScreenProbeTracingCommon.ush:44: abs(ProbeSpeed - HitSpeed) / max(ProbeDepth, 1.0) > 0.005.
    let prev_hit_pos = rt_prev_world_pos(inst, hit_pos);
    let hit_speed = length(hit_pos - prev_hit_pos);
    let rel_speed_diff = abs(probe_speed - hit_speed) / max(cam_d, 1.0);
    if (rel_speed_diff > 0.005) {
      moving = true;
    }
    let tri_len = arrayLength(&rt_triangles);
    let lighting_mode = u32(u_lumen.prev_cam_pos.w + 0.5);
    var used_sc = false;
    if (lighting_mode != 1u) {
      let sc_fast = lumen_eval_surface_cache_fast_dist(inst, prim_idx, rd, hit_pos, hit_t, tri_len);
      if (sc_fast.status < -0.5) {
        used_sc = true;
      } else if (sc_fast.status > 0.5) {
        rad = sc_fast.radiance;
        used_sc = true;
      }
    }
    if (lighting_mode == 1u && !used_sc && (inst.geom.z & RT_MAT_FLAG_CUSTOM_SURFACE) != 0u) {
      let custom_bin = rt_lookup_custom_bin(inst.ids.w);
      if (custom_bin != RT_CUSTOM_BIN_NONE) {
        let rec = RtCustomHitRecord(
          vec4<f32>(origin, hit_t),
          vec4<f32>(rd, 0.25),
          vec4<u32>(inst_idx, prim_idx, pack2x16unorm(bary), custom_bin),
          vec4<u32>(ray_seed, ray_seed, jit_packed, select(0u, 1u, moving)),
          vec4<f32>(1.0, 1.0, 1.0, hit_t),
          vec4<f32>(0.0, 0.0, 0.0, max_dist),
        );
        if (rt_enqueue_custom_hit(custom_bin, rec)) {
          *deferred_custom = true;
          return vec4<f32>(0.0);
        }
      }
    }
    if (!used_sc) {
      let surf = rt_eval_hit_surface(inst, prim_idx, bary, rd, hit_t, 0.25, tri_len, false);
      if (surf.invalid_backface <= 0.5) {
        let stoch_rt = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));
        rad = lumen_eval_hit_lighting_cloud(hit_pos, -rd, surf, hit_t, max_dist, stoch_rt, ray_seed, false, true, t_cloud_shadow);
      }
    }
  }
  let pre_exp = lumen_pre_exposure(u_lumen);
  // UE 5.9.0 LumenScreenProbeFiltering.usf:79-85: defer MaxRayIntensity (10.0) clamp until
  // post-weight accumulation in composite-oct.wgsl to preserve 4x energy on 16x16 subdivided rays.
  let out_rad = lumen_sanitize_rgb(rad * pre_exp);
  return vec4<f32>(out_rad, select(hit_t, -hit_t, moving));
}

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let ray_cnt = sp_indirect_args[3];
  let idx = gid.x;
  if (idx >= ray_cnt) {
    return;
  }

  let ray = sp_hwrt_rays[idx];
  let origin = ray.origin_tmin.xyz;
  let tmin = ray.origin_tmin.w;
  let rd = ray.dir_tmax.xyz;
  let tmax = ray.dir_tmax.w;
  let probe_idx = ray.probe_info.x;
  let flat_ray = ray.probe_info.y;
  let probe_speed = bitcast<f32>(ray.probe_info.z);
  let jit = unpack2x16unorm(ray.probe_info.w);
  let oct_res = select(u32(u_lumen.sp_scalability.y + 0.5), 8u, u_lumen.sp_scalability.y < 1.0);
  let rays_per_probe = oct_res * oct_res;
  let ray_seed = probe_idx * rays_per_probe + flat_ray;

  let h0 = sp_probe_hdr0[probe_idx];
  let h1 = sp_probe_hdr1[probe_idx];
  let wp = h0.xyz;
  let cam_d = max(h0.w, 0.25);
  let wn = h1.xyz;
  // Detect flipped bias normal on Two-Sided Foliage / Subsurface backface rays (origin = wp - wn * 0.012).
  let rc_bias_n = select(wn, -wn, dot(origin - wp, wn) < -0.001);
  let max_dist = max(u_lumen.cam_pos_maxdist.w, 12.0);
  let pre_exp = lumen_pre_exposure(u_lumen);

  let hit = rt_trace_primary_masked(origin, rd, tmin, tmax, RT_MASK_OPAQUE_GI);

  var has_hit = false;
  var f_t = 0.0;
  var f_inst = 0u;
  var f_prim = 0u;
  var f_bary = vec2<f32>(0.0);
  var result = vec4<f32>(0.0);

  if (hit.kind != RAY_QUERY_INTERSECTION_NONE) {
    has_hit = true;
    f_t = hit.t;
    f_inst = hit.instance_custom_data;
    f_prim = hit.primitive_index;
    f_bary = hit.barycentrics;
  } else if (tmax < max_dist - 0.01) {
    // UE 5.8.1 Screen Probe -> Sparse RC cutoff hit: sample parallax-corrected RC with CorrectionFactor
    // and write back RC hit distance for spatial filtering.
    let stoch_rc = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));
    let rc_dir = sample_rc_radiance_parallax(wp, rc_bias_n, rd, stoch_rc, u_lumen);
    if (rc_dir.a > 0.0005) {
      let rc_hit_t = clamp(max(rc_dir.a, tmax), tmax, max_dist);
      result = vec4<f32>(max(rc_dir.rgb * pre_exp, vec3<f32>(0.0)), rc_hit_t);
    } else {
      // Rare uncovered RC edge: trace continuation segment [tmax - 0.05, max_dist] so there is no cliff.
      let hit2 = rt_trace_primary_masked(origin, rd, max(tmax - 0.05, 0.008), max_dist, RT_MASK_OPAQUE_GI);
      if (hit2.kind != RAY_QUERY_INTERSECTION_NONE) {
        has_hit = true;
        f_t = hit2.t;
        f_inst = hit2.instance_custom_data;
        f_prim = hit2.primitive_index;
        f_bary = hit2.barycentrics;
      } else {
        let stoch_ff = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));
        let ff = rt_trace_far_field_continuation_cloud(origin, rd, max_dist, RT_MASK_OPAQUE_GI, 0.12, ray_seed, false, stoch_ff, t_cloud_shadow);
        if (ff.w >= 0.0) {
          result = vec4<f32>(lumen_sanitize_rgb(ff.rgb * pre_exp), min(ff.w, max_dist));
        } else {
          let sky = lumen_sanitize_rgb(lumen_sample_sky(rd, -1.0, t_sky_env, s_lin, u_lumen) * pre_exp);
          result = vec4<f32>(sky, max_dist);
        }
      }
    }
  } else {
    let stoch_ff = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));
    let ff = rt_trace_far_field_continuation_cloud(origin, rd, tmax, RT_MASK_OPAQUE_GI, 0.12, ray_seed, false, stoch_ff, t_cloud_shadow);
    if (ff.w >= 0.0) {
      result = vec4<f32>(lumen_sanitize_rgb(ff.rgb * pre_exp), min(ff.w, max_dist));
    } else {
      let sky = lumen_sanitize_rgb(lumen_sample_sky(rd, -1.0, t_sky_env, s_lin, u_lumen) * pre_exp);
      result = vec4<f32>(sky, max_dist);
    }
  }

  // Single shade_hwrt_hit call site halves inlined ray_query / register pressure on Metal SIMD32.
  var deferred_custom = false;
  if (has_hit) {
    result = shade_hwrt_hit(
      origin,
      rd,
      f_t,
      f_inst,
      f_prim,
      f_bary,
      max_dist,
      cam_d,
      probe_speed,
      jit,
      ray.probe_info.w,
      ray_seed,
      &deferred_custom,
    );
  }
  if (deferred_custom) {
    return;
  }

  sp_trace_rad[ray_seed] = result;
}
