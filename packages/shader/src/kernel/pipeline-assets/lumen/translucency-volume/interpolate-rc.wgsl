
// Pass TV-1B: TraceFromVolume = 0 Fast Path (UE 5.9.0 LumenTranslucencyVolumeLighting.usf:110-165).
// Pure compute pass (zero TLAS / HWRT bindings): interpolates Radiance Cache cones directly
// via sample_rc_radiance_parallax_volume_cone with sky fallback, PreExposure, and MaxRayIntensity = 20.0.
// Used on Medium/High tiers (0 volume HWRT rays!).

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var<uniform> u_rc: RcUniforms;
@group(0) @binding(2) var<uniform> u_tv: TranslucencyVolumeUniforms;
@group(0) @binding(3) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(4) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(5) var t_rc_final_irr: texture_2d<f32>;
@group(0) @binding(6) var t_rc_final_rad: texture_2d<f32>;
@group(0) @binding(7) var t_rc_occ: texture_2d<f32>;
@group(0) @binding(8) var s_lin: sampler;
@group(0) @binding(9) var t_depth: texture_depth_2d;
@group(0) @binding(10) var t_hzb: texture_2d<f32>;
@group(0) @binding(11) var t_sky_env: texture_cube<f32>;
@group(0) @binding(12) var out_vol_trace_rad: texture_storage_3d<rgba16float, write>;

__FX_TPL_1__
__FX_TPL_2__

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
    let cone_half_angle = acos(max(1.0 - 1.0 / f32(oct_res * oct_res), -1.0));
    let h = lumen_pcg3d(vec3<u32>(gid.x, gid.y, gid.z * 16u + (u_tv.rc_params.y & 15u)));
    let stoch = vec3<f32>(h & vec3<u32>(0xffffu)) * (1.0 / 65536.0);

    let rc_s = sample_rc_radiance_parallax_volume_cone(wp, rd, stoch, clipmap_bias, cone_half_angle);
    if (rc_s.a > 0.001) {
      out_rad = rc_s.rgb;
      out_dist = rc_s.a;
    } else {
      out_rad = lumen_sample_sky(rd, -1.0, t_sky_env, s_lin, u_lumen);
      out_dist = max_dist;
    }

    let pre_exp = lumen_pre_exposure(u_lumen);
    out_rad = lumen_clamp_ray_intensity(out_rad * pre_exp, 20.0);
  }

  let noise_rnd = lumen_ign(vec2<f32>(gid.xy), f32((gid.z * 8u + (u_tv.rc_params.y & 7u)) & 63u));
  let q_rad = lumen_quantize_fp16(out_rad, noise_rnd);
  textureStore(out_vol_trace_rad, vec3<i32>(gid), vec4<f32>(q_rad, min(out_dist, 65000.0)));
}
