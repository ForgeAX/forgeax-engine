
// Pass TV-2A/2B/2C: 3-Pass Separable 3D Gaussian Spatial Filter (UE 5.9.0
// TranslucencyVolumeSpatialSeparableFilterCS, LumenTranslucencyVolumeLighting.usf:196-232):
//   - Filters each octahedral direction across neighboring froxels along X, Y, then Z
//   - Default SampleCount = 3 ([-3..+3] = 7 taps), StandardDeviation = 5.0.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_tv: TranslucencyVolumeUniforms;
@group(0) @binding(1) var<uniform> u_filt: TvSpatialFilterParams;
@group(0) @binding(2) var t_vol_trace_rad: texture_3d<f32>;
@group(0) @binding(3) var out_vol_trace_rad: texture_storage_3d<rgba16float, write>;

__FX_TPL_1__

fn tv_gaussian_weight_1d(dist: f32) -> f32 {
  return u_filt.gauss.z * exp(-dist * dist * u_filt.gauss.y);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let oct_res = max(u_tv.grid_size.w, 1u);
  let grid_coord = vec3<u32>(gid.x / oct_res, gid.y / oct_res, gid.z);
  let texel_coord = vec2<u32>(gid.x - grid_coord.x * oct_res, gid.y - grid_coord.y * oct_res);
  if (any(grid_coord >= u_tv.grid_size.xyz) || any(texel_coord >= vec2<u32>(oct_res))) {
    return;
  }

  let grid_i = vec3<i32>(u_tv.grid_size.xyz);
  let base_coord = vec3<i32>(grid_coord);
  let oct_i = i32(oct_res);
  let tex_i = vec2<i32>(texel_coord);
  let filter_dir = u_filt.dir_count.xyz;
  let sample_count = clamp(u_filt.dir_count.w, 1, 5);

  var rad_sum = vec3<f32>(0.0);
  var w_sum = 0.0;
  let center_sample = textureLoad(t_vol_trace_rad, vec3<i32>(gid), 0);

  for (var off = -sample_count; off <= sample_count; off = off + 1) {
    let nb = base_coord + filter_dir * off;
    if (all(nb >= vec3<i32>(0)) && all(nb < grid_i)) {
      let nb_px = vec3<i32>(nb.xy * oct_i + tex_i, nb.z);
      let nb_val = textureLoad(t_vol_trace_rad, nb_px, 0).rgb;
      let w = tv_gaussian_weight_1d(f32(off));
      rad_sum += max(nb_val, vec3<f32>(0.0)) * w;
      w_sum += w;
    }
  }

  let filtered = rad_sum / max(w_sum, 1e-5);
  let pass_idx = u32(max(u_filt.gauss.w, 0.0) + 0.5);
  let noise_rnd = lumen_ign(vec2<f32>(gid.xy), f32(((gid.z * 3u + pass_idx) * 8u + (u_tv.rc_params.y & 7u)) & 63u));
  let q_rad = lumen_quantize_fp16(filtered, noise_rnd);
  textureStore(out_vol_trace_rad, vec3<i32>(gid), vec4<f32>(q_rad, center_sample.a));
}
