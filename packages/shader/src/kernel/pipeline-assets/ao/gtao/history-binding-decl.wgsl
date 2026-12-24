
__FX_TPL_0__
struct GtaoDenoiseUniforms {
  // x: temporalBlend (0 on horizontal pass or when history invalid), y: depthSensitivity, z: 0, w: 0
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_denoise: GtaoDenoiseUniforms;
@group(0) @binding(1) var gtao_raw: texture_2d<f32>;
__FX_TPL_1__

@fragment
fn fs_main(in: GtaoVsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(gtao_raw, 0));
  let max_coord = dims - vec2<i32>(1);
  let center = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), max_coord);
  let c_sample = textureLoad(gtao_raw, center, 0);
  let c_ao = c_sample.x;
  let c_z = max(c_sample.y, 0.01);
  if (c_z > 5000.0) {
    __FX_TPL_2__
  }

  let step_dir = __FX_TPL_3__;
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
  __FX_TPL_4__
}
