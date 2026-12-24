fn d_ggx_aniso(ndoth: f32, tdoth: f32, bdoth: f32, at: f32, ab: f32) -> f32 {
  let at_s = max(at, 0.002);
  let ab_s = max(ab, 0.002);
  let a2 = at_s * ab_s;
  let x = tdoth / at_s;
  let y = bdoth / ab_s;
  let denom = x * x + y * y + ndoth * ndoth;
  return min(1.0 / max(PI * a2 * denom * denom, 1e-12), 65000.0);
}

fn v_ggx_smith_aniso(
  ndotv: f32,
  ndotl: f32,
  tdotv: f32,
  bdotv: f32,
  tdotl: f32,
  bdotl: f32,
  at: f32,
  ab: f32,
) -> f32 {
  let ggx_v = ndotl * length(vec3<f32>(at * tdotv, ab * bdotv, ndotv));
  let ggx_l = ndotv * length(vec3<f32>(at * tdotl, ab * bdotl, ndotl));
  return 0.5 / max(ggx_v + ggx_l, 1e-5);
}

fn eval_pbr_brdf_aniso(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  base: vec3<f32>,
  f0: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  metallic: f32,
  ndotv: f32,
  anisotropy: f32,
  aniso_t: vec3<f32>,
  aniso_b: vec3<f32>,
) -> vec3<f32> {
  let ndotl = max(dot(n, l), 0.0);
  if (ndotl <= 0.0) {
    return vec3<f32>(0.0);
  }
  let h_raw = l + v;
  let h_len = length(h_raw);
  let h = select(n, h_raw / h_len, h_len > 1e-5);
  let ndoth = max(dot(n, h), 0.0);
  let hdotv = max(dot(h, v), 0.0);
  let alpha_r = max(roughness * roughness, 0.002);
  let aniso_c = saturate(anisotropy);
  let at = mix(alpha_r, 1.0, aniso_c * aniso_c);
  let ab = alpha_r;
  let tdoth = dot(aniso_t, h);
  let bdoth = dot(aniso_b, h);
  let tdotv = dot(aniso_t, v);
  let bdotv = dot(aniso_b, v);
  let tdotl = dot(aniso_t, l);
  let bdotl = dot(aniso_b, l);
  let d_term = d_ggx_aniso(ndoth, tdoth, bdoth, at, ab);
  let v_term = v_ggx_smith_aniso(ndotv, ndotl, tdotv, bdotv, tdotl, bdotl, at, ab);
  let f_term = f_schlick(hdotv, f0, spec_f90);
  let ms_comp = pbr_multiscatter_comp(f0, roughness, ndotv);
  let spec = d_term * v_term * f_term * ms_comp;
  let kd = pbr_dielectric_kd(f0, spec_f90, base, metallic, hdotv);
  return (kd * base * (1.0 / PI) + spec) * ndotl;
}
