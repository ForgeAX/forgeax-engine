fn d_charlie(sheen_rough: f32, ndoth: f32) -> f32 {
  let inv_r = 1.0 / max(sheen_rough * sheen_rough, 0.0049);
  let cos2h = ndoth * ndoth;
  let sin2h = max(1.0 - cos2h, 0.0078125);
  return (2.0 + inv_r) * pow(sin2h, inv_r * 0.5) / (2.0 * PI);
}

fn v_neubelt(ndotv: f32, ndotl: f32) -> f32 {
  return 1.0 / max(4.0 * (ndotl + ndotv - ndotl * ndotv), 0.001);
}
