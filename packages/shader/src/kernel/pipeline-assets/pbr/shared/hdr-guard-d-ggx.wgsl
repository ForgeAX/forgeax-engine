fn d_ggx(ndoth: f32, alpha_r: f32) -> f32 {
  let a2 = max(alpha_r * alpha_r, 1e-6);
  let denom = (ndoth * a2 - ndoth) * ndoth + 1.0;
  return min(a2 / max(PI * denom * denom, 1e-12), 65000.0);
}

fn v_ggx_smith_correlated(ndotv: f32, ndotl: f32, alpha_r: f32) -> f32 {
  if (__FX_MOBILE_BRDF__) {
    let a = max(alpha_r, 0.001);
    let gv = ndotl * (ndotv * (1.0 - a) + a);
    let gl = ndotv * (ndotl * (1.0 - a) + a);
    return 0.5 / max(gv + gl, 1e-5);
  }
  let a2 = max(alpha_r * alpha_r, 1e-6);
  let ggx_v = ndotl * sqrt(a2 + (1.0 - a2) * ndotv * ndotv);
  let ggx_l = ndotv * sqrt(a2 + (1.0 - a2) * ndotl * ndotl);
  return 0.5 / max(ggx_v + ggx_l, 1e-5);
}

fn f_schlick(cos_theta: f32, f0: vec3<f32>, f90: f32) -> vec3<f32> {
  let u = saturate(1.0 - cos_theta);
  let u2 = u * u;
  return f0 + (vec3<f32>(f90) - f0) * (u2 * u2 * u);
}

fn pbr_multiscatter_comp(f0: vec3<f32>, roughness: f32, ndotv: f32) -> vec3<f32> {
  // Turquin (2019) / EnergyConservation direct-light GGX multiple-scattering factor:
  // 1 + F0 * (1 / Ess - 1), reusing the analytic split-sum DFG integral.
  return pbr_comp_from_energy(f0, directDfgTerms(roughness, ndotv).energy);
}
fn pbr_comp_from_energy(f0: vec3<f32>, energy: f32) -> vec3<f32> {
  if (__FX_MOBILE_BRDF__) { return vec3<f32>(1.0); }
  let ess = max(energy, 1e-4);
  return vec3<f32>(1.0) + f0 * (1.0 / ess - 1.0);
}

fn pbr_dielectric_kd(f0: vec3<f32>, spec_f90: f32, base: vec3<f32>, metallic: f32, hdotv: f32) -> vec3<f32> {
  // glTF 2.0 fresnel_mix: attenuate direct diffuse only by the dielectric Fresnel lobe so
  // metallic-blended F0 never double-counts (1 - metallic) on low-metalness surfaces.
  let one_minus_m = max(1.0 - metallic, 0.0);
  let f0_d = select(
    vec3<f32>(0.04),
    saturate((f0 - base * metallic) / max(one_minus_m, 1e-4)),
    one_minus_m > 1e-3,
  );
  let f_d = f_schlick(hdotv, f0_d, spec_f90);
  return max(vec3<f32>(1.0) - f_d, vec3<f32>(0.0)) * one_minus_m;
}

fn eval_pbr_brdf(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  base: vec3<f32>,
  f0: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  metallic: f32,
  ndotv: f32,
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
  let alpha_r = roughness * roughness;
  let d_term = d_ggx(ndoth, alpha_r);
  let v_term = v_ggx_smith_correlated(ndotv, ndotl, alpha_r);
  let f_term = f_schlick(hdotv, f0, spec_f90);
  let ms_comp = pbr_multiscatter_comp(f0, roughness, ndotv);
  let spec = d_term * v_term * f_term * ms_comp;
  let kd = pbr_dielectric_kd(f0, spec_f90, base, metallic, hdotv);
  return (kd * base * (1.0 / PI) + spec) * ndotl;
}

fn eval_rect_area_light(
  n: vec3<f32>,
  v: vec3<f32>,
  p: vec3<f32>,
  base_diff: vec3<f32>,
  _f0: vec3<f32>,
  _spec_f90: f32,
  _roughness: f32,
  metallic: f32,
  _ndotv: f32,
  light_pos: vec3<f32>,
  half_w: vec3<f32>,
  half_h: vec3<f32>,
  light_color: vec3<f32>,
) -> vec3<f32> {
  // Pure Heitz cosine-form-factor fallback for binding-free receivers without 64x64 LTC LUTs.
  // Full Forward PBR, WebGL2 Uniform PBR, Deferred Lighting, and OIT PBR call eval_rect_area_ltc_standard.
  let identity = mat3x3<f32>(
    vec3<f32>(1.0, 0.0, 0.0),
    vec3<f32>(0.0, 1.0, 0.0),
    vec3<f32>(0.0, 0.0, 1.0),
  );
  let ltc = ltc_evaluate(n, v, p, identity, light_pos, half_w, half_h, false);
  return light_color * (base_diff * (1.0 - metallic)) * ltc.form_factor;
}

struct PunctualSpecSource {
  l: vec3<f32>,
  energy: f32,
};

fn punctual_specular_source(
  l: vec3<f32>,
  to_light: vec3<f32>,
  source: vec4<f32>,
  normal: vec3<f32>,
  view_dir: vec3<f32>,
  alpha_r: f32,
) -> PunctualSpecSource {
  if (all(source == vec4<f32>(0.0))) {
    return PunctualSpecSource(l, 1.0);
  }
  let r = reflect(-view_dir, normal);
  var closest = to_light;
  // Match d_ggx's a2 = max(alpha_r * alpha_r, 1e-6) floor (alpha = 0.001) so
  // D_GGX * energy stays strictly energy-conserving on mirror-smooth surfaces (roughness < 0.045).
  let alpha = max(alpha_r, 0.001);
  var energy = 1.0;
  let half_len = length(source.xyz);
  if (half_len > 0.0) {
    let start = to_light - source.xyz;
    let segment = 2.0 * source.xyz;
    let r_dot_seg = dot(r, segment);
    let denom = max(dot(segment, segment) - r_dot_seg * r_dot_seg, 1e-8);
    let t = saturate((dot(r, start) * r_dot_seg - dot(start, segment)) / denom);
    closest = start + segment * t;
    let line_alpha = saturate(alpha + half_len * 0.5 * inverseSqrt(max(dot(closest, closest), 1e-8)));
    energy = alpha / max(line_alpha, 1e-8);
  }
  if (source.w > 0.0) {
    let to_ray = dot(closest, r) * r - closest;
    closest = closest + to_ray * saturate(source.w * inverseSqrt(max(dot(to_ray, to_ray), 1e-12)));
    let sphere_alpha = saturate(alpha + source.w * 0.5 * inverseSqrt(max(dot(closest, closest), 1e-8)));
    let ratio = alpha / max(sphere_alpha, 1e-8);
    energy = energy * ratio * ratio;
  }
  return PunctualSpecSource(closest * inverseSqrt(max(dot(closest, closest), 1e-8)), energy);
}

struct PbrBrdfSplit {
  diffuse_irr: vec3<f32>,
  specular: vec3<f32>,
};

fn eval_pbr_brdf_split(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  spec_l: vec3<f32>,
  spec_energy: f32,
  f0: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  ndotv: f32,
  ms_comp: vec3<f32>,
  kd_f0_d: vec3<f32>,
  kd_one_minus_m: f32,
) -> PbrBrdfSplit {
  let ndotl = max(dot(n, l), 0.0);
  let ndotl_s = max(dot(n, spec_l), 0.0);
  if (ndotl <= 0.0 && ndotl_s <= 0.0) {
    return PbrBrdfSplit(vec3<f32>(0.0), vec3<f32>(0.0));
  }
  let h_raw = spec_l + v;
  let h_len = length(h_raw);
  let h = select(n, h_raw / h_len, h_len > 1e-5);
  let ndoth = max(dot(n, h), 0.0);
  let hdotv = max(dot(h, v), 0.0);
  let alpha_r = roughness * roughness;
  let d_term = d_ggx(ndoth, alpha_r);
  let v_term = v_ggx_smith_correlated(ndotv, max(ndotl_s, 1e-4), alpha_r);
  let f_term = f_schlick(hdotv, f0, spec_f90);
  let spec = d_term * v_term * f_term * ms_comp * spec_energy * ndotl_s;
  let kd = max(vec3<f32>(1.0) - f_schlick(hdotv, kd_f0_d, spec_f90), vec3<f32>(0.0)) * kd_one_minus_m;
  return PbrBrdfSplit(kd * (1.0 / PI) * ndotl, spec);
}

fn eval_pbr_brdf_standard(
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
) -> vec3<f32> {
  let split = eval_pbr_brdf_split(
    n, v, l, spec_l, spec_energy, f0, spec_f90, roughness, ndotv, ms_comp, kd_f0_d, kd_one_minus_m,
  );
  return split.diffuse_irr * base + split.specular;
}

#ifdef KERNEL_BRDF_PHYSICAL
fn eval_physical_brdf(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  spec_l: vec3<f32>,
  spec_energy: f32,
  base: vec3<f32>,
  f0: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  metallic: f32,
  ndotv: f32,
  ms_comp: vec3<f32>,
  kd_f0_d: vec3<f32>,
  kd_one_minus_m: f32,
  clearcoat: f32,
  cc_rough: f32,
  sheen: f32,
  sheen_color: vec3<f32>,
  sheen_rough: f32,
  transmission: f32,
  anisotropy: f32,
  aniso_t: vec3<f32>,
  aniso_b: vec3<f32>,
  cc_to_light: vec3<f32>,
  cc_source_ext: vec4<f32>,
) -> vec3<f32> {
  let ndotl = max(dot(n, l), 0.0);
  let ndotl_s = max(dot(n, spec_l), 0.0);
  if (ndotl <= 0.0 && ndotl_s <= 0.0) {
    return vec3<f32>(0.0);
  }
  let base_diff = base * (1.0 - transmission);
#ifdef KERNEL_BRDF_ANISOTROPY
  var out = eval_pbr_brdf_ext(
    n, v, l, spec_l, spec_energy, base_diff, f0, spec_f90, roughness, ndotv,
    ms_comp, kd_f0_d, kd_one_minus_m, anisotropy, aniso_t, aniso_b,
  );
#else
  var out = eval_pbr_brdf_standard(n,v,l,spec_l,spec_energy,base_diff,f0,spec_f90,roughness,ndotv,ms_comp,kd_f0_d,kd_one_minus_m);
#endif
#ifdef KERNEL_BRDF_SHEEN
  if (sheen > 0.0) {
    let h_raw = spec_l + v;
    let h_len = length(h_raw);
    let h = select(n, h_raw / h_len, h_len > 1e-5);
    let ndoth = max(dot(n, h), 0.0);
    let sheen_brdf = sheen_color * sheen * d_charlie(sheen_rough, ndoth) * v_neubelt(ndotv, max(ndotl, 1e-4)) * ndotl;
    let sheen_max = max(sheen_color.r, max(sheen_color.g, sheen_color.b));
    let sheen_albedo = max(ibl_sheen_brdf(ndotv, sheen_rough), ibl_sheen_brdf(ndotl, sheen_rough));
    let albedo_scale = saturate(1.0 - sheen * sheen_max * sheen_albedo);
    out = out * albedo_scale + sheen_brdf;
  }
#endif
#ifdef KERNEL_BRDF_CLEARCOAT
  if (clearcoat > 0.0) {
    // Clearcoat computes its
    // own representative-point direction & energy normalization from cc_rough.
    let cc_r = max(cc_rough, 0.045);
    let cc_a = cc_r * cc_r;
    let cc_ps = punctual_specular_source(l, cc_to_light, cc_source_ext, n, v, cc_a);
    let cc_h_raw = cc_ps.l + v;
    let cc_h_len = length(cc_h_raw);
    let cc_h = select(n, cc_h_raw / cc_h_len, cc_h_len > 1e-5);
    let cc_ndoth = max(dot(n, cc_h), 0.0);
    let cc_hdotv = max(dot(cc_h, v), 0.0);
    let cc_ndotl = max(dot(n, cc_ps.l), 0.0);
    let cc_d = d_ggx(cc_ndoth, cc_a);
    let cc_v = 1.0 / (4.0 * cc_hdotv * cc_hdotv + 1e-5);
    let cc_f = 0.04 + 0.96 * pow(saturate(1.0 - cc_hdotv), 5.0);
    let cc_spec = cc_d * cc_v * cc_f * cc_ps.energy * cc_ndotl;
    out = out * (1.0 - clearcoat * cc_f) + vec3<f32>(clearcoat * cc_spec);
  }
#endif
  return out;
}
#endif