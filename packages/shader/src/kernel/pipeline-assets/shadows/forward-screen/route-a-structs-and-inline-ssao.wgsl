
struct RouteAView {
  worldViewProj : mat4x4<f32>,
  inverseViewProj : mat4x4<f32>,
  cameraPos : vec3<f32>,
  viewportWidth : f32,
  lightDir : vec3<f32>,
  viewportHeight : f32,
  temporalProjection : vec4<f32>,      // x=near, y=far, z=ortho, w=mappedSunFlag
  directionalShadowFilter : vec4<f32>, // x=profile, y=pcssAngularRadius, z=pcssMaxPenumbraTexels, w=contactRayLength
  cascadeMeta : vec4<f32>,             // x=cascadeCount, y=depthBias, z=cascadeBlend, w=0
  splitPlanes : array<vec4<f32>, 4>,   // [distance, texelWorld, depthSpan, mode/fade]
};

struct DirectLightSlot {
  position : vec4<f32>,            // xyz=pos, w=invRangeSquared
  colorTimesIntensity : vec4<f32>, // rgb=color*I, w=cosInner
  direction : vec4<f32>,           // xyz=dir, w=cosOuter
  auxiliary : vec4<f32>,           // x=depthBias, y=normalBias, z=shadowIntensity, w=decay
  metadata : vec4<u32>,            // x=flags/kernel, y=tileOrLayer, z=channel, w=kind
};

struct ScreenSsaoUniform {
  view : mat4x4<f32>,
  projection : mat4x4<f32>,
  inverseProjection : mat4x4<f32>,
  shape : vec4<f32>,
  kernel : vec4<f32>,
  mip : vec4<f32>,
  phase : vec4<f32>,
  sourceExtent : vec4<f32>,
};

struct ScreenToShadow {
  cascade : array<mat4x4<f32>, 4>,
  spot : array<mat4x4<f32>, 4>,
  spotVolume : array<mat4x4<f32>, 4>,
  transition : vec4<f32>,
  clipSplits : vec4<f32>,
  clipBlendStarts : vec4<f32>,
  atlas : vec4<f32>,
  spotFade : vec4<f32>,
  pointFade : vec4<f32>,
  effects : vec4<f32>, // mapped sun, contact shadow, temporal phase, AO source
};

fn screenSsaoPositionAtDistance(uv : vec2<f32>, distance : f32) -> vec3<f32> {
  let projection = screenSsao.projection;
  let z = -distance;
  let clipW = projection[2].w * z + projection[3].w;
  let ndc = uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0);
  let xy = (ndc * clipW - projection[2].xy * z - projection[3].xy) /
    vec2<f32>(projection[0].x, projection[1].y);
  return vec3<f32>(xy, z);
}

fn screenSsaoSafeNormal(n : vec3<f32>) -> vec3<f32> {
  return select(vec3<f32>(0.0, 0.0, 1.0), n * inverseSqrt(max(dot(n, n), 1e-12)), dot(n, n) > 1e-12);
}

fn screenSsaoReconstruct(source : texture_depth_2d, pixel : vec2<i32>, depth : f32) -> ReconstructedDepthSurface {
  return reconstructDepthSurface(source, pixel, depth, screenSsao.inverseProjection, vec3<f32>(0.0, 0.0, 1.0));
}

fn screenSsaoRotateToWorld(value : vec3<f32>) -> vec3<f32> {
  return transpose(mat3x3<f32>(screenSsao.view[0].xyz, screenSsao.view[1].xyz, screenSsao.view[2].xyz)) * value;
}

fn screenAoResolvedAtPixel(pixel : vec2<i32>) -> f32 {
  return textureLoad(ssaoFurthestDepth, pixel, 0).r;
}

fn screenSsaoPattern(position : vec2<f32>) -> vec2<f32> {
  let pattern = array<u32, 16>(
    0x80f0u, 0xdb43u, 0xe093u, 0xc1e1u,
    0xdd59u, 0xc5c5u, 0x9803u, 0xd926u,
    0xf0aeu, 0xf280u, 0x93e1u, 0xa81eu,
    0xba29u, 0xaff2u, 0xfa67u, 0xe3c2u,
  );
  let texel = vec2<u32>(position + screenSsao.phase.xy) & vec2<u32>(3u);
  let rg = pattern[texel.x + texel.y * 4u];
  return vec2<f32>(f32(rg & 255u), f32(rg >> 8u)) * (2.0 / 255.0) - 1.0;
}

fn screenSsaoWedge(uv : vec2<f32>, center : vec3<f32>, weightedNormal : vec3<f32>) -> f32 {
  let pixel = vec2<i32>(depthPyramidViewportCell(uv, ssaoFurthestDepth, 0u, vec2<u32>(screenSsao.sourceExtent.xy)));
  let distance = textureLoad(ssaoFurthestDepth, pixel, 0).r;
  if (distance <= 0.0) { return 0.0; }
  let delta = screenSsaoPositionAtDistance(uv, distance) - center;
  return clamp(dot(delta, weightedNormal) / max(dot(delta, delta), 1e-12), 0.0, 1.0);
}

fn screenSsaoVisibility(in : SsaoVsOut, surface : vec4<f32>) -> f32 {
  let depth = surface.w;
  if (depth <= 0.0 || depth >= screenSsao.shape.z) { return 1.0; }
  let normal = screenSsaoSafeNormal(surface.xyz);
  let level = screenSsao.mip.w;
  let center = screenSsaoPositionAtDistance(in.uv, depth) +
    screenSsao.kernel.z * depth * exp2(level) * normal;
  let centerClip = screenSsao.projection * vec4<f32>(center, 1.0);
  let centerUv = centerClip.xy / centerClip.w * vec2<f32>(0.5, -0.5) + 0.5;
  let worldSpace = screenSsao.kernel.y > 0.5;
  let radius = screenSsao.kernel.x * select(depth / 4.0, 1.0, worldSpace) *
    pow(screenSsao.mip.y, level) * 0.25;
  let projectionScale = vec2<f32>(screenSsao.projection[0].x, -screenSsao.projection[1].y);
  let screenRadius = projectionScale * radius * (0.5 / centerClip.w);
  let noise = screenSsaoPattern(in.position.xy);
  let weightedNormal = normal * (0.08 * select(depth, 10.0, worldSpace));
  let smallDisk = array<vec2<f32>, 3>(vec2<f32>(0.0, -0.43), vec2<f32>(0.406, 0.5698), vec2<f32>(-0.58, 0.814));
  let largeDisk = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.2), vec2<f32>(0.325, 0.101), vec2<f32>(0.272, -0.396),
    vec2<f32>(-0.385, -0.488), vec2<f32>(-0.711, 0.274), vec2<f32>(0.06, 0.9));
  let quality = u32(screenSsao.kernel.w);
  let large = quality == 4u;
  let steps = max(1u, min(quality, 3u));
  let directions = select(3u, 6u, large);
  var visibility = 0.0001;
  for (var axis = 0u; axis < directions; axis++) {
    var disk = largeDisk[axis];
    if (!large) { disk = smallDisk[axis]; }
    let direction = (disk.x * noise + disk.y * vec2<f32>(-noise.y, noise.x)) * screenRadius;
    var peak = vec2<f32>(0.0);
    for (var step = 1u; step <= steps; step++) {
      let offset = direction * (f32(step) / f32(steps));
      peak = max(peak, vec2<f32>(screenSsaoWedge(centerUv + offset, center, weightedNormal),
                                 screenSsaoWedge(centerUv - offset, center, weightedNormal)));
    }
    let open = 1.0 - peak;
    visibility += dot(open, open);
  }
  return visibility / (f32(directions * 2u) + 0.0001);
}

fn screenSsaoQuad(in : SsaoVsOut, normal : vec3<f32>, visibility : f32) -> f32 {
  let center = vec4<f32>(normal, visibility);
  let parity = vec2<f32>(vec2<u32>(in.position.xy) & vec2<u32>(1u)) * 2.0 - 1.0;
  let horizontal = center - dpdxFine(center) * parity.x;
  let vertical = center - dpdyFine(center) * parity.y;
  let alignment = clamp(vec2<f32>(dot(normal, horizontal.xyz), dot(normal, vertical.xyz)), vec2<f32>(0.0), vec2<f32>(1.0));
  let squared = alignment * alignment;
  let weight = squared * squared;
  let filtered = (visibility + dot(vec2<f32>(horizontal.w, vertical.w), weight)) / (1.0 + weight.x + weight.y);
  let quality = u32(screenSsao.kernel.w);
  return select(visibility, filtered, quality == 1u || quality == 2u);
}

fn screenSsaoResolvedDepth(in : SsaoVsOut, surface : vec4<f32>, valid : bool) -> f32 {
  let visibility = screenSsaoVisibility(in, surface);
  let fade = clamp(1.0 - (screenSsao.shape.z - surface.w) / screenSsao.shape.w, 0.0, 1.0);
  let faded = mix(visibility, 1.0, fade);
  let shaped = 1.0 - (1.0 - pow(abs(faded), screenSsao.shape.y)) * screenSsao.shape.x;
  let normal = select(vec3<f32>(0.0), screenSsaoSafeNormal(surface.xyz), valid);
  let filtered = screenSsaoQuad(in, normal, select(1.0, shaped, valid));
  return select(1.0, filtered, valid && surface.w < screenSsao.shape.z);
}
