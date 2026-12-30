// Pre-rejection composition of opaque scene color, separate translucency (color + transmittance + valid rect),
// and explicit pixel-animation 3x3 blur prior to mutual clamping and shading rejection.
struct TemporalUpscalerComposeSample {
  sharpAndTrans: vec4<f32>,
  blurIn: vec4<f32>,
};

struct TemporalUpscalerComposeResult {
  @location(0) rejectionGcs: vec4<f32>,
  @location(1) finalScene: vec4<f32>,
};

fn temporalUpscalerComposeTranslucencyLinear(opaqueLinear: vec3<f32>, trans: vec4<f32>) -> vec3<f32> {
  return min(opaqueLinear * trans.a + trans.rgb, vec3<f32>(TEMPORAL_UPSCALER_MAX_10_BIT_FLOAT));
}

fn temporalUpscalerClampToValidRect(p: vec2<i32>, validMin: vec2<i32>, validMax: vec2<i32>, texDims: vec2<i32>) -> vec2<i32> {
  let maxTex = max(texDims - vec2<i32>(1), vec2<i32>(0));
  let lo = clamp(validMin, vec2<i32>(0), maxTex);
  let hi = clamp(max(validMin, validMax - vec2<i32>(1)), lo, maxTex);
  return clamp(p, lo, hi);
}

fn temporalUpscalerEvalComposeSample(
  opaqueSceneTex: texture_2d<f32>,
  separateTransTex: texture_2d<f32>,
  decimateTex: texture_2d<f32>,
  transAnimTex: texture_2d<f32>,
  cfg: TemporalUpscalerTranslucencyInputConfig,
  p: vec2<i32>,
  maxIn: vec2<i32>,
  centerInValidRect: bool,
) -> TemporalUpscalerComposeSample {
  let cp = clamp(p, vec2<i32>(0), maxIn);
  let rawScene = textureLoad(opaqueSceneTex, cp, 0).rgb;
  var trans = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  if (centerInValidRect) {
    let tDims = max(vec2<i32>(textureDimensions(separateTransTex)), vec2<i32>(1));
    let tPx = temporalUpscalerClampToValidRect(p, cfg.validMin, cfg.validMax, tDims);
    let rawT = textureLoad(separateTransTex, tPx, 0);
    trans = vec4<f32>(max(rawT.rgb, vec3<f32>(0.0)), clamp(rawT.a, 0.0, 1.0));
  }
  var origOpaque = max(rawScene, vec3<f32>(0.0));
  if (cfg.hasSeparateTranslucency && !cfg.hasSeparateOpaqueScene) {
    origOpaque = select(
      vec3<f32>(0.0),
      max((origOpaque - trans.rgb) / max(trans.a, 1e-3), vec3<f32>(0.0)),
      trans.a > 1e-3,
    );
  }
  let decBits = u32(round(textureLoad(decimateTex, cp, 0).b * 255.0));
  var hasAnim = (decBits & 0x04u) != 0u;
  if (centerInValidRect && cfg.hasTranslucencyPixelAnim) {
    let aDims = max(vec2<i32>(textureDimensions(transAnimTex)), vec2<i32>(1));
    let aPx = temporalUpscalerClampToValidRect(p, cfg.validMin, cfg.validMax, aDims);
    hasAnim = hasAnim || (textureLoad(transAnimTex, aPx, 0).r > 0.5);
  }
  let centerFinal = temporalUpscalerComposeTranslucencyLinear(origOpaque, trans);
  let sharp = select(origOpaque, vec3<f32>(0.0), hasAnim);
  let blurIn = select(trans, vec4<f32>(centerFinal, 0.0), hasAnim);
  return TemporalUpscalerComposeSample(vec4<f32>(sharp, trans.a), blurIn);
}

fn temporalUpscalerComposeTranslucencyForRejection(
  opaqueSceneTex: texture_2d<f32>,
  separateTransTex: texture_2d<f32>,
  decimateTex: texture_2d<f32>,
  transAnimTex: texture_2d<f32>,
  pixel: vec2<i32>,
) -> TemporalUpscalerComposeResult {
  let maxIn = max(vec2<i32>(params.inputSize) - vec2<i32>(1), vec2<i32>(0));
  let cp = clamp(pixel, vec2<i32>(0), maxIn);
  let cfg = temporalUpscalerDecodeTranslucencyConfig(params);
  let flags = temporalUpscalerDecodeFeatureFlags(params.resurrection.z);
  let rawTap = textureLoad(opaqueSceneTex, cp, 0);
  if (!cfg.hasSeparateTranslucency && !flags.pixelAnimationClamp) {
    let gcs = temporalUpscalerLinearToGcs(
      rawTap.rgb * temporalUpscalerSceneToExposed(params.flicker.z, params.preExposure.x),
    );
    return TemporalUpscalerComposeResult(vec4<f32>(gcs, 1.0), vec4<f32>(min(max(rawTap.rgb, vec3<f32>(0.0)), vec3<f32>(TEMPORAL_UPSCALER_MAX_10_BIT_FLOAT)), rawTap.a));
  }

  let centerInValidRect = cfg.hasSeparateTranslucency && all(cp >= cfg.validMin) && all(cp < cfg.validMax);
  var blurred = vec4<f32>(0.0);
  var centerSharp = vec3<f32>(0.0);
  var centerTransmittance = 1.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let w = select(0.125, 0.25, dx == 0) * select(0.5, 1.0, dy == 0);
      let s = temporalUpscalerEvalComposeSample(
        opaqueSceneTex,
        separateTransTex,
        decimateTex,
        transAnimTex,
        cfg,
        pixel + vec2<i32>(dx, dy),
        maxIn,
        centerInValidRect,
      );
      blurred += s.blurIn * w;
      if (dx == 0 && dy == 0) {
        centerSharp = s.sharpAndTrans.xyz;
        centerTransmittance = s.sharpAndTrans.w;
      }
    }
  }
  var centerTrans = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  if (centerInValidRect) {
    let tDims = max(vec2<i32>(textureDimensions(separateTransTex)), vec2<i32>(1));
    let tPx = temporalUpscalerClampToValidRect(cp, cfg.validMin, cfg.validMax, tDims);
    let rawT = textureLoad(separateTransTex, tPx, 0);
    centerTrans = vec4<f32>(max(rawT.rgb, vec3<f32>(0.0)), clamp(rawT.a, 0.0, 1.0));
  }
  var centerOpaque = max(rawTap.rgb, vec3<f32>(0.0));
  if (cfg.hasSeparateTranslucency && !cfg.hasSeparateOpaqueScene) {
    centerOpaque = select(
      vec3<f32>(0.0),
      max((centerOpaque - centerTrans.rgb) / max(centerTrans.a, 1e-3), vec3<f32>(0.0)),
      centerTrans.a > 1e-3,
    );
  }
  let centerFinalScene = temporalUpscalerComposeTranslucencyLinear(centerOpaque, centerTrans);
  let composedLinear = temporalUpscalerComposeTranslucencyLinear(centerSharp, blurred);
  let composedGcs = temporalUpscalerLinearToGcs(
    composedLinear * temporalUpscalerSceneToExposed(params.flicker.z, params.preExposure.x),
  );
  return TemporalUpscalerComposeResult(
    vec4<f32>(composedGcs, centerTransmittance),
    vec4<f32>(centerFinalScene, rawTap.a * centerTransmittance),
  );
}
