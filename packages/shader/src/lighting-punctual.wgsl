#define_import_path forgeax_pbr::lighting_punctual
#ifdef EYE_SHADING_MODEL
#import forgeax_pbr::brdf::{eyeDirectLobes}
#endif
#ifdef HAIR_SHADING_MODEL
#import forgeax_pbr::brdf::{hairDirectLobes}
#endif
#ifdef SHEEN_AVAILABLE
#import forgeax_pbr::sheen::{evaluateDirectSheen}
#endif

// @forgeax/engine-shader - lighting-punctual.wgsl
// (feat-20260523-shader-template-instance-split M5 / T02).
//
// Point + spot light evaluators extracted from pbr.wgsl
// (feat-20260519-light-casters-point-spot-pbr M4 / w22 byte-equivalent
// extraction). Both light types share a punctual BRDF body (GGX specular +
// Lambertian diffuse + Three r184 squared finite-range attenuation).
// Both light types carry the authored distance exponent. SpotLight also
// multiplies by `evalSpotCone(cosInner, cosOuter, dot(l, -lightDir))`.
//
// charter P4 consistent abstraction: one body, two thin wrappers that each
// carry exactly the parameters their light type needs. evalPoint avoids the
// "evalPunctual(cosInner=1, cosOuter=-1, ...)" magic-value collapse pattern
// since `smoothstep(-1, 1, x)` is the Hermite cubic 0..1 (not a constant 1).
//
// Default (decay=2) attenuation (Three r184 squared finite-range authority):
//   atten = clamp(1 - (d^2 * invR^2)^2, 0, 1)^2 / max(d^2, 1e-4)
// `max(d^2, 1e-4)` math safety net keeps the divisor finite when the
// fragment is at the light position (zero-distance NaN guard, layer 2 of
// the two-layer fail-fast strategy alongside the host-side bounds gate).
// `invRangeSquared = 0` collapses the quartic falloff to a pure 1/d^2 law.
//
// Pure-function module aside from the brdf #import; takes all light + surface
// parameters as args so the helper does not declare its own bindings (host
// material shader owns the @group(0) light buffer namespace).
//
// Exports:
//   - evalPointLobes(lightPos, colorTimesIntensity, invRangeSquared, decay, ...) -> DirectLobes
//   - evalSpotLobes(lightPos, lightDir, colorTimesIntensity, cosInner, cosOuter,
//              invRangeSquared, decay, ...) -> DirectLobes

#import forgeax_pbr::brdf::{subsurfaceMaterial, subsurfaceTransmission, DirectLobes, thinSurfaceTransmission, directLobesRadiance, scaleDirectLobes, standardOpaqueSpecularFromView, DirectSpecularView, halfVectorTerms, directLightingAlpha}
#import forgeax_pbr::lighting_spot_modifiers::{spotModifierProduct}

// extendedLighting is one closed resource topology for IES, Cookie, and
// probe factors. The ordinary path supplies identity factors.
#import forgeax_pbr::lighting_attenuation::{evalSpotCone, evalDistanceAttenuation, evalSpotAttenuation}
// feat-20260625-spot-light-shadow-mapping M3 / w15 (plan-strategy D-3 + D-5):
// spot shadow sampling reuses the shared 2D 9-tap PCF core (sample_shadow_2d)
// and the always-on `spotShadowMap` (binding 8) + `shadowSampler` (binding 4).
// `shadowSampler` is imported UNCONDITIONALLY here (spot is always-on, D-5):
// the point-shadow #ifdef block below must NOT re-import it (double import).
#import forgeax_pbr::shadow_pcf::{filteredSubsurfaceShadow, sample_shadow_2d_nearest, sample_shadow_2d_punctual, sample_shadow_2d_soft}
#import forgeax_view::common::{spotShadowMap, shadowSampler}
#ifdef POINT_SHADOW_AVAILABLE
#import forgeax_pbr::shadow_pcf::{sample_shadow_cube_vogel}
// Pull in the @group(0) @binding(5) shadowAtlas declaration from common.wgsl so
// the free-identifier references in `evalPointShadowed` resolve through
// naga_oil's import scope. (`shadowSampler` is already imported above for the
// always-on spot path.)
#import forgeax_view::common::{shadowAtlas}
#endif

// Volume lighting uses the same host-derived range and cone facts as surface
// lighting. These wrappers intentionally return radiance factors only; the
// volume integrator owns density, phase, transmittance, and accumulation.
fn evalVolumePoint(
  lightPos            : vec3<f32>,
  colorTimesIntensity : vec3<f32>,
  invRangeSquared     : f32,
  decay               : f32,
  worldPos            : vec3<f32>,
) -> vec3<f32> {
  let toLight = lightPos - worldPos;
  let dSquared = max(dot(toLight, toLight), 1e-4);
  let safeDistance = max(dSquared, 1e-4);
  return colorTimesIntensity * evalDistanceAttenuation(safeDistance, invRangeSquared, decay, 1e-4);
}

fn evalVolumeSpot(
  lightPos            : vec3<f32>,
  lightDir            : vec3<f32>,
  colorTimesIntensity : vec3<f32>,
  cosInner            : f32,
  cosOuter            : f32,
  invRangeSquared     : f32,
  decay               : f32,
  worldPos            : vec3<f32>,
) -> vec3<f32> {
  return colorTimesIntensity * evalSpotAttenuation(
    lightPos, lightDir, worldPos, cosInner, cosOuter, invRangeSquared, decay,
  );
}

// Exact-zero reach gates for per-light loops (clustered Standard / HDRP).
// A cluster list is conservative: it holds every light whose bounding volume
// touches the cluster, so most fragments in a cluster sit outside most of the
// listed lights' range or cone. These predicates are true unless the shared
// evaluators would return exactly zero, so callers may skip the BRDF, the
// spot modifiers and the shadow fetches without changing a single output bit.
// The comparisons are written NaN-preserving (`!(x >= 1)`), so a degenerate
// input still reaches the evaluator and keeps its existing behaviour.
//
// Range: evalDistanceAttenuation's window is clamp(1 - x * x, 0, 1) with
// x = max(d^2, 1e-4) * invRangeSquared; x >= 1 gives x * x >= 1 in f32, so
// the window, and every decay branch built on window * window, is exactly 0.
fn punctualRangeReaches(
  lightPos        : vec3<f32>,
  worldPos        : vec3<f32>,
  invRangeSquared : f32,
) -> bool {
  let toLight = lightPos - worldPos;
  let dSquared = max(dot(toLight, toLight), 1e-4);
  return !(dSquared * invRangeSquared >= 1.0);
}

// Cone: the same normalize(toLight) and evalSpotCone call evalSpot makes, so
// a zero here is the zero evalSpot would multiply its body by.
fn spotConeReaches(
  lightPos : vec3<f32>,
  lightDir : vec3<f32>,
  cosInner : f32,
  cosOuter : f32,
  worldPos : vec3<f32>,
) -> bool {
  let l = normalize(lightPos - worldPos);
  return !(evalSpotCone(cosInner, cosOuter, dot(l, -lightDir)) == 0.0);
}

// The publication without point shadows uses the compact fixed Spot filter.
fn spotDefaultShadowParams(metadata : u32) -> vec4<f32> {
  return vec4<f32>(f32(max(metadata >> 8u, 1u)), 0.0, 6.0, 1.0);
}

// Shared punctual BRDF body returning brdf *
// colorTimesIntensity * nDotL * attenuation. Each caller prepares its incident
// direction and attenuation. Spot uses the same direction for its cone factor. `transmission` is the diffuse-transmission albedo
// (KHR_materials_diffuse_transmission): a Lambertian BTDF lobe on the
// hemisphere opposite the shading normal, lit by the same light and
// attenuation. N.L and -N.L are mutually exclusive, so the lobe adds no
// extra light iteration; opaque callers pass zero.
fn evalPunctualBodyLobes(
  l                   : vec3<f32>,
  colorTimesIntensity : vec3<f32>,
  attenuation         : f32,
  normal              : vec3<f32>,
  viewDir             : vec3<f32>,
  baseColor           : vec3<f32>,
  metallic            : f32,
  alphaSq             : f32,
  F0                  : vec3<f32>,
  transmission        : vec3<f32>,
  ms                  : DirectSpecularView,
  useDirectDfgLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> DirectLobes {
#ifdef HAIR_SHADING_MODEL
  return hairDirectLobes(viewDir, l, colorTimesIntensity * attenuation);
#else
  let signedNDotL = dot(normal, l);
  let nDotL = max(signedNDotL, 0.0);
  let signedNDotV = dot(normal, viewDir);
  // nDotV and the view-dependent multi-scatter terms are per pixel: the caller
  // prepares them once (prepareDirectSpecularView, with the direct-lighting
  // roughness floor) outside the light loop.
  // Unreal BRDF.ush:24-31: N.H / V.H from dot products, no normalised half vector.
  let viewDotLight = dot(viewDir, l);
  let halfTerms = halfVectorTerms(signedNDotL, signedNDotV, viewDotLight);
  let nDotH = halfTerms.x;
  let vDotH = halfTerms.y;
  // Unreal's View.MinRoughness: direct lighting only (SceneView.cpp:2921).
  let directAlpha = directLightingAlpha(alphaSq);
  var diffuse = (1.0 - metallic) * baseColor / 3.14159265;
  var specular = standardOpaqueSpecularFromView(directAlpha, F0, ms, nDotL, nDotH, vDotH,
    useDirectDfgLut,
#ifdef ANISOTROPY_AVAILABLE
    l, viewDotLight,
#endif
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
  );
#ifdef SHEEN_AVAILABLE
  let layered = evaluateDirectSheen(diffuse, specular, ms.sheen, ms.nDotV, nDotL, nDotH, vDotH);
  diffuse = layered.diffuse;
  specular = layered.specular;
#endif
#ifdef EYE_SHADING_MODEL
  return eyeDirectLobes(l, nDotL, diffuse, specular, colorTimesIntensity * attenuation, F0, vDotH);
#else
  var scatter = vec3f(0.0);
  if (subsurfaceMaterial.enabled) {
    scatter = subsurfaceTransmission(signedNDotL, viewDotLight, 1.0) * colorTimesIntensity * attenuation;
  }
#ifdef DIFFUSE_TRANSMISSION_AVAILABLE
  let transmitted = transmission * thinSurfaceTransmission(signedNDotL, viewDotLight);
  return DirectLobes(scatter + (diffuse + specular) * colorTimesIntensity * nDotL * attenuation
    + transmitted * colorTimesIntensity * attenuation, diffuse * colorTimesIntensity * nDotL * attenuation,
    specular * colorTimesIntensity * nDotL * attenuation + transmitted * colorTimesIntensity * attenuation);
#else
  // Without the transmission contract every caller passes zero.
  return DirectLobes(scatter + (diffuse + specular) * colorTimesIntensity * nDotL * attenuation,
    diffuse * colorTimesIntensity * nDotL * attenuation, specular * colorTimesIntensity * nDotL * attenuation);
#endif
#endif
#endif
}

// Unshadowed directional light carried as a Cluster slot (every
// DirectionalLight after the first; the first owns the View sun lane and CSM).
// Same BRDF and transmission lobe as evalPunctualBody, with a constant
// incident direction and no distance attenuation, matching Three.js
// DirectionalLight without a shadow map.
fn evalDirectionalSlotLobes(
  lightDir            : vec3<f32>,
  colorTimesIntensity : vec3<f32>,
  normal              : vec3<f32>,
  viewDir             : vec3<f32>,
  baseColor           : vec3<f32>,
  metallic            : f32,
  alphaSq             : f32,
  F0                  : vec3<f32>,
  transmission        : vec3<f32>,
  ms                  : DirectSpecularView,
  useDirectDfgLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> DirectLobes {
  return evalPunctualBodyLobes(normalize(-lightDir), colorTimesIntensity, 1.0,
    normal, viewDir, baseColor, metallic, alphaSq, F0, transmission,
    ms, useDirectDfgLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
  );
}

// Omnidirectional point light: no cone factor.
fn evalPointLobes(
  lightPos            : vec3<f32>,
  colorTimesIntensity : vec3<f32>,
  invRangeSquared     : f32,
  decay               : f32,
  worldPos            : vec3<f32>,
  normal              : vec3<f32>,
  viewDir             : vec3<f32>,
  baseColor           : vec3<f32>,
  metallic            : f32,
  alphaSq             : f32,
  F0                  : vec3<f32>,
  transmission        : vec3<f32>,
  ms                  : DirectSpecularView,
  useDirectDfgLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> DirectLobes {
  let toLight = lightPos - worldPos;
  let dSquared = max(dot(toLight, toLight), 1e-4);
  let l = toLight / sqrt(dSquared);
  let attenuation = evalDistanceAttenuation(dSquared, invRangeSquared, decay, 1e-4);
  return evalPunctualBodyLobes(
    l, colorTimesIntensity, attenuation,
    normal, viewDir, baseColor, metallic, alphaSq, F0, transmission,
    ms, useDirectDfgLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
  );
}

// Flat 2D punctual evaluators share the range/cone math with the clustered
// path, but intentionally skip the 3D BRDF normal term.
// Sprite-lit treats every quad as an omnidirectional receiver; keeping this
// owner here prevents URP and Cluster from drifting when the light lies in the
// sprite plane (the common 2D flashlight setup).
fn evalPointFlat(
  lightPos            : vec3<f32>,
  colorTimesIntensity : vec3<f32>,
  invRangeSquared     : f32,
  decay               : f32,
  worldPos            : vec3<f32>,
  baseColor           : vec3<f32>,
) -> vec3<f32> {
  // The flat 2D path shares the same finite-range attenuation owner as the
  // clustered and direct Standard paths; its only intentional difference is
  // that a sprite is an omnidirectional receiver.
  let toLight = lightPos - worldPos;
  let dSquared = max(dot(toLight, toLight), 1e-4);
  return baseColor * colorTimesIntensity * evalDistanceAttenuation(dSquared, invRangeSquared, decay, 1e-4);
}

fn evalSpotFlat(
  lightPos            : vec3<f32>,
  lightDir            : vec3<f32>,
  colorTimesIntensity : vec3<f32>,
  cosInner            : f32,
  cosOuter            : f32,
  invRangeSquared     : f32,
  decay               : f32,
  worldPos            : vec3<f32>,
  baseColor           : vec3<f32>,
) -> vec3<f32> {
  let toLight = lightPos - worldPos;
  let dSquared = max(dot(toLight, toLight), 1e-4);
  let l = toLight / sqrt(dSquared);
  let cone = evalSpotCone(cosInner, cosOuter, dot(l, -lightDir));
  return evalPointFlat(
    lightPos, colorTimesIntensity, invRangeSquared, decay, worldPos, baseColor,
  ) * cone;
}

#ifdef POINT_SHADOW_AVAILABLE
// Shadow-modulated omnidirectional point light: same BRDF body * shadow factor.
//
// feat-20260612-point-light-shadows-urp-hdrp M3 / T-M3-3 + M4 / T-M4-3
// (plan-strategy §D-1 + §D-8). Only emitted when POINT_SHADOW_AVAILABLE is
// true (forward path with the cube_array atlas at @group(0) binding 5).
// The shadow factor is reconstructed from `lightLocal` via the largest-axis
// projection (research L0.5 Bevy pattern); the caller passes `near` / `far`
// directly so both pipelines route the same constants without owning the
// upstream binding (URP reads them from `shadowParams[layer]` at @group(0)
// binding 6; the shared DirectLightSlot metadata remains the identity owner
// while this shadow-parameter buffer carries the reconstruction constants per
// plan-strategy §D-8).
//
// Caller responsibility: gate this on `shadowAtlasLayer >= 0` so the
// no-shadow lights stay on the unshadowed `evalPoint` path; passing a
// negative layer here is undefined (the cube_array view rejects it).
fn evalPointShadowedLobes(
  lightPos            : vec3<f32>,
  colorTimesIntensity : vec3<f32>,
  invRangeSquared     : f32,
  decay               : f32,
  worldPos            : vec3<f32>,
  normal              : vec3<f32>,
  viewDir             : vec3<f32>,
  baseColor           : vec3<f32>,
  metallic            : f32,
  alphaSq             : f32,
  F0                  : vec3<f32>,
  transmission        : vec3<f32>,
  shadowAtlasLayer    : i32,
  near                : f32,
  far                 : f32,
  depthBias           : f32,
  normalBias          : f32,
  shadowControls      : vec4<f32>,
  shadowPosition      : vec3<f32>,
  pixel               : vec2<f32>,
  ms                  : DirectSpecularView,
  useDirectDfgLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> DirectLobes {
  let lit = evalPointLobes(
    lightPos, colorTimesIntensity, invRangeSquared, decay,
    worldPos, normal, viewDir, baseColor, metallic, alphaSq, F0, transmission,
    ms, useDirectDfgLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
  );
  // Unlit (out of range, back-facing without transmission): the shadow
  // factor in [0, 1] can only scale zero, so skip the cube taps.
  if (all(directLobesRadiance(lit) == vec3<f32>(0.0))) { return lit; }
  let visibility = pointShadowVisibility(lightPos, worldPos, normal,
    shadowAtlasLayer, near, far, depthBias, normalBias, shadowControls, shadowPosition, pixel);
  var result = scaleDirectLobes(lit, vec3f(visibility));
  if (subsurfaceMaterial.enabled && !subsurfaceMaterial.preintegrated && visibility > 0.0 && visibility < 1.0) {
    result.radiance += punctualTransmissionCorrection(lightPos - worldPos, normal, viewDir,
      colorTimesIntensity, invRangeSquared, decay, visibility, visibility, visibility);
  }
  return result;
}

fn pointShadowVisibility(
  lightPos : vec3<f32>, worldPos : vec3<f32>, normal : vec3<f32>,
  shadowAtlasLayer : i32, near : f32, far : f32, depthBias : f32, normalBias : f32,
  shadowControls : vec4<f32>, shadowPosition : vec3<f32>, pixel : vec2<f32>,
) -> f32 {
  // Bevy fetch_point_shadow: bias the receiver in world space. The normal
  // offset is normalBias cube texels at this distance (the host pre-scales it
  // by the face texel angle), pushed toward the lit hemisphere so a
  // transmitting thin surface does not self-shadow its backlight; depthBias
  // shortens the light-axis distance in world units and never passes the
  // near plane.
  let toLight = lightPos - worldPos;
  let distanceToLight = length(toLight);
  let facing = select(-normal, normal, dot(normal, toLight) >= 0.0);
  let constantBias = shadowControls.y > 0.5;
  let offsetPos = worldPos + select(facing * (normalBias * distanceToLight), normal * normalBias, constantBias);
  // The atlas uses the shared CubeCamera face directions. The raster matrices
  // reflect clip-space X to preserve authored front-face winding, so sampling
  // must use the corresponding raw light-to-fragment direction.
  let fromLight = offsetPos - shadowPosition;
  let lightLocal = fromLight;
  // Reconstruct [0,1] NDC depth from the largest-axis distance, matching the
  // per-face perspective near / far of buildPointShadowMatrices:
  // z_ndc = near * (far - largest) / (largest * (far - near)).
  let absV = abs(fromLight);
  let largest = max(absV.x, max(absV.y, absV.z));
  if (constantBias && !(largest >= near && largest <= far)) { return 1.0; }
  let largestAxis = max(largest - select(depthBias, 0.0, constantBias), near);
  let denom = max(largestAxis * (far - near), 1e-6);
  let depthRef = clamp(near * (far - largestAxis) / denom, 0.0, 1.0) + select(0.0, depthBias, constantBias);
  var direction = lightLocal;
  if (shadowControls.w == 1.0) {
    let size = f32(textureDimensions(shadowAtlas).x);
    let ratio = lightLocal / max(largest, 1e-6);
    let snapped = (floor((ratio * 0.5 + vec3<f32>(0.5)) * size) + vec3<f32>(0.5)) / size * 2.0 - vec3<f32>(1.0);
    direction = select(snapped, ratio, abs(ratio) >= vec3<f32>(1.0));
  }
  let shadowFactor = sample_shadow_cube_vogel(
    shadowAtlas, shadowSampler, direction, shadowAtlasLayer, depthRef,
    select(shadowControls.x, 1.0, shadowControls.w == 1.0), pixel,
  );
  return mix(1.0, shadowFactor, shadowControls.z);
}
#endif

// Cone-restricted spot light: BRDF body * smoothstep cone factor.
// `cosInner` / `cosOuter` are pre-computed cosines (host-side
// degree -> cosine conversion in extract-frame; plan-strategy D-S2).
fn evalSpotLobes(
  lightPos            : vec3<f32>,
  lightDir            : vec3<f32>,
  colorTimesIntensity : vec3<f32>,
  cosInner            : f32,
  cosOuter            : f32,
  invRangeSquared     : f32,
  decay               : f32,
  worldPos            : vec3<f32>,
  normal              : vec3<f32>,
  viewDir             : vec3<f32>,
  baseColor           : vec3<f32>,
  metallic            : f32,
  alphaSq             : f32,
  F0                  : vec3<f32>,
  transmission        : vec3<f32>,
  ms                  : DirectSpecularView,
  useDirectDfgLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> DirectLobes {
  let toLight = lightPos - worldPos;
  let dSquared = max(dot(toLight, toLight), 1e-4);
  let l = toLight / sqrt(dSquared);
  let attenuation = evalDistanceAttenuation(dSquared, invRangeSquared, decay, 1e-4);
  let body = evalPunctualBodyLobes(
    l, colorTimesIntensity, attenuation,
    normal, viewDir, baseColor, metallic, alphaSq, F0, transmission,
    ms, useDirectDfgLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
  );
  let cone = evalSpotCone(cosInner, cosOuter, dot(l, -lightDir));
  return scaleDirectLobes(body, vec3<f32>(spotModifierProduct(1.0, 1.0, cone, 1.0, 1.0, 1.0)));
}

// feat-20260625-spot-light-shadow-mapping M3 / w15 (plan-strategy D-3 + D-4 +
// D-5). Shadow-modulated spot light: the unshadowed `evalSpot` result times a
// PCF shadow factor sampled from the spot's perspective depth-atlas tile.
//
// Mirrors `evalPointShadowed`'s "shadowed wrapper + upstream gate" pattern
// (research Finding B3): the caller gates on `shadowAtlasTile >= 0` so
// no-shadow / clipped / direction-degenerate spots (tile = -1, plan D-4) stay
// on the unshadowed `evalSpot` path.
//
// Depth-ref reconstruction is the standard perspective `splane.z / splane.w`
// non-linear depth (plan-strategy D-4, godot-point-spot-shadows wiki S3.4):
// store-side and sample-side share the SAME perspective `lightViewProj`, so the
// projection's non-linearity cancels and no near/far reconstruction is needed
// (unlike the point cube path's largest-axis projection).
//
// Atlas tiling: the host packs up to 4 spot shadows into a 2x2 grid of one
// `spotShadowDepth` texture (urp-pipeline.ts). Tile N occupies quadrant
// (col = N % 2, row = N / 2); the [0,1] light-clip UV is scaled to a 0.5x0.5
// sub-rect and offset to the tile origin. PCF taps stay inside the tile by
// scaling the texel step to the half-resolution sub-rect.
//
// OOB / NaN gate (research Finding F1, mirrors lighting-directional.wgsl): a
// degenerate `lightViewProj` (near-zero spot direction) yields NaN UVs; the
// `>= 0 && <= 1` form is false for NaN, so the fragment returns fully lit
// (shadowFactor = 1.0) instead of a hard-black artifact.
fn punctualTransmissionCorrection(toLight : vec3f, normal : vec3f, viewDir : vec3f,
    radiance : vec3f, invRangeSquared : f32, decay : f32, surfaceVisibility : f32,
    transmissionVisibility : f32, optical : f32) -> vec3f {
  let distanceSquared = max(dot(toLight, toLight), 1e-4);
  let l = toLight * inverseSqrt(distanceSquared);
  let nl = dot(normal, l);
  let vl = dot(viewDir, l);
  let attenuation = evalDistanceAttenuation(distanceSquared, invRangeSquared, decay, 1e-4);
  return (subsurfaceTransmission(nl, vl, optical) * transmissionVisibility -
    subsurfaceTransmission(nl, vl, 1.0) * surfaceVisibility) * radiance * attenuation;
}

fn evalSpotShadowedLobes(
  lightPos            : vec3<f32>,
  lightDir            : vec3<f32>,
  colorTimesIntensity : vec3<f32>,
  cosInner            : f32,
  cosOuter            : f32,
  invRangeSquared     : f32,
  decay               : f32,
  worldPos            : vec3<f32>,
  normal              : vec3<f32>,
  viewDir             : vec3<f32>,
  baseColor           : vec3<f32>,
  metallic            : f32,
  alphaSq             : f32,
  F0                  : vec3<f32>,
  transmission        : vec3<f32>,
  lightViewProj       : mat4x4<f32>,
  shadowAtlasTile     : i32,
  depthBias           : f32,
  normalBias          : f32,
  shadowControls      : vec4<f32>,
  shadowIntensity     : f32,
  pixel               : vec2<f32>,
  ms                  : DirectSpecularView,
  useDirectDfgLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> DirectLobes {
  let body = evalSpotLobes(
    lightPos, lightDir, colorTimesIntensity, cosInner, cosOuter, invRangeSquared, decay,
    worldPos, normal, viewDir, baseColor, metallic, alphaSq, F0, transmission,
    ms, useDirectDfgLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
  );

  // A zero body (outside range or cone, or back-facing without
  // transmission) stays zero under any shadow factor; skip the PCF taps.
  if (all(directLobesRadiance(body) == vec3<f32>(0.0))) { return body; }

  let surfaceVisibility = spotShadowVisibility(lightPos, worldPos, normal,
    lightViewProj, shadowAtlasTile, depthBias, normalBias, shadowControls, shadowIntensity, pixel);
  var result = scaleDirectLobes(body, vec3f(surfaceVisibility));
  if (subsurfaceMaterial.enabled && !subsurfaceMaterial.preintegrated) {
    let clip = lightViewProj * vec4f(worldPos, 1.0);
    let coord = clip.xyz / clip.w;
    if (clip.w > 0.0 && all(abs(coord.xy) <= vec2f(1.0)) && coord.z >= 0.0 && coord.z <= 1.0) {
      let wRow = vec3f(lightViewProj[0].w, lightViewProj[1].w, lightViewProj[2].w);
      let zRow = vec3f(lightViewProj[0].z, lightViewProj[1].z, lightViewProj[2].z);
      // Perspective reverse Z = farNdc + B / clip.w, even with a translated light.
      let farNdc = dot(zRow, wRow) / max(dot(wRow, wRow), 1e-8);
      let aspect = max(shadowControls.w, 1e-6);
      let toLight = lightPos - worldPos;
      let optical = filteredSubsurfaceShadow(spotShadowMap, coord.xy * vec2f(0.5, -0.5) + 0.5,
        min(vec2f(1.0), vec2f(aspect, 1.0/aspect)), shadowAtlasTile, coord.z,
        length(toLight) * 100.0, farNdc, true, subsurfaceMaterial.opacity);
      let visibility = mix(1.0, optical, saturate(shadowIntensity));
      let cone = evalSpotCone(cosInner, cosOuter, dot(normalize(toLight), -lightDir));
      result.radiance += punctualTransmissionCorrection(toLight, normal, viewDir, colorTimesIntensity * cone,
        invRangeSquared, decay, surfaceVisibility, visibility, optical);
    }
  }
  return result;
}

fn spotShadowVisibility(
  lightPos : vec3<f32>, worldPos : vec3<f32>, normal : vec3<f32>,
  lightViewProj : mat4x4<f32>, shadowAtlasTile : i32, depthBias : f32, normalBias : f32,
  shadowControls : vec4<f32>, shadowIntensity : f32, pixel : vec2<f32>,
) -> f32 {
  // normalBias is a world-space offset, independent of the shadow camera.
  // Fold the normal toward the light for transmitting back-lit surfaces.
  let facing = select(-normal, normal, dot(normal, lightPos - worldPos) >= 0.0);
  let receiver = worldPos + select(facing, normal, shadowControls.y > 0.5) * normalBias;
  let splane = lightViewProj * vec4<f32>(receiver, 1.0);
  return spotShadowVisibilityAtClip(splane, shadowAtlasTile, depthBias, shadowControls, shadowIntensity, pixel);
}

fn spotShadowVisibilityAtClip(
  splane : vec4<f32>, shadowAtlasTile : i32, depthBias : f32,
  shadowControls : vec4<f32>, shadowIntensity : f32, pixel : vec2<f32>,
) -> f32 {
  let invW = select(1.0 / splane.w, 0.0, abs(splane.w) < 1e-6);
  let clipUv = splane.xy * invW * vec2<f32>(0.5, -0.5) + 0.5;
  let depthRef = splane.z * invW;
  // OOB / NaN gate: outside the light frustum (or NaN from a degenerate matrix)
  // returns fully lit. Mirrors the directional `>= 0 && <= 1` NaN-safe form.
  if (!(clipUv.x >= 0.0 && clipUv.x <= 1.0 && clipUv.y >= 0.0 && clipUv.y <= 1.0 && depthRef >= 0.0 && depthRef <= 1.0)) {
    return 1.0;
  }

  // Each shadow-casting spot owns layer `shadowAtlasTile` of the array. The
  // texel size is read only by the filters that use it (soft and PCF).

  let aspect = max(shadowControls.w, 0.000001);
  let viewportScale = vec2<f32>(min(1.0, aspect), min(1.0, 1.0 / aspect));
  let uv = clipUv * viewportScale;
  var shadowFactor = 1.0;
  if (shadowControls.z == 1.0) {
    shadowFactor = sample_shadow_2d_nearest(spotShadowMap, shadowSampler, uv, shadowAtlasTile, depthRef + depthBias, viewportScale);
  } else if (shadowControls.z == 7.0) {
    let texel = vec2<f32>(1.0, 1.0) / vec2<f32>(textureDimensions(spotShadowMap, 0));
    shadowFactor = sample_shadow_2d_soft(spotShadowMap, shadowSampler, uv, shadowAtlasTile, texel, depthRef + depthBias, viewportScale);
  } else {
    let texel = vec2<f32>(1.0, 1.0) / vec2<f32>(textureDimensions(spotShadowMap, 0));
    shadowFactor = sample_shadow_2d_punctual(
      spotShadowMap, shadowSampler, uv, shadowAtlasTile, texel * vec2<f32>(1.0, 1.0 / aspect), depthRef + depthBias,
      shadowControls.x, pixel, viewportScale,
    );
  }
  // Three's SpotLight.shadow.intensity is the opacity of the shadow, not a
  // multiplier on the light's candela radiance. A value of 1 keeps the
  // sampled visibility fully opaque; 0 leaves the unshadowed body intact.
  return mix(1.0, shadowFactor, clamp(shadowIntensity, 0.0, 1.0));
}


fn evalDirectionalSlot(
  lightDir            : vec3<f32>,
  colorTimesIntensity : vec3<f32>,
  normal              : vec3<f32>,
  viewDir             : vec3<f32>,
  baseColor           : vec3<f32>,
  metallic            : f32,
  alphaSq             : f32,
  F0                  : vec3<f32>,
  transmission        : vec3<f32>,
  ms                  : DirectSpecularView,
  useDirectDfgLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> vec3<f32> {
  return directLobesRadiance(evalDirectionalSlotLobes(lightDir, colorTimesIntensity, normal, viewDir, baseColor, metallic, alphaSq, F0, transmission, ms, useDirectDfgLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
));
}


fn evalPoint(
  lightPos            : vec3<f32>,
  colorTimesIntensity : vec3<f32>,
  invRangeSquared     : f32,
  decay               : f32,
  worldPos            : vec3<f32>,
  normal              : vec3<f32>,
  viewDir             : vec3<f32>,
  baseColor           : vec3<f32>,
  metallic            : f32,
  alphaSq             : f32,
  F0                  : vec3<f32>,
  transmission        : vec3<f32>,
  ms                  : DirectSpecularView,
  useDirectDfgLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> vec3<f32> {
  return directLobesRadiance(evalPointLobes(lightPos, colorTimesIntensity, invRangeSquared, decay, worldPos, normal, viewDir, baseColor, metallic, alphaSq, F0, transmission, ms, useDirectDfgLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
));
}

#ifdef POINT_SHADOW_AVAILABLE

fn evalPointShadowed(
  lightPos            : vec3<f32>,
  colorTimesIntensity : vec3<f32>,
  invRangeSquared     : f32,
  decay               : f32,
  worldPos            : vec3<f32>,
  normal              : vec3<f32>,
  viewDir             : vec3<f32>,
  baseColor           : vec3<f32>,
  metallic            : f32,
  alphaSq             : f32,
  F0                  : vec3<f32>,
  transmission        : vec3<f32>,
  shadowAtlasLayer    : i32,
  near                : f32,
  far                 : f32,
  depthBias           : f32,
  normalBias          : f32,
  shadowControls      : vec4<f32>,
  shadowPosition      : vec3<f32>,
  pixel               : vec2<f32>,
  ms                  : DirectSpecularView,
  useDirectDfgLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> vec3<f32> {
  return directLobesRadiance(evalPointShadowedLobes(lightPos, colorTimesIntensity, invRangeSquared, decay, worldPos, normal, viewDir, baseColor, metallic, alphaSq, F0, transmission, shadowAtlasLayer, near, far, depthBias, normalBias, shadowControls, shadowPosition, pixel, ms, useDirectDfgLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
));
}
#endif


fn evalSpot(
  lightPos            : vec3<f32>,
  lightDir            : vec3<f32>,
  colorTimesIntensity : vec3<f32>,
  cosInner            : f32,
  cosOuter            : f32,
  invRangeSquared     : f32,
  decay               : f32,
  worldPos            : vec3<f32>,
  normal              : vec3<f32>,
  viewDir             : vec3<f32>,
  baseColor           : vec3<f32>,
  metallic            : f32,
  alphaSq             : f32,
  F0                  : vec3<f32>,
  transmission        : vec3<f32>,
  ms                  : DirectSpecularView,
  useDirectDfgLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> vec3<f32> {
  return directLobesRadiance(evalSpotLobes(lightPos, lightDir, colorTimesIntensity, cosInner, cosOuter, invRangeSquared, decay, worldPos, normal, viewDir, baseColor, metallic, alphaSq, F0, transmission, ms, useDirectDfgLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
));
}


fn evalSpotShadowed(
  lightPos            : vec3<f32>,
  lightDir            : vec3<f32>,
  colorTimesIntensity : vec3<f32>,
  cosInner            : f32,
  cosOuter            : f32,
  invRangeSquared     : f32,
  decay               : f32,
  worldPos            : vec3<f32>,
  normal              : vec3<f32>,
  viewDir             : vec3<f32>,
  baseColor           : vec3<f32>,
  metallic            : f32,
  alphaSq             : f32,
  F0                  : vec3<f32>,
  transmission        : vec3<f32>,
  lightViewProj       : mat4x4<f32>,
  shadowAtlasTile     : i32,
  depthBias           : f32,
  normalBias          : f32,
  shadowControls      : vec4<f32>,
  shadowIntensity     : f32,
  pixel               : vec2<f32>,
  ms                  : DirectSpecularView,
  useDirectDfgLut: bool,
#ifdef DIRECT_DFG_LUT_AVAILABLE
  directDfgLut: texture_2d<f32>, directDfgSampler: sampler,
#endif
) -> vec3<f32> {
  return directLobesRadiance(evalSpotShadowedLobes(lightPos, lightDir, colorTimesIntensity, cosInner, cosOuter, invRangeSquared, decay, worldPos, normal, viewDir, baseColor, metallic, alphaSq, F0, transmission, lightViewProj, shadowAtlasTile, depthBias, normalBias, shadowControls, shadowIntensity, pixel, ms, useDirectDfgLut,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    directDfgLut, directDfgSampler,
#endif
));
}
