// Edge-directed spatial anti-aliasing pass for newly disoccluded / rejected pixels:
// searches along local luma contours (up to 8 bilinear iterations) to compute subpixel edge offsets
// quantized to 4 bits per axis over [-0.5, +0.5].
// Input luma is derived per texel from exposed scene color so midpoint taps are exact averages.
const TEMPORAL_UPSCALER_AA_MIN_LUMINANCE: f32 = 0.05;
const TEMPORAL_UPSCALER_AA_ITERATIONS: i32 = 8;
const TEMPORAL_UPSCALER_AA_MAX_10_BIT: f32 = 64512.0;

// Tone-compressed luma `L / (0.5 + L)` for spatial edge detection.
fn temporalUpscalerAaLuma(p: vec2<i32>) -> f32 {
  let c = min(textureLoad(temporalUpscalerScene, clamp(p, vec2<i32>(0), vec2<i32>(params.inputSize) - 1), 0).rgb *
    temporalUpscalerSceneToExposed(params.flicker.z, params.preExposure.x), vec3<f32>(TEMPORAL_UPSCALER_AA_MAX_10_BIT));
  let luma = dot(c, vec3<f32>(0.299, 0.587, 0.114));
  return luma / (0.5 + luma);
}
// Bilinear midpoint tap half a texel toward the edge side.
fn temporalUpscalerAaBilinear(p: vec2<i32>, side: vec2<i32>) -> f32 {
  return 0.5 * (temporalUpscalerAaLuma(p) + temporalUpscalerAaLuma(p + side));
}
// Quantize subpixel anti-aliasing offset to 4 bits per channel over [-0.5, +0.5].
fn temporalUpscalerAaQuantize(v: vec2<f32>) -> vec2<f32> {
  return (clamp(round(v * 14.0) + 8.0, vec2<f32>(1.0), vec2<f32>(15.0)) - 8.0) * (0.5 / 7.0);
}
// Returns (texel offset toward edge, noise filtering weight, 0, 0) for one input pixel.
// The reject stage sets bit 0 of decision.a when spatial anti-aliasing is requested;
// the reconstruct stage weights the resulting offset during history update.
fn temporalUpscalerSpatial(pixel: vec2<i32>) -> vec4<f32> {
  let iterations = temporalUpscalerDecodeSpatialAaIterations(params);
  if (iterations <= 0 || !temporalUpscalerDecisionSpatial(textureLoad(temporalUpscalerDecision, pixel, 0).a)) { return vec4<f32>(0.0); }
  let c = temporalUpscalerAaLuma(pixel);
  let n = temporalUpscalerAaLuma(pixel + vec2<i32>(0, -1));
  let s = temporalUpscalerAaLuma(pixel + vec2<i32>(0, 1));
  let e = temporalUpscalerAaLuma(pixel + vec2<i32>(1, 0));
  let w = temporalUpscalerAaLuma(pixel + vec2<i32>(-1, 0));
  let ne = temporalUpscalerAaLuma(pixel + vec2<i32>(1, -1));
  let nw = temporalUpscalerAaLuma(pixel + vec2<i32>(-1, -1));
  let se = temporalUpscalerAaLuma(pixel + vec2<i32>(1, 1));
  let sw = temporalUpscalerAaLuma(pixel + vec2<i32>(-1, 1));
  // FindBrowsingDirection.
  let horizontalVariation = abs(0.5 * (ne + nw) - n) + abs(0.5 * (e + w) - c) + abs(0.5 * (se + sw) - s);
  let verticalVariation = abs(0.5 * (ne + se) - e) + abs(0.5 * (n + s) - c) + abs(0.5 * (nw + sw) - w);
  let diffN = abs(n - c);
  let diffS = abs(s - c);
  let diffE = abs(e - c);
  let diffW = abs(w - c);
  let browseVertically = horizontalVariation > verticalVariation;
  let noise = max(
    saturate(2.0 * abs(0.5 * (e + w) - c) - max(diffE, diffW)),
    saturate(2.0 * abs(0.5 * (n + s) - c) - max(diffN, diffS)));
  var direction = vec2<i32>(1, 0);
  var side = vec2<i32>(0, select(1, -1, diffN > diffS));
  var edgeLuma = select(s, n, diffN > diffS);
  if (browseVertically) {
    direction = vec2<i32>(0, 1);
    side = vec2<i32>(select(1, -1, diffW > diffE), 0);
    edgeLuma = select(e, w, diffW > diffE);
  }
  let quantizedNoise = round(noise * 255.0) / 255.0;
  let lumaDelta = abs(edgeLuma - c) * 0.5;
  if (lumaDelta <= TEMPORAL_UPSCALER_AA_MIN_LUMINANCE) { return vec4<f32>(0.0, 0.0, quantizedNoise, 0.0); }
  let browseDelta = saturate(lumaDelta / TEMPORAL_UPSCALER_AA_MIN_LUMINANCE);
  // BrowseNeighborhoodBilinearOptimized: walk 3 or 8 steps along the edge until bilinear luma
  // leaves the band between the pixel and its edge neighbor.
  let merged = 0.5 * (edgeLuma + c);
  let minLuma = merged - 0.25 * abs(edgeLuma - c);
  let maxLuma = merged + 0.25 * abs(edgeLuma - c);
  let edgeMoreLuminous = edgeLuma > c;
  var stopMinP = false;
  var stopMaxP = false;
  var stopMinN = false;
  var stopMaxN = false;
  var lengthP = iterations;
  var lengthN = iterations;
  for (var i = 1; i <= iterations; i++) {
    let sampleP = temporalUpscalerAaBilinear(pixel + direction * i, side);
    let sampleN = temporalUpscalerAaBilinear(pixel - direction * i, side);
    let byMinP = sampleP < minLuma && !stopMaxP;
    let byMaxP = sampleP > maxLuma && !stopMinP;
    let byMinN = sampleN < minLuma && !stopMaxN;
    let byMaxN = sampleN > maxLuma && !stopMinN;
    stopMinP = stopMinP || byMinP;
    stopMaxP = stopMaxP || byMaxP;
    stopMinN = stopMinN || byMinN;
    stopMaxN = stopMaxN || byMaxN;
    lengthP -= select(0, 1, stopMinP || stopMaxP);
    lengthN -= select(0, 1, stopMinN || stopMaxN);
  }
  let incrementP = select(stopMinP, stopMaxP, edgeMoreLuminous);
  let incrementN = select(stopMinN, stopMaxN, edgeMoreLuminous);
  let decrementP = select(stopMaxP, stopMinP, edgeMoreLuminous);
  let decrementN = select(stopMaxN, stopMinN, edgeMoreLuminous);
  // ComputeDistanceToEdge.
  let inverseLength = 1.0 / (1.0 + f32(lengthN) + f32(lengthP));
  var distance = 0.0;
  if (!incrementN && !incrementP && !decrementP && !decrementN) {
    distance = 0.0;
  } else if (incrementN && incrementP) {
    distance = 0.5;
  } else if (decrementN && decrementP) {
    distance = 0.0;
  } else if (incrementN) {
    distance = 0.5 - (f32(lengthN) + 0.5) * inverseLength;
  } else if (incrementP) {
    distance = 0.5 - (f32(lengthP) + 0.5) * inverseLength;
  }
  let offset = temporalUpscalerAaEncode(temporalUpscalerAaQuantize(vec2<f32>(side) * (browseDelta * distance)));
  return vec4<f32>(offset, quantizedNoise, 0.0);
}
