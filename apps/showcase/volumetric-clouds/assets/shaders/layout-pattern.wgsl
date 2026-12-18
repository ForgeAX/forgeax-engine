#define_import_path volumetric_clouds::layout_pattern

#import volumetric_clouds::cloud_noise_common::{perlin2_periodic, perlin2_periodic_xy, worley2_periodic, smooth_ridge}

const SEED: u32 = 0x534b5931u;

@fragment
fn fs_layout_pattern(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let uv = pos.xy / 512.0;

  let wx = perlin2_periodic(uv, 3, SEED + 11u) * 0.085 + perlin2_periodic(uv, 7, SEED + 13u) * 0.025;
  let wy = perlin2_periodic(uv, 3, SEED + 17u) * 0.085 + perlin2_periodic(uv, 7, SEED + 19u) * 0.025;
  let wuv = uv + vec2<f32>(wx, wy);

  let macro_raw = 0.5 + 0.65 * perlin2_periodic(uv + vec2<f32>(0.13, 0.27), 2, SEED + 23u)
                      + 0.35 * perlin2_periodic(uv, 4, SEED + 29u);
  let macro_env = smoothstep(0.24, 0.78, macro_raw);

  // R: Low-mid towering cumulus families with clear sky corridors
  let r_p = 0.5 + 0.52 * perlin2_periodic(wuv, 6, SEED + 101u)
                + 0.26 * perlin2_periodic(wuv, 12, SEED + 103u)
                + 0.14 * perlin2_periodic(wuv, 24, SEED + 107u)
                + 0.08 * perlin2_periodic(wuv, 48, SEED + 109u);
  let r_w = worley2_periodic(wuv, 8, SEED + 113u) * 0.65 + worley2_periodic(wuv, 16, SEED + 127u) * 0.35;
  let r_raw = mix(r_p, r_w, 0.36) * (0.56 + 0.54 * macro_env);
  var r_val = smoothstep(0.35, 0.72, r_raw);
  r_val = select(r_val, 0.0, r_val <= 0.05);

  // G: Mid-level altocumulus banks (rotated integer-periodic basis (1,2)/(-2,1))
  let g_uv = vec2<f32>(wuv.x + 2.0 * wuv.y, -2.0 * wuv.x + wuv.y);
  let g_p = 0.5 + 0.56 * perlin2_periodic(g_uv, 4, SEED + 211u)
                + 0.26 * perlin2_periodic(g_uv, 8, SEED + 223u)
                + 0.12 * perlin2_periodic(g_uv, 16, SEED + 227u)
                + 0.06 * perlin2_periodic(g_uv, 32, SEED + 229u);
  let g_env = smoothstep(0.26, 0.80, 0.5 + 0.75 * perlin2_periodic(uv + vec2<f32>(0.41, 0.19), 3, SEED + 233u));
  var g_val = smoothstep(0.38, 0.75, g_p * (0.52 + 0.58 * g_env));
  g_val = select(g_val, 0.0, g_val <= 0.05);

  // B: High-altitude wind-swept cirrus filaments
  let c_wx = perlin2_periodic(uv, 4, SEED + 307u) * 0.085 + perlin2_periodic(uv, 8, SEED + 311u) * 0.024;
  let c_wy = perlin2_periodic(uv, 4, SEED + 313u) * 0.085 + perlin2_periodic(uv, 8, SEED + 317u) * 0.024;
  let cuv = uv + vec2<f32>(c_wx, c_wy);
  let b1 = vec2<f32>(cuv.x + 2.0 * cuv.y, -2.0 * cuv.x + cuv.y);
  let b2 = vec2<f32>(2.0 * cuv.x + cuv.y, -cuv.x + 2.0 * cuv.y);
  let streak1 = smooth_ridge(perlin2_periodic_xy(b1, 8, 2, SEED + 331u), 2.25);
  let streak2 = smooth_ridge(perlin2_periodic_xy(b2, 6, 2, SEED + 337u), 2.10);
  let cirrus_fine = 0.5 + 0.55 * perlin2_periodic(cuv, 16, SEED + 347u);
  let cirrus_env = smoothstep(0.28, 0.78, 0.5 + 0.75 * perlin2_periodic(uv + vec2<f32>(0.67, 0.53), 2, SEED + 349u));
  var b_val = smoothstep(0.32, 0.86, max(streak1, streak2 * 0.88) * (0.55 + 0.45 * cirrus_fine) * cirrus_env);
  b_val = select(b_val, 0.0, b_val <= 0.06);

  // A: Cumulus tower height modulator
  let h_var = 0.5 + 0.65 * perlin2_periodic(wuv, 4, SEED + 401u) + 0.35 * perlin2_periodic(wuv, 8, SEED + 409u);
  let a_val = clamp(mix(0.32, 0.96, smoothstep(0.22, 0.82, h_var * 0.65 + r_val * 0.55)), 0.0, 1.0);

  return vec4<f32>(r_val, g_val, b_val, a_val);
}
