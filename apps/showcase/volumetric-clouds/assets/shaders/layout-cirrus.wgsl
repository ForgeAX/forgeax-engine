#define_import_path volumetric_clouds::layout_cirrus

#import volumetric_clouds::cloud_noise_common::{perlin2_periodic, perlin2_periodic_xy, smooth_ridge}

const SEED: u32 = 0x534b6931u;

@fragment
fn fs_layout_cirrus(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let uv = pos.xy / 512.0;
  let wx = perlin2_periodic(uv, 3, SEED + 11u) * 0.11 + perlin2_periodic(uv, 7, SEED + 13u) * 0.03;
  let wy = perlin2_periodic(uv, 3, SEED + 17u) * 0.11 + perlin2_periodic(uv, 7, SEED + 19u) * 0.03;
  let wuv = uv + vec2<f32>(wx, wy);

  let b1 = vec2<f32>(wuv.x + 2.0 * wuv.y, -2.0 * wuv.x + wuv.y);
  let b2 = vec2<f32>(wuv.x + 3.0 * wuv.y, -3.0 * wuv.x + wuv.y);
  let b3 = vec2<f32>(2.0 * wuv.x + 3.0 * wuv.y, -3.0 * wuv.x + 2.0 * wuv.y);

  let env1 = smoothstep(0.32, 0.80, 0.5 + 0.72 * perlin2_periodic(uv + vec2<f32>(0.11, 0.23), 2, SEED + 31u));
  let env2 = smoothstep(0.35, 0.82, 0.5 + 0.72 * perlin2_periodic(uv + vec2<f32>(0.47, 0.61), 3, SEED + 37u));
  let env3 = smoothstep(0.30, 0.78, 0.5 + 0.72 * perlin2_periodic(uv + vec2<f32>(0.73, 0.19), 2, SEED + 41u));
  let fine = 0.5 + 0.55 * perlin2_periodic(wuv, 16, SEED + 43u);

  var r_val = smoothstep(0.36, 0.88, smooth_ridge(perlin2_periodic_xy(b1, 8, 2, SEED + 53u), 2.3) * (0.55 + 0.45 * fine) * env1);
  var g_val = smoothstep(0.38, 0.88, smooth_ridge(perlin2_periodic_xy(b2, 6, 2, SEED + 59u), 2.2) * (0.55 + 0.45 * fine) * env2);
  var b_val = smoothstep(0.34, 0.86, smooth_ridge(perlin2_periodic_xy(b3, 6, 2, SEED + 61u), 2.1) * (0.55 + 0.45 * fine) * env3);

  r_val = select(r_val, 0.0, r_val <= 0.08);
  g_val = select(g_val, 0.0, g_val <= 0.08);
  b_val = select(b_val, 0.0, b_val <= 0.08);

  return vec4<f32>(r_val, g_val, b_val, 0.0);
}
