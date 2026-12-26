#define_import_path sea_finishing::environment_sky
#import forgeax_material::parameters::{material, cloudTexture, cloudTexture_sampler}
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, surfaceEmissionOnly}

// The kernel's custom-surface compiler requires authored helper functions in this module.
// Keep this gradient in sync with sky_gradient.wgsl, used by the ocean reflection pass.
fn skyGradient(dir: vec3<f32>, zenith: vec3<f32>, horizon: vec3<f32>,
    toSun: vec3<f32>, warmth: f32, sunwardPower: f32) -> vec3<f32> {
  let viewerXZ = dir.xz / max(length(dir.xz), 1e-4);
  let sunXZ = toSun.xz / max(length(toSun.xz), 1e-4);
  let facing = pow(clamp(0.5 + 0.5 * dot(viewerXZ, sunXZ), 0.0, 1.0), sunwardPower);
  let localHorizon = mix(horizon, zenith, warmth * (1.0 - facing));
  return mix(localHorizon, zenith, sqrt(max(dir.y, 0.0)));
}

fn starHash(p: vec2<f32>) -> f32 {
  return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453);
}

fn boltPath(t: f32, seed: f32) -> f32 {
  let segment = clamp(t, 0.0, 1.0) * 12.0;
  let cell = floor(segment);
  let a = starHash(vec2<f32>(cell, seed * 173.0)) - 0.5;
  let b = starHash(vec2<f32>(cell + 1.0, seed * 173.0)) - 0.5;
  return mix(a, b, fract(segment)) * material.lightningJagged;
}

fn lightningRadiance(dir: vec3<f32>) -> vec3<f32> {
  if (material.lightningFlash <= 0.0) {
    return vec3<f32>(0.0);
  }
  let angle = atan2(dir.x, dir.z) - material.lightningAzimuth;
  let x = atan2(sin(angle), cos(angle));
  let elevation = asin(clamp(dir.y, -1.0, 1.0));
  let t = (material.lightningElevations.y - elevation) / (material.lightningElevations.y - material.lightningElevations.x);
  let main = boltPath(t, material.lightningSeed);
  let span = step(0.0, t) * step(t, 1.0);
  var d = abs(x - main) + (1.0 - span);
  // Two narrower side branches leave the main channel at different heights.
  let branchA = (t - 0.26) / 0.45;
  let branchB = (t - 0.51) / 0.37;
  let aX = boltPath(0.26, material.lightningSeed) + branchA * material.lightningJagged * 2.4
    + (boltPath(branchA, material.lightningSeed + 0.27) - boltPath(0.0, material.lightningSeed + 0.27)) * 0.6;
  let bX = boltPath(0.51, material.lightningSeed) - branchB * material.lightningJagged * 2.0
    + (boltPath(branchB, material.lightningSeed + 0.61) - boltPath(0.0, material.lightningSeed + 0.61)) * 0.5;
  d = min(d, abs(x - aX) * 1.65 + (1.0 - step(0.0, branchA) * step(branchA, 1.0)));
  d = min(d, abs(x - bX) * 1.65 + (1.0 - step(0.0, branchB) * step(branchB, 1.0)));
  let core = 1.0 - smoothstep(material.lightningCore * 0.5, material.lightningCore, d);
  let glow = exp(-d / material.lightningGlow) * 0.2;
  let cloudFlash = material.lightningSkyFlash * (0.5 + 0.5 * max(dir.y, 0.0));
  return material.lightningColor * material.lightningFlash * (cloudFlash + material.lightningEnergy * (core + glow));
}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let dir = normalize(-input.viewDirectionWS);
  let height = max(dir.y, 0.0);
  let toSun = normalize(-material.sunDirection);
  var color = skyGradient(dir, material.zenithColor, material.horizonColor, toSun, material.horizonWarmth, material.sunwardPower);
  let sunDot = max(0.0, dot(dir, toSun));
  let sunVisible = smoothstep(-0.08, 0.035, toSun.y);
  let sunDisc = smoothstep(cos(material.sunRadius * 1.18), cos(material.sunRadius), sunDot);
  let sunGlow = pow(sunDot, material.sunHaloPower) * material.sunHaloEnergy + sunDisc * material.sunEnergy;
  color += material.sunColor * sunGlow * sunVisible;

  // 星空和月亮只在夜间逐渐出现，光源位置与场景中的夜间补光一致。
  let starUV = vec2<f32>((atan2(dir.z, dir.x) / 6.28318530718 + 0.5) * 720.0, (asin(clamp(dir.y, -1.0, 1.0)) / 3.14159265359 + 0.5) * 360.0);
  let cell = floor(starUV);
  let starCenter = vec2<f32>(starHash(cell + 2.0), starHash(cell + 9.0)) * 0.6 + 0.2;
  let starDistance = length(fract(starUV) - starCenter);
  let starAA = min(0.25, max(length(dpdx(starUV)), length(dpdy(starUV))));
  let star = (1.0 - smoothstep(0.06, 0.12 + starAA, starDistance)) * step(1.0 - material.starDensity, starHash(cell));
  let moonDot = max(0.0, dot(dir, normalize(-material.moonDirection)));
  let moon = smoothstep(cos(material.moonRadius * 1.2), cos(material.moonRadius), moonDot);
  color += (vec3<f32>(star * material.starIntensity * smoothstep(0.02, 0.15, height)) + material.moonColor * (moon * 1.4 + pow(moonDot, 180.0) * 0.12)) * material.nightAmount;

  // Fade out before the projected cloud sheet stops intersecting the ray.
  // Below this elevation, the safe denominator is constant but the mask is zero,
  // so the texture cannot stretch into vertical streaks along the horizon.
  let cloudUV = (dir.xz * material.cloudHeight / max(height, material.horizonFadeStart) - input.frameTime * material.windMps) / material.tileMeters;
  let density = textureSample(cloudTexture, cloudTexture_sampler, cloudUV).r;
  let threshold = 1.0 - material.coverage;
  let mask = smoothstep(threshold - material.softness, threshold + material.softness, density)
    * smoothstep(material.horizonFadeStart, material.horizonFade, height) * material.opacity;
  let cloudColor = material.cloudColor * mix(0.75, 1.10, density);
  color = mix(color, cloudColor, mask);
  color += lightningRadiance(dir);
  return surfaceEmissionOnly(input, max(color, vec3<f32>(0.0)), 1.0);
}
