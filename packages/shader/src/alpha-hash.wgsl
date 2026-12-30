#define_import_path forgeax_material::alpha_hash

// Hashed alpha has two regimes, selected by the View that draws it.
//
// Without a temporal filter: object-space, derivative-scaled hashing after
// Three.js r184 and Wyman/McGuire 2017. The mask is fixed on the surface, so a
// held or moving camera sees no flicker.
//
// Under TAA/TemporalUpscaler the filter must integrate the mask into fractional coverage.
// An object-space hash sampled at jittered positions repeats with the jitter
// sequence (8 or 11 phases) and leaves a fixed residual grain, and white-noise
// thresholds leave whole 3x3 neighborhoods uncovered, which the resolver treats
// as disocclusion. The temporal regime therefore uses temporally jittered dithered
// opacity: interleaved gradient noise of the raster pixel, spatially
// stratified over every 3x3 neighborhood and independent of the jitter,
// rotated each frame by a golden-ratio step so every pixel walks a
// low-discrepancy threshold sequence.
//
// Raster entries of a display View stage this sample (viewAlphaHashSample)
// before evaluating coverage: xy = raster pixel, z = frame rotation in [0, 1),
// w = 1 when the View carries a temporal filter. Shadow, capture and ray
// evaluation never stage it and keep the fixed object-space mask.
var<private> alphaHashTemporalSample : vec4<f32>;

// Jimenez 2014 interleaved gradient noise of an integer pixel position.
fn alphaHashInterleavedGradient(pixel : vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(floor(pixel), vec2<f32>(0.06711056, 0.00583715))));
}

fn alphaHashTemporalThreshold() -> f32 {
  let threshold = fract(alphaHashInterleavedGradient(alphaHashTemporalSample.xy) + alphaHashTemporalSample.z);
  return clamp(threshold, 1.0e-6, 1.0);
}

fn alphaHash2D(value : vec2<f32>) -> f32 {
  return fract(1.0e4 * sin(17.0 * value.x + 0.1 * value.y) *
    (0.1 + abs(sin(13.0 * value.y + value.x))));
}

fn alphaHash3D(value : vec3<f32>) -> f32 {
  return alphaHash2D(vec2<f32>(alphaHash2D(value.xy), value.z));
}

fn alphaHashThreshold(position : vec3<f32>, derivative : f32) -> f32 {
  if (alphaHashTemporalSample.w > 0.5) { return alphaHashTemporalThreshold(); }
  // Degenerate projected coordinates must not create log2(infinity) or NaN.
  let scale = 1.0 / max(0.05 * derivative, 1.0e-6);
  let level = log2(scale);
  let noise = vec2<f32>(
    alphaHash3D(floor(exp2(floor(level)) * position)),
    alphaHash3D(floor(exp2(ceil(level)) * position)),
  );
  let t = fract(level);
  let x = mix(noise.x, noise.y, t);
  let a = min(t, 1.0 - t);
  // At an exact octave the distribution is already uniform. Avoid the
  // reference's unused 0/0 tail expressions on stricter GPU implementations.
  var threshold = x;
  if (a > 0.0) {
    if (x < a) {
      threshold = x * x / (2.0 * a * (1.0 - a));
    } else if (x < 1.0 - a) {
      threshold = (x - 0.5 * a) / (1.0 - a);
    } else {
      threshold = 1.0 - (1.0 - x) * (1.0 - x) / (2.0 * a * (1.0 - a));
    }
  }
  return clamp(threshold, 1.0e-6, 1.0);
}

fn applyAlphaHash(alpha : f32, position : vec3<f32>, enabled : f32) {
  // Evaluate derivatives before any per-fragment discard or divergent branch.
  let derivative = max(length(dpdx(position)), length(dpdy(position)));
  if (enabled > 0.5) {
    let threshold = alphaHashThreshold(position, derivative);
    if (alpha < threshold) { discard; }
  }
}

// Coverage is resolved before hashing and before an opaque output forces alpha
// to one. The strict cutoff is shared by color, depth and shadow writers.
// alphaCoverageValue never discards: a Surface returns it with
// alphaCoverageClipThreshold so the entry point discards once, outside the
// nested Surface call. Dawn/Metal writes a zero color for a fragment discarded
// inside that callee, which erased the clipped pixel instead of keeping it.
fn alphaCoverageValue(alpha : f32, cutoff : f32, smoothing : f32) -> f32 {
  let width = fwidth(alpha);
  // Constant alpha has no transition. Avoid smoothstep's undefined equal
  // edges while preserving the strict alpha-test boundary.
  let smoothed = smoothstep(cutoff, cutoff + max(width, 1e-7), alpha);
  return select(alpha, smoothed, cutoff > 0.0 && smoothing > 0.5);
}

// The Surface has already resolved its coverage threshold, including smoothing.
fn surfaceAlphaRejected(opacity : f32, threshold : f32) -> bool {
  return threshold > 0.0 && opacity <= threshold;
}

// Hard clip rejects `alpha <= cutoff`; smoothed coverage rejects exactly zero.
fn alphaCoverageClipThreshold(cutoff : f32, smoothing : f32) -> f32 {
  return select(0.0, select(cutoff, 1e-37, smoothing > 0.5), cutoff > 0.0);
}

fn alphaCoverage(alpha : f32, cutoff : f32, smoothing : f32) -> f32 {
  let coverage = alphaCoverageValue(alpha, cutoff, smoothing);
  if (cutoff > 0.0 && select(alpha <= cutoff, coverage <= 0.0, smoothing > 0.5)) { discard; }
  return coverage;
}

// 0: preserve sampled alpha, 1: opaque after coverage, 2: premultiplied RGB.
fn materialOutputAlpha(alpha : f32, mode : f32) -> f32 {
  return select(alpha, 1.0, mode > 0.5 && mode < 1.5);
}

fn materialOutputColor(color : vec3<f32>, alpha : f32, mode : f32) -> vec3<f32> {
  return color * select(1.0, alpha, mode > 1.5);
}
