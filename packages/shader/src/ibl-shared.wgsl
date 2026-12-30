#define_import_path forgeax_pbr::ibl_shared
#import forgeax_pbr::brdf::{specularF90}

// @forgeax/engine-shader - ibl-shared.wgsl (feat-20260520-skylight-ibl-cubemap M3 / t42).
//
// Pure-function math shared across the 6-module ibl-* family. Zero binding
// declarations -- this module never touches @group/@binding so it composes
// cleanly with any host that has its own @group(0)/@group(1) layout.
//
// Origin: round-1's monolithic ibl.wgsl collided @group(1) @binding(0)
// across texture_2d (equirect) and texture_cube (irradiance, prefilter),
// which the WGSL spec forbids inside a single module. round-2 splits the
// math out into this file so the 4 precompute modules + 2 sampling helpers
// can each declare their own (group, binding) namespace without overlap.
//
// Exports (no entry points):
//   - PI, INV_TWO_PI, INV_PI constants
//   - sampleSphericalMap(v)
//   - radicalInverseVdC(bits)
//   - hammersley(i, N)
//   - iblDGGX(nDotH, roughness)
//   - importanceSampleGGX(Xi, N, roughness)
//   - fresnelSchlickRoughness(cosTheta, F0, roughness)
//   - standardSpecularOcclusion(nDotV, ao, roughness)
//   - standardHorizonSpecularOcclusion(reflectDir, geometricNormal)
//   - standardAoMultiBounce(ao, albedo)
//
// References: Karis 2013 split-sum IBL; Wong et al. 1997 Hammersley sampling;
// Lagarde & de Rousiers 2014 PBR; Jimenez et al. 2016 MultiBounceAO.

const PI: f32 = 3.141592653589793;
const INV_TWO_PI: f32 = 1.0 / (2.0 * PI);
const INV_PI: f32 = 1.0 / PI;

// Shared Standard receiver response for diffuse environment and traced D=E/pi.
// Albedo, radiance and occlusion are applied by the consumer exactly once.
fn standardDiffuseWeight(cosTheta: f32, f0: vec3<f32>, roughness: f32, metallic: f32) -> vec3<f32> {
  return (vec3<f32>(1.0) - fresnelSchlickRoughness(cosTheta, f0, roughness)) * (1.0 - metallic);
}

// Specular occlusion (Lagarde & de Rousiers 2014, Frostbite PBR): diffuse occlusion attenuates
// a glossy lobe less, and not at all at ao = 1. Roughness is perceptual.
fn standardSpecularOcclusion(nDotV: f32, ao: f32, roughness: f32) -> f32 {
  return saturate(pow(max(nDotV + ao, 0.0), roughness * roughness) - 1.0 + ao);
}

// Horizon specular occlusion (McAuley 2015 / Lagarde & de Rousiers 2014): attenuates reflected IBL rays
// bent below the geometric horizon by normal mapping. Equals 1.0 identically when
// shading and geometric normals coincide (preserving white-furnace conservation).
fn standardHorizonSpecularOcclusion(reflectDir: vec3<f32>, geometricNormal: vec3<f32>) -> f32 {
  let horizon = saturate(1.0 + dot(reflectDir, geometricNormal));
  return horizon * horizon;
}

// Multi-bounce diffuse ambient occlusion cubic polynomial fit (Jimenez et al. 2016, GTAO):
// preserves exact ao=0 -> 0 and ao=1 -> 1 while restoring colored indirect interreflection in crevices.
fn standardAoMultiBounce(ao: f32, albedo: vec3<f32>) -> vec3<f32> {
  let c = saturate(albedo);
  let a = 2.0404 * c - vec3<f32>(0.3324);
  let b = -4.7951 * c + vec3<f32>(0.6417);
  let d = 2.7552 * c + vec3<f32>(0.6903);
  let x = saturate(ao);
  return saturate(max(vec3<f32>(x), ((x * a + b) * x + d) * x));
}

// Map a unit direction vector to equirectangular [0, 1]^2 UV via spherical coordinates.
fn sampleSphericalMap(v: vec3<f32>) -> vec2<f32> {
  // Cube-face rasterization can produce a direction whose normalized Y lane
  // is a few ulps outside [-1, 1]. `asin` propagates that rounding error as
  // NaN, poisoning the generated cubemap and every later IBL sample.
  let azimuth = atan2(v.z, v.x);
  let elevation = asin(clamp(v.y, -1.0, 1.0));
  return vec2<f32>(azimuth * INV_TWO_PI + 0.5, elevation * INV_PI + 0.5);
}

// Rotate a sampling direction by the inverse of an environment quaternion.
// This keeps the baked cubemap reusable while rotating the source map in
// world space at the final sampling boundary.
fn inverseRotateEnvironment(direction: vec3<f32>, rotation: vec4<f32>) -> vec3<f32> {
  let q = normalize(rotation);
  let t = 2.0 * cross(q.xyz, direction);
  return direction - q.w * t + cross(q.xyz, t);
}

// Van der Corput radical inverse in base 2.
fn radicalInverseVdC(bits: u32) -> f32 {
  var b: u32 = bits;
  b = (b << 16u) | (b >> 16u);
  b = ((b & 0x55555555u) << 1u) | ((b & 0xAAAAAAAAu) >> 1u);
  b = ((b & 0x33333333u) << 2u) | ((b & 0xCCCCCCCCu) >> 2u);
  b = ((b & 0x0F0F0F0Fu) << 4u) | ((b & 0xF0F0F0F0u) >> 4u);
  b = ((b & 0x00FF00FFu) << 8u) | ((b & 0xFF00FF00u) >> 8u);
  return f32(b) * 2.3283064365386963e-10;
}

// Hammersley low-discrepancy 2D sequence: (i/N, radicalInverseVdC(i)).
fn hammersley(i: u32, N: u32) -> vec2<f32> {
  return vec2<f32>(f32(i) / f32(N), radicalInverseVdC(i));
}

// GGX NDF.
fn iblDGGX(nDotH: f32, roughness: f32) -> f32 {
  let a = roughness * roughness;
  let a2 = a * a;
  let f = (nDotH * a2 - nDotH) * nDotH + 1.0;
  return a2 / (max(PI * f * f, 1e-7));
}

// GGX importance sampling: maps uniform 2D sample Xi to a half-vector H
// in the local frame around N.
fn importanceSampleGGX(Xi: vec2<f32>, N: vec3<f32>, roughness: f32) -> vec3<f32> {
  let a = roughness * roughness;

  let phi = 2.0 * PI * Xi.x;
  // The production Hammersley domain is i < N, so Xi.y stays below one.
  // Retain a finite lower bound for callers that provide an endpoint sample
  // directly; this is defensive input handling, not the production NaN fix.
  let denominator = max(1.0 + (a * a - 1.0) * Xi.y, 1e-5);
  let cosTheta = sqrt(max((1.0 - Xi.y) / denominator, 0.0));
  let sinTheta = sqrt(max(1.0 - cosTheta * cosTheta, 0.0));

  // GGX half-vector in tangent space.
  let Ht = vec3<f32>(cos(phi) * sinTheta, sin(phi) * sinTheta, cosTheta);

  // Orthonormal tangent frame construction (avoids singularity when N is parallel to +Z).
  // WGSL `select(falseVal, trueVal, cond)` returns trueVal when cond is true:
  // when N is near-parallel to Z (e.g. canonical BRDF-LUT frame N = (0, 0, 1)),
  // pick up = (1, 0, 0) so cross(up, N) stays non-zero; otherwise pick up = (0, 0, 1).
  let up = select(
    vec3<f32>(1.0, 0.0, 0.0),
    vec3<f32>(0.0, 0.0, 1.0),
    abs(N.z) < 0.999,
  );
  let tangent = normalize(cross(up, N));
  let bitangent = cross(N, tangent);

  return normalize(tangent * Ht.x + bitangent * Ht.y + N * Ht.z);
}

// Fresnel-Schlick with roughness dampening for IBL specular.
fn fresnelSchlickRoughness(cosTheta: f32, F0: vec3<f32>, roughness: f32) -> vec3<f32> {
  let oneMinusRough = max(vec3<f32>((1.0 - roughness) * specularF90(F0)), F0);
  let cosineComplement = saturate(1.0 - cosTheta);
  let squared = cosineComplement * cosineComplement;
  return F0 + (oneMinusRough - F0) * (squared * squared * cosineComplement);
}
