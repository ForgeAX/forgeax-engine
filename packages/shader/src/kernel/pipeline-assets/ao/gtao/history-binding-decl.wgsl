
struct GtaoDenoiseUniforms {
  // x: temporalBlend (0 on horizontal pass or when history invalid), y: depthSensitivity, z: 0, w: 0
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_denoise: GtaoDenoiseUniforms;
@group(0) @binding(1) var gtao_raw: texture_2d<f32>;
#ifndef GTAO_DENOISE_HORIZONTAL
@group(0) @binding(2) var gtao_history: texture_2d<f32>;
#endif

@fragment
fn fs_main(in: GtaoVsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(gtao_raw, 0));
  let max_coord = dims - vec2<i32>(1);
  let center = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), max_coord);
  let c_sample = textureLoad(gtao_raw, center, 0);
  let c_ao = c_sample.x;
  let c_z = max(c_sample.y, 0.01);
  if (c_z > 5000.0) {
#ifdef GTAO_DENOISE_HORIZONTAL
    return vec4<f32>(1.0, 1e4, 0.0, 1.0);
#else
    return vec4<f32>(1.0, 1.0, 1.0, select(1.0, 1e4, u_denoise.params.z > 0.5));
#endif
  }

#ifdef GTAO_DENOISE_HORIZONTAL
  let step_dir = vec2<i32>(1, 0);
#else
  let step_dir = vec2<i32>(0, 1);
#endif
  let s_m2 = textureLoad(gtao_raw, clamp(center - step_dir * 2, vec2<i32>(0), max_coord), 0);
  let s_m1 = textureLoad(gtao_raw, clamp(center - step_dir, vec2<i32>(0), max_coord), 0);
  let s_p1 = textureLoad(gtao_raw, clamp(center + step_dir, vec2<i32>(0), max_coord), 0);
  let s_p2 = textureLoad(gtao_raw, clamp(center + step_dir * 2, vec2<i32>(0), max_coord), 0);

  // Plane-aware 1D depth slope via min-diff (never bridges across silhouettes; preserves weight ~1.0
  // on sloped grazing floors and smooth curved spheres).
  let dz_l = c_z - s_m1.y;
  let dz_r = s_p1.y - c_z;
  let min_dz = select(dz_l, dz_r, abs(dz_r) < abs(dz_l));
  let max_slope = c_z * 0.08;
  let slope = select(0.0, min_dz, abs(min_dz) <= max_slope);

  // Symmetric 5-tap kernel [0.5, 1.0, 1.0, 1.0, 0.5] has exact spectral zeros at f=1/4 and f=1/2,
  // cancelling the 4x4 spatial direction/step pattern with zero phase shift.
  var sum = c_ao;
  var sum_sq = c_ao * c_ao;
  var wsum = 1.0;
  var min_ao = c_ao;
  var max_ao = c_ao;
  let z_inv = max(u_denoise.params.y, 1.0) / c_z;
  let max_raw_dz = c_z * 0.25;

  let taps = array<vec2<f32>, 4>(s_m2.xy, s_m1.xy, s_p1.xy, s_p2.xy);
  let offsets = array<f32, 4>(-2.0, -1.0, 1.0, 2.0);
  let spatial_ws = array<f32, 4>(0.5, 1.0, 1.0, 0.5);

  for (var i = 0u; i < 4u; i = i + 1u) {
    let s = taps[i];
    if (s.y > 5000.0) { continue; }
    let raw_dz = abs(s.y - c_z);
    if (raw_dz > max_raw_dz) { continue; }
    let expected_z = c_z + offsets[i] * slope;
    let plane_dz = abs(s.y - expected_z) * z_inv;
    let edge_w = exp(-plane_dz * plane_dz * 8.0);
    let w = spatial_ws[i] * edge_w;
    sum = sum + s.x * w;
    sum_sq = sum_sq + s.x * s.x * w;
    wsum = wsum + w;
    if (edge_w > 0.15) {
      min_ao = min(min_ao, s.x);
      max_ao = max(max_ao, s.x);
    }
  }

  var filtered = sum / max(wsum, 1e-4);
#ifdef GTAO_DENOISE_HORIZONTAL
  return vec4<f32>(filtered, c_z, 0.0, 1.0);
#else
  let blend = clamp(u_denoise.params.x, 0.0, 0.95);
  let store_z = u_denoise.params.z > 0.5;
  if (blend > 0.001) {
    let h_dims = vec2<i32>(textureDimensions(gtao_history, 0));
    let h_p = clamp(center, vec2<i32>(0), h_dims - vec2<i32>(1));
    let h_sample = textureLoad(gtao_history, h_p, 0);
    let var_ao = max(sum_sq / max(wsum, 1e-4) - filtered * filtered, 0.0);
    let sigma_ao = sqrt(var_ao);
    let clamp_lo = max(min_ao, filtered - 1.25 * sigma_ao);
    let clamp_hi = min(max_ao, filtered + 1.25 * sigma_ao);
    var eff_blend = blend;
    if (store_z) {
      let prev_z = max(h_sample.a, 0.01);
      let rel_dz = abs(prev_z - c_z) / max(c_z, 0.05);
      eff_blend = eff_blend * (1.0 - smoothstep(0.01, 0.04, rel_dz));
    }
    let prev = clamp(h_sample.r, clamp_lo, clamp_hi);
    filtered = mix(filtered, prev, eff_blend);
  }
  return vec4<f32>(filtered, filtered, filtered, select(1.0, c_z, store_z));
#endif
}
