fn ibl_sheen_brdf(dot_nv: f32, sheen_rough: f32) -> f32 {
  let r = clamp(sheen_rough, 0.07, 1.0);
  let r2 = r * r;
  let r_inv = 1.0 / (r + 0.1);
  let a = -1.9362 + r * 1.0678 + r2 * 0.4573 - r_inv * 0.8469;
  let b = -0.6014 + r * 0.5538 - r2 * 0.4670 - r_inv * 0.1255;
  return saturate(exp(a * saturate(dot_nv) + b));
}
fn eval_direct_sheen(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  ndotv: f32,
  sheen: f32,
  sheen_color: vec3<f32>,
  sheen_rough: f32,
) -> vec3<f32> {
  let ndotl = max(dot(n, l), 0.0);
  if (sheen <= 0.0 || ndotl <= 0.0) {
    return vec3<f32>(0.0);
  }
  let h_raw = l + v;
  let h_len = length(h_raw);
  let h = select(n, h_raw / h_len, h_len > 1e-5);
  let ndoth = max(dot(n, h), 0.0);
  return sheen_color * sheen * d_charlie(sheen_rough, ndoth) * v_neubelt(ndotv, max(ndotl, 1e-4)) * ndotl;
}
