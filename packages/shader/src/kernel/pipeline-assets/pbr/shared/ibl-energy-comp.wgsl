__FX_TPL_0__

__FX_TPL_1__

__FX_TPL_2__

fn env_approximate_dfg(roughness: f32, ndotv: f32) -> vec2<f32> {
  return approximateDirectDfg(roughness, ndotv);
}

// Packed irradiance stores L0 - L20 in w and 3 * L20 in the quadratic z lane.
// Restore the missing constant before dropping the second band.
fn forward_sky_irradiance(n: vec3<f32>, sh: array<vec4<f32>, 7>) -> vec3<f32> {
  let lin = vec4<f32>(n, 1.0);
  let a = vec3<f32>(dot(sh[0], lin), dot(sh[1], lin), dot(sh[2], lin));
  if (__FX_MOBILE_BRDF__) {
    return max(a + vec3<f32>(sh[3].z, sh[4].z, sh[5].z) / 3.0, vec3<f32>(0.0));
  }
  let quad = n.xyzz * n.yzzx;
  let b = vec3<f32>(dot(sh[3], quad), dot(sh[4], quad), dot(sh[5], quad));
  return max(a + b + sh[6].xyz * (n.x * n.x - n.y * n.y), vec3<f32>(0.0));
}

// A probe replaces the sky. With a cube, env_irr already contains the
// probe, so only the residual additive hemisphere belongs in this term.
fn sky_diffuse_input(hemi: vec3<f32>, probe: vec3<f32>, blend: f32, has_env: bool) -> vec3<f32> {
  return mix(hemi, select(probe, vec3<f32>(0.0), has_env), blend);
}

fn eval_dielectric_diffuse_kd(
  f0_dielectric: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  metallic: f32,
  ndotv: f32,
) -> vec3<f32> {
  return eval_dielectric_diffuse_kd_dfg(f0_dielectric, spec_f90, metallic, env_approximate_dfg(roughness, ndotv));
}

fn eval_dielectric_diffuse_kd_dfg(
  f0_dielectric: vec3<f32>,
  spec_f90: f32,
  metallic: f32,
  dfg: vec2<f32>,
) -> vec3<f32> {
  if (__FX_MOBILE_BRDF__) { return vec3<f32>(1.0 - metallic); }
  let ems = saturate(1.0 - dfg.x - dfg.y);
  let single_d = f0_dielectric * dfg.x + vec3<f32>(dfg.y * spec_f90);
  let multi_d = environmentMultiScattering(single_d, ems, f0_dielectric);
  return max(vec3<f32>(1.0) - single_d - multi_d, vec3<f32>(0.0)) * (1.0 - metallic);
}

// UE 5.9 ShadingCommon.ush AOMultiBounce (Jimenez 2016 cubic fit):
// preserves exact ao=0 -> 0 and ao=1 -> 1 while restoring colored indirect interreflection in crevices.
fn kernel_ao_multi_bounce(ao: f32, albedo: vec3<f32>) -> vec3<f32> {
  let c = saturate(albedo);
  let a = 2.0404 * c - vec3<f32>(0.3324);
  let b = -4.7951 * c + vec3<f32>(0.6417);
  let d = 2.7552 * c + vec3<f32>(0.6903);
  let x = saturate(ao);
  return saturate(max(vec3<f32>(x), ((x * a + b) * x + d) * x));
}

struct KernelIblLighting {
  diffuse: vec3<f32>,
  specular: vec3<f32>,
};

fn sum_ibl(light: KernelIblLighting) -> vec3<f32> {
  return light.diffuse + light.specular;
}

// The environment also drives multiple-scattering specular. An additive
// irradiance source belongs only in the diffuse input, with the same kd.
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
  diffuse_irr: vec3<f32>,
) -> KernelIblLighting {
  return eval_ibl_multiscatter_dfg(base_diff, metallic_f0, f0_dielectric, spec_f90, roughness,
    metallic, ndotv, ao, env_rad, env_irr, diffuse_irr, env_approximate_dfg(roughness, ndotv));
}

fn eval_ibl_multiscatter_dfg(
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
  diffuse_irr: vec3<f32>,
  dfg: vec2<f32>,
) -> KernelIblLighting {
  if (__FX_MOBILE_BRDF__) {
    let f0 = mix(f0_dielectric, metallic_f0, metallic);
    let f90 = mix(spec_f90, 1.0, metallic);
    let spec = f0 * dfg.x + vec3<f32>(dfg.y * f90);
    return KernelIblLighting(base_diff * (1.0 - metallic) * diffuse_irr * ao, env_rad * spec * ao);
  }
  let r2 = roughness * roughness;
  let ems = saturate(1.0 - dfg.x - dfg.y);
  let single_d = f0_dielectric * dfg.x + vec3<f32>(dfg.y * spec_f90);
  let multi_d = environmentMultiScattering(single_d, ems, f0_dielectric);
  let single_m = metallic_f0 * dfg.x + vec3<f32>(dfg.y);
  let multi_m = environmentMultiScattering(single_m, ems, metallic_f0);
  let single = mix(single_d, single_m, metallic);
  let multi = mix(multi_d, multi_m, metallic);
  let kd = max(vec3<f32>(1.0) - single_d - multi_d, vec3<f32>(0.0)) * (1.0 - metallic);
  let diffuse = base_diff * kd * diffuse_irr;
  let specular = env_rad * single;
  let scattered = env_irr * multi;
  // At unit visibility both specular occlusion and diffuse multi-bounce are one.
  if (__FX_IBL_UNOCCLUDED__) {
    return KernelIblLighting(diffuse, specular + scattered);
  }
  let spec_ao = saturate(pow(max(ndotv + ao, 0.0), r2) - 1.0 + ao);
  return KernelIblLighting(diffuse * kernel_ao_multi_bounce(ao, base_diff), specular * spec_ao + scattered * ao);
}