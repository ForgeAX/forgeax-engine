
// Pass 4E: Wave-Compacted Indirect 1D Screen Probe HWRT Trace (UE 5.8.1 LumenScreenProbeHardwareRayTracing).
// 100% packed 64-thread waves (zero culled or screen-space-hit lanes!):
//   - TMin = screen-cleared pullback (skip open air cleared by Closest-HZB)
//   - TMax = Sparse RC cutoff 2*sqrt(3)*CellSize (~3.6m in L0) when covered by valid RC probes
//   - On HWRT hit: direct sun + shadow + 1-tap Sparse RC irradiance multi-bounce + IsTraceMoving
//   - On HWRT miss (< max_dist): SampleRadianceCacheProbeWithParallaxCorrection (+ exact CorrectionFactor)
//     writing back RC hit distance for spatial filtering, with full-distance continuation fallback on
//     rare uncovered edges so there is never a blackout cliff.

enable wgpu_ray_query;

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var scene_tlas: acceleration_structure;
@group(0) @binding(2) var<storage, read> rt_instances: array<SceneRtInstance>;
@group(0) @binding(3) var<storage, read> rt_triangles: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> sp_hwrt_rays: array<SpHwrtRay>;
@group(0) @binding(5) var<storage, read> sp_indirect_args: array<u32>;
@group(0) @binding(6) var<storage, read> sp_probe_hdr0: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read> sp_probe_hdr1: array<vec4<f32>>;
@group(0) @binding(8) var<storage, read_write> sp_trace_rad: array<vec4<f32>>;
@group(0) @binding(9) var<uniform> u_rc: RcUniforms;
@group(0) @binding(10) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(11) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(12) var t_rc_final_irr: texture_2d<f32>;
@group(0) @binding(13) var t_rc_final_rad: texture_2d<f32>;
@group(0) @binding(14) var t_rc_occ: texture_2d<f32>;
@group(0) @binding(15) var s_lin: sampler;

__FX_TPL_1__

fn shade_hwrt_hit(
  origin: vec3<f32>,
  rd: vec3<f32>,
  hit_t: f32,
  inst_idx: u32,
  prim_idx: u32,
  max_dist: f32,
  cam_d: f32,
  probe_speed: f32,
  jit: vec2<f32>,
  sun_dir: vec3<f32>,
  sun_int: f32,
  sun_col: vec3<f32>,
) -> vec4<f32> {
  var rad = vec3<f32>(0.0);
  var moving = false;
  if (inst_idx < arrayLength(&rt_instances)) {
    let inst = rt_instances[inst_idx];
    let albedo = rt_effective_albedo(inst.albedo_roughness.rgb);
    let emissive = inst.emissive_metallic.rgb;
    let hit_pos = origin + rd * hit_t;
    // UE 5.8.1 LumenScreenProbeTracingCommon.ush:44: abs(ProbeSpeed - HitSpeed) / max(ProbeDepth, 1.0) > 0.005.
    let prev_hit_pos = rt_prev_world_pos(inst, hit_pos);
    let hit_speed = length(hit_pos - prev_hit_pos);
    let rel_speed_diff = abs(probe_speed - hit_speed) / max(cam_d, 1.0);
    if (rel_speed_diff > 0.005) {
      moving = true;
    }
    let hit_ns = fetch_hit_world_normal_sided(inst, prim_idx, rd, arrayLength(&rt_triangles));
    let hit_n = hit_ns.xyz;
    if (hit_ns.w <= 0.5) {
      let ndl = max(dot(hit_n, sun_dir), 0.0);
      var direct = vec3<f32>(0.0);
      if (ndl > 0.002 && sun_int > 0.001) {
        let sh_vis = trace_hwrt_shadow(hit_pos + hit_n * 0.012, sun_dir, max_dist);
        direct = (albedo / PI) * sun_col * sun_int * ndl * sh_vis;
      }
      let stoch_rt = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));
      let rc_mb = sample_rc_sh_stoch_fast(hit_pos, hit_n, -rd, min(hit_t * 0.45, 0.75), stoch_rt);
      rad = emissive + direct + albedo * rc_mb.rgb;
    }
  }
  let clamped = lumen_clamp_ray_intensity(rad, 10.0);
  return vec4<f32>(clamped, select(hit_t, -hit_t, moving));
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

  let h0 = sp_probe_hdr0[probe_idx];
  let h1 = sp_probe_hdr1[probe_idx];
  let wp = h0.xyz;
  let cam_d = max(h0.w, 0.25);
  let wn = h1.xyz;
  let max_dist = max(u_lumen.cam_pos_maxdist.w, 12.0);
  let sun_dir = normalize(u_lumen.sun_dir_intensity.xyz);
  let sun_int = max(u_lumen.sun_dir_intensity.w, 0.0);
  let sun_col = u_lumen.sun_color_bounce.rgb;
  let sky_col = u_lumen.sky_color_intensity.rgb;
  let sky_int = u_lumen.sky_color_intensity.w;

  var rq: ray_query;
  rayQueryInitialize(
    &rq,
    scene_tlas,
    RayDesc(0x01u, 0xffu, tmin, tmax, origin, rd),
  );
  rayQueryProceed(&rq);
  let hit = rayQueryGetCommittedIntersection(&rq);

  var result = vec4<f32>(0.0);
  if (hit.kind != RAY_QUERY_INTERSECTION_NONE) {
    result = shade_hwrt_hit(
      origin,
      rd,
      hit.t,
      hit.instance_custom_data,
      hit.primitive_index,
      max_dist,
      cam_d,
      probe_speed,
      jit,
      sun_dir,
      sun_int,
      sun_col,
    );
  } else if (tmax < max_dist - 0.01) {
    // UE 5.8.1 Screen Probe -> Sparse RC cutoff hit: sample parallax-corrected RC with CorrectionFactor
    // and write back RC hit distance for spatial filtering.
    let stoch_rc = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));
    let rc_dir = sample_rc_radiance_parallax(wp, wn, rd, stoch_rc, u_lumen);
    if (rc_dir.a > 0.0005) {
      let clamped_rc = lumen_clamp_ray_intensity(rc_dir.rgb, 10.0);
      let rc_hit_t = clamp(max(rc_dir.a, tmax), tmax, max_dist);
      result = vec4<f32>(clamped_rc, rc_hit_t);
    } else {
      // Rare uncovered RC edge: trace continuation segment [tmax - 0.05, max_dist] so there is no cliff.
      var rq2: ray_query;
      rayQueryInitialize(
        &rq2,
        scene_tlas,
        RayDesc(0x01u, 0xffu, max(tmax - 0.05, 0.008), max_dist, origin, rd),
      );
      rayQueryProceed(&rq2);
      let hit2 = rayQueryGetCommittedIntersection(&rq2);
      if (hit2.kind != RAY_QUERY_INTERSECTION_NONE) {
        result = shade_hwrt_hit(
          origin,
          rd,
          hit2.t,
          hit2.instance_custom_data,
          hit2.primitive_index,
          max_dist,
          cam_d,
          probe_speed,
          jit,
          sun_dir,
          sun_int,
          sun_col,
        );
      } else {
        let sky = lumen_clamp_ray_intensity(lumen_sky_radiance(rd, sky_col, sky_int, sun_dir, sun_col), 10.0);
        result = vec4<f32>(sky, max_dist);
      }
    }
  } else {
    let sky = lumen_clamp_ray_intensity(lumen_sky_radiance(rd, sky_col, sky_int, sun_dir, sun_col), 10.0);
    result = vec4<f32>(sky, max_dist);
  }

  sp_trace_rad[probe_idx * 64u + flat_ray] = result;
}
