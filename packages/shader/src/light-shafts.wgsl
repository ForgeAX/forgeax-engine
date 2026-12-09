// Screen-space directional-light sun light shafts (4-pass Unreal Engine light
// shaft bloom + GPU Gems 3 ch. 13 cascaded radial blur):
//   1. Mask (ceil-half): thresholded, depth-unoccluded luminance within SOURCE_RADIUS
//      of the projected sun (2x2 depth footprint; 4-sample average under 4x MSAA).
//   2. Fine radial blur (ceil-half): geometric taps covering 1/samples of coarse log range.
//   3. Coarse radial blur (ceil-half): geometric taps tiling samples^2 over pixel-to-sun
//      with temporal IGN jitter and quadratic distance falloff `(1 - d / falloffRadius)^2`.
//   4. Composite (full-res): bilinear upsample * tint * intensity * fade added to HDR scene.

struct LightShaftsOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) index : u32) -> LightShaftsOutput {
  let uv = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
  return LightShaftsOutput(vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0), uv);
}

struct LightShaftsParams {
  sun : vec4<f32>,   // sun uv (top-left), view*offscreen fade, width / height
  ray : vec4<f32>,   // threshold, max brightness, samples per pass, temporal frame index
  color : vec4<f32>, // tint * intensity * fade, falloff radius in screen heights
  depth : vec4<f32>, // near, far, occlusion depth range, reserved
};

@group(0) @binding(0) var source : texture_2d<f32>;
@group(0) @binding(1) var linearSampler : sampler;
@group(0) @binding(2) var<uniform> params : LightShaftsParams;

#ifdef LIGHT_SHAFTS_STAGE_MASK
const LIGHT_SHAFTS_SOURCE_RADIUS : f32 = 0.2;

#ifdef LIGHT_SHAFTS_MSAA_DEPTH
@group(0) @binding(3) var sceneDepth : texture_depth_multisampled_2d;
#else
@group(0) @binding(3) var sceneDepth : texture_depth_2d;
#endif

// Reverse-Z clears to 0: raw <= 0 is sky. Far geometry ramps in from half the
// occlusion range so distant terrain or clouds do not cut a hard edge.
fn unoccluded(raw : f32) -> f32 {
  if (!(raw > 0.0)) {
    return 1.0;
  }
  let near = params.depth.x;
  let far = params.depth.y;
  let distance = near / max(raw + (1.0 - raw) * (near / far), 1e-7);
  let range = params.depth.z;
  return saturate((distance - 0.5 * range) / (0.5 * range));
}

fn openness(p : vec2<i32>) -> f32 {
#ifdef LIGHT_SHAFTS_MSAA_DEPTH
  return 0.25 * (
    unoccluded(textureLoad(sceneDepth, p, 0)) +
    unoccluded(textureLoad(sceneDepth, p, 1)) +
    unoccluded(textureLoad(sceneDepth, p, 2)) +
    unoccluded(textureLoad(sceneDepth, p, 3))
  );
#else
  return unoccluded(textureLoad(sceneDepth, p, 0));
#endif
}

@fragment
fn fs_main(input : LightShaftsOutput) -> @location(0) vec4<f32> {
  let toSun = (input.uv - params.sun.xy) * vec2<f32>(params.sun.w, 1.0);
  let reach = min(LIGHT_SHAFTS_SOURCE_RADIUS, params.color.w);
  if (params.sun.z <= 0.0 || length(toSun) >= reach) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  let color = min(textureSampleLevel(source, linearSampler, input.uv, 0.0).rgb, vec3<f32>(65504.0));
  let luminance = dot(color, vec3<f32>(0.2126, 0.7152, 0.0722));
  let excess = min(max(luminance - params.ray.x, 0.0), params.ray.y);
  let bright = color * (excess / max(luminance, 1e-4));
  let size = vec2<i32>(textureDimensions(sceneDepth));
  let maxCoord = size - vec2<i32>(1);
  let base = vec2<i32>(floor(input.uv * vec2<f32>(size) - 0.5));
  var open = 0.0;
  for (var j = 0; j < 2; j += 1) {
    for (var i = 0; i < 2; i += 1) {
      open += openness(clamp(base + vec2<i32>(i, j), vec2<i32>(0), maxCoord));
    }
  }
  let nearSun = 1.0 - smoothstep(0.0, LIGHT_SHAFTS_SOURCE_RADIUS, length(toSun));
  return vec4<f32>(bright * (open * 0.25 * nearSun), 1.0);
}
#endif

#ifdef LIGHT_SHAFTS_STAGE_BLUR
const LIGHT_SHAFTS_REACH : f32 = 0.001;
const LIGHT_SHAFTS_SAMPLE_LIMIT : f32 = 64.0;

fn interleavedGradientNoise(p : vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715))));
}

fn radial(input : LightShaftsOutput, exponent : f32) -> vec4<f32> {
  let fromSun = input.uv - params.sun.xy;
  let falloff = 1.0 - saturate(length(fromSun * vec2<f32>(params.sun.w, 1.0)) / params.color.w);
  if (params.sun.z <= 0.0 || falloff <= 0.0) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  let count = clamp(params.ray.z, 1.0, LIGHT_SHAFTS_SAMPLE_LIMIT);
  let countU = u32(count);
  let ratio = pow(LIGHT_SHAFTS_REACH, exponent);
  let frame = params.ray.w % 64.0;
  let jitter = interleavedGradientNoise(input.position.xy + 5.588238 * frame);
  var factor = pow(ratio, jitter);
  var sum = vec3<f32>(0.0);
  var total = 0.0;
  for (var i = 0u; i < 64u; i += 1u) {
    if (i >= countU) {
      break;
    }
    let uv = params.sun.xy + fromSun * factor;
    let inside = all(uv >= vec2<f32>(0.0)) && all(uv <= vec2<f32>(1.0));
    let value = textureSampleLevel(source, linearSampler, uv, 0.0).rgb;
    sum += select(vec3<f32>(0.0), value * factor, inside);
    total += factor;
    factor *= ratio;
  }
  return vec4<f32>(sum / max(total, 1e-6), falloff);
}

@fragment
fn fs_fine(input : LightShaftsOutput) -> @location(0) vec4<f32> {
  let count = clamp(params.ray.z, 1.0, LIGHT_SHAFTS_SAMPLE_LIMIT);
  return vec4<f32>(radial(input, 1.0 / (count * count)).rgb, 1.0);
}

@fragment
fn fs_coarse(input : LightShaftsOutput) -> @location(0) vec4<f32> {
  let mean = radial(input, 1.0 / clamp(params.ray.z, 1.0, LIGHT_SHAFTS_SAMPLE_LIMIT));
  return vec4<f32>(mean.rgb * (mean.a * mean.a), 1.0);
}
#endif

#ifdef LIGHT_SHAFTS_STAGE_COMPOSITE
@group(0) @binding(3) var shafts : texture_2d<f32>;

@fragment
fn fs_main(input : LightShaftsOutput) -> @location(0) vec4<f32> {
  let maxCoord = vec2<i32>(textureDimensions(source)) - vec2<i32>(1);
  let pixel = clamp(vec2<i32>(input.position.xy), vec2<i32>(0), maxCoord);
  let scene = textureLoad(source, pixel, 0);
  let added = textureSampleLevel(shafts, linearSampler, input.uv, 0.0).rgb * params.color.rgb;
  return vec4<f32>(min(scene.rgb + added, vec3<f32>(65504.0)), scene.a);
}
#endif
