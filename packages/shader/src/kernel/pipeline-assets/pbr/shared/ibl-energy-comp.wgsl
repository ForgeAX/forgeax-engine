__FX_TPL_0__

__FX_TPL_1__

fn env_approximate_dfg(roughness: f32, ndotv: f32) -> vec2<f32> {
  return approximateDirectDfg(roughness, ndotv);
}

fn eval_dielectric_diffuse_kd(
  f0_dielectric: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  metallic: f32,
  ndotv: f32,
) -> vec3<f32> {
  let dfg = env_approximate_dfg(roughness, ndotv);
  let ems = clamp(1.0 - dfg.x - dfg.y, 0.0, 1.0);
  let single_d = f0_dielectric * dfg.x + vec3<f32>(dfg.y * spec_f90);
  let multi_d = environmentMultiScattering(single_d, ems, f0_dielectric);
  return max(vec3<f32>(1.0) - single_d - multi_d, vec3<f32>(0.0)) * (1.0 - metallic);
}

fn eval_ibl_multiscatter(
  base_diff: vec3<f32>,
  metallic_f0: vec3<f32>,
  f0_dielectric: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  metallic: f32,
  ndotv: f32,
  ao: f32,
  env_rad: vec3<f32>,
  env_irr: vec3<f32>,
  spec_scale: f32,
) -> vec3<f32> {
  let r2 = roughness * roughness;
  let dfg = env_approximate_dfg(roughness, ndotv);
  let ems = clamp(1.0 - dfg.x - dfg.y, 0.0, 1.0);
  let single_d = f0_dielectric * dfg.x + vec3<f32>(dfg.y * spec_f90);
  let multi_d = environmentMultiScattering(single_d, ems, f0_dielectric);
  let single_m = metallic_f0 * dfg.x + vec3<f32>(dfg.y);
  let multi_m = environmentMultiScattering(single_m, ems, metallic_f0);
  let single = mix(single_d, single_m, metallic);
  let multi = mix(multi_d, multi_m, metallic);
  let spec_ao = clamp(pow(max(ndotv + ao, 0.0), r2) - 1.0 + ao, 0.0, 1.0);
  let ibl_spec = (env_rad * single * spec_ao + env_irr * multi * ao) * spec_scale;
  let kd = max(vec3<f32>(1.0) - single_d - multi_d, vec3<f32>(0.0)) * (1.0 - metallic);
  let ibl_diff = base_diff * kd * env_irr * ao;
  return ibl_diff + ibl_spec;
}