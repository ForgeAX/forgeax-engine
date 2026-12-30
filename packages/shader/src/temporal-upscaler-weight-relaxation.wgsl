// Translucency-aware thin-geometry relaxation trimming and HadTranslucency coverage-bit overwrite.
@group(0) @binding(0) var opaqueInputTex: texture_2d<f32>;
@group(0) @binding(1) var separateTransTex: texture_2d<f32>;
@group(0) @binding(2) var thinGeometryInTex: texture_2d<f32>;
@group(0) @binding(3) var historyCoverageInTex: texture_2d<f32>;
@group(0) @binding(4) var<uniform> thinParams: TemporalUpscalerThinParams;
@group(0) @binding(5) var thinGeometryRelaxedOut: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(6) var historyCoverageFinalOut: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(8, 8)
fn temporal_upscaler_weight_relaxation(@builtin(global_invocation_id) id: vec3<u32>) {
  if (any(id.xy >= thinParams.inputSize)) {
    return;
  }
  let p = vec2<i32>(id.xy);
  let thinIn = textureLoad(thinGeometryInTex, p, 0);
  let covIn = textureLoad(historyCoverageInTex, p, 0);

  let hasSepTrans = (thinParams.flags & TEMPORAL_UPSCALER_THIN_FLAG_HAS_SEPARATE_TRANSLUCENCY) != 0u;
  if (!hasSepTrans) {
    textureStore(thinGeometryRelaxedOut, p, thinIn);
    textureStore(historyCoverageFinalOut, p, covIn);
    return;
  }

  let vMin = thinParams.transValidRect.xy;
  let vMax = thinParams.transValidRect.zw;
  let inValidRect = all(p >= vMin) && all(p < vMax);
  var trans = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  if (inValidRect) {
    let tDims = max(vec2<i32>(textureDimensions(separateTransTex)), vec2<i32>(1));
    let lo = clamp(vMin, vec2<i32>(0), tDims - vec2<i32>(1));
    let hi = clamp(max(vMin, vMax - vec2<i32>(1)), lo, tDims - vec2<i32>(1));
    let rawT = textureLoad(separateTransTex, clamp(p, lo, hi), 0);
    trans = vec4<f32>(max(rawT.rgb, vec3<f32>(0.0)), clamp(rawT.a, 0.0, 1.0));
  }

  let opMax = max(vec2<i32>(textureDimensions(opaqueInputTex)) - vec2<i32>(1), vec2<i32>(0));
  var opaqueRgb = max(textureLoad(opaqueInputTex, clamp(p, vec2<i32>(0), opMax), 0).rgb, vec3<f32>(0.0));
  let hasSepOpaque = (thinParams.flags & TEMPORAL_UPSCALER_THIN_FLAG_HAS_SEPARATE_OPAQUE) != 0u;
  if (!hasSepOpaque) {
    opaqueRgb = select(
      vec3<f32>(0.0),
      max((opaqueRgb - trans.rgb) / max(trans.a, 1e-3), vec3<f32>(0.0)),
      trans.a > 1e-3,
    );
  }

  let exposure = max(thinParams.weights1.w, 1e-6);
  let inputLuma = temporalUpscalerFlickerLuma(opaqueRgb * exposure);
  let transLuma = temporalUpscalerFlickerLuma(trans.rgb * exposure);
  let transRatio = transLuma / (transLuma + inputLuma * trans.a + 0.0005);

  let decThin = temporalUpscalerDecodeThinGeometryNorm(thinIn.r);
  let diff06 = max(0.6 - transRatio, 0.0);
  var ratioToLerp = min(diff06 * diff06 * 3.33, 1.0);
  ratioToLerp = select(1.0, ratioToLerp, decThin.isClusterHole || transRatio > 0.6);

  var outThin = thinIn;
  if (decThin.weight > 0.0 && ratioToLerp < 1.0) {
    let trimmedW = mix(0.0, decThin.weight, ratioToLerp);
    let reEnc = temporalUpscalerEncodeThinGeometry(trimmedW, decThin.isClusterHole);
    outThin.r = f32(reEnc) * (1.0 / 255.0);
  }

  var outCov = covIn;
  let useTransBit = (thinParams.flags & TEMPORAL_UPSCALER_THIN_FLAG_TRANSLUCENCY_BIT) != 0u;
  let useLineBit = (thinParams.flags & TEMPORAL_UPSCALER_THIN_FLAG_INTENSITY_LINE) != 0u;
  let mainTrans = transRatio > thinParams.weights1.z;
  if (useTransBit && mainTrans) {
    outCov.r = temporalUpscalerOverwriteCoverageWithTranslucencyBit(covIn.r, true, useLineBit, true);
    outCov.g = 0.0;
  }

  textureStore(thinGeometryRelaxedOut, p, outThin);
  textureStore(historyCoverageFinalOut, p, outCov);
}
