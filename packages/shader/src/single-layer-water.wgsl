#define_import_path forgeax::single-layer-water

struct WaterSceneSample {
  color: vec3<f32>,
  rawDepth: f32,
  uv: vec2<f32>,
};

fn waterSceneSample(pixelPosition: vec2<f32>) -> WaterSceneSample {
  let sizeF = vec2<f32>(max(textureDimensions(surfaceBackdropTexture), vec2<u32>(1u)));
  return waterSceneSampleInRect(pixelPosition, vec2<f32>(0.0), sizeF);
}

fn waterSceneSampleInRect(
  pixelPosition: vec2<f32>,
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
) -> WaterSceneSample {
  let colorSize = max(vec2<i32>(textureDimensions(surfaceBackdropTexture)), vec2<i32>(1));
  let depthSize = max(vec2<i32>(textureDimensions(surfaceRawDepthTexture)), vec2<i32>(1));
  let colorSizeF = vec2<f32>(colorSize);
  let depthSizeF = vec2<f32>(depthSize);
  let rect = waterNormalizeSubViewportRectPx(rectMinPx, rectMaxPx, colorSizeF);
  let clampedPos = waterClampSubViewportRectPos(pixelPosition, rect.xy, rect.zw, colorSizeF);
  let minColorPx = vec2<i32>(floor(rect.xy));
  let maxColorPx = max(minColorPx, vec2<i32>(floor(rect.zw)) - vec2<i32>(1));
  let colorPixel = clamp(vec2<i32>(floor(clampedPos)), minColorPx, maxColorPx);
  let depthScale = depthSizeF / colorSizeF;
  let depthRect = waterNormalizeSubViewportRectPx(rect.xy * depthScale, rect.zw * depthScale, depthSizeF);
  let minDepthPx = vec2<i32>(floor(depthRect.xy));
  let maxDepthPx = max(minDepthPx, vec2<i32>(floor(depthRect.zw)) - vec2<i32>(1));
  let depthPixel = clamp(vec2<i32>(floor(clampedPos * depthScale)), minDepthPx, maxDepthPx);
  let activeSpan = max(rect.zw - rect.xy, vec2<f32>(1.0));
  let uv = clamp((vec2<f32>(colorPixel) + vec2<f32>(0.5) - rect.xy) / activeSpan, vec2<f32>(0.0), vec2<f32>(1.0));
  return WaterSceneSample(
    textureLoad(surfaceBackdropTexture, colorPixel, 0).rgb,
    textureLoad(surfaceRawDepthTexture, depthPixel, 0).r,
    uv,
  );
}

// UE 5.8 SingleLayerWaterCommon.ush:47-61 GetSingleLayerWaterRefractionUVMinMax (PixelSafeGuardBand = 0.55)
// & SampleSceneDepthWithoutWaterBilateral: clamp refracted color & depth taps strictly inside the active
// sub-viewport / DRS rectangle [uvMin + 0.55 * invTexSize, uvMax - 0.55 * invTexSize] so distorted UVs
// never bleed into unrendered texels outside the active viewport.
fn waterClampSubViewportPos(pixelPos: vec2<f32>, sizeF: vec2<f32>) -> vec2<f32> {
  return waterClampSubViewportRectPos(pixelPos, vec2<f32>(0.0), sizeF, sizeF);
}

fn waterNormalizeSubViewportRectPx(
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
  sizeF: vec2<f32>,
) -> vec4<f32> {
  let safeSize = max(sizeF, vec2<f32>(1.0));
  let validRect = rectMaxPx.x > rectMinPx.x + 1e-4 && rectMaxPx.y > rectMinPx.y + 1e-4;
  let minPx = select(vec2<f32>(0.0), clamp(floor(rectMinPx), vec2<f32>(0.0), safeSize - vec2<f32>(1.0)), validRect);
  let maxPx = select(safeSize, clamp(floor(rectMaxPx), minPx + vec2<f32>(1.0), safeSize), validRect);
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

fn waterRefractionSafeUvMinMax(
  uvMin: vec2<f32>,
  uvMax: vec2<f32>,
  invTexSize: vec2<f32>,
) -> vec4<f32> {
  let lo = clamp(uvMin, vec2<f32>(0.0), vec2<f32>(1.0));
  let hi = clamp(uvMax, lo, vec2<f32>(1.0));
  let midUv = 0.5 * (lo + hi);
  let guardUv = vec2<f32>(0.55) * max(invTexSize, vec2<f32>(0.0));
  let safeMin = min(lo + guardUv, midUv);
  let safeMax = max(safeMin, hi - guardUv);
  return vec4<f32>(safeMin, safeMax);
}

fn waterClampRefractionUv(
  uv: vec2<f32>,
  uvMin: vec2<f32>,
  uvMax: vec2<f32>,
  invTexSize: vec2<f32>,
) -> vec2<f32> {
  let bounds = waterRefractionSafeUvMinMax(uvMin, uvMax, invTexSize);
  return clamp(uv, bounds.xy, bounds.zw);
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
  let colorSize = max(vec2<i32>(textureDimensions(surfaceBackdropTexture)), vec2<i32>(1));
  let depthSize = max(vec2<i32>(textureDimensions(surfaceRawDepthTexture)), vec2<i32>(1));
  let colorSizeF = vec2<f32>(colorSize);
  let depthSizeF = vec2<f32>(depthSize);
  let invTexSize = vec2<f32>(1.0) / colorSizeF;
  let rect = waterNormalizeSubViewportRectPx(rectMinPx, rectMaxPx, colorSizeF);
  let minColorPx = vec2<i32>(floor(rect.xy));
  let maxColorPx = max(minColorPx, vec2<i32>(floor(rect.zw)) - vec2<i32>(1));
  let depthScale = depthSizeF / colorSizeF;
  let depthRect = waterNormalizeSubViewportRectPx(rect.xy * depthScale, rect.zw * depthScale, depthSizeF);
  let minDepthPx = vec2<i32>(floor(depthRect.xy));
  let maxDepthPx = max(minDepthPx, vec2<i32>(floor(depthRect.zw)) - vec2<i32>(1));
  let displacedPosition = waterClampSubViewportRectPos(pixelPosition + offset, rect.xy, rect.zw, colorSizeF);
  // UE 5.8 SingleLayerWaterCommon.ush:123, 129: bias UV by (0.5 / 256.0) * InvTexSize before 2x2 Gather block selection.
  let biasedUv = displacedPosition * invTexSize + vec2<f32>(0.5 / 256.0) * invTexSize;
  let position = biasedUv * colorSizeF - vec2<f32>(0.5);
  let first = vec2<i32>(floor(position));
  let fraction = fract(position);
  var colorSum = vec3<f32>(0.0);
  var sceneDepthSum = 0.0;
  var uvSum = vec2<f32>(0.0);
  var weightsSum = 0.0;
  for (var y = 0; y < 2; y++) {
    for (var x = 0; x < 2; x++) {
      let bilinearWeight = select(1.0 - fraction.x, fraction.x, x == 1) *
        select(1.0 - fraction.y, fraction.y, y == 1);
      let colorPixel = clamp(first + vec2<i32>(x, y), minColorPx, maxColorPx);
      let tapPosition = vec2<f32>(colorPixel) + vec2<f32>(0.5);
      let depthTapPos = waterClampSubViewportRectPos(tapPosition * depthScale, depthRect.xy, depthRect.zw, depthSizeF);
      let depthPixel = clamp(vec2<i32>(floor(depthTapPos)), minDepthPx, maxDepthPx);
      let tapDeviceZ = textureLoad(surfaceRawDepthTexture, depthPixel, 0).r;
      let tapSceneDepth = waterConvertFromDeviceZ(tapDeviceZ, projection);
      // UE 5.8 SingleLayerWaterCommon.ush:138: reject foreground taps where (SceneDepth + SlopeTolerance) < WaterSurfaceSceneDepth.
      let bilateralWeight = select(0.0, 1.0, (tapSceneDepth + slopeToleranceM) >= waterSurfaceDepthM);
      let finalWeight = bilinearWeight * bilateralWeight;
      if (finalWeight > 0.0) {
        weightsSum += finalWeight;
        sceneDepthSum += tapSceneDepth * finalWeight;
        colorSum += textureLoad(surfaceBackdropTexture, colorPixel, 0).rgb * finalWeight;
        uvSum += tapPosition * finalWeight;
      }
    }
  }
  // UE 5.8 SingleLayerWaterCommon.ush:150-156 & SingleLayerWaterShading.ush:140-146.
  if (weightsSum <= 1e-5) {
    return original;
  }
  let invWeightsSum = 1.0 / weightsSum;
  let outSceneDepth = sceneDepthSum * invWeightsSum;
  let outDeviceZ = waterConvertToDeviceZ(outSceneDepth, projection);
  let activeSpan = max(rect.zw - rect.xy, vec2<f32>(1.0));
  let viewportUv = clamp((uvSum * invWeightsSum - rect.xy) / activeSpan, vec2<f32>(0.0), vec2<f32>(1.0));
  return WaterSceneSample(colorSum * invWeightsSum, outDeviceZ, viewportUv);
}
