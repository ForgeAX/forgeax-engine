#define_import_path forgeax_standard::subsurface_diffusion
#import forgeax_pbr::gbuffer::{decodeStandardGBufferNormal, standardGBufferValid, standardSubsurfaceActive, usesDefaultGBuffer, compactGBufferSubsurfaceProfile, decodeCompactBaseColor, decodeStandardReflectance, STANDARD_GBUFFER_SUBSURFACE_BIT}

@group(0) @binding(0) var diffuse : texture_2d<f32>;
@group(0) @binding(1) var profiles : texture_2d<u32>;
@group(0) @binding(2) var normals : texture_2d<u32>;
@group(0) @binding(3) var depth : texture_depth_2d;
struct DiffusionParams {
  projection : vec4<f32>, // near, far, orthographic, radial strata per channel
  scale : vec4<f32>, // projected pixels per millimetre at unit depth (xy)
  compactProfiles : array<vec4<u32>, 4>,
};
@group(0) @binding(4) var<uniform> params : DiffusionParams;
@group(0) @binding(5) var pigment : texture_2d<u32>;
@group(0) @binding(16) var materialModel : texture_2d<u32>;

fn distanceFromDepth(d : f32) -> f32 {
  let n = params.projection.x;
  let f = params.projection.y;
  return select(n / max(d + (1.0 - d) * n / f, 1e-7), f - d * (f - n), params.projection.z > 0.5);
}

fn inside(pixel : vec2<i32>, dims : vec2<i32>) -> bool {
  return all(pixel >= vec2<i32>(0)) && all(pixel < dims);
}

struct Surface {
  normal : vec3<f32>,
  distance : f32,
  profile : u32,
};

fn readSurface(pixel : vec2<i32>) -> Surface {
  let words = textureLoad(profiles, pixel, 0).rg;
  var profile = words.g;
  if (usesDefaultGBuffer()) {
    if (!compactGBufferSubsurfaceProfile(textureLoad(materialModel, pixel, 0).r)) { return Surface(vec3f(0.0), 0.0, 0u); }
    let id = words.r & 255u;
    if (id == 0u || id > 16u) { return Surface(vec3<f32>(0.0), 0.0, 0u); }
    let index = id - 1u;
    profile = params.compactProfiles[index >> 2u][index & 3u] | (words.r & 0xff000000u);
  }
  if (!standardSubsurfaceActive(profile)) { return Surface(vec3<f32>(0.0), 0.0, 0u); }
  let packed = textureLoad(normals, pixel, 0).rg;
  if (!usesDefaultGBuffer() && (packed.y & STANDARD_GBUFFER_SUBSURFACE_BIT) != 0u) { return Surface(vec3f(0.0), 0.0, 0u); }
  let d = textureLoad(depth, pixel, 0);
  if (!select(standardGBufferValid(packed), packed.x != 0u, usesDefaultGBuffer()) || d <= 0.0) { return Surface(vec3<f32>(0.0), 0.0, 0u); }
  return Surface(decodeStandardGBufferNormal(packed).xyz, distanceFromDepth(d), profile);
}

// Compact lighting stores the validated row beside its irradiance. Shape
// equality is independent of the per-pixel mask and also permits aliased rows.
fn compactTapKey(row : f32) -> u32 {
  let id = u32(row);
  if (id == 0u || id > 16u) { return 0u; }
  let i = id - 1u;
  return params.compactProfiles[i >> 2u][i & 3u] & 0xffffffu;
}

fn tapSurface(pixel : vec2i, key : u32, light : vec4f) -> Surface {
  if (!usesDefaultGBuffer()) { return readSurface(pixel); }
  if (compactTapKey(light.a) != key) { return Surface(vec3f(0), 0.0, 0u); }
  let normal = textureLoad(normals, pixel, 0).rg;
  return Surface(decodeStandardGBufferNormal(normal).xyz,
    distanceFromDepth(textureLoad(depth, pixel, 0)), key);
}

fn stepKey(pixel : vec2i) -> u32 {
  if (usesDefaultGBuffer()) { return compactTapKey(textureLoad(diffuse, pixel, 0).a); }
  return readSurface(pixel).profile & 0xffffffu;
}

@vertex
fn vs_subsurface(@builtin(vertex_index) index : u32) -> @builtin(position) vec4<f32> {
  return vec4<f32>(select(-1.0, 3.0, index == 1u), select(-1.0, 3.0, index == 2u), 0.0, 1.0);
}


// Midpoint quantiles of 1 - exp(-x)/4 - 3*exp(-x/3)/4.
fn quantile(i: u32, rings: u32) -> f32 {
  if (rings == 4u) { return array<f32,4>(0.2730872, 1.0161862, 2.2892896, 5.4024345)[i]; }
  return array<f32,8>(0.1304750, 0.4299372, 0.7976268, 1.2651037, 1.8883145, 2.7792396, 4.2183599, 7.4616245)[i];
}

// Radial probability density of normalized Burley diffusion, including the disk Jacobian.
fn radialPdf(r : f32, invD : vec3f) -> vec3f {
  let e = exp((-r / 3.0) * invD);
  return (e * e * e + e) * (0.25 * invD);
}

@fragment
fn fs_subsurface(@builtin(position) position : vec4f) -> @location(0) vec4f {
  let pixel = vec2i(position.xy);
  let center = readSurface(pixel);
  if (center.profile == 0u) { discard; }
  let packed = textureLoad(pigment, pixel, 0).r;
  let albedo = select(decodeStandardReflectance(packed).rgb, decodeCompactBaseColor(unpack4x8unorm(packed).rgb), usesDefaultGBuffer());
  let original = textureLoad(diffuse, pixel, 0).rgb;
  let mask = f32(center.profile >> 24u) / 255.0;
  let key = center.profile & 0xffffffu;
  let d = max(unpack4x8unorm(key).rgb * (12.0 * mask), vec3f(0.001));
  let invD = 1.0 / d;
  let pxPerMm = params.scale.xy / select(max(center.distance, 1e-6), 1.0, params.projection.z > 0.5);
  let extent = vec2i(textureDimensions(diffuse));
  var sum = vec3f(0.0);
  var weights = vec3f(0.0);
  let rings = u32(params.projection.w);
  for (var i = 0u; i < rings * 3u; i += 1u) {
    // One stratified inverse-CDF sample from each spectral channel.
    let ring = i / 3u;
    let radius = quantile(ring, rings) * d[i % 3u];
    let angle = f32(i) * 2.39996323;
    let delta = vec2i(round(vec2f(cos(angle), sin(angle)) * radius * pxPerMm));
    let proposal = radialPdf(radius, invD);
    let inversePdf = 3.0 / max(dot(proposal, vec3f(1.0)), 1e-12);
    for (var side = -1; side <= 1; side += 2) {
      let neighbor = pixel + side * delta;
      var color = original;
      var weight = proposal * inversePdf;
      if (any(delta != vec2i(0)) && inside(neighbor, extent)) {
        let light = textureLoad(diffuse, neighbor, 0);
        let sample = tapSurface(neighbor, key, light);
        // A long tap cannot leave an isolated silhouette and re-enter a separate
        // patch just because both endpoints share the same tissue profile.
        var connected = (sample.profile & 0xffffffu) == key && dot(sample.normal, center.normal) > 0.0;
        let span = max(abs(delta.x), abs(delta.y));
        if (connected && span > 1) {
          let first = pixel + side * vec2i(round(vec2f(delta) / f32(span)));
          connected = stepKey(first) == key;
        }
        if (connected) {
          let dz = (sample.distance - center.distance) * 1000.0;
          weight = radialPdf(length(vec2f(radius, dz)), invD) * inversePdf * sqrt(saturate(dot(sample.normal, center.normal)));
          color = light.rgb;
        }
      }
      sum += color * weight;
      weights += weight;
    }
  }
  let filtered = select(original, sum / max(weights, vec3f(1e-6)), weights > vec3f(1e-6));
  return vec4f(albedo * mix(original, filtered, saturate((mask - 0.1) * 10.0)), 0.0);
}
