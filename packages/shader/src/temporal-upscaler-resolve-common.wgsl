// Supersampled history resolve pass: downsamples history larger than output resolution
// with a 4x4 Mitchell-Netravali cubic filter (Mitchell & Netravali 1988, B = C = 1/3)
// weighted by Karis 2014 inverse-luma HDR weights, clamped to the 16-tap neighborhood
// min/max and 10-bit float headroom. Samples texel centers clamped to the viewport edge.
const TEMPORAL_UPSCALER_MN_B: f32 = 1.0 / 3.0;
const TEMPORAL_UPSCALER_MN_C: f32 = 1.0 / 3.0;
const TEMPORAL_UPSCALER_RESOLVE_MAX_10_BIT: f32 = 64512.0;

// Mitchell-Netravali cubic reconstruction filter (B = C = 1/3); linear inner term is zero.
fn temporalUpscalerMitchellNetravali(d: f32) -> f32 {
  if (d < 1.0) {
    return (6.0 - 2.0*TEMPORAL_UPSCALER_MN_B)/6.0 + d*d*((-18.0 + 12.0*TEMPORAL_UPSCALER_MN_B + 6.0*TEMPORAL_UPSCALER_MN_C)/6.0
      + d*(12.0 - 9.0*TEMPORAL_UPSCALER_MN_B - 6.0*TEMPORAL_UPSCALER_MN_C)/6.0);
  }
  if (d < 2.0) {
    return (8.0*TEMPORAL_UPSCALER_MN_B + 24.0*TEMPORAL_UPSCALER_MN_C)/6.0 + d*((-12.0*TEMPORAL_UPSCALER_MN_B - 48.0*TEMPORAL_UPSCALER_MN_C)/6.0
      + d*((6.0*TEMPORAL_UPSCALER_MN_B + 30.0*TEMPORAL_UPSCALER_MN_C)/6.0 + d*(-TEMPORAL_UPSCALER_MN_B - 6.0*TEMPORAL_UPSCALER_MN_C)/6.0));
  }
  return 0.0;
}

fn temporalUpscalerResolveHistory(pixel: vec2<i32>) -> vec4<f32> {
  let histDim = textureDimensions(temporalUpscalerHistory);
  let outSizeSafe = max(params.outputSize, vec2<f32>(1.0));
  if (all(histDim == vec2<u32>(outSizeSafe))) {
    let cp = clamp(pixel, vec2<i32>(0), vec2<i32>(histDim) - vec2<i32>(1));
    let direct = textureLoad(temporalUpscalerHistory, cp, 0);
    return clamp(select(vec4<f32>(0.0), direct, direct == direct), vec4<f32>(0.0), vec4<f32>(TEMPORAL_UPSCALER_RESOLVE_MAX_10_BIT));
  }
  let historySize = vec2<f32>(histDim);
  // Position of the output pixel center in the history (DispatchThreadToHistoryPixelPos).
  let position = (vec2<f32>(pixel) + 0.5) * historySize / outSizeSafe;
  let topLeft = floor(position + (0.5 - 2.0)) + 0.5;
  var color = vec4<f32>(0.0);
  var weight = 0.0;
  var low = vec4<f32>(3.0e38);
  var high = vec4<f32>(0.0);
  for (var x = 0; x < 4; x++) {
    for (var y = 0; y < 4; y++) {
      let samplePosition = topLeft + vec2<f32>(f32(x), f32(y));
      let texel = clamp(vec2<i32>(floor(samplePosition)), vec2<i32>(0), vec2<i32>(historySize) - 1);
      let rawSample = textureLoad(temporalUpscalerHistory, texel, 0);
      let sample = clamp(select(vec4<f32>(0.0), rawSample, rawSample == rawSample), vec4<f32>(0.0), vec4<f32>(TEMPORAL_UPSCALER_RESOLVE_MAX_10_BIT));
      let offset = abs(samplePosition - position);
      let w = temporalUpscalerMitchellNetravali(offset.x) * temporalUpscalerMitchellNetravali(offset.y) *
        temporalUpscalerHdrWeight4(sample.rgb, temporalUpscalerSceneToExposed(params.flicker.z, params.preExposure.x));
      low = min(low, sample);
      high = max(high, sample);
      color += w * sample;
      weight += w;
    }
  }
  // SafeRcp: a zero weight sum yields black.
  let resolved = select(vec4<f32>(0.0), color / weight, abs(weight) > 1e-12);
  return clamp(clamp(resolved, low, high), vec4<f32>(0.0), vec4<f32>(TEMPORAL_UPSCALER_RESOLVE_MAX_10_BIT));
}
