// SI-metric (m) Single-Layer Water scene depth and backdrop sampling helpers.
// Decouples slwOpaqueRawDepthTexture pixel coordinates and sub-viewport rect from scene backdrop
// dimensions so a 1x1 placeholder backdrop never collapses full-screen depth taps or leaks white texels.

struct WaterSceneSample {
  color: vec3<f32>,
  rawDepth: f32,
  uv: vec2<f32>,
};

fn slwSceneBackdropDimensions() -> vec2<u32> {
#ifdef SLW_USE_FORWARD_EXTRAS
  return textureDimensions(t_ssr_history);
#else
  return textureDimensions(t_scene_backdrop);
#endif
}

fn slwLoadSceneBackdropColor(pixel: vec2<i32>) -> vec3<f32> {
#ifdef SLW_USE_FORWARD_EXTRAS
  return textureLoad(t_ssr_history, pixel, 0).rgb;
#else
  return textureLoad(t_scene_backdrop, pixel, 0).rgb;
#endif
}

fn waterNormalizeSubViewportRectPx(
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
  sizeF: vec2<f32>,
) -> vec4<f32> {
  let safeSize = max(sizeF, vec2<f32>(1.0));
  let validRect = rectMaxPx.x > rectMinPx.x + 1e-4 && rectMaxPx.y > rectMinPx.y + 1e-4;
  let minPx = select(
    vec2<f32>(0.0),
    clamp(floor(rectMinPx), vec2<f32>(0.0), safeSize - vec2<f32>(1.0)),
    validRect,
  );
  let maxPx = select(
    safeSize,
    clamp(floor(rectMaxPx), minPx + vec2<f32>(1.0), safeSize),
    validRect,
  );
  return vec4<f32>(minPx, maxPx);
}

fn waterRefractionSafeRectPx(
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
  sizeF: vec2<f32>,
) -> vec4<f32> {
  let rect = waterNormalizeSubViewportRectPx(rectMinPx, rectMaxPx, sizeF);
  let midPx = 0.5 * (rect.xy + rect.zw);
  let safeMin = min(rect.xy + vec2<f32>(0.55), midPx);
  let safeMax = max(safeMin, rect.zw - vec2<f32>(0.55));
  return vec4<f32>(safeMin, safeMax);
}

fn waterClampSubViewportRectPos(
  pixelPos: vec2<f32>,
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
  sizeF: vec2<f32>,
) -> vec2<f32> {
  let bounds = waterRefractionSafeRectPx(rectMinPx, rectMaxPx, sizeF);
  return clamp(pixelPos, bounds.xy, bounds.zw);
}

fn waterConvertFromDeviceZ(deviceZ: f32, projection: vec4<f32>) -> f32 {
  let clampedZ = clamp(deviceZ, 0.0, 1.0);
  if (projection.z >= 0.5) {
    let nearM = projection.x;
    let farM = max(projection.y, nearM + 1e-4);
    return farM - clampedZ * (farM - nearM);
  }
  let nearM = max(projection.x, 1e-4);
  let farM = max(projection.y, nearM + 0.1);
  let nearOverFar = select(0.0, nearM / farM, projection.y > nearM && projection.y < 1.0e20);
  return nearM / max(clampedZ + (1.0 - clampedZ) * nearOverFar, 1e-7);
}

fn waterConvertToDeviceZ(sceneDepthM: f32, projection: vec4<f32>) -> f32 {
  if (projection.z >= 0.5) {
    let nearM = projection.x;
    let farM = max(projection.y, nearM + 1e-4);
    return clamp((farM - sceneDepthM) / max(farM - nearM, 1e-7), 0.0, 1.0);
  }
  let nearM = max(projection.x, 1e-4);
  let farM = max(projection.y, nearM + 0.1);
  let nearOverFar = select(0.0, nearM / farM, projection.y > nearM && projection.y < 1.0e20);
  let invDepthRatio = nearM / max(sceneDepthM, 1e-7);
  return clamp((invDepthRatio - nearOverFar) / max(1.0 - nearOverFar, 1e-7), 0.0, 1.0);
}

fn waterSceneSampleInRect(
  pixelPosition: vec2<f32>,
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
) -> WaterSceneSample {
  let rawColorDims = slwSceneBackdropDimensions();
  let hasValidBackdrop = rawColorDims.x > 1u || rawColorDims.y > 1u;
  let colorSize = max(vec2<i32>(rawColorDims), vec2<i32>(1));
  let depthSize = max(vec2<i32>(textureDimensions(slwOpaqueRawDepthTexture)), vec2<i32>(1));
  let colorSizeF = vec2<f32>(colorSize);
  let depthSizeF = vec2<f32>(depthSize);
  let depthRect = waterNormalizeSubViewportRectPx(rectMinPx, rectMaxPx, depthSizeF);
  let clampedDepthPos = waterClampSubViewportRectPos(
    pixelPosition,
    depthRect.xy,
    depthRect.zw,
    depthSizeF,
  );
  let minDepthPx = vec2<i32>(floor(depthRect.xy));
  let maxDepthPx = max(minDepthPx, vec2<i32>(floor(depthRect.zw)) - vec2<i32>(1));
  let depthPixel = clamp(vec2<i32>(floor(clampedDepthPos)), minDepthPx, maxDepthPx);
  let activeSpan = max(depthRect.zw - depthRect.xy, vec2<f32>(1.0));
  let uv = clamp(
    (vec2<f32>(depthPixel) + vec2<f32>(0.5) - depthRect.xy) / activeSpan,
    vec2<f32>(0.0),
    vec2<f32>(1.0),
  );
  var backdropColor = vec3<f32>(0.0);
  if (hasValidBackdrop) {
    let colorScale = colorSizeF / depthSizeF;
    let colorRect = waterNormalizeSubViewportRectPx(
      depthRect.xy * colorScale,
      depthRect.zw * colorScale,
      colorSizeF,
    );
    let minColorPx = vec2<i32>(floor(colorRect.xy));
    let maxColorPx = max(minColorPx, vec2<i32>(floor(colorRect.zw)) - vec2<i32>(1));
    let colorPixel = clamp(vec2<i32>(floor(clampedDepthPos * colorScale)), minColorPx, maxColorPx);
    backdropColor = slwLoadSceneBackdropColor(colorPixel);
  }
  return WaterSceneSample(
    backdropColor,
    textureLoad(slwOpaqueRawDepthTexture, depthPixel, 0),
    uv,
  );
}

fn waterSceneSample(pixelPosition: vec2<f32>) -> WaterSceneSample {
  let sizeF = vec2<f32>(max(textureDimensions(slwOpaqueRawDepthTexture), vec2<u32>(1u)));
  return waterSceneSampleInRect(pixelPosition, vec2<f32>(0.0), sizeF);
}

fn waterRefractedSceneSampleBilateralInRect(
  original: WaterSceneSample,
  pixelPosition: vec2<f32>,
  waterSurfaceDepthM: f32,
  slopeToleranceM: f32,
  offset: vec2<f32>,
  projection: vec4<f32>,
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
) -> WaterSceneSample {
  if (all(abs(offset) <= vec2<f32>(1e-5))) {
    return original;
  }
  let rawColorDims = slwSceneBackdropDimensions();
  let hasValidBackdrop = rawColorDims.x > 1u || rawColorDims.y > 1u;
  let colorSize = max(vec2<i32>(rawColorDims), vec2<i32>(1));
  let depthSize = max(vec2<i32>(textureDimensions(slwOpaqueRawDepthTexture)), vec2<i32>(1));
  let colorSizeF = vec2<f32>(colorSize);
  let depthSizeF = vec2<f32>(depthSize);
  let invDepthSize = vec2<f32>(1.0) / depthSizeF;
  let depthRect = waterNormalizeSubViewportRectPx(rectMinPx, rectMaxPx, depthSizeF);
  let minDepthPx = vec2<i32>(floor(depthRect.xy));
  let maxDepthPx = max(minDepthPx, vec2<i32>(floor(depthRect.zw)) - vec2<i32>(1));
  let colorScale = colorSizeF / depthSizeF;
  let colorRect = waterNormalizeSubViewportRectPx(
    depthRect.xy * colorScale,
    depthRect.zw * colorScale,
    colorSizeF,
  );
  let minColorPx = vec2<i32>(floor(colorRect.xy));
  let maxColorPx = max(minColorPx, vec2<i32>(floor(colorRect.zw)) - vec2<i32>(1));
  let displacedDepthPos = waterClampSubViewportRectPos(
    pixelPosition + offset,
    depthRect.xy,
    depthRect.zw,
    depthSizeF,
  );
  // Bias UV by (0.5 / 256.0) * InvTexSize before 2x2 Gather block selection.
  let biasedUv = displacedDepthPos * invDepthSize + vec2<f32>(0.5 / 256.0) * invDepthSize;
  let position = biasedUv * depthSizeF - vec2<f32>(0.5);
  let first = vec2<i32>(floor(position));
  let fraction = fract(position);
  var colorSum = vec3<f32>(0.0);
  var sceneDepthSum = 0.0;
  var uvSum = vec2<f32>(0.0);
  var weightsSum = 0.0;
  for (var y = 0; y < 2; y++) {
    for (var x = 0; x < 2; x++) {
      let bilinearWeight =
        select(1.0 - fraction.x, fraction.x, x == 1) *
        select(1.0 - fraction.y, fraction.y, y == 1);
      let depthPixel = clamp(first + vec2<i32>(x, y), minDepthPx, maxDepthPx);
      let tapDepthPos = vec2<f32>(depthPixel) + vec2<f32>(0.5);
      let tapDeviceZ = textureLoad(slwOpaqueRawDepthTexture, depthPixel, 0);
      let tapSceneDepth = waterConvertFromDeviceZ(tapDeviceZ, projection);
      // Reject foreground taps where (SceneDepth + SlopeTolerance) < WaterSurfaceSceneDepth.
      let bilateralWeight = select(0.0, 1.0, (tapSceneDepth + slopeToleranceM) >= waterSurfaceDepthM);
      let finalWeight = bilinearWeight * bilateralWeight;
      if (finalWeight > 0.0) {
        weightsSum += finalWeight;
        sceneDepthSum += tapSceneDepth * finalWeight;
        if (hasValidBackdrop) {
          let colorTapPos = waterClampSubViewportRectPos(
            tapDepthPos * colorScale,
            colorRect.xy,
            colorRect.zw,
            colorSizeF,
          );
          let colorPixel = clamp(vec2<i32>(floor(colorTapPos)), minColorPx, maxColorPx);
          colorSum += slwLoadSceneBackdropColor(colorPixel) * finalWeight;
        }
        uvSum += tapDepthPos * finalWeight;
      }
    }
  }
  if (weightsSum <= 1e-5) {
    return original;
  }
  let invWeightsSum = 1.0 / weightsSum;
  let outSceneDepth = sceneDepthSum * invWeightsSum;
  let outDeviceZ = waterConvertToDeviceZ(outSceneDepth, projection);
  let activeSpan = max(depthRect.zw - depthRect.xy, vec2<f32>(1.0));
  let viewportUv = clamp(
    (uvSum * invWeightsSum - depthRect.xy) / activeSpan,
    vec2<f32>(0.0),
    vec2<f32>(1.0),
  );
  return WaterSceneSample(colorSum * invWeightsSum, outDeviceZ, viewportUv);
}
