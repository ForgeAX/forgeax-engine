
// UE 5.9.0 MonteCarlo.ush:430-480: Dupuy-Benyoub (2023) Spherical Cap + Eto-Tokuyoshi (2023)
// Bounded GGX VNDF importance sampling for reflections (eliminates grazing lower-hemisphere rejects).
// Convention: u.x = polar/elevation (biased by 1 - GGXSamplingBias in callers), u.y = azimuth [0, 1).
fn sample_ggx_vndf(v_local: vec3<f32>, alpha: f32, u: vec2<f32>) -> vec3<f32> {
  let a = clamp(alpha, 0.001, 1.0);
  let v_in = vec3<f32>(v_local.x, v_local.y, max(v_local.z, 1e-4));
  let v = v_in * inverseSqrt(max(dot(v_in, v_in), 1e-12));
  let vh = normalize(vec3<f32>(a * v.x, a * v.y, v.z));
  let s = 1.0 + length(v.xy);
  let a2 = a * a;
  let s2 = s * s;
  let k = (s2 - a2 * s2) / (s2 + a2 * v.z * v.z);
  let phi = 2.0 * PI * u.y;
  let z = mix(1.0, -k * vh.z, clamp(u.x, 0.0, 0.999999));
  let sin_theta = sqrt(saturate(1.0 - z * z));
  let nh = vec3<f32>(sin_theta * cos(phi), sin_theta * sin(phi), z) + vh;
  return normalize(vec3<f32>(a * nh.x, a * nh.y, max(nh.z, 1e-6)));
}
