fn eval_pbr_brdf_ext(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  spec_l: vec3<f32>,
  spec_energy: f32,
  base: vec3<f32>,
  f0: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  ndotv: f32,
  ms_comp: vec3<f32>,
  kd_f0_d: vec3<f32>,
  kd_one_minus_m: f32,
  anisotropy: f32,
  aniso_t: vec3<f32>,
  aniso_b: vec3<f32>,
) -> vec3<f32> {
  let ndotl = max(dot(n, l), 0.0);
  let ndotl_s = max(dot(n, spec_l), 0.0);
  if (ndotl <= 0.0 && ndotl_s <= 0.0) {
    return vec3<f32>(0.0);
  }
  let h_raw = spec_l + v;
  let h_len = length(h_raw);
  let h = select(n, h_raw / h_len, h_len > 1e-5);
  let ndoth = max(dot(n, h), 0.0);
  let hdotv = max(dot(h, v), 0.0);
  let alpha_r = roughness * roughness;
  let ndotl_visibility = max(ndotl_s, 1e-4);
  var d_term: f32;
  var v_term: f32;
  if (anisotropy > 0.001) {
    let ab = max(alpha_r, 0.002);
    let aniso_c = saturate(anisotropy);
    let at = mix(ab, 1.0, aniso_c * aniso_c);
    let tdoth = dot(aniso_t, h);
    let bdoth = dot(aniso_b, h);
    let tdotv = dot(aniso_t, v);
    let bdotv = dot(aniso_b, v);
    let tdotl = dot(aniso_t, spec_l);
    let bdotl = dot(aniso_b, spec_l);
    d_term = d_ggx_aniso(ndoth, tdoth, bdoth, at, ab);
    v_term = v_ggx_smith_aniso(ndotv, ndotl_visibility, tdotv, bdotv, tdotl, bdotl, at, ab);
  } else {
    d_term = d_ggx(ndoth, alpha_r);
    v_term = v_ggx_smith_correlated(ndotv, ndotl_visibility, alpha_r);
  }
  let f_term = f_schlick(hdotv, f0, spec_f90);
  let spec = d_term * v_term * f_term * ms_comp * spec_energy * ndotl_s;
  let kd = max(vec3<f32>(1.0) - f_schlick(hdotv, kd_f0_d, spec_f90), vec3<f32>(0.0)) * kd_one_minus_m;
  return kd * base * (1.0 / PI) * ndotl + spec;
}
