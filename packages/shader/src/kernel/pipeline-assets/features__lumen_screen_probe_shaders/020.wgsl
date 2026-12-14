
enable wgpu_ray_query;

__FX_TPL_0__
__FX_TPL_1__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var scene_tlas: acceleration_structure;
@group(0) @binding(2) var<storage, read> rt_instances: array<SceneRtInstance>;
@group(0) @binding(3) var<storage, read> rt_triangles: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> refl_ctrl: array<u32>;
@group(0) @binding(5) var<storage, read> refl_hwrt_rays: array<SpHwrtRay>;
@group(0) @binding(6) var<uniform> u_rc: RcUniforms;
@group(0) @binding(7) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(8) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(9) var t_rc_final_irr: texture_2d<f32>;
@group(0) @binding(10) var t_rc_occ: texture_2d<f32>;
@group(0) @binding(11) var s_lin: sampler;
@group(0) @binding(12) var out_refl_raw: texture_storage_2d<rgba16float, write>;
// Declared for LUMEN_RC_SAMPLING_WGSL parser visibility; pruned by wgpu auto-BGL when unused.
@group(0) @binding(13) var t_rc_final_rad: texture_2d<f32>;

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let ray_idx = gid.x;
  let ray_count = min(refl_ctrl[0], arrayLength(&refl_hwrt_rays));
  if (ray_idx >= ray_count) {
    return;
  }

  let ray = refl_hwrt_rays[ray_idx];
  let origin = ray.origin_tmin.xyz;
  let tmin = ray.origin_tmin.w;
  let rd = ray.dir_tmax.xyz;
  let max_dist = ray.dir_tmax.w;
  let tp = vec2<i32>(i32(ray.probe_info.x), i32(ray.probe_info.y));
  let jit = unpack2x16unorm(ray.probe_info.z);
  let stoch = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));

  let sun_dir = normalize(u_lumen.sun_dir_intensity.xyz);
  let sun_int = max(u_lumen.sun_dir_intensity.w, 0.0);
  let sun_col = u_lumen.sun_color_bounce.rgb;
  let sky_col = u_lumen.sky_color_intensity.rgb;
  let sky_int = u_lumen.sky_color_intensity.w;

  var rq: ray_query;
  rayQueryInitialize(
    &rq,
    scene_tlas,
    RayDesc(0x01u, 0xffu, tmin, max_dist, origin, rd),
  );
  rayQueryProceed(&rq);
  let hit = rayQueryGetCommittedIntersection(&rq);

  var traced_rad = vec3<f32>(0.0);
  var hit_dist = max_dist;
  if (hit.kind == RAY_QUERY_INTERSECTION_NONE) {
    traced_rad = lumen_sky_radiance(rd, sky_col, sky_int, sun_dir, sun_col);
  } else {
    hit_dist = hit.t;
    let inst_idx = hit.instance_custom_data;
    if (inst_idx < arrayLength(&rt_instances)) {
      let inst = rt_instances[inst_idx];
      let albedo = rt_effective_albedo(inst.albedo_roughness.rgb);
      let emissive = inst.emissive_metallic.rgb;
      let hit_pos = origin + rd * hit.t;
      let hit_ns = fetch_hit_world_normal_sided(inst, hit.primitive_index, rd, arrayLength(&rt_triangles));
      let hit_n = hit_ns.xyz;
      if (hit_ns.w <= 0.5) {
        let ndl = max(dot(hit_n, sun_dir), 0.0);
        var direct = vec3<f32>(0.0);
        if (ndl > 0.002 && sun_int > 0.001) {
          let sh_vis = trace_hwrt_shadow(hit_pos + hit_n * 0.012, sun_dir, max_dist);
          direct = (albedo / PI) * sun_col * sun_int * ndl * sh_vis;
        }
        let rc_mb = sample_rc_sh_stoch_fast(
          hit_pos,
          hit_n,
          -rd,
          min(hit.t * 0.45, 0.75),
          stoch,
        );
        traced_rad = emissive + direct + albedo * rc_mb.rgb;
      }
    }
  }
  textureStore(out_refl_raw, tp, vec4<f32>(lumen_clamp_ray_intensity(traced_rad, 40.0), hit_dist));
}
