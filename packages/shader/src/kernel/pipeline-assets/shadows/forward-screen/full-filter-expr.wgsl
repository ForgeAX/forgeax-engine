
fn spotDefaultShadowParams(metadata : u32) -> vec4<f32> {
  return vec4<f32>(f32(max((metadata >> 8u) & 0xffu, 1u)), 0.0, 6.0, 1.0);
}

fn spotShadowVisibilityAtClip(splane : vec4<f32>, tile : i32, depthBias : f32,
    shadowControls : vec4<f32>, shadowIntensity : f32, pixel : vec2<f32>, grad : vec2<f32>) -> f32 {
  let invW = select(1.0 / splane.w, 0.0, abs(splane.w) < 1e-6);
  let clipUv = splane.xy * invW * vec2<f32>(0.5, -0.5) + 0.5;
  let depthRef = splane.z * invW;
  if (!(clipUv.x >= 0.0 && clipUv.x <= 1.0 && clipUv.y >= 0.0 && clipUv.y <= 1.0 && depthRef >= 0.0 && depthRef <= 1.0)) {
    return 1.0;
  }
  let aspect = max(shadowControls.w, 1e-6);
  let viewportScale = vec2<f32>(min(1.0, aspect), min(1.0, 1.0 / aspect));
  let uv = clipUv * viewportScale;
  let useGrad = shadowControls.y <= 0.5;
  let effGrad = select(vec2<f32>(0.0), grad, useGrad);
  let texel = vec2<f32>(1.0) / vec2<f32>(textureDimensions(spotShadowMap, 0));
  let texelDz = max(abs(effGrad.x) * texel.x, abs(effGrad.y) * texel.y);
  let slopeBias = select(0.0, max(2.0 * texelDz, 0.00015), useGrad);
  let biasedDepth = saturate(depthRef + depthBias + slopeBias);
  var shadowFactor = 1.0;
  if (shadowControls.z == 1.0) {
    shadowFactor = sampleShadow2dNearest(spotShadowMap, uv, tile, biasedDepth, viewportScale);
  } else if (shadowControls.z == 7.0) {
    shadowFactor = sampleShadow2dSoft(spotShadowMap, uv, tile, texel, biasedDepth, viewportScale);
  } else {
    shadowFactor = sampleShadow2dPunctual(spotShadowMap, uv, tile, texel * vec2<f32>(1.0, 1.0 / aspect),
      biasedDepth, shadowControls.x, pixel, viewportScale, effGrad);
  }
  return mix(1.0, shadowFactor, saturate(shadowIntensity));
}

fn spotVisibility(pixel : vec2<f32>, light : DirectLightSlot, receiver : PunctualReceiver,
    tile : i32, filterParams : vec4<f32>) -> vec4<f32> {
  let matrix = screenToShadow.spot[u32(tile)];
  let clip = matrix * receiver.clip;
  let coord = vec2<i32>(pixel);
  let extent = vec2<i32>(textureDimensions(sceneDepth));
  let depthDelta = vec2<f32>(
    receiverAxisDepthDelta(coord, vec2<i32>(1, 0), receiver.clip.z, extent),
    receiverAxisDepthDelta(coord, vec2<i32>(0, 1), receiver.clip.z, extent));
  let projected = clip.xyz / select(clip.w, 1.0, abs(clip.w) < 1e-6);
  let grad = receiverShadowGradient(matrix, clip, projected, depthDelta);
  let intensity = light.auxiliary.z * screenToShadow.spotFade[tile];
  return vec4<f32>(spotShadowVisibilityAtClip(clipFromShadowUv(clip),
    tile, light.auxiliary.x, filterParams, intensity, pixel, grad));
}

@fragment fn fs_spot(in : PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = lights[in.lightSlot];
  let receiver = spotReceiver(in, light);
  if (!receiver.covered) { discard; }
  let tile = i32(light.metadata.y & 3u);
#ifdef ROUTE_A_SHADOW_PARAMS
  return spotVisibility(in.position.xy, light, receiver, tile, shadowParams[8 + tile]);
#else
  return spotVisibility(in.position.xy, light, receiver, tile, spotDefaultShadowParams(light.metadata.x));
#endif
}

@fragment fn fs_spot_compact(in : PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = lights[in.lightSlot];
  let receiver = spotReceiver(in, light);
  if (!receiver.covered) { discard; }
  let tile = i32(light.metadata.y & 3u);
  return spotVisibility(in.position.xy, light, receiver, tile, spotDefaultShadowParams(light.metadata.x));
}

@fragment fn fs_spot_gather(in : PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = lights[in.lightSlot];
  let receiver = spotReceiver(in, light);
  if (!receiver.covered) { discard; }
  let tile = i32(light.metadata.y & 3u);
  let clip = screenToShadow.spot[u32(tile)] * receiver.clip;
  let projected = clip.xyz / clip.w;
  if (!(all(projected >= vec3<f32>(0.0)) && all(projected <= vec3<f32>(1.0)))) { return vec4<f32>(1.0); }
  let footprint = projected.xy * screenToShadow.atlas.z - 0.5;
  let phase = fract(footprint);
  let center = (floor(footprint) + 1.0) * screenToShadow.atlas.w;
  let depth = projected.z + light.auxiliary.x;
  let top = projectionRow(
    textureGatherCompare(spotShadowMap, shadowSampler, center, tile, depth, vec2<i32>(-1, -1)),
    textureGatherCompare(spotShadowMap, shadowSampler, center, tile, depth, vec2<i32>(1, -1)), phase.x);
  let bottom = projectionRow(
    textureGatherCompare(spotShadowMap, shadowSampler, center, tile, depth, vec2<i32>(-1, 1)),
    textureGatherCompare(spotShadowMap, shadowSampler, center, tile, depth, vec2<i32>(1, 1)), phase.x);
  let visibility = (top.x * (1.0 - phase.y) + top.y + bottom.x + bottom.y * phase.y) * (1.0 / 9.0);
  return vec4<f32>(mix(1.0, visibility, light.auxiliary.z * screenToShadow.spotFade[tile]));
}
