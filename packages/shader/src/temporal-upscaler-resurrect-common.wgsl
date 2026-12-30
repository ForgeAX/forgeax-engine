// Snapshot-history resurrection reprojection for newly disoccluded pixels:
// the pixel of the persistent snapshot frame that sees the surface at this pixel, read bilinearly
// inside the snapshot viewport, then rescaled from its stored exposure to the current frame's
// exposure in GCS. Alpha carries the snapshot uncertainty, or -1 when off-screen / invalid depth.
fn temporalUpscalerResurrectGuide(pixel: vec2<i32>) -> vec4<f32> {
  let temporal = unpackSceneTemporalV1(textureLoad(dilated, pixel, 0));
  if (!temporal.validDepth) { return vec4<f32>(0.0, 0.0, 0.0, -1.0); }
  let uv = (vec2<f32>(pixel) + 0.5) / params.inputSize;
  let snapshot = temporalUpscalerResurrectionScreen(uv, temporal.viewDepth, params.clipToResurrectionClip, params.projectionZ);
  let screen = snapshot.xy;
  if (snapshot.z <= 0.0 || any(abs(screen) > vec2<f32>(1.0))) { return vec4<f32>(0.0, 0.0, 0.0, -1.0); }
  let size = vec2<f32>(textureDimensions(resurrectionGuide));
  let low = 0.5 / size;
  let high = (params.inputSize - 0.5) / size;
  let sampleUv = clamp(temporalUpscalerScreenToUv(screen) * params.inputSize / size, low, high);
  let guide = textureSampleLevel(resurrectionGuide, linearSampler, sampleUv, 0.0);
  let ratio = temporalUpscalerExposureRatio(params.flicker.z, bitcast<f32>(params.resurrection.y));
  return vec4<f32>(temporalUpscalerCorrectGcsExposure(guide.rgb, ratio), max(guide.a, 0.0));
}
