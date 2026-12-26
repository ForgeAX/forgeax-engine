#define_import_path sea_finishing::sky_gradient

// Twilight warmth stays near the solar azimuth instead of tinting the whole horizon.
fn skyGradient(dir: vec3<f32>, zenith: vec3<f32>, horizon: vec3<f32>,
    toSun: vec3<f32>, warmth: f32, sunwardPower: f32) -> vec3<f32> {
  let viewerXZ = dir.xz / max(length(dir.xz), 1e-4);
  let sunXZ = toSun.xz / max(length(toSun.xz), 1e-4);
  let facing = pow(clamp(0.5 + 0.5 * dot(viewerXZ, sunXZ), 0.0, 1.0), sunwardPower);
  let localHorizon = mix(horizon, zenith, warmth * (1.0 - facing));
  return mix(localHorizon, zenith, sqrt(max(dir.y, 0.0)));
}
