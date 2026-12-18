#ifndef WATER_SLW_COMPACT
fn waterInfoFilteredSampleAt(worldXZ: vec2<f32>, vertexHeightMapping: bool) -> vec4<f32> {
  let dimensions = max(waterInfoDescriptor.sliceAndSize.yz, vec2<u32>(1u));
  let center = waterInfoDescriptor.centerAndExtent.xy;
  let extent = max(waterInfoDescriptor.centerAndExtent.zw, vec2<f32>(0.000001));
  let uv = clamp((worldXZ - center) / extent + vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let texelPosition = uv * vec2<f32>(dimensions) - vec2<f32>(0.5);
  let low = vec2<i32>(floor(texelPosition));
  let high = low + vec2<i32>(1);
  let fraction = fract(texelPosition);
  let maximum = vec2<i32>(dimensions) - vec2<i32>(1);
  let p00 = textureLoad(waterInfoTexture, clamp(low, vec2<i32>(0), maximum), 0);
  let p10 = textureLoad(waterInfoTexture, clamp(vec2<i32>(high.x, low.y), vec2<i32>(0), maximum), 0);
  let p01 = textureLoad(waterInfoTexture, clamp(vec2<i32>(low.x, high.y), vec2<i32>(0), maximum), 0);
  let p11 = textureLoad(waterInfoTexture, clamp(high, vec2<i32>(0), maximum), 0);
  let bilinear = mix(mix(p00, p10, fraction.x), mix(p01, p11, fraction.x), fraction.y);
  if (!vertexHeightMapping) { return bilinear; }
  let weights = vec4<f32>((1.0 - fraction.x) * (1.0 - fraction.y), fraction.x * (1.0 - fraction.y), (1.0 - fraction.x) * fraction.y, fraction.x * fraction.y);
  let validWeights = weights * vec4<f32>(select(0.0, 1.0, p00.z > 0.0), select(0.0, 1.0, p10.z > 0.0), select(0.0, 1.0, p01.z > 0.0), select(0.0, 1.0, p11.z > 0.0));
  let weightSum = dot(validWeights, vec4<f32>(1.0));
  var encodedHeight = 0.0;
  if (weightSum > 0.0) { encodedHeight = dot(validWeights, vec4<f32>(p00.z, p10.z, p01.z, p11.z)) / weightSum; }
  return vec4<f32>(bilinear.xy, encodedHeight, bilinear.w);
}

fn waterInfoSampleAt(worldXZ: vec2<f32>) -> vec4<f32> {
  return waterInfoFilteredSampleAt(worldXZ, false);
}

fn waterInfoHeightDepth(worldXZ: vec2<f32>) -> vec3<f32> {
  let info = waterInfoSampleAt(worldXZ);
  let groundYM = mix(waterInfoDescriptor.heightRange.z, waterInfoDescriptor.heightRange.y, clamp(info.w, 0.0, 1.0));
  let waterYM = select(groundYM - 2.56, mix(waterInfoDescriptor.heightRange.x, waterInfoDescriptor.heightRange.y, clamp(info.z, 0.0, 1.0)), info.z > 0.0);
  return vec3<f32>(waterYM, max(waterYM - groundYM, 0.0), select(0.0, 1.0, info.z > 0.0));
}

fn waterDynamicBoundsContains(bodyIndex: u32, worldPositionM: vec3<f32>) -> bool {
  let body = waterBodyData[bodyIndex];
  let bounds = body.dynamicBoundsCenterExtentXZ;
  if (any(bounds.zw <= vec2<f32>(0.0))) { return true; }
  let minimum = bounds.xy - bounds.zw * 0.5;
  let maximum = bounds.xy + bounds.zw * 0.5;
  let sourceMode = (body.modeZoneSlice.x >> 1u) & 3u;
  if (sourceMode == 1u) {
    return all(worldPositionM.xz >= minimum) && all(worldPositionM.xz <= maximum);
  }
  return true;
}

fn waterInfoContainsWorldXZ(worldXZ: vec2<f32>) -> bool {
  let extent = waterInfoDescriptor.centerAndExtent.zw;
  if (any(extent <= vec2<f32>(0.0))) { return false; }
  let rawUv = (worldXZ - waterInfoDescriptor.centerAndExtent.xy) / extent + vec2<f32>(0.5);
  return all(rawUv >= vec2<f32>(0.0)) && all(rawUv <= vec2<f32>(1.0));
}

fn waterBodyVelocity(bodyIndex: u32, worldXZ: vec2<f32>, vertexFlowMPerSec: vec2<f32>) -> vec2<f32> {
  let body = waterBodyData[bodyIndex];
  let sourceMode = (body.modeZoneSlice.x >> 1u) & 3u;
  if (sourceMode == 2u) {
    let baked = waterBakedSample(bodyIndex, worldXZ);
    if (baked.valid) { return baked.heightDepthVelocity.zw; }
  }
  if (sourceMode == 1u && waterInfoContainsWorldXZ(worldXZ)) {
    return waterInfoSampleAt(worldXZ).xy * 20.48 - vec2<f32>(10.24);
  }
  if (any(body.fixedHeightDepthVelocity.zw != vec2<f32>(0.0))) {
    return body.fixedHeightDepthVelocity.zw;
  }
  return vertexFlowMPerSec;
}

fn waterBodyHeightDepth(bodyIndex: u32, worldXZ: vec2<f32>, _bakedFallback: vec3<f32>) -> vec3<f32> {
  let body = waterBodyData[bodyIndex];
  let sourceMode = (body.modeZoneSlice.x >> 1u) & 3u;
  if (sourceMode == 2u) {
    let baked = waterBakedHeightDepth(bodyIndex, worldXZ);
    if (baked.z > 0.5) { return baked; }
  }
  if (sourceMode == 1u && waterInfoContainsWorldXZ(worldXZ)) {
    let info = waterInfoHeightDepth(worldXZ);
    if (info.z > 0.5) { return info; }
  }
  return vec3<f32>(body.fixedHeightDepthVelocity.xy, 1.0);
}

fn waterHeightMappingVS(bodyIndex: u32, worldPositionM: vec3<f32>, bakedFallback: vec3<f32>) -> WaterHeightMappingResult {
  let body = waterBodyData[bodyIndex];
  var sample = waterBodyHeightDepth(bodyIndex, worldPositionM.xz, bakedFallback);
  let sourceMode = (body.modeZoneSlice.x >> 1u) & 3u;
  if (sourceMode == 1u && waterInfoContainsWorldXZ(worldPositionM.xz) && (body.waveRange.w & 2u) == 0u) {
    let encodedHeight = waterInfoFilteredSampleAt(worldPositionM.xz, true).z;
    sample.x = mix(waterInfoDescriptor.heightRange.x, waterInfoDescriptor.heightRange.y, clamp(encodedHeight, 0.0, 1.0));
    sample.z = select(0.0, 1.0, encodedHeight > 0.0);
  }
  let delta = select(0.0, sample.x - worldPositionM.y, sample.z > 0.5 && (body.waveRange.w & 2u) == 0u);
  let deltaWpoM = vec3<f32>(0.0, delta, 0.0);
  return WaterHeightMappingResult(worldPositionM + deltaWpoM, deltaWpoM);
}
#endif

struct SlwOceanClipmapVertex {
  localXZ: vec2<f32>,
  bodyRelXZ: vec2<f32>,
  spacingM: f32,
  waveWeight: f32,
};

fn slwResolveOceanClipmap(pos: vec3<f32>, vertUv: vec2<f32>) -> SlwOceanClipmapVertex {
  if (u_mat.extra[30u].x < 0.5) {
    return SlwOceanClipmapVertex(pos.xz, pos.xz, 0.0, 1.0);
  }
  let snapXZ = u_mat.extra[29u].xy;
  let centerXZ = u_mat.extra[30u].yz;
  let maxWaveHalfM = max(u_mat.extra[30u].w, 16.0);
  if (vertUv.y > 1.5) {
    let pad = vec2<f32>(maxWaveHalfM + 2048.0);
    let outerHalf = max(u_mat.extra[9u].zw, pad);
    let minCorner = min(centerXZ - outerHalf, snapXZ - pad);
    let maxCorner = max(centerXZ + outerHalf, snapXZ + pad);
    let skirtXZ = mix(minCorner, maxCorner, clamp(pos.xz * 0.5 + vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(1.0)));
    return SlwOceanClipmapVertex(skirtXZ, skirtXZ - centerXZ, maxWaveHalfM, 0.0);
  }
  let cellM = max(vertUv.x, 0.25);
  let localXZ = pos.xz + snapXZ;
  // Outer perimeter vertices are welded to the next ring's inner perimeter in mesh topology;
  // blend spacingM smoothly so wave Nyquist attenuation matches bit-for-bit across ring seams.
  let ringCheb = max(abs(pos.x), abs(pos.z));
  let spacingM = select(
    cellM,
    mix(cellM, cellM * 2.0, smoothstep(cellM * 44.0, cellM * 64.0, ringCheb)),
    vertUv.y < 0.5,
  );
  let ringFade = 1.0 - smoothstep(maxWaveHalfM * 0.72, maxWaveHalfM * 0.98, ringCheb);
  return SlwOceanClipmapVertex(localXZ, localXZ - centerXZ, spacingM, ringFade);
}

fn slwActiveSubViewportRectPx(colorSizeF: vec2<f32>) -> vec4<f32> {
  let viewMinPx = max(u_view.frame_time_viewport.zw, vec2<f32>(0.0));
  let packedTargetPx = vec2<f32>(
    f32(u_view.view_flags.y & 0xffffu),
    f32((u_view.view_flags.y >> 16u) & 0xffffu),
  );
  let explicitSpanPx = u_mat.extra[16u].zw;
  let hasExplicitSpan = explicitSpanPx.x > 0.0 && explicitSpanPx.y > 0.0;
  let targetLimitPx = select(
    colorSizeF,
    min(colorSizeF, packedTargetPx),
    packedTargetPx.x > 0.0 && packedTargetPx.y > 0.0,
  );
  let viewMaxPx = select(targetLimitPx, min(colorSizeF, viewMinPx + explicitSpanPx), hasExplicitSpan);
  return waterNormalizeSubViewportRectPx(viewMinPx, viewMaxPx, colorSizeF);
}

fn waterSceneSample(pixelPosition: vec2<f32>) -> WaterSceneSample {
  let colorSize = max(vec2<i32>(textureDimensions(t_scene_backdrop, 0)), vec2<i32>(1));
  let depthSize = max(vec2<i32>(textureDimensions(surfaceRawDepthTexture)), vec2<i32>(1));
  let colorSizeF = vec2<f32>(colorSize);
  let depthSizeF = vec2<f32>(depthSize);
  let rect = slwActiveSubViewportRectPx(colorSizeF);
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
    textureLoad(t_scene_backdrop, colorPixel, 0).rgb,
    textureLoad(surfaceRawDepthTexture, depthPixel, 0),
    uv,
  );
}

fn waterRefractedSceneSample(
  original: WaterSceneSample,
  waterPosition: vec3<f32>,
  waterDepthGradient: vec2<f32>,
  offset: vec2<f32>,
) -> WaterSceneSample {
  if (!(original.rawDepth > 0.0 && original.rawDepth < waterPosition.z) ||
      all(abs(offset) <= vec2<f32>(1e-5))) {
    return original;
  }
  let colorSize = max(vec2<i32>(textureDimensions(t_scene_backdrop, 0)), vec2<i32>(1));
  let depthSize = max(vec2<i32>(textureDimensions(surfaceRawDepthTexture)), vec2<i32>(1));
  let colorSizeF = vec2<f32>(colorSize);
  let depthSizeF = vec2<f32>(depthSize);
  let rect = slwActiveSubViewportRectPx(colorSizeF);
  let minColorPx = vec2<i32>(floor(rect.xy));
  let maxColorPx = max(minColorPx, vec2<i32>(floor(rect.zw)) - vec2<i32>(1));
  let depthScale = depthSizeF / colorSizeF;
  let depthRect = waterNormalizeSubViewportRectPx(rect.xy * depthScale, rect.zw * depthScale, depthSizeF);
  let minDepthPx = vec2<i32>(floor(depthRect.xy));
  let maxDepthPx = max(minDepthPx, vec2<i32>(floor(depthRect.zw)) - vec2<i32>(1));
  let displacedPosition = waterClampSubViewportRectPos(waterPosition.xy + offset, rect.xy, rect.zw, colorSizeF);
  let position = displacedPosition - vec2<f32>(0.5);
  let first = vec2<i32>(floor(position));
  let fraction = fract(position);
  let slopeTolerance = max(abs(waterDepthGradient.x), abs(waterDepthGradient.y));
  var colorSum = vec3<f32>(0.0);
  var depthSum = 0.0;
  var uvSum = vec2<f32>(0.0);
  var weightSum = 0.0;
  for (var y = 0; y < 2; y++) {
    for (var x = 0; x < 2; x++) {
      let bilinearWeight = select(1.0 - fraction.x, fraction.x, x == 1) *
        select(1.0 - fraction.y, fraction.y, y == 1);
      if (bilinearWeight <= 0.0) { continue; }
      let colorPixel = clamp(first + vec2<i32>(x, y), minColorPx, maxColorPx);
      let tapPosition = vec2<f32>(colorPixel) + vec2<f32>(0.5);
      let depthTapPos = waterClampSubViewportRectPos(tapPosition * depthScale, depthRect.xy, depthRect.zw, depthSizeF);
      let depthPixel = clamp(vec2<i32>(floor(depthTapPos)), minDepthPx, maxDepthPx);
      let tapDepth = textureLoad(surfaceRawDepthTexture, depthPixel, 0);
      if (waterBilateralTapValid(tapDepth, tapPosition, waterPosition, waterDepthGradient, slopeTolerance)) {
        weightSum += bilinearWeight;
        depthSum += tapDepth * bilinearWeight;
        colorSum += textureLoad(t_scene_backdrop, colorPixel, 0).rgb * bilinearWeight;
        uvSum += tapPosition * bilinearWeight;
      }
    }
  }
  if (weightSum <= 1e-5) {
    return original;
  }
  let invWeight = 1.0 / weightSum;
  let activeSpan = max(rect.zw - rect.xy, vec2<f32>(1.0));
  let viewportUv = clamp((uvSum * invWeight - rect.xy) / activeSpan, vec2<f32>(0.0), vec2<f32>(1.0));
  return WaterSceneSample(colorSum * invWeight, depthSum * invWeight, viewportUv);
}

fn slwWorldDeltaToLocal(m: mat4x4<f32>, deltaWorld: vec3<f32>) -> vec3<f32> {
  let c0 = m[0].xyz;
  let c1 = m[1].xyz;
  let c2 = m[2].xyz;
  let adj0 = cross(c1, c2);
  let adj1 = cross(c2, c0);
  let adj2 = cross(c0, c1);
  let det = dot(c0, adj0);
  let invDet = select(1.0 / det, 0.0, abs(det) < 1e-12);
  return vec3<f32>(dot(adj0, deltaWorld), dot(adj1, deltaWorld), dot(adj2, deltaWorld)) * invDet;
}

fn slwWorldNormalToLocal(m: mat4x4<f32>, normalWorld: vec3<f32>) -> vec3<f32> {
  let c0 = m[0].xyz;
  let c1 = m[1].xyz;
  let c2 = m[2].xyz;
  let detSign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  return vec3<f32>(dot(c0, normalWorld), dot(c1, normalWorld), dot(c2, normalWorld)) * detSign;
}

fn slwSampleFluidField(worldXZ: vec2<f32>) -> vec4<f32> {
  if (u_mat.extra[15u].x < 0.5) { return vec4<f32>(0.0); }
  let grid = u_mat.extra[14u];
  let uv = (worldXZ - grid.xy) * grid.zw + vec2<f32>(0.5);
  if (any(uv <= vec2<f32>(0.0)) || any(uv >= vec2<f32>(1.0))) { return vec4<f32>(0.0); }
  let dims = vec2<i32>(textureDimensions(waterFluidTexture, 0));
  let pos = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(pos));
  let fr = pos - vec2<f32>(base);
  let last = max(dims - vec2<i32>(1), vec2<i32>(0));
  let a = textureLoad(waterFluidTexture, clamp(base, vec2<i32>(0), last), 0);
  let b = textureLoad(waterFluidTexture, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), last), 0);
  let c = textureLoad(waterFluidTexture, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), last), 0);
  let d = textureLoad(waterFluidTexture, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), last), 0);
  let edge = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  return mix(mix(a, b, fr.x), mix(c, d, fr.x), fr.y) * smoothstep(0.0, 0.05, edge);
}

fn slwOceanModeFlags() -> u32 {
  return u32(max(u_mat.extra[15u].w, 0.0) + 0.5);
}

fn slwOceanOutside(worldXZ: vec2<f32>) -> bool {
  let flags = slwOceanModeFlags();
  let worldMode = (flags >> 2u) & 3u;
  if (worldMode == 0u) { return false; }
  let at = worldXZ * u_mat.extra[15u].y - u_mat.extra[16u].xy;
  return any(at < vec2<f32>(0.0)) || any(at > vec2<f32>(1.0));
}

fn slwSampleBilinearPeriodic(tex: texture_2d<f32>, uv: vec2<f32>) -> vec4<f32> {
  let dims = max(vec2<i32>(textureDimensions(tex, 0)), vec2<i32>(1));
  let pos = fract(uv) * vec2<f32>(dims) - vec2<f32>(0.5);
  let fr = pos - floor(pos);
  let a = ((vec2<i32>(floor(pos)) % dims) + dims) % dims;
  let b = (a + vec2<i32>(1)) % dims;
  return mix(
    mix(textureLoad(tex, a, 0), textureLoad(tex, vec2<i32>(b.x, a.y), 0), fr.x),
    mix(textureLoad(tex, vec2<i32>(a.x, b.y), 0), textureLoad(tex, b, 0), fr.x),
    fr.y,
  );
}

fn slwOceanHeight(worldXZ: vec2<f32>) -> f32 {
  let flags = slwOceanModeFlags();
  if ((flags & 1u) == 0u || (flags & 2u) == 0u || slwOceanOutside(worldXZ)) { return 0.0; }
  let uv = worldXZ * u_mat.extra[15u].y - u_mat.extra[16u].xy;
  return slwSampleBilinearPeriodic(waterOceanTexture, uv).w;
}

fn slwOceanSlope(worldXZ: vec2<f32>) -> vec2<f32> {
  let flags = slwOceanModeFlags();
  if ((flags & 1u) == 0u || slwOceanOutside(worldXZ)) { return vec2<f32>(0.0); }
  let uv = worldXZ * u_mat.extra[15u].y - u_mat.extra[16u].xy;
  let n = normalize(slwSampleBilinearPeriodic(waterOceanTexture, uv).xyz);
  return (n.xz / max(n.y, 0.05)) * u_mat.extra[15u].z;
}

fn slwOceanFoam(worldXZ: vec2<f32>) -> f32 {
  let flags = slwOceanModeFlags();
  if ((flags & 1u) == 0u || ((flags >> 2u) & 3u) < 2u || slwOceanOutside(worldXZ)) { return 0.0; }
  let uv = worldXZ * u_mat.extra[15u].y - u_mat.extra[16u].xy;
  return slwSampleBilinearPeriodic(waterOceanFoamTexture, uv).x;
}

fn slwSampleZoneBed(worldXZ: vec2<f32>, fallbackDepth: f32) -> vec2<f32> {
  let invSpan = u_mat.extra[8u].zw;
  if (invSpan.x <= 0.0 || invSpan.y <= 0.0 || waterInfoDescriptor.centerAndExtent.z > 0.0) {
    return vec2<f32>(fallbackDepth, 1.0);
  }
  let uv = (worldXZ - u_mat.extra[8u].xy) * invSpan;
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    let edgeD = max(max(0.0 - uv.x, uv.x - 1.0), max(0.0 - uv.y, uv.y - 1.0));
    let bedVis = 1.0 - smoothstep(0.0, 0.08, edgeD);
    return vec2<f32>(mix(max(fallbackDepth, 36.0), fallbackDepth, bedVis), bedVis);
  }
  let dims = max(vec2<i32>(textureDimensions(waterInfoTexture, 0)), vec2<i32>(1));
  let maxC = dims - vec2<i32>(1);
  let tc = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let p0 = vec2<i32>(floor(tc));
  let f = fract(tc);
  let s = mix(
    mix(
      textureLoad(waterInfoTexture, clamp(p0, vec2<i32>(0), maxC), 0),
      textureLoad(waterInfoTexture, clamp(p0 + vec2<i32>(1, 0), vec2<i32>(0), maxC), 0),
      f.x,
    ),
    mix(
      textureLoad(waterInfoTexture, clamp(p0 + vec2<i32>(0, 1), vec2<i32>(0), maxC), 0),
      textureLoad(waterInfoTexture, clamp(p0 + vec2<i32>(1, 1), vec2<i32>(0), maxC), 0),
      f.x,
    ),
    f.y,
  );
  if (s.b < 0.5) { return vec2<f32>(max(fallbackDepth, 36.0), 0.0); }
  let macroD = s.r * 64.0 - 4.0;
  let shoreD = s.g * 6.0 - 1.0;
  return vec2<f32>(mix(macroD, shoreD, smoothstep(4.5, 3.0, macroD)) + u_mat.extra[13u].w, 1.0);
}

fn slwFarZoneWaveWeight(localXZ: vec2<f32>) -> f32 {
  let innerR = u_mat.extra[9u].xy;
  let outerR = u_mat.extra[9u].zw;
  if (outerR.x <= innerR.x + 1.0 && outerR.y <= innerR.y + 1.0) { return 1.0; }
  // For non-clipmap cooked ocean + far skirt, fade wave displacement to 0 before innerR so the
  // inner perimeter and far ocean skirt share exact y = waterY with zero T-junction cracks.
  let isClipmap = u_mat.extra[30u].x >= 0.5;
  let fadeStartX = select(innerR.x * 0.72, innerR.x * 0.82, isClipmap);
  let fadeStartZ = select(innerR.y * 0.72, innerR.y * 0.82, isClipmap);
  let fadeEndX = select(max(innerR.x * 0.98, innerR.x - 16.0), min(max(innerR.x + 1.0, outerR.x), innerR.x * 1.45 + 16.0), isClipmap);
  let fadeEndZ = select(max(innerR.y * 0.98, innerR.y - 16.0), min(max(innerR.y + 1.0, outerR.y), innerR.y * 1.45 + 16.0), isClipmap);
  let wx = 1.0 - smoothstep(fadeStartX, fadeEndX, abs(localXZ.x));
  let wz = 1.0 - smoothstep(fadeStartZ, fadeEndZ, abs(localXZ.y));
  return wx * wz;
}

fn slwResolveBodyDepthAndVis(bodyIdx: u32, worldXZ: vec2<f32>) -> vec2<f32> {
  let hd = waterBodyHeightDepth(bodyIdx, worldXZ, vec3<f32>(0.0));
  let extent = waterInfoDescriptor.centerAndExtent.zw;
  let rawUv = (worldXZ - waterInfoDescriptor.centerAndExtent.xy) / max(extent, vec2<f32>(1e-6)) + vec2<f32>(0.5);
  let inInfo = all(extent > vec2<f32>(0.0)) && all(rawUv >= vec2<f32>(0.0)) && all(rawUv <= vec2<f32>(1.0));
  if (inInfo) {
    return vec2<f32>(hd.y, select(0.0, 1.0, hd.z > 0.5));
  }
  if (u_mat.extra[8u].z > 0.0) {
    return slwSampleZoneBed(worldXZ, hd.y);
  }
  return vec2<f32>(hd.y, 1.0);
}

fn slwFragmentDepthAndVis(worldXZ: vec2<f32>, vsDepthM: f32) -> vec2<f32> {
  let extent = waterInfoDescriptor.centerAndExtent.zw;
  let rawUv = (worldXZ - waterInfoDescriptor.centerAndExtent.xy) / max(extent, vec2<f32>(1e-6)) + vec2<f32>(0.5);
  if (all(extent > vec2<f32>(0.0)) && all(rawUv >= vec2<f32>(0.0)) && all(rawUv <= vec2<f32>(1.0))) {
    let info = waterInfoHeightDepth(worldXZ);
    if (info.z > 0.5) { return vec2<f32>(info.y, 1.0); }
    return vec2<f32>(vsDepthM, 0.0);
  }
  if (u_mat.extra[8u].z > 0.0) {
    return slwSampleZoneBed(worldXZ, vsDepthM);
  }
  return vec2<f32>(vsDepthM, 1.0);
}

fn slwFragmentVelocity(worldXZ: vec2<f32>, vsFlow: vec2<f32>) -> vec2<f32> {
  if (waterInfoContainsWorldXZ(worldXZ)) {
    let info = waterInfoSampleAt(worldXZ);
    if (info.z > 0.0 || info.w > 0.0) {
      let maxSpeed = max(waterInfoDescriptor.heightRange.w, 10.24);
      return info.xy * (2.0 * maxSpeed) - vec2<f32>(maxSpeed);
    }
  }
  return vsFlow;
}

fn slwPointInExclusionObb(worldPos: vec3<f32>, r0: vec4<f32>, r1: vec4<f32>, r2: vec4<f32>) -> bool {
  if (dot(r0.xyz, r0.xyz) <= 1e-12) { return false; }
  let hp = vec4<f32>(worldPos, 1.0);
  let q = abs(vec3<f32>(dot(r0, hp), dot(r1, hp), dot(r2, hp)));
  return max(q.x, max(q.y, q.z)) <= 1.0;
}

fn slwScreenEdgeFade(localUv: vec2<f32>) -> f32 {
  let edge = min(min(localUv.x, 1.0 - localUv.x), min(localUv.y, 1.0 - localUv.y));
  return smoothstep(0.0, 0.08, edge);
}

fn slwSceneRawDepthAt(samplePx: vec2<f32>, backdropDims: vec2<f32>) -> f32 {
  let depthSize = max(vec2<i32>(textureDimensions(surfaceRawDepthTexture)), vec2<i32>(1));
  let depthPx = clamp(vec2<i32>(floor(samplePx * vec2<f32>(depthSize) / backdropDims)), vec2<i32>(0), depthSize - vec2<i32>(1));
  return textureLoad(surfaceRawDepthTexture, depthPx, 0);
}

fn slwTraceScreenSpaceReflection(
  worldPos: vec3<f32>,
  reflDir: vec3<f32>,
  roughness: f32,
  nearM: f32,
  farM: f32,
  isOrtho: bool,
  activeRect: vec4<f32>,
  backdropDims: vec2<f32>,
  pixelPos: vec2<f32>,
) -> vec4<f32> {
  // UE 5.8 SingleLayerWaterComposite.usf:43-47: SSR traces against post-water SceneDepth so submerged seabed below the water plane is never reflected.
  if (reflDir.y < -0.02) { return vec4<f32>(0.0); }
  let maxDist = max(u_view.ssr_params.y, 12.0);
  let thickness = max(u_view.ssr_params.z, 0.35);
  let startClip = u_view.view_proj * vec4<f32>(worldPos, 1.0);
  if (startClip.w <= nearM) { return vec4<f32>(0.0); }
  var endClip = u_view.view_proj * vec4<f32>(worldPos + reflDir * maxDist, 1.0);
  if (endClip.w < nearM) {
    let tNear = clamp((startClip.w - nearM) / max(startClip.w - endClip.w, 1e-4), 0.0, 1.0);
    endClip = mix(startClip, endClip, tNear);
  }
  let startNdc = startClip.xyz / startClip.w;
  let endNdc = endClip.xyz / endClip.w;
  let startUv = vec2<f32>(startNdc.x * 0.5 + 0.5, 0.5 - startNdc.y * 0.5);
  let endUv = vec2<f32>(endNdc.x * 0.5 + 0.5, 0.5 - endNdc.y * 0.5);
  let deltaUv = endUv - startUv;
  var edgeScale = 1.0;
  if (deltaUv.x > 1e-5) { edgeScale = min(edgeScale, (1.0 - startUv.x) / deltaUv.x); }
  else if (deltaUv.x < -1e-5) { edgeScale = min(edgeScale, -startUv.x / deltaUv.x); }
  if (deltaUv.y > 1e-5) { edgeScale = min(edgeScale, (1.0 - startUv.y) / deltaUv.y); }
  else if (deltaUv.y < -1e-5) { edgeScale = min(edgeScale, -startUv.y / deltaUv.y); }
  edgeScale = clamp(edgeScale, 0.0, 1.0);
  if (edgeScale <= 1e-4 || length(deltaUv * edgeScale) < 1e-4) { return vec4<f32>(0.0); }
  let rayStepUv = deltaUv * edgeScale;
  let rayStepZ = (endNdc.z - startNdc.z) * edgeScale;
  let startInvW = 1.0 / startClip.w;
  let endInvW = mix(startInvW, 1.0 / endClip.w, edgeScale);
  // Deterministic clipped screen-space marching with 5-step binary refinement eliminates frosted-glass stochastic grain when no separate SSR spatial denoiser pass is active.
  let startLin = kernel_ssr_linear_depth(clamp(startNdc.z, 1e-7, 1.0), nearM, farM, isOrtho);
  var prevU = 0.0;
  var prevLin = startLin;
  for (var i = 0u; i < 48u; i += 1u) {
    let u = clamp((f32(i) + 0.5) / 48.0, 0.001, 1.0);
    let curUv = startUv + rayStepUv * u;
    let curZ = startNdc.z + rayStepZ * u;
    if (curZ <= 1e-6 || curZ >= 1.0) { break; }
    let samplePx = mix(activeRect.xy, activeRect.zw, curUv);
    let rawDepth = slwSceneRawDepthAt(samplePx, backdropDims);
    let rayLin = kernel_ssr_linear_depth(clamp(curZ, 1e-7, 1.0), nearM, farM, isOrtho);
    if (rawDepth > 1e-6 && rawDepth > curZ) {
      let sceneLin = kernel_ssr_linear_depth(rawDepth, nearM, farM, isOrtho);
      let adaptiveThick = min(max(thickness + rayLin * 0.015, abs(rayLin - prevLin) * 1.15), 4.0);
      let hitGap = rayLin - sceneLin;
      // Reject foreground occluders closer to camera than the water pixel / ray entry, and fade smoothly near thickness edge.
      if (sceneLin >= min(startLin, prevLin) - 0.15 && hitGap >= 0.0 && hitGap <= adaptiveThick) {
        var lo = prevU;
        var hi = u;
        var hitUv = curUv;
        var hitDepth = rawDepth;
        for (var b = 0u; b < 5u; b += 1u) {
          let mid = 0.5 * (lo + hi);
          let mUv = startUv + rayStepUv * mid;
          let mZ = startNdc.z + rayStepZ * mid;
          let mDepth = slwSceneRawDepthAt(mix(activeRect.xy, activeRect.zw, clamp(mUv, vec2<f32>(0.0), vec2<f32>(1.0))), backdropDims);
          if (mDepth > 1e-6 && mDepth > mZ) {
            hi = mid;
            hitUv = mUv;
            hitDepth = mDepth;
          } else {
            lo = mid;
          }
        }
        // Reject hits on submerged seabed geometry below the water surface (surfaceRawDepthTexture is pre-water opaque depth).
        let hitNdc = vec4<f32>(hitUv.x * 2.0 - 1.0, 1.0 - hitUv.y * 2.0, hitDepth, 1.0);
        let hitWorldH = u_view.inv_view_proj * hitNdc;
        let hitWorldY = hitWorldH.y / select(1.0, hitWorldH.w, abs(hitWorldH.w) > 1e-7);
        if (hitWorldY >= worldPos.y - 0.15) {
          let edgeFade = slwScreenEdgeFade(hitUv);
          let worldFrac = clamp((hi * endInvW) / max(mix(startInvW, endInvW, hi), 1e-6), 0.0, 1.0);
          let distFade = 1.0 - smoothstep(0.72, 1.0, worldFrac);
          let refinedRayLin = kernel_ssr_linear_depth(clamp(startNdc.z + rayStepZ * hi, 1e-7, 1.0), nearM, farM, isOrtho);
          let refinedSceneLin = kernel_ssr_linear_depth(hitDepth, nearM, farM, isOrtho);
          let refinedGap = max(0.0, refinedRayLin - refinedSceneLin);
          let thickFade = 1.0 - smoothstep(adaptiveThick * 0.6, adaptiveThick, refinedGap);
          let roughFade = 1.0 - smoothstep(u_view.ssr_params.w * 0.55, max(u_view.ssr_params.w, 0.05), roughness);
          let hitPx = mix(activeRect.xy, activeRect.zw, clamp(hitUv, vec2<f32>(0.0), vec2<f32>(1.0)));
          let color = textureSampleLevel(t_scene_backdrop, waterInfoSampler, clamp(hitPx / backdropDims, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb / max(u_view.camera_pos_exposure.w, 1e-4);
          return vec4<f32>(color, clamp(edgeFade * distFade * thickFade * roughFade, 0.0, 1.0));
        }
      }
    }
    prevU = u;
    prevLin = rayLin;
  }
  return vec4<f32>(0.0);
}

fn slwExcludedByVolumes(worldPos: vec3<f32>) -> bool {
  return slwPointInExclusionObb(worldPos, u_mat.extra[17u], u_mat.extra[18u], u_mat.extra[19u]) ||
    slwPointInExclusionObb(worldPos, u_mat.extra[20u], u_mat.extra[21u], u_mat.extra[22u]) ||
    slwPointInExclusionObb(worldPos, u_mat.extra[23u], u_mat.extra[24u], u_mat.extra[25u]) ||
    slwPointInExclusionObb(worldPos, u_mat.extra[26u], u_mat.extra[27u], u_mat.extra[28u]);
}
