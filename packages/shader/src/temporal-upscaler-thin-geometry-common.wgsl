// Material-evidence thin-geometry encoding, coverage bit-packing, and gradient noise helpers.
const TEMPORAL_UPSCALER_MAT_NONE_OR_SKY: u32 = 0u;
const TEMPORAL_UPSCALER_MAT_UNLIT: u32 = 1u;
const TEMPORAL_UPSCALER_MAT_REGULAR_LIT: u32 = 2u;
const TEMPORAL_UPSCALER_MAT_FOLIAGE: u32 = 3u;
const TEMPORAL_UPSCALER_MAT_HAIR: u32 = 4u;
const TEMPORAL_UPSCALER_MAT_UNCLASSIFIED_CUSTOM: u32 = 5u;

const TEMPORAL_UPSCALER_SHADING_RANGE_FOLIAGE: u32 = 0u;
const TEMPORAL_UPSCALER_SHADING_RANGE_FOLIAGE_HAIR: u32 = 1u;
const TEMPORAL_UPSCALER_SHADING_RANGE_ALL: u32 = 2u;
const TEMPORAL_UPSCALER_SHADING_RANGE_VARYING: u32 = 3u;

const TEMPORAL_UPSCALER_THIN_FLAG_HISTORY_VALID: u32 = 1u;
const TEMPORAL_UPSCALER_THIN_FLAG_INTENSITY_LINE: u32 = 2u;
const TEMPORAL_UPSCALER_THIN_FLAG_TRANSLUCENCY_BIT: u32 = 4u;
const TEMPORAL_UPSCALER_THIN_FLAG_HAS_SEPARATE_TRANSLUCENCY: u32 = 8u;
const TEMPORAL_UPSCALER_THIN_FLAG_HAS_MATERIAL_INPUT: u32 = 16u;
const TEMPORAL_UPSCALER_THIN_FLAG_PREV_INTENSITY_LINE: u32 = 32u;
const TEMPORAL_UPSCALER_THIN_FLAG_PREV_TRANSLUCENCY_BIT: u32 = 64u;
const TEMPORAL_UPSCALER_THIN_FLAG_HAS_SEPARATE_OPAQUE: u32 = 256u;

struct TemporalUpscalerThinParams {
  inputSize: vec2<u32>,
  prevInputSize: vec2<u32>,
  shadingRange: u32,
  gbufferMode: u32,
  flags: u32,
  frameRandom: u32,
  depthModel: vec4<f32>,
  // x: maxRelaxationWeight (0.037), y: minKeepLineContrast (0.30),
  // z: highContrastLineWeight (0.60), w: errorMultiplier (200.0)
  weights0: vec4<f32>,
  // x: lineFadeRate (0.10), y: lineFadeRateInsideRegion (0.03),
  // z: translucencyRejectionThreshold (0.60), w: exposureScale
  weights1: vec4<f32>,
  // Translucency valid rectangle [minX, minY, maxX, maxY] in input pixels.
  transValidRect: vec4<i32>,
};

struct TemporalUpscalerDecodedThinGeometry {
  weight: f32,
  isClusterHole: bool,
};

struct TemporalUpscalerDecodedCoverageByte {
  coverage: f32,
  highContrastLine: f32,
  hadTranslucency: f32,
};

fn temporalUpscalerEncodeThinMaterialFlag(matClass: u32, shadingRange: u32) -> u32 {
  if (
    matClass == TEMPORAL_UPSCALER_MAT_NONE_OR_SKY ||
    matClass == TEMPORAL_UPSCALER_MAT_UNLIT ||
    matClass == TEMPORAL_UPSCALER_MAT_UNCLASSIFIED_CUSTOM
  ) {
    return 0u;
  }
  if (shadingRange == TEMPORAL_UPSCALER_SHADING_RANGE_ALL) {
    return 2u;
  }
  let isTarget =
    matClass == TEMPORAL_UPSCALER_MAT_FOLIAGE ||
    (shadingRange == TEMPORAL_UPSCALER_SHADING_RANGE_FOLIAGE_HAIR && matClass == TEMPORAL_UPSCALER_MAT_HAIR);
  return select(1u, 2u, isTarget);
}

fn temporalUpscalerEncodeThinMaterialCoverage(flag: u32) -> f32 {
  return f32(flag) * 0.5;
}

fn temporalUpscalerEncodeThinGeometry(weight: f32, isClusterHole: bool) -> u32 {
  let q = u32(clamp(weight, 0.0, 1.0) * 127.0);
  return (q << 1u) | select(0u, 1u, isClusterHole);
}

fn temporalUpscalerEncodeThinGeometryWeight(thinEdge: f32, isClusterHole: bool, weight: f32) -> u32 {
  var w = select(0.0, weight, isClusterHole);
  let hasEdge = thinEdge > 0.0;
  w = select(w, thinEdge, hasEdge);
  let outHole = select(isClusterHole, false, hasEdge);
  return temporalUpscalerEncodeThinGeometry(w, outHole);
}

fn temporalUpscalerDecodeThinGeometry(encoded: u32) -> TemporalUpscalerDecodedThinGeometry {
  return TemporalUpscalerDecodedThinGeometry(
    f32((encoded & 255u) >> 1u) * (1.0 / 127.0),
    (encoded & 1u) != 0u,
  );
}

fn temporalUpscalerDecodeThinGeometryNorm(rawNorm: f32) -> TemporalUpscalerDecodedThinGeometry {
  return temporalUpscalerDecodeThinGeometry(u32(round(clamp(rawNorm, 0.0, 1.0) * 255.0)));
}

fn temporalUpscalerInterleavedGradientNoise(uvIn: vec2<f32>, frameId: u32) -> f32 {
  let uv = uvIn + f32(frameId) * vec2<f32>(47.0, 17.0) * 0.695;
  return fract(52.9829189 * fract(dot(uv, vec2<f32>(0.06711056, 0.00583715))));
}

fn temporalUpscalerEncodeCoverageByte(
  coverage: f32,
  highContrastLine: bool,
  dither: f32,
  useLine: bool,
  useTrans: bool,
) -> f32 {
  if (useLine && useTrans) {
    let bits = u32(clamp(saturate(coverage) * 63.0 + dither, 0.0, 63.0));
    let packed = (bits << 2u) | select(0u, 1u, highContrastLine);
    return f32(packed) * (1.0 / 255.0);
  }
  if (useLine) {
    let bits = u32(clamp(saturate(coverage) * 127.0 + dither, 0.0, 127.0));
    let packed = (bits << 1u) | select(0u, 1u, highContrastLine);
    return f32(packed) * (1.0 / 255.0);
  }
  if (useTrans) {
    let bits = u32(clamp(saturate(coverage) * 127.0 + dither, 0.0, 127.0));
    let packed = bits << 1u;
    return f32(packed) * (1.0 / 255.0);
  }
  let bits = u32(clamp(saturate(coverage) * 255.0 + dither, 0.0, 255.0));
  return f32(bits) * (1.0 / 255.0);
}

fn temporalUpscalerDecodeCoverageByte(rawValue: f32, useLine: bool, useTrans: bool) -> TemporalUpscalerDecodedCoverageByte {
  if (!useLine && !useTrans) {
    return TemporalUpscalerDecodedCoverageByte(clamp(rawValue, 0.0, 1.0), 0.0, 0.0);
  }
  let packed = u32(clamp(rawValue, 0.0, 1.0) * 255.0 + 0.5);
  if (useLine && useTrans) {
    return TemporalUpscalerDecodedCoverageByte(
      f32(packed >> 2u) * (1.0 / 63.0),
      f32(packed & 1u),
      saturate(f32(packed & 2u)),
    );
  }
  if (useLine) {
    return TemporalUpscalerDecodedCoverageByte(
      f32(packed >> 1u) * (1.0 / 127.0),
      f32(packed & 1u),
      0.0,
    );
  }
  return TemporalUpscalerDecodedCoverageByte(
    f32(packed >> 1u) * (1.0 / 127.0),
    0.0,
    saturate(f32(packed & 1u)),
  );
}

fn temporalUpscalerOverwriteCoverageWithTranslucencyBit(
  encodedCoverage: f32,
  hadTranslucency: bool,
  useLine: bool,
  useTrans: bool,
) -> f32 {
  if (!useTrans || !hadTranslucency) {
    return encodedCoverage;
  }
  let mask = select(1u, 2u, useLine);
  return f32(mask) * (1.0 / 255.0);
}
