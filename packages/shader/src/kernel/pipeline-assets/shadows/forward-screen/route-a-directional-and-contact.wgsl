
const CONTACT_SHADOW_MAX_STEPS : f32 = 8.0;

fn contactShadowLinearDepth(value : f32, near : f32, far : f32, orthographic : bool) -> f32 {
  return select(near / max(value + (1.0 - value) * (near / far), 1e-7), far - value * (far - near), orthographic);
}

struct ContactShadowHit {
  pixel : vec2<i32>,
  visibility : f32,
};

fn traceDirectionalContactShadow(
  position : vec3<f32>,
  normal : vec3<f32>,
  originPixel : vec2<i32>,
  frame : f32,
) -> ContactShadowHit {
  let miss = ContactShadowHit(vec2<i32>(0), 1.0);
  let rayLength = view.directionalShadowFilter.w;
  if (rayLength <= 0.0) { return miss; }
  let toLight = normalize(-view.lightDir);
  if (dot(normal, toLight) <= 0.0) { return miss; }
  let near = view.temporalProjection.x;
  let far = view.temporalProjection.y;
  let orthographic = view.temporalProjection.z > 0.5;
  let origin = position + normal * (0.001 * abs((view.worldViewProj * vec4<f32>(position, 1.0)).w));
  let clipStart = view.worldViewProj * vec4<f32>(origin, 1.0);
  var clipEnd = view.worldViewProj * vec4<f32>(origin + toLight * rayLength, 1.0);
  let minW = near * 0.5;
  if (!orthographic && clipEnd.w < minW) {
    clipEnd = mix(clipStart, clipEnd, (clipStart.w - minW) / max(clipStart.w - clipEnd.w, 1e-6));
  }
  let dims = vec2<f32>(textureDimensions(sceneDepth));
  let screenStart = clipStart.xy / clipStart.w;
  let screenEnd = clipEnd.xy / clipEnd.w;
  let pixelSpan = length((screenEnd - screenStart) * dims * 0.5);
  if (pixelSpan < 1.5) { return miss; }
  let steps = clamp(ceil(pixelSpan / 4.0), 3.0, CONTACT_SHADOW_MAX_STEPS);
  let noiseCoord = vec2<f32>(originPixel) + 5.588238 * frame;
  let jitter = fract(52.9829189 * fract(dot(noiseCoord, vec2<f32>(0.06711056, 0.00583715))));
  let startDistance = select(clipStart.w, contactShadowLinearDepth(clipStart.z / clipStart.w, near, far, true), orthographic);
  let endDistance = select(clipEnd.w, contactShadowLinearDepth(clipEnd.z / clipEnd.w, near, far, true), orthographic);
  let thickness = max(abs(endDistance - startDistance) / steps * 2.0, rayLength * 0.25) + startDistance * 0.002;
  for (var i = 0.0; i < steps; i += 1.0) {
    let t = (i + jitter) / steps;
    let clip = mix(clipStart, clipEnd, t);
    let ndc = clip.xyz / clip.w;
    let uv = ndc.xy * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
    if (any(uv < vec2<f32>(0.0)) || any(uv >= vec2<f32>(1.0))) { break; }
    let pixel = vec2<i32>(uv * dims);
    if (all(pixel == originPixel)) { continue; }
    let sceneDepthValue = textureLoad(sceneDepth, pixel, 0);
    if (sceneDepthValue <= 0.0) { continue; }
    let sceneDistance = contactShadowLinearDepth(sceneDepthValue, near, far, orthographic);
    let rayDistance = select(clip.w, contactShadowLinearDepth(ndc.z, near, far, true), orthographic);
    let delta = rayDistance - sceneDistance;
    if (delta > 0.0 && delta < thickness) {
      return ContactShadowHit(pixel, t * t);
    }
  }
  return miss;
}

@vertex fn vs_main(@builtin(vertex_index) index : u32) -> FullscreenOutput {
  var output = fullscreen_triangle(index);
  output.position.z = 0.0;
  return output;
}

fn receiverClip(position : vec2<f32>, depth : f32) -> vec4<f32> {
  let uv = position / vec2<f32>(view.viewportWidth, view.viewportHeight);
  return vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), depth, 1.0);
}

fn projectionGather(atlas : texture_depth_2d_array, layer : i32, uv : vec2<f32>,
    adjustedReference : vec4<f32>, baseReference : f32, invTransition : f32) -> vec4<f32> {
  let depth = textureGather(atlas, projectionDepthSampler, uv, layer);
  return saturate(max(adjustedReference, vec4<f32>(baseReference)) - depth * invTransition);
}

fn projectionRow(left : vec4<f32>, right : vec4<f32>, phase : f32) -> vec2<f32> {
  return left.wx * (1.0 - phase) + left.zy + right.wx + right.zy * phase;
}

fn projectionFiveRow(atlas : texture_depth_2d_array, layer : i32, center : vec2<f32>,
    span : f32, phase : f32, adjustedReference : vec4<f32>, stepX : f32, baseReference : f32, invTransition : f32) -> vec2<f32> {
  let left = projectionGather(atlas, layer, center - vec2<f32>(span, 0.0), adjustedReference - 2.0 * stepX, baseReference, invTransition);
  let middle = projectionGather(atlas, layer, center, adjustedReference, baseReference, invTransition);
  let right = projectionGather(atlas, layer, center + vec2<f32>(span, 0.0), adjustedReference + 2.0 * stepX, baseReference, invTransition);
  return projectionRow(left, right, phase) + middle.wx + middle.zy;
}

fn projectionPcf(atlas : texture_depth_2d_array, layer : i32, uv : vec2<f32>,
    reference : f32, invTransition : f32, kernel : u32, gradient : vec2<f32>) -> f32 {
  let dimensions = screenToShadow.atlas.x;
  let texel = vec2<f32>(screenToShadow.atlas.y);
  let footprint = uv * dimensions - 0.5;
  let phase = fract(footprint);
  let center = (floor(footprint) + 1.0) * texel;
  let step = gradient * (screenToShadow.atlas.y * invTransition);
  let baseReference = 1.0 + reference * invTransition;
  let referenceAtCenter = baseReference + dot(vec2<f32>(0.5) - phase, step);
  let biasA = 0.5 * (step.y - step.x);
  let biasB = 0.5 * (step.y + step.x);
  let adjustedReference = vec4<f32>(referenceAtCenter) + vec4<f32>(biasA, biasB, -biasA, -biasB);
  if (kernel == 1u) {
    let value = projectionGather(atlas, layer, center, adjustedReference, baseReference, invTransition);
    return mix(mix(value.w, value.z, phase.x), mix(value.x, value.y, phase.x), phase.y);
  }
  if (kernel == 3u) {
    let top = projectionRow(
      projectionGather(atlas, layer, center - texel, adjustedReference - step.x - step.y, baseReference, invTransition),
      projectionGather(atlas, layer, center + texel * vec2<f32>(1.0, -1.0), adjustedReference + step.x - step.y, baseReference, invTransition),
      phase.x);
    let bottom = projectionRow(
      projectionGather(atlas, layer, center + texel * vec2<f32>(-1.0, 1.0), adjustedReference - step.x + step.y, baseReference, invTransition),
      projectionGather(atlas, layer, center + texel, adjustedReference + step.x + step.y, baseReference, invTransition),
      phase.x);
    return (top.x * (1.0 - phase.y) + top.y + bottom.x + bottom.y * phase.y) * (1.0 / 9.0);
  }
  let span = 2.0 * texel;
  let top = projectionFiveRow(atlas, layer, center - vec2<f32>(0.0, span.y),
    span.x, phase.x, adjustedReference - 2.0 * step.y, step.x, baseReference, invTransition);
  let middle = projectionFiveRow(atlas, layer, center, span.x, phase.x, adjustedReference, step.x, baseReference, invTransition);
  let bottom = projectionFiveRow(atlas, layer, center + vec2<f32>(0.0, span.y),
    span.x, phase.x, adjustedReference + 2.0 * step.y, step.x, baseReference, invTransition);
  return (top.x * (1.0 - phase.y) + top.y + middle.x + middle.y + bottom.x + bottom.y * phase.y) * 0.04;
}

fn receiverShadowGradient(matrix : mat4x4<f32>, clip : vec4<f32>, projected : vec3<f32>,
    depthDelta : vec2<f32>) -> vec2<f32> {
  let dx = matrix[0] * (2.0 / view.viewportWidth) + matrix[2] * depthDelta.x;
  let dy = matrix[1] * (-2.0 / view.viewportHeight) + matrix[2] * depthDelta.y;
  let plane = cross(dx.xyz - projected * dx.w, dy.xyz - projected * dy.w);
  let signedGrad = -plane.xy * sign(plane.z) / max(abs(plane.z), max(length(plane) * 0.0872665, 1e-25));
  let contiguous = max(abs(dx.w), abs(dy.w)) < abs(clip.w) * 0.25;
  return select(vec2<f32>(0.0), signedGrad, contiguous);
}

fn receiverAxisDepthDelta(pixel : vec2<i32>, axis : vec2<i32>, depth : f32, extent : vec2<i32>) -> f32 {
  let low = pixel - axis;
  let high = pixel + axis;
  let lowDepth = textureLoad(sceneDepth, clamp(low, vec2<i32>(0), extent - 1), 0);
  let highDepth = textureLoad(sceneDepth, clamp(high, vec2<i32>(0), extent - 1), 0);
  let a = depth - lowDepth;
  let b = highDepth - depth;
  let validLow = lowDepth > 0.0 && all(low >= vec2<i32>(0));
  let validHigh = highDepth > 0.0 && all(high < extent);
  if (!validLow) { return select(0.0, b, validHigh); }
  if (!validHigh) { return a; }
  let difference = abs(a - b);
  let major = max(abs(a), abs(b));
  let minor = min(abs(a), abs(b));
  if (difference <= major * 0.125 || minor <= major * 0.25) {
    return select(b, a, abs(a) <= abs(b));
  }
  let low2 = pixel - 2 * axis;
  let high2 = pixel + 2 * axis;
  let lowDepth2 = textureLoad(sceneDepth, clamp(low2, vec2<i32>(0), extent - 1), 0);
  let highDepth2 = textureLoad(sceneDepth, clamp(high2, vec2<i32>(0), extent - 1), 0);
  let aError = select(1.0, abs(a - (lowDepth - lowDepth2)), lowDepth2 > 0.0 && all(low2 >= vec2<i32>(0)));
  let bError = select(1.0, abs(b - (highDepth2 - highDepth)), highDepth2 > 0.0 && all(high2 < extent));
  return select(b, a, aError < bError || (aError == bError && abs(a) <= abs(b)));
}

fn pickCascadeLayer(viewDepth : f32, count : u32) -> u32 {
  var layer : u32 = count - 1u;
  for (var i : u32 = 0u; i < count - 1u; i = i + 1u) {
    if (viewDepth < view.splitPlanes[i].x) {
      layer = i;
      break;
    }
  }
  return layer;
}

fn directionalCascadeBlend(first : u32, count : u32, viewDepth : f32) -> f32 {
  let blendFrac = view.cascadeMeta.z;
  if (first + 1u >= count || blendFrac <= 0.0) { return 0.0; }
  let splitDist = view.splitPlanes[first].x;
  let start = splitDist * (1.0 - blendFrac);
  return saturate((viewDepth - start) / max(splitDist - start, 1e-5));
}

fn receiverViewDepth(pixel : vec2<f32>, depth : f32, clip : vec4<f32>) -> f32 {
  let inverse = view.inverseViewProj;
  let worldW = dot(vec4<f32>(inverse[0].w, inverse[1].w, inverse[2].w, inverse[3].w), clip);
  return -sceneFragmentViewZ(vec4<f32>(pixel, depth, worldW), view.temporalProjection);
}

const SHADOW_VOGEL_OFFSETS = array<vec2<f32>, 5>(
  vec2<f32>(0.3162277660, 0.0), vec2<f32>(-0.4038735677, 0.3699812715),
  vec2<f32>(0.0618193228, -0.7043992982), vec2<f32>(0.5090564736, 0.6639740256),
  vec2<f32>(-0.9341812369, -0.1652435071),
);
const PCSS_DISK_OFFSETS = array<vec2<f32>, 32>(
  vec2<f32>(-0.326, -0.945), vec2<f32>(0.236, -0.873), vec2<f32>(0.891, -0.404), vec2<f32>(-0.761, -0.581),
  vec2<f32>(0.612, 0.146), vec2<f32>(-0.148, 0.514), vec2<f32>(-0.527, -0.109), vec2<f32>(0.074, 0.911),
  vec2<f32>(-0.944, 0.238), vec2<f32>(0.444, -0.736), vec2<f32>(0.707, 0.641), vec2<f32>(-0.184, -0.342),
  vec2<f32>(0.318, 0.382), vec2<f32>(-0.638, 0.526), vec2<f32>(0.955, -0.083), vec2<f32>(-0.401, 0.816),
  vec2<f32>(-0.083, -0.632), vec2<f32>(0.539, -0.262), vec2<f32>(-0.735, -0.168), vec2<f32>(0.162, 0.719),
  vec2<f32>(-0.841, 0.003), vec2<f32>(0.791, 0.332), vec2<f32>(-0.291, -0.791), vec2<f32>(0.021, -0.224),
  vec2<f32>(0.386, 0.799), vec2<f32>(-0.558, 0.134), vec2<f32>(0.638, -0.555), vec2<f32>(-0.189, 0.957),
  vec2<f32>(-0.977, -0.117), vec2<f32>(0.271, 0.589), vec2<f32>(0.819, -0.719), vec2<f32>(-0.472, -0.409),
);

fn clipFromShadowUv(position : vec4<f32>) -> vec4<f32> {
  return vec4<f32>(2.0 * position.x - position.w, position.w - 2.0 * position.y, position.zw);
}

fn shadowVogelRotation(pixel : vec2<f32>) -> vec2<f32> {
  let angle = fract(52.9829189 * fract(dot(pixel, vec2<f32>(0.06711056, 0.00583715)))) * 6.2831853;
  return vec2<f32>(cos(angle), sin(angle));
}

fn sampleShadow2dNearest(atlas : texture_depth_2d_array, uv : vec2<f32>, layer : i32,
    depthRef : f32, extent : vec2<f32>) -> f32 {
  let dims = vec2<f32>(textureDimensions(atlas));
  let px = clamp(floor(uv * dims), vec2<f32>(0.0), dims * extent - vec2<f32>(1.0));
  return textureSampleCompareLevel(atlas, shadowSampler, (px + vec2<f32>(0.5)) / dims, layer, depthRef);
}

fn sampleShadow2dSoft(atlas : texture_depth_2d_array, uv : vec2<f32>, layer : i32,
    texel : vec2<f32>, depthRef : f32, extent : vec2<f32>) -> f32 {
  let phase = fract(uv / texel + vec2<f32>(0.5));
  let base = uv - phase * texel;
  let wx = vec4<f32>(1.0 - phase.x, 1.0, 1.0, phase.x);
  let wy = vec4<f32>(1.0 - phase.y, 1.0, 1.0, phase.y);
  var sum = 0.0;
  for (var y = 0u; y < 4u; y++) {
    for (var x = 0u; x < 4u; x++) {
      let c = clamp(base + (vec2<f32>(f32(x), f32(y)) - vec2<f32>(1.0)) * texel, texel * 0.5, extent - texel * 0.5);
      sum += textureSampleCompareLevel(atlas, shadowSampler, c, layer, depthRef) * wx[x] * wy[y];
    }
  }
  return sum / 9.0;
}

fn sampleShadow2dVogel(atlas : texture_depth_2d_array, uv : vec2<f32>, layer : i32,
    texel : vec2<f32>, depthRef : f32, pixel : vec2<f32>, extent : vec2<f32>, grad : vec2<f32>) -> f32 {
  let physTexel = vec2<f32>(1.0) / vec2<f32>(textureDimensions(atlas));
  if (any(texel <= vec2<f32>(0.0))) {
    return textureSampleCompareLevel(atlas, shadowSampler, clamp(uv, physTexel * 0.5, extent - physTexel * 0.5), layer, depthRef);
  }
  let rot = shadowVogelRotation(pixel);
  var lit = 0.0;
  for (var i = 0u; i < 5u; i++) {
    let pt = SHADOW_VOGEL_OFFSETS[i];
    let off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x);
    let sampleUv = clamp(uv + off * texel, physTexel * 0.5, extent - physTexel * 0.5);
    let tapDepth = saturate(depthRef + max(0.0, dot(grad, sampleUv - uv)));
    lit += textureSampleCompareLevel(atlas, shadowSampler, sampleUv, layer, tapDepth);
  }
  return lit * 0.2;
}

fn sampleShadow2dPunctual(atlas : texture_depth_2d_array, uv : vec2<f32>, layer : i32,
    texel : vec2<f32>, depthRef : f32, kernelSize : f32, pixel : vec2<f32>, extent : vec2<f32>, grad : vec2<f32>) -> f32 {
  let radius = max(0.0, (kernelSize - 1.0) * 0.5);
  if (radius == 0.0) {
    let edge = vec2<f32>(0.5) / vec2<f32>(textureDimensions(atlas));
    return textureSampleCompareLevel(atlas, shadowSampler, clamp(uv, edge, extent - edge), layer, depthRef);
  }
  return sampleShadow2dVogel(atlas, uv, layer, texel * radius, depthRef, pixel, extent, grad);
}

fn directionalPointCompare(center : vec2<f32>, layer : i32, origin : vec2<f32>, depth : f32, gradient : vec2<f32>) -> f32 {
  let size = vec2<f32>(textureDimensions(shadowMap));
  let refDepth = max(0.0, depth + max(0.0, dot(gradient, (center - origin) * size)));
  let px = clamp(vec2<i32>(center * size), vec2<i32>(0), vec2<i32>(size) - vec2<i32>(1));
  return select(0.0, 1.0, refDepth > textureLoad(shadowMap, px, layer, 0));
}

fn directionalPlaneCompare(uv : vec2<f32>, layer : i32, originUv : vec2<f32>, depth : f32,
    gradient : vec2<f32>, extent : vec2<f32>) -> f32 {
  if (view.splitPlanes[0].w > 0.5) {
    return textureSampleCompareLevel(shadowMap, shadowSampler, uv, layer, depth);
  }
  let size = vec2<f32>(textureDimensions(shadowMap));
  let pos = uv * size - vec2<f32>(0.5);
  let base = floor(pos);
  let phase = fract(pos);
  let lo = clamp(base, vec2<f32>(0.0), size * extent - vec2<f32>(1.0));
  let hi = clamp(base + vec2<f32>(1.0), vec2<f32>(0.0), size * extent - vec2<f32>(1.0));
  let stored = vec4<f32>(
    textureLoad(shadowMap, vec2<i32>(lo), layer, 0),
    textureLoad(shadowMap, vec2<i32>(vec2<f32>(hi.x, lo.y)), layer, 0),
    textureLoad(shadowMap, vec2<i32>(vec2<f32>(lo.x, hi.y)), layer, 0),
    textureLoad(shadowMap, vec2<i32>(hi), layer, 0));
  let x = vec4<f32>(lo.x, hi.x, lo.x, hi.x) + vec4<f32>(0.5);
  let y = vec4<f32>(lo.y, lo.y, hi.y, hi.y) + vec4<f32>(0.5);
  let plane = gradient.x * (x - vec4<f32>(originUv.x * size.x)) + gradient.y * (y - vec4<f32>(originUv.y * size.y));
  let ref4 = max(vec4<f32>(0.0), vec4<f32>(depth) + max(vec4<f32>(0.0), plane));
  let lit = select(vec4<f32>(0.0), vec4<f32>(1.0), (ref4 > stored) | (stored <= vec4<f32>(0.0)));
  return dot(lit, vec4<f32>((1.0 - phase.x) * (1.0 - phase.y), phase.x * (1.0 - phase.y), (1.0 - phase.x) * phase.y, phase.x * phase.y));
}

fn sampleDirectionalSoftPcf(uv : vec2<f32>, layer : i32, depth : f32, gradient : vec2<f32>, extent : vec2<f32>) -> f32 {
  let texel = vec2<f32>(1.0) / vec2<f32>(textureDimensions(shadowMap));
  let phase = fract(uv / texel + vec2<f32>(0.5));
  let base = uv - phase * texel;
  let wx = vec4<f32>(1.0 - phase.x, 1.0, 1.0, phase.x);
  let wy = vec4<f32>(1.0 - phase.y, 1.0, 1.0, phase.y);
  var sum = 0.0;
  for (var y = 0u; y < 4u; y++) {
    for (var x = 0u; x < 4u; x++) {
      let c = clamp(base + (vec2<f32>(f32(x), f32(y)) - vec2<f32>(1.0)) * texel, texel * 0.5, extent - texel * 0.5);
      sum += directionalPointCompare(c, layer, uv, depth, gradient) * wx[x] * wy[y];
    }
  }
  return sum / 9.0;
}

fn sampleDirectionalSizedPcf(uv : vec2<f32>, layer : i32, depth : f32, gradient : vec2<f32>,
    extent : vec2<f32>, kernel : u32) -> f32 {
  let texel = vec2<f32>(1.0) / vec2<f32>(textureDimensions(shadowMap));
  let tileHi = extent - texel;
  let spacing = select(1.0, max(1.0 + view.splitPlanes[2].w, 0.0) / (f32(kernel - 1u) * 0.5), view.splitPlanes[0].w < 0.5);
  let step = texel * spacing;
  let half = select(2, 1, kernel == 3u);
  var blocked = 0.0;
  for (var x = -half; x <= half; x++) {
    for (var y = -half; y <= half; y++) {
      let offsetUv = clamp(uv + vec2<f32>(f32(x), f32(y)) * step, texel, tileHi);
      blocked += 1.0 - directionalPlaneCompare(offsetUv, layer, uv, depth, gradient, extent);
    }
  }
  return 1.0 - blocked / select(25.0, 9.0, kernel == 3u);
}

fn sampleDirectionalPcss(tileUv : vec2<f32>, layer : u32, biasedDepth : f32,
    planeGradient : vec2<f32>, profile : u32) -> f32 {
  let shadowSize = textureDimensions(shadowMap, 0);
  let sizeF = vec2<f32>(shadowSize);
  let baseTexel = vec2<i32>(floor(tileUv * sizeF));
  let hash = u32(baseTexel.x) * 1664525u + u32(baseTexel.y) * 1013904223u + (layer + 1u) * 374761393u;
  let angle = f32(hash % 6283u) * 0.001;
  let cs = cos(angle);
  let sn = sin(angle);
  let rawTaps = select(8u, 16u, profile == 5u);
  let compareTaps = select(16u, 32u, profile == 5u);
  let rawRadius = select(2.0, 3.0, profile == 5u);
  let tileMax = max(vec2<i32>(1), vec2<i32>(shadowSize) - vec2<i32>(2));
  var blockerDepth = 0.0;
  var blockerCount = 0u;
  var compareRadius = 0.5;
  var litSum = 0.0;
  for (var sample = 0u; sample < rawTaps + compareTaps; sample++) {
    if (sample == rawTaps) {
      if (blockerCount == 0u) { return 1.0; }
      let span = max(view.splitPlanes[layer].z, 0.0);
      let wpt = max(view.splitPlanes[layer].y, 0.0);
      if (!(span > 0.0 && wpt > 0.0 && view.directionalShadowFilter.y >= 0.0 && view.directionalShadowFilter.z >= 0.0)) { return 1.0; }
      let worldDist = max(0.0, blockerDepth / f32(blockerCount) - biasedDepth) * span;
      compareRadius = max(0.5, clamp(worldDist * tan(view.directionalShadowFilter.y) / wpt, 0.0, view.directionalShadowFilter.z));
    }
    let raw = sample < rawTaps;
    let pt = PCSS_DISK_OFFSETS[select(sample - rawTaps, sample, raw)];
    let radius = select(compareRadius, rawRadius, raw);
    let offset = vec2<f32>(pt.x * cs - pt.y * sn, pt.x * sn + pt.y * cs) * radius;
    let texel = min(tileMax, max(vec2<i32>(1), baseTexel + vec2<i32>(round(offset))));
    let sampleUv = (vec2<f32>(texel) + vec2<f32>(0.5)) / sizeF;
    let planeDelta = max(0.0, dot(planeGradient, (sampleUv - tileUv) * sizeF));
    if (raw) {
      let rawDepth = textureLoad(shadowMap, texel, i32(layer), 0);
      let corrected = rawDepth - planeDelta;
      if (rawDepth > 0.0 && rawDepth <= 1.0 && corrected > biasedDepth) {
        blockerDepth += corrected;
        blockerCount += 1u;
      }
    } else {
      litSum += textureSampleCompareLevel(shadowMap, shadowSampler, sampleUv, i32(layer), max(0.0, biasedDepth + planeDelta));
    }
  }
  return litSum / f32(compareTaps);
}

fn sampleDirectionalShadowClip(lightClip : vec4<f32>, layer : u32, pixel : vec2<f32>) -> f32 {
  let projCoords = lightClip.xyz / lightClip.w;
  let tileUv = vec2<f32>(projCoords.x * 0.5 + 0.5, -projCoords.y * 0.5 + 0.5);
  let currentDepth = projCoords.z;
  if (!(tileUv.x >= 0.0 && tileUv.x <= 1.0 && tileUv.y >= 0.0 && tileUv.y <= 1.0 && currentDepth >= 0.0 && currentDepth <= 1.0)) { return 1.0; }
  let aspect = select(1.0, view.splitPlanes[3].w, view.splitPlanes[3].w > 0.0);
  let viewportScale = vec2<f32>(min(1.0, aspect), min(1.0, 1.0 / aspect));
  let uv = tileUv * viewportScale;
  let shadowLayer = i32(layer);
  let texel = vec2<f32>(1.0) / vec2<f32>(textureDimensions(shadowMap, 0));
  let profile = clamp(u32(round(view.directionalShadowFilter.x)), 1u, 8u);
  let adjustedDepth = currentDepth + view.cascadeMeta.y;
  if (profile == 4u || profile == 5u) { return sampleDirectionalPcss(tileUv, layer, adjustedDepth, vec2<f32>(0.0), profile); }
  if (profile == 7u) {
    if (view.splitPlanes[0].w < 0.5) { return sampleDirectionalSoftPcf(uv, shadowLayer, adjustedDepth, vec2<f32>(0.0), viewportScale); }
    return sampleShadow2dSoft(shadowMap, uv, shadowLayer, texel, adjustedDepth, viewportScale);
  }
  if (profile == 6u) {
    return sampleShadow2dVogel(shadowMap, uv, shadowLayer, texel * vec2<f32>(1.0, 1.0 / aspect) * max(1.0 + view.splitPlanes[2].w, 0.0), adjustedDepth, pixel, viewportScale, vec2<f32>(0.0));
  }
  if (profile == 1u) {
    if (view.splitPlanes[0].w > 0.5) { return sampleShadow2dNearest(shadowMap, uv, shadowLayer, adjustedDepth, viewportScale); }
    return directionalPlaneCompare(clamp(uv, texel, viewportScale - texel), shadowLayer, uv, adjustedDepth, vec2<f32>(0.0), viewportScale);
  }
  return sampleDirectionalSizedPcf(uv, shadowLayer, adjustedDepth, vec2<f32>(0.0), viewportScale, select(3u, 5u, profile == 3u));
}

fn screenDirectionalCascade(clip : vec4<f32>, layer : u32, pixel : vec2<f32>,
    depth : f32, depthDelta : vec2<f32>) -> f32 {
  let profile = u32(view.directionalShadowFilter.x);
  if (view.splitPlanes[3].w > 1.0001 ||
      (view.splitPlanes[3].w > 0.0 && view.splitPlanes[3].w < 0.9999) ||
      (profile == 7u && view.splitPlanes[0].w > 0.5)) {
    return sampleDirectionalShadowClip(clipFromShadowUv(clip), layer, pixel);
  }
  let projected = clip.xyz / clip.w;
  if (!(all(projected >= vec3<f32>(0.0)) && all(projected <= vec3<f32>(1.0)))) { return 1.0; }
  let matrix = screenToShadow.cascade[layer];
  let inverseTransition = screenToShadow.transition[layer];
  var gradient = receiverShadowGradient(matrix, clip, projected, depthDelta);
  let majorGradient = max(abs(gradient.x), abs(gradient.y));
  if (majorGradient * (screenToShadow.atlas.y * inverseTransition) > 10.0) {
    let coord = vec2<i32>(pixel);
    let extent = vec2<i32>(textureDimensions(sceneDepth));
    let reliable = vec2<f32>(
      receiverAxisDepthDelta(coord, vec2<i32>(1, 0), depth, extent),
      receiverAxisDepthDelta(coord, vec2<i32>(0, 1), depth, extent));
    gradient = receiverShadowGradient(matrix, clip, projected, reliable);
  }
  if (profile == 8u) {
    // Match the raw receiver. The projected path already binds a non-filtering sampler.
    let first = view.splitPlanes[0];
    let scale = 1.0 / max(1e-5, 2.5 * first.y / max(first.z, 1e-5));
    return projectionPcf(shadowMap, i32(layer), projected.xy,
      clamp(projected.z + view.cascadeMeta.y, 1e-5, 1.0), scale, 3u, select(vec2<f32>(0.0), gradient, view.splitPlanes[0].w < 0.5));
  }
  if (profile == 4u || profile == 5u || profile == 7u) {
    let texelGradient = select(vec2<f32>(0.0), gradient * screenToShadow.atlas.y, view.splitPlanes[0].w < 0.5);
    let reference = projected.z + view.cascadeMeta.y;
    if (profile == 7u) {
      return sampleDirectionalSoftPcf(projected.xy, i32(layer), reference, texelGradient, vec2<f32>(1.0));
    }
    return sampleDirectionalPcss(projected.xy, layer, reference, texelGradient, profile);
  }
  if (profile == 2u || profile == 3u) {
    let reference = projected.z + view.cascadeMeta.y;
    return sampleDirectionalSizedPcf(projected.xy, i32(layer), reference,
      gradient * screenToShadow.atlas.y, vec2<f32>(1.0), select(3u, 5u, profile == 3u));
  }
  let kernel = select(select(3u, 5u, profile == 6u), 1u, profile == 1u);
  let reference = max(projected.z, view.cascadeMeta.y);
  let visibility = projectionPcf(shadowMap, i32(layer), projected.xy, reference,
    inverseTransition, kernel, gradient);
  return visibility * visibility;
}

fn shadeDirectionalLayer(pixel : vec2<f32>, clip : vec4<f32>, first : u32, blend : f32,
    depthDelta : vec2<f32>) -> f32 {
  let samples = select(1u, 2u, blend > 0.0);
  var visibility = 0.0;
  for (var i = 0u; i < samples; i++) {
    let layer = first + i;
    visibility += select(1.0 - blend, blend, i != 0u) *
      screenDirectionalCascade(screenToShadow.cascade[layer] * clip, layer, pixel, clip.z, depthDelta);
  }
  return mix(1.0, visibility, 1.0 - view.splitPlanes[1].w);
}

fn shadeKnownCascade(pixel : vec2<f32>, depth : f32, clip : vec4<f32>, first : u32, count : u32,
    depthDelta : vec2<f32>) -> f32 {
  var blend = 0.0;
  if (first + 1u < count && view.cascadeMeta.z > 0.0 &&
      depth <= screenToShadow.clipBlendStarts[first]) {
    blend = directionalCascadeBlend(first, count, receiverViewDepth(pixel, depth, clip));
  }
  return shadeDirectionalLayer(pixel, clip, first, blend, depthDelta);
}

fn directionalVisibility(pixel : vec2<f32>, depth : f32) -> f32 {
  let clip = receiverClip(pixel, depth);
  var depthDelta = vec2<f32>(dpdxFine(depth), dpdyFine(depth));
  let count = u32(view.cascadeMeta.x);
  if (depth <= 0.0 || count == 0u) { return 1.0; }
  let edge = abs(depthDelta) >= vec2<f32>(depth * 0.25);
  if (any(edge)) {
    let coord = vec2<i32>(pixel);
    let extent = vec2<i32>(textureDimensions(sceneDepth));
    if (edge.x) { depthDelta.x = receiverAxisDepthDelta(coord, vec2<i32>(1, 0), depth, extent); }
    if (edge.y) { depthDelta.y = receiverAxisDepthDelta(coord, vec2<i32>(0, 1), depth, extent); }
  }
  if (screenToShadow.clipSplits.x < 0.0) {
    let viewDepth = receiverViewDepth(pixel, depth, clip);
    if (viewDepth > view.splitPlanes[count - 1u].x) { return 1.0; }
    let first = pickCascadeLayer(viewDepth, count);
    return shadeDirectionalLayer(pixel, clip, first, directionalCascadeBlend(first, count, viewDepth), depthDelta);
  }
  let split = screenToShadow.clipSplits;
  if (depth < split[count - 1u]) { return 1.0; }
  let first = select(0u, 1u, count > 1u && depth <= split.x) +
    select(0u, 1u, count > 2u && depth <= split.y) +
    select(0u, 1u, count > 3u && depth <= split.z);
  return shadeKnownCascade(pixel, depth, clip, first, count, depthDelta);
}

fn evaluateDirectionalEffects(in : FullscreenOutput) -> vec4<f32> {
  let pixel = vec2<i32>(in.position.xy);
  let depth = textureLoad(sceneDepth, pixel, 0);
  let valid = depth > 0.0;
  var shadow = 1.0;
  var ao = 1.0;
  if (screenToShadow.effects.x > 0.0) {
    shadow = directionalVisibility(in.position.xy, depth);
  }
  let contact = screenToShadow.effects.y > 0.0;
  let aoSource = screenToShadow.effects.w;
  if (aoSource == 1.0) {
    let surface = screenSsaoReconstruct(sceneDepth, pixel, depth);
    let ray = SsaoVsOut(in.position, (vec2<f32>(pixel) + 0.5) / vec2<f32>(textureDimensions(sceneDepth)));
    ao = screenSsaoResolvedDepth(ray,
      vec4<f32>(surface.normal, -surface.position.z), valid);
    if (contact && valid && shadow > 0.0) {
      let hit = traceDirectionalContactShadow(
        screenSsaoRotateToWorld(surface.position) + view.cameraPos,
        screenSsaoRotateToWorld(surface.normal),
        pixel, screenToShadow.effects.z);
      shadow *= hit.visibility;
    }
  } else {
    if (aoSource == 2.0) {
      ao = screenAoResolvedAtPixel(pixel);
    }
    if (contact && valid && shadow > 0.0) {
      let fallback = depthSurfaceCameraFacing(view.worldViewProj, view.temporalProjection.z > 0.5);
      let surface = reconstructDepthSurface(sceneDepth, pixel, depth, view.inverseViewProj, fallback);
      let hit = traceDirectionalContactShadow(surface.position, surface.normal, pixel, screenToShadow.effects.z);
      shadow *= hit.visibility;
    }
  }
  return vec4<f32>(shadow, 1.0, 1.0, ao);
}

@fragment fn fs_main(in : FullscreenOutput) -> @location(0) f32 {
  return evaluateDirectionalEffects(in).r;
}

@fragment fn fs_directional_rgba(in : FullscreenOutput) -> @location(0) vec4<f32> {
  return evaluateDirectionalEffects(in);
}
