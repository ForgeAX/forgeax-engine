
__FX_TPL_0__
fn eval_rect_area_ltc_diffuse(
  n: vec3<f32>,
  v: vec3<f32>,
  world_pos: vec3<f32>,
  base_diff: vec3<f32>,
  metallic: f32,
  light_pos: vec3<f32>,
  half_w: vec3<f32>,
  half_h: vec3<f32>,
  light_color: vec3<f32>,
  two_sided: bool,
) -> vec3<f32> {
  let identity = mat3x3<f32>(
    vec3<f32>(1.0, 0.0, 0.0),
    vec3<f32>(0.0, 1.0, 0.0),
    vec3<f32>(0.0, 0.0, 1.0),
  );
  let ltc = ltc_evaluate(n, v, world_pos, identity, light_pos, half_w, half_h, two_sided);
  // The LTC edge fit is already normalized by 1/(2*pi); do not divide by PI again.
  return light_color * (base_diff * (1.0 - metallic)) * ltc.form_factor;
}

fn eval_rect_area_ltc_standard(
  n: vec3<f32>,
  v: vec3<f32>,
  world_pos: vec3<f32>,
  base_diff: vec3<f32>,
  f0: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  metallic: f32,
  light_pos: vec3<f32>,
  half_w: vec3<f32>,
  half_h: vec3<f32>,
  light_color: vec3<f32>,
  two_sided: bool,
) -> vec3<f32> {
  let r_eff = clamp(roughness, 0.04, 1.0);
  let uv = ltc_uv(n, v, r_eff);
  let mat_s = sample_ltc_lut_2d(__FX_TPL_1__, uv);
  let fresnel_s = sample_ltc_lut_2d(__FX_TPL_2__, uv);
  let m_inv = mat3x3<f32>(
    vec3<f32>(mat_s.x, 0.0, mat_s.y),
    vec3<f32>(0.0, 1.0, 0.0),
    vec3<f32>(mat_s.z, 0.0, mat_s.w),
  );
  let fresnel = f0 * fresnel_s.x + (vec3<f32>(spec_f90) - f0) * fresnel_s.y;
  let spec_ltc = ltc_evaluate(n, v, world_pos, m_inv, light_pos, half_w, half_h, two_sided);
  let diff = eval_rect_area_ltc_diffuse(
    n, v, world_pos, base_diff, metallic, light_pos, half_w, half_h, light_color, two_sided,
  );
  let spec = light_color * fresnel * spec_ltc.form_factor;
  return diff + spec;
}
