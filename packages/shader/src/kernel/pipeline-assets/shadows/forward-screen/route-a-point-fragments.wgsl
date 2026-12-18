
fn sampleShadowCubeVogel(lightLocal : vec3<f32>, layer : i32, depthRef : f32,
    kernelSize : f32, pixel : vec2<f32>) -> f32 {
  let radius = max(0.0, (kernelSize - 1.0) * 0.5);
  if (radius == 0.0) {
    return textureSampleCompareLevel(pointShadowMap, shadowSampler, lightLocal, layer, depthRef);
  }
  let direction = normalize(lightLocal);
  let tangent = normalize(cross(direction,
    select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), abs(direction.x) > abs(direction.z))));
  let bitangent = cross(direction, tangent);
  let texel = radius / f32(textureDimensions(pointShadowMap).x);
  let rot = shadowVogelRotation(pixel);
  var lit = 0.0;
  for (var i = 0u; i < 5u; i++) {
    let pt = SHADOW_VOGEL_OFFSETS[i];
    let off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x);
    lit += textureSampleCompareLevel(pointShadowMap, shadowSampler,
      direction + (tangent * off.x + bitangent * off.y) * texel, layer, depthRef);
  }
  return lit * 0.2;
}

fn pointShadowVisibility(worldPos : vec3<f32>, layer : i32, near : f32, far : f32, depthBias : f32,
    shadowControls : vec4<f32>, shadowPosition : vec3<f32>, pixel : vec2<f32>) -> f32 {
  let constantBias = shadowControls.y > 0.5;
  let lightLocal = worldPos - shadowPosition;
  let absV = abs(lightLocal);
  let largest = max(absV.x, max(absV.y, absV.z));
  if (constantBias && !(largest >= near && largest <= far)) { return 1.0; }
  let largestAxis = max(largest - select(depthBias, 0.0, constantBias), near);
  let denom = max(largestAxis * (far - near), 1e-6);
  let depthRef = clamp(near * (far - largestAxis) / denom, 0.0, 1.0) + select(0.0, depthBias, constantBias);
  var direction = lightLocal;
  if (shadowControls.w == 1.0) {
    let size = f32(textureDimensions(pointShadowMap).x);
    let ratio = lightLocal / max(largest, 1e-6);
    let snapped = (floor((ratio * 0.5 + vec3<f32>(0.5)) * size) + vec3<f32>(0.5)) / size * 2.0 - vec3<f32>(1.0);
    direction = select(snapped, ratio, abs(ratio) >= vec3<f32>(1.0));
  }
  let factor = sampleShadowCubeVogel(direction, layer, depthRef,
    select(shadowControls.x, 1.0, shadowControls.w == 1.0), pixel);
  return mix(1.0, factor, shadowControls.z);
}

fn pointProjection(pixel : vec2<f32>, light : DirectLightSlot, receiver : PunctualReceiver,
    basic : bool) -> vec4<f32> {
  let layer = i32(light.metadata.y & 3u);
  let shadow = shadowParams[layer];
  let controls = shadowParams[4 + layer];
  let visibility = pointShadowVisibility(receiver.position, layer, shadow.x, shadow.y, shadow.z,
    vec4<f32>(select(controls.x, 1.0, basic), controls.yzw), shadowParams[12 + layer].xyz, pixel);
  return vec4<f32>(mix(1.0, visibility, screenToShadow.pointFade[layer]));
}

@fragment fn fs_point(in : PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = lights[in.lightSlot];
  let receiver = punctualReceiver(in, light);
  if (!receiver.covered) { discard; }
  return pointProjection(in.position.xy, light, receiver, false);
}

@fragment fn fs_point_basic(in : PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = lights[in.lightSlot];
  let receiver = punctualReceiver(in, light);
  if (!receiver.covered) { discard; }
  return pointProjection(in.position.xy, light, receiver, true);
}
