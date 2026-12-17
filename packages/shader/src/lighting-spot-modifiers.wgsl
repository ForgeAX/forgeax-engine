#define_import_path forgeax_pbr::lighting_spot_modifiers

#ifdef EXTENDED_LIGHTING_AVAILABLE
#import forgeax_view::common::{spotModifierSampler, cookieTexture, cookieMatrices}
#endif
#import forgeax_pbr::lighting_ies_profile::{sampleIesProfile}

// DirectLightSlot.metadata.y carries this marker for the SpotLight projector
// path. A marked spot samples the shared array with its lightViewProj in the
// punctual owner, so the Cookie projection
// below must not modulate it a second time.
const PROJECTOR_FLAG: u32 = 0x40000000u;

fn spotModifierLocalDirection(outgoing: vec3<f32>, lightDir: vec3<f32>, rollDeg: f32) -> vec3<f32> {
  let forward = normalize(lightDir);
  let referenceUp = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(0.0, 0.0, 1.0), abs(forward.y) > 0.999);
  let right = normalize(cross(forward, referenceUp));
  let up = normalize(cross(right, forward));
  let x = dot(outgoing, right);
  let y = dot(outgoing, up);
  let roll = rollDeg * 0.01745329252;
  let c = cos(roll);
  let s = sin(roll);
  return vec3<f32>(x * c - y * s, x * s + y * c, dot(outgoing, forward));
}

fn sampleSpotCookieTexture(
  cookies: texture_2d_array<f32>,
  linearSampler: sampler,
  localDirection: vec3<f32>,
  cosOuter: f32,
  aspectCorrection: f32,
  slice: u32,
) -> vec3<f32> {
  if (localDirection.z <= 0.0) { return vec3<f32>(0.0); }
  let sinOuter = sqrt(max(1.0 - cosOuter * cosOuter, 0.0));
  let tanOuter = sinOuter / max(cosOuter, 0.0001);
  let plane = localDirection.xy / localDirection.z * vec2<f32>(aspectCorrection, 1.0);
  let uv = vec2<f32>(0.5) + plane / tanOuter * 0.5;
  if (any(uv < vec2<f32>(0.0)) || any(uv > vec2<f32>(1.0))) {
    return vec3<f32>(0.0);
  }
  let color = textureSampleLevel(cookies, linearSampler, uv, slice, 0.0);
  return max(color.rgb * color.a, vec3<f32>(0.0));
}

// Shared Spot modifier composition. Identity defaults preserve the ordinary
// punctual path when an extension resource is absent.
fn spotModifierProduct(
  brdf   : f32,
  range  : f32,
  cone   : f32,
  ies    : f32,
  cookie : f32,
  shadow : f32,
) -> f32 {
  return brdf * range * cone * ies * cookie * shadow;
}

// Shared IES/Cookie projection owner. The light direction is the authored
// outgoing axis (light -> scene), matching evalSpot's `dot(L, -lightDir)`.
// Cookie matrices carry only source-texture aspect correction; keeping the
// cone term here allows a Cookie slice to be shared by Spots with different
// outer cones.
fn spotModifierFactors(
  lightPos : vec3<f32>,
  lightDir : vec3<f32>,
  cosOuter : f32,
  worldPos : vec3<f32>,
  rollDeg : f32,
  metadata : vec4<u32>,
) -> vec4<f32> {
#ifdef EXTENDED_LIGHTING_AVAILABLE
  // Per-light constant gate before the per-pixel basis and roll trig: a spot
  // without an IES slice and without a Cookie the projector does not own
  // returns the identity both branches below would leave untouched.
  let cookieSelected = metadata.w != 0xffffffffu &&
    (metadata.y == 0xffffffffu || (metadata.y & PROJECTOR_FLAG) == 0u);
  if (metadata.z == 0xffffffffu && !cookieSelected) {
    return vec4<f32>(1.0);
  }
  let toSurface = worldPos - lightPos;
  let distanceToSurface = length(toSurface);
  var ies = 1.0;
  var cookie = vec3<f32>(1.0);
  if (distanceToSurface <= 0.000001) {
    return vec4<f32>(ies, cookie);
  }

  let direction = spotModifierLocalDirection(toSurface / distanceToSurface, lightDir, rollDeg);
  if (metadata.z != 0xffffffffu) {
    ies = sampleIesProfile(direction, metadata.z);
  }

  // The shadow lane uses 0xffffffff as its no-shadow sentinel. That value
  // contains PROJECTOR_FLAG bits, so test the sentinel before interpreting
  // the lane as a projector marker; otherwise every non-shadow Cookie spot
  // silently takes the projector exclusion path.
  if (cookieSelected) {
    cookie = sampleSpotCookieTexture(
      cookieTexture, spotModifierSampler, direction, cosOuter, cookieMatrices[metadata.w][0].x, metadata.w,
    );
  }
  return vec4<f32>(ies, cookie);
#else
  return vec4<f32>(1.0);
#endif
}
