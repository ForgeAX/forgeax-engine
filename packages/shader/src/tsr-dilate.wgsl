@group(0) @binding(0) var sceneTemporal: texture_2d<f32>;
@group(0) @binding(1) var linearSampler: sampler;
@group(0) @binding(2) var<uniform> params: TsrParams;
@group(0) @binding(3) var dilatedOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var edgeOutput: texture_storage_2d<rgba8unorm, write>;

// 10x10 workgroup tile cache (2,000 bytes): packed temporal tuples + precomputed deviceZ.
// Precomputing deviceZ once per tile texel cuts exp2/rcp SFU ops by 6.4x.
var<workgroup> dilateTile: array<vec4<f32>, 100>;
var<workgroup> dilateZTile: array<f32, 100>;

fn tsrDilateSample(p: vec2<i32>, origin: vec2<i32>) -> vec4<f32> {
  let local = p - origin;
  return dilateTile[u32(local.y * 10 + local.x)];
}
fn tsrDilateZSample(p: vec2<i32>, origin: vec2<i32>) -> f32 {
  let local = p - origin;
  return dilateZTile[u32(local.y * 10 + local.x)];
}

@compute @workgroup_size(8, 8)
fn tsr_dilate(@builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  let maxExtent = vec2<i32>(textureDimensions(sceneTemporal)) - vec2<i32>(1);
  let origin = vec2<i32>(group.xy * 8u) - vec2<i32>(1);
  let y0 = (lane * 6554u) >> 16u;
  let x0 = lane - y0 * 10u;
  let s0 = loadSceneTemporal(clamp(origin + vec2<i32>(i32(x0), i32(y0)), vec2<i32>(0), maxExtent));
  dilateTile[lane] = s0;
  dilateZTile[lane] = tsrDeviceZ(s0);
  if (lane < 36u) {
    let n1 = lane + 64u;
    let y1 = (n1 * 6554u) >> 16u;
    let x1 = n1 - y1 * 10u;
    let s1 = loadSceneTemporal(clamp(origin + vec2<i32>(i32(x1), i32(y1)), vec2<i32>(0), maxExtent));
    dilateTile[n1] = s1;
    dilateZTile[n1] = tsrDeviceZ(s1);
  }
  workgroupBarrier();
  if (any(id.xy >= vec2<u32>(params.inputSize))) { return; }
  let p = vec2<i32>(id.xy);
  let result = tsrDilate(p, origin);
  textureStore(dilatedOutput, p, result.dilated);
  textureStore(edgeOutput, p, result.edge);
}
