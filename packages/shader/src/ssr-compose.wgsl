#define_import_path forgeax_ssr::compose
#import forgeax_pbr::gbuffer::{loadStandardNormalRoughness, loadStandardSceneSurfaceValid, loadCompactGBufferRoughness, encodeStandardNormalRoughness}

struct ComposeVertex {
  @builtin(position) position : vec4<f32>,
};

@group(0) @binding(0) var radiance : texture_2d<f32>;
@group(0) @binding(1) var fallback : texture_2d<f32>;
@group(0) @binding(2) var response : texture_2d<f32>;
@group(0) @binding(3) var normalRoughness : texture_2d<u32>;
@group(0) @binding(7) var defaultGBufferB : texture_2d<u32>;
@group(0) @binding(8) var forwardReflectionSurface : texture_2d<f32>;
@group(0) @binding(4) var radianceSampler : sampler;
#import forgeax_view::common::{View, screenSpaceReflectionRoughnessFade}
@group(0) @binding(5) var<uniform> view : View;
@id(64008) override ssrComposeEnvironment : bool = false;

fn ssrComposeVertex(index : u32) -> ComposeVertex {
  let x = select(-1.0, 3.0, index == 1u);
  let y = select(-1.0, 3.0, index == 2u);
  return ComposeVertex(vec4<f32>(x, y, 0.0, 1.0));
}

@vertex fn vs_pack_forward_surface(@builtin(vertex_index) index : u32) -> ComposeVertex {
  return ssrComposeVertex(index);
}

@fragment fn fs_pack_forward_surface(in : ComposeVertex) -> @location(0) u32 {
  let surface = textureLoad(forwardReflectionSurface, vec2<i32>(in.position.xy), 0);
  if (dot(surface.xyz, surface.xyz) <= 1e-10) { return 0u; }
  return encodeStandardNormalRoughness(normalize(surface.xyz), surface.w);
}

#if PORTABLE_FRAGMENT
@group(0) @binding(6) var<uniform> reflectionMipCount : vec4<u32>;
#endif
fn ssrRadianceLevelCount() -> u32 {
#if PORTABLE_FRAGMENT
  return max(reflectionMipCount.x, 1u);
#else
  return textureNumLevels(radiance);
#endif
}

fn ssrReflectionLod(roughness : f32) -> f32 {
  return roughness * roughness * f32(ssrRadianceLevelCount() - 1u);
}

fn sampleRoughSsr(uv : vec2<f32>, roughness : f32) -> vec4<f32> {
  let lod = ssrReflectionLod(roughness);
  // The presentation pyramid is premultiplied by confidence, so hardware
  // bilinear/trilinear filtering preserves coverage without the four manual
  // loads previously needed for every low-LOD sample.
  return textureSampleLevel(radiance, radianceSampler, uv, lod);
}

// Unreal SSRTReflections.usf: OutColor.rgb *= rcp(1 - Luminance(OutColor.rgb)),
// the inverse of the trace's per-ray ssrLuminanceWeight. Weighted luminance is
// below one by construction; the floor is only the largest FP16 value below one
// (1 - 2^-11), so the divide stays representable rather than clamping radiance.
fn ssrLuminanceUnweight(rgb : vec3<f32>) -> vec3<f32> {
  let luminance = max(0.0, dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722)));
  return rgb / max(1.0 - luminance, 0.00048828125);
}

fn evaluateSsrCompose(in : ComposeVertex, context : texture_2d<u32>, compact : bool) -> vec4<f32> {
  let pixel = vec2<i32>(in.position.xy);
  // Fragment position already names the full-resolution pixel center.
  let uv = in.position.xy / vec2<f32>(textureDimensions(fallback, 0));
  if (!loadStandardSceneSurfaceValid(normalRoughness, pixel)) { return vec4<f32>(0.0); }
  var receiverRoughness = loadStandardNormalRoughness(normalRoughness, pixel).w;
  if (compact) { receiverRoughness = loadCompactGBufferRoughness(context, pixel); }
  let environment = textureLoad(fallback, pixel, 0);
  let roughnessLimit = clamp(view.ssrParams.z, 0.0, 1.0);
  if (!(view.ssrParams.w > 0.5 && view.ssrParams.w < 3.402823e+38) ||
      !(receiverRoughness >= 0.0 && receiverRoughness < roughnessLimit) || environment.a <= 0.0) {
    return vec4f(select(vec3f(0.0), environment.rgb, ssrComposeEnvironment), 0.0);
  }
  let roughness = clamp(receiverRoughness, 0.04, 1.0);
  let lod = ssrReflectionLod(roughness);
  // Temporal resolve publishes on the same full-resolution raster lattice.
  let radiancePixel = min(vec2<i32>(uv * vec2<f32>(textureDimensions(radiance, 0))), vec2<i32>(textureDimensions(radiance, 0)) - vec2<i32>(1));
  var base = textureLoad(radiance, radiancePixel, 0);
  if (ssrRadianceLevelCount() == 1u && view.ssrQuality.w > 0.0) {
    base = ssrSpatialTrace(radiancePixel, loadStandardNormalRoughness(normalRoughness, pixel).xyz, receiverRoughness < 0.1);
  }
  var filtered = base;
  if (lod < 1.0) {
    // Preserve the exact receiver sample at the sharp end and transition
    // continuously into the confidence-premultiplied roughness pyramid.
    if (ssrRadianceLevelCount() > 1u) {
      filtered = mix(base, textureSampleLevel(radiance, radianceSampler, uv, 1.0), lod);
    }
  } else {
    filtered = sampleRoughSsr(uv, roughness);
  }
  // A one-level view carries the trace's straight radiance. A filter
  // pyramid, when supplied, stores confidence-weighted radiance.
  let weighted = filtered.rgb / select(1.0, max(filtered.a, 1e-6), ssrRadianceLevelCount() > 1u);
  // Undo the trace's per-ray 1 / (1 + luminance) weight after every filter.
  let sample = vec4<f32>(ssrLuminanceUnweight(weighted), filtered.a);
  let materialResponse = textureLoad(response, pixel, 0).rgb;
  // Receiver admission is independent of the central mirror ray. A rough
  // lobe can contain a visible wall even when that one ray misses its edge.
  // Preserve the current material's cutoff instead of borrowing a neighbor's
  // roughness policy from the filtered reflection pyramid.
  let receiverConfidence = screenSpaceReflectionRoughnessFade(receiverRoughness, roughnessLimit, view.ssrQuality.w > 0.0);
  let confidence = clamp(min(receiverConfidence, sample.a), 0.0, 1.0) * environment.a;
  let screenSpecular = sample.rgb * materialResponse;
  let specular = select(confidence * (screenSpecular - environment.rgb),
    mix(environment.rgb, screenSpecular, confidence), ssrComposeEnvironment);
  return vec4f(specular, 0.0);
}

// The single-level trace is one stochastic sample per pixel: where a
// reflection ends, hit or miss follows the pixel's interleaved-gradient step
// offset, a binary pattern whose temporal mean is right but whose per-frame
// contrast the main temporal filter rejects as shading change. FidelityFX
// SSSR resolves its trace spatially before the temporal pass
// (ffx_sssr_resolve_spatial); likewise a 3x3 tent over receivers on the same
// surface (normal agreement) turns the pattern into fractional confidence.
// Mirror receivers keep their own hit radiance, so a sharp reflection is not
// blurred; a missed centre and rough receivers take the confidence-weighted
// radiance of the footprint.
fn ssrSpatialTrace(pixel : vec2<i32>, normal : vec3<f32>, mirror : bool) -> vec4<f32> {
  let size = vec2<i32>(textureDimensions(radiance, 0));
  let fullSize = vec2<f32>(textureDimensions(normalRoughness, 0));
  let center = textureLoad(radiance, pixel, 0);
  var sum = vec4<f32>(0.0);
  var weights = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let tap = clamp(pixel + vec2<i32>(x, y), vec2<i32>(0), size - vec2<i32>(1));
      let receiver = min(vec2<i32>((vec2<f32>(tap) + vec2<f32>(0.5)) * fullSize / vec2<f32>(size)),
        vec2<i32>(fullSize) - vec2<i32>(1));
      if (!loadStandardSceneSurfaceValid(normalRoughness, receiver)) { continue; }
      let agreement = max(dot(loadStandardNormalRoughness(normalRoughness, receiver).xyz, normal), 0.0);
      let weight = select(0.5, 1.0, x == 0) * select(0.5, 1.0, y == 0) * pow(agreement, 32.0);
      let sample = textureLoad(radiance, tap, 0);
      let coverage = clamp(sample.a, 0.0, 1.0);
      sum += vec4<f32>(sample.rgb * coverage, coverage) * weight;
      weights += weight;
    }
  }
  let confidence = sum.a / max(weights, 1e-6);
  let rgb = select(sum.rgb / max(sum.a, 1e-6), center.rgb, mirror && center.a > 0.0);
  return vec4<f32>(rgb, confidence);
}

#if PORTABLE_FRAGMENT
@vertex fn vs_ssr_compose_fragment(@builtin(vertex_index) index : u32) -> ComposeVertex { return ssrComposeVertex(index); }
@fragment fn fs_ssr_compose_fragment(in : ComposeVertex) -> @location(0) vec4<f32> { return evaluateSsrCompose(in, normalRoughness, false); }
@fragment fn fs_ssr_compose_fragment_compact(in : ComposeVertex) -> @location(0) vec4<f32> { return evaluateSsrCompose(in, defaultGBufferB, true); }
#else
@vertex fn vs_ssr_compose(@builtin(vertex_index) index : u32) -> ComposeVertex { return ssrComposeVertex(index); }
@fragment fn fs_ssr_compose(in : ComposeVertex) -> @location(0) vec4<f32> { return evaluateSsrCompose(in, normalRoughness, false); }
@fragment fn fs_ssr_compose_compact(in : ComposeVertex) -> @location(0) vec4<f32> { return evaluateSsrCompose(in, defaultGBufferB, true); }
#endif
