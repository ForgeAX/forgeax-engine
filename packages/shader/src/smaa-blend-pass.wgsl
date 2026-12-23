// UE 5.9 SMAA Neighborhood Blending Pass (bilinear hardware-filtered neighborhood resolve).
// Ported from UE 5.9 SMAA.ush / SMAANeighborhoodBlendingShader.usf (SMAA v2.8, MIT license).
// See packages/shader/NOTICE for SMAA license attribution.

struct SmaaParams {
  // xy = (1 / width, 1 / height), zw = (width, height)
  rtMetrics: vec4<f32>,
  // x = threshold, y = maxSearchSteps, z = maxSearchStepsDiag, w = cornerRoundingNorm
  quality: vec4<f32>,
  // x = edgeMode, y = enableDiag, z = enableCorner, w = localContrastAdaptationFactor
  flags: vec4<f32>,
  // subsampleIndices for AreaTex row selection (vec4(0.0) for SMAA 1x)
  subsampleIndices: vec4<f32>,
};

struct SmaaBlendVsOut {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) offset: vec4<f32>,
};

@group(0) @binding(0) var colorTex: texture_2d<f32>;
@group(0) @binding(1) var blendTex: texture_2d<f32>;
@group(0) @binding(2) var linearSampler: sampler;
@group(0) @binding(3) var<uniform> params: SmaaParams;

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> SmaaBlendVsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  let pos = vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
  let uv = vec2<f32>(p.x, 1.0 - p.y);

  // UE 5.9 SMAANeighborhoodBlendingVS
  let offset = params.rtMetrics.xyxy * vec4<f32>(1.0, 0.0, 0.0, 1.0) + uv.xyxy;
  return SmaaBlendVsOut(pos, uv, offset);
}

@fragment
fn fs_main(in: SmaaBlendVsOut) -> @location(0) vec4<f32> {
  // UE 5.9 SMAANeighborhoodBlendingPS
  var a: vec4<f32>;
  a.x = textureSampleLevel(blendTex, linearSampler, in.offset.xy, 0.0).a; // Right
  a.y = textureSampleLevel(blendTex, linearSampler, in.offset.zw, 0.0).g; // Bottom
  let cur = textureSampleLevel(blendTex, linearSampler, in.uv, 0.0);
  a.w = cur.x; // Top
  a.z = cur.z; // Left

  if (dot(a, vec4<f32>(1.0, 1.0, 1.0, 1.0)) < 1e-5) {
    return textureSampleLevel(colorTex, linearSampler, in.uv, 0.0);
  }

  let h = max(a.x, a.z) > max(a.y, a.w);
  let blendingOffset = select(vec4<f32>(0.0, a.y, 0.0, a.w), vec4<f32>(a.x, 0.0, a.z, 0.0), h);
  var blendingWeight = select(a.yw, a.xz, h);
  blendingWeight = blendingWeight / dot(blendingWeight, vec2<f32>(1.0, 1.0));

  let blendingCoord =
    blendingOffset * vec4<f32>(params.rtMetrics.xy, -params.rtMetrics.xy) + in.uv.xyxy;

  let c0 = textureSampleLevel(colorTex, linearSampler, blendingCoord.xy, 0.0);
  let c1 = textureSampleLevel(colorTex, linearSampler, blendingCoord.zw, 0.0);
  return blendingWeight.x * c0 + blendingWeight.y * c1;
}
