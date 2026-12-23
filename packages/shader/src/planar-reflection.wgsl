#define_import_path forgeax_pbr::planar_reflection

struct PlanarReflectionUniform {
  viewProjection : mat4x4<f32>,
  plane : vec4<f32>,
  // Active capture, distortion radius, sampled mip count.
  capture : vec4<f32>,
  // Distance scale and bias, angle cosine scale and bias.
  receiverFade : vec4<f32>,
};

// Standalone and unspecialized passes inspect the live capture uniforms.
fn skip_scene_captures() -> bool { return false; }

// Upper bound of capture taps along a glossy lobe's major axis, and the
// lobe half-span they cover in units of 2 alpha (89% of its marginal).
const PLANAR_GLOSSY_MAX_TAPS : u32 = 12u;
const PLANAR_GLOSSY_SPAN : f32 = 2.0;

// Capture uv offset (without the 0.5 bias) of the direction `direction` seen
// from the mirrored eye: where content at infinity along that ray lands.
fn planarDirectionUv(planar : PlanarReflectionUniform, direction : vec3<f32>) -> vec3<f32> {
  let clip = planar.viewProjection * vec4<f32>(direction, 0.0);
  return vec3<f32>(clip.xy / max(clip.w, 1e-6) * vec2<f32>(0.5, -0.5), clip.w);
}

// GGX-shaped glossy blur of the capture (Stachowiak 2015's reflected GGX lobe,
// filtered the way hardware anisotropic filtering does). For slope-space GGX the
// reflected direction of a microfacet slope m moves by 2 m in the plane of
// incidence and by 2 m N.V across it, so the reflected lobe is 1 / N.V times
// longer toward the normal than across: at a grazing view a bright object
// reflects as a streak toward the viewer. The minor axis picks the capture mip
// (its half-maximum width, 3.06 alpha N.V); taps along the major axis span
// x = offset / 2 alpha in [-2, 2] evenly, weighted by the lobe's marginal
// (1 + x^2)^(-3/2), within 1.25 mip footprints of each other so the image
// stays continuous, at most PLANAR_GLOSSY_MAX_TAPS. Offsets are
// angles at the receiver mapped through the capture projection for content at
// infinity, so near content blurs as if far. A lobe no longer than 1.25
// footprints takes one tap; a roughness at or below the 0.04 floor takes the
// mirror tap without projecting the lobe. A capture without mips cannot filter
// the minor axis (sparse level-0 taps would ghost), so it keeps the mirror tap
// and the receiver's roughness fade, as before glossy filtering.
fn samplePlanarGlossy(planar : PlanarReflectionUniform, reflection : texture_2d<f32>,
  linearSampler : sampler, lookup : vec2<f32>, normal : vec3<f32>, toEye : vec3<f32>,
  roughness : f32) -> vec4<f32> {
  // Match the 0.045 PBR roughness floor (alpha 0.002025) continuously so Forward,
  // Deferred, and Composite all reach exact mirror LOD 0 smoothly without snapping.
  let alpha = max(roughness * roughness - 0.002025, 0.0);
  if (alpha <= 0.0 || planar.capture.z <= 1.0) {
    return textureSampleLevel(reflection, linearSampler, lookup, 0.0);
  }
  let r = reflect(-toEye, normal);
  let center = planarDirectionUv(planar, r);
  // A direction behind the mirrored eye (or an orthographic capture) has no
  // angular footprint; keep the isotropic roughness mip.
  if (center.z <= 1e-6) {
    return textureSampleLevel(reflection, linearSampler, lookup, roughness * (planar.capture.z - 1.0));
  }
  var inPlane = normal - r * dot(normal, r);
  if (dot(inPlane, inPlane) < 1e-8) {
    inPlane = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 0.0, 1.0), abs(r.x) > 0.9);
    inPlane = inPlane - r * dot(inPlane, r);
  }
  let major = normalize(inPlane);
  let minor = cross(r, major);
  let size = vec2<f32>(textureDimensions(reflection, 0));
  // Capture uv per radian along each lobe axis (finite difference over 0.01 rad).
  var majorUv = (planarDirectionUv(planar, normalize(r + 0.01 * major)).xy - center.xy) * 100.0;
  let majorUvLen = length(majorUv);
  if (majorUvLen > 2.5) {
    majorUv = majorUv * (2.5 / majorUvLen);
  }
  let minorUv = (planarDirectionUv(planar, normalize(r + 0.01 * minor)).xy - center.xy) * 100.0;
  let nDotV = clamp(dot(normal, toEye), 1e-3, 1.0);
  // Texels per unit of x = offset / alpha along the major axis, and the
  // half-maximum full width across it (1.53 * alpha * N.V). Using the GGX
  // half-angle scale `alpha` keeps glossy surfaces (roughness 0.12..0.38)
  // softly blurred with crisp grazing streaks instead of over-blurring into
  // low-resolution mip soup.
  let unit = alpha * length(majorUv * size);
  let minorTexels = 1.53 * alpha * nDotV * length(minorUv * size);
  let span = 2.0 * PLANAR_GLOSSY_SPAN * unit;
  // Taps sit at most 1.25 mip footprints apart; like a hardware anisotropy
  // limit, a lobe longer than the taps cover widens its mip instead.
  let footprint = max(max(minorTexels, span / (1.25 * f32(PLANAR_GLOSSY_MAX_TAPS - 1u))), 1.0);
  let steps = min(ceil(span / (1.25 * footprint)), f32(PLANAR_GLOSSY_MAX_TAPS - 1u));
  // Cap glossy mip sampling above the degenerate 4x2..1x1 tail so off-horizon
  // sky/clipped texels cannot bleed across the entire planar reflection capture.
  let maxGlossyLod = select(
    max(planar.capture.z - 1.0, 0.0),
    max(planar.capture.z - 4.0, 0.0),
    planar.capture.z >= 5.0,
  );
  let lod = min(log2(footprint), maxGlossyLod);
  if (steps < 2.0) { return textureSampleLevel(reflection, linearSampler, lookup, lod); }
  var sum = vec4<f32>(0.0);
  var total = 0.0;
  for (var tap = 0.0; tap <= steps; tap += 1.0) {
    let x = PLANAR_GLOSSY_SPAN * (2.0 * tap / steps - 1.0);
    let weight = pow(1.0 + x * x, -1.5);
    // A tap past the capture edge clamps to it, as the mirror lookup does, so
    // the lobe keeps the capture's coverage instead of mixing in the sky.
    let uv = saturate(lookup + majorUv * (alpha * x));
    total += weight;
    sum += textureSampleLevel(reflection, linearSampler, uv, lod) * weight;
  }
  return sum / total;
}

// Returns premultiplied radiance and capture coverage for environment blending.
fn samplePlanarReflection(planar : PlanarReflectionUniform, reflection : texture_2d<f32>,
  linearSampler : sampler, position : vec3<f32>, normal : vec3<f32>, toEye : vec3<f32>,
  roughness : f32) -> vec4<f32> {
  if (skip_scene_captures()) { return vec4<f32>(0.0); }
  if (planar.capture.x == 0.0) { return vec4<f32>(0.0); }
  let distance = abs(dot(planar.plane, vec4<f32>(position, 1.0)));
  let distanceFade = 1.0 - saturate(distance * planar.receiverFade.x + planar.receiverFade.y);
  let angleFade = saturate(dot(normal, planar.plane.xyz) * planar.receiverFade.z + planar.receiverFade.w);
  let mipped = planar.capture.z > 1.0;
  // Unmipped captures fade out by roughness 0.30 (mirror-only); mipped captures
  // retain full glossy reflections through frosted/veined surfaces (0.04..0.55)
  // and smoothly hand off to 360-degree IBL/probes as roughness approaches matte.
  let mippedFade = 1.0 - smoothstep(0.55, 0.92, roughness);
  let roughnessFade = select(1.0 - saturate((roughness - 0.2) * 10.0), mippedFade, mipped);
  let weight = distanceFade * angleFade * roughnessFade;
  if (weight <= 0.0) { return vec4<f32>(0.0); }

  // Approximate the intersection by projecting the reflected ray at the
  // authored sphere radius in the capture's mirrored camera space (UE 5.9
  // PlanarReflectionShared.ush:37-51). Smoothstep the normal-tilt quantization
  // guard just above 10-bit G-Buffer `(0,1,0)` quantization error (`~1.91e-6`)
  // so flat Deferred mirrors remain jitter-free while subtle water ripples
  // perturb the reflection smoothly without a binary cliff.
  var hasLookup = false;
  var lookup = vec2<f32>(0.5);
  let normalTiltSq = dot(normal - planar.plane.xyz, normal - planar.plane.xyz);
  let tiltBlend = smoothstep(2.0e-6, 1.0e-5, normalTiltSq);
  let effDistortion = planar.capture.y * tiltBlend;
  if (effDistortion > 0.0) {
    let probe = planar.viewProjection *
      vec4<f32>(position + reflect(-toEye, normal) * effDistortion, 1.0);
    if (probe.w > 0.0) {
      lookup = probe.xy / probe.w * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
      hasLookup = true;
    }
  }
  if (!hasLookup) {
    let clip = planar.viewProjection * vec4<f32>(position, 1.0);
    if (clip.w <= 0.0) { return vec4<f32>(0.0); }
    lookup = clip.xy / clip.w * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
  }
  // Smoothly feather capture coverage to 0 across a 3% border inside [0, 1] and
  // return 0 outside bounds so off-frustum rays fall back cleanly to SSR,
  // ReflectionProbe, or Skylight IBL instead of stretching edge texels.
  let edgeDist = min(min(lookup.x, 1.0 - lookup.x), min(lookup.y, 1.0 - lookup.y));
  let edgeFade = smoothstep(0.0, 0.03, edgeDist);
  if (edgeFade <= 0.0) { return vec4<f32>(0.0); }
  let rawReflected = samplePlanarGlossy(planar, reflection, linearSampler,
    lookup, normal, toEye, saturate(roughness));
  let reflected = select(vec4<f32>(0.0), max(rawReflected, vec4<f32>(0.0)), rawReflected.a > 1e-4);
  return vec4<f32>(reflected.rgb, saturate(reflected.a)) * (weight * edgeFade);
}

