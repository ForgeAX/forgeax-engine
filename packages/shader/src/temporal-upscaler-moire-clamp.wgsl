// Ultra-lean 20x20 LDS compute ComputeMoireError clamp stage (AnnihilateMutuallySingleChannel3x3 x2).
// 16x16 output core inside 20x20 tile (2-pixel apron, 3,200 B LDS, 2 barriers, zero spills).
@group(0) @binding(0) var moireInputTex: texture_2d<f32>;
@group(0) @binding(1) var moireHistoryTex: texture_2d<f32>;
@group(0) @binding(2) var moireOpaqueTex: texture_2d<f32>;
@group(0) @binding(3) var linearSampler: sampler;
@group(0) @binding(4) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(5) var moireFieldOutput: texture_storage_2d<rgba16float, write>;

var<workgroup> mcTileA: array<u32, 400>;
var<workgroup> mcTileB: array<u32, 400>;

fn mcDivMod20(n: u32) -> vec2<i32> {
  let y = (n * 3277u) >> 16u;
  return vec2<i32>(i32(n - y * 20u), i32(y));
}
fn mcRing18(lane: u32) -> vec2<i32> {
  if (lane < 18u) { return vec2<i32>(i32(lane) + 1, 1); }
  if (lane < 36u) { return vec2<i32>(i32(lane) - 17, 18); }
  if (lane < 52u) { return vec2<i32>(1, i32(lane) - 34); }
  return vec2<i32>(18, i32(lane) - 50);
}
fn mcStep1(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> u32 {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 20;
  let y1 = clamp(ly, minL.y, maxL.y) * 20;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 20;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);
  var v = unpack2x16float(mcTileA[u32(y0 + x0)]);
  var lo = v; var hi = v;
  v = unpack2x16float(mcTileA[u32(y0 + x1)]); lo = min(lo, v); hi = max(hi, v);
  v = unpack2x16float(mcTileA[u32(y0 + x2)]); lo = min(lo, v); hi = max(hi, v);
  v = unpack2x16float(mcTileA[u32(y1 + x0)]); lo = min(lo, v); hi = max(hi, v);
  let c = unpack2x16float(mcTileA[u32(y1 + x1)]); lo = min(lo, c); hi = max(hi, c);
  v = unpack2x16float(mcTileA[u32(y1 + x2)]); lo = min(lo, v); hi = max(hi, v);
  v = unpack2x16float(mcTileA[u32(y2 + x0)]); lo = min(lo, v); hi = max(hi, v);
  v = unpack2x16float(mcTileA[u32(y2 + x1)]); lo = min(lo, v); hi = max(hi, v);
  v = unpack2x16float(mcTileA[u32(y2 + x2)]); lo = min(lo, v); hi = max(hi, v);
  return pack2x16float(vec2<f32>(min(max(c.y, lo.x), hi.x), min(max(c.x, lo.y), hi.y)));
}

@compute @workgroup_size(16, 16)
fn temporal_upscaler_moire_clamp(
  @builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>,
  @builtin(local_invocation_id) local: vec3<u32>,
  @builtin(local_invocation_index) lane: u32,
) {
  let tileOrigin = vec2<i32>(group.xy * 16u) - vec2<i32>(2);
  let minL = max(vec2<i32>(0), -tileOrigin);
  let maxL = min(vec2<i32>(19), vec2<i32>(params.inputSize) - 1 - tileOrigin);

  // Load 20x20 squared input & history luma.
  let p0 = tileOrigin + mcDivMod20(lane);
  let a0 = temporalUpscalerLoadIn(moireInputTex, p0).x;
  let b0 = temporalUpscalerLoadIn(moireHistoryTex, p0).x;
  mcTileA[lane] = pack2x16float(vec2<f32>(a0 * a0, b0 * b0));
  if (lane < 144u) {
    let n1 = lane + 256u;
    let p1 = tileOrigin + mcDivMod20(n1);
    let a1 = temporalUpscalerLoadIn(moireInputTex, p1).x;
    let b1 = temporalUpscalerLoadIn(moireHistoryTex, p1).x;
    mcTileA[n1] = pack2x16float(vec2<f32>(a1 * a1, b1 * b1));
  }
  workgroupBarrier();

  // Pass 1 (18x18 -> [1..18]): 16x16 core + 68 border lanes.
  let cx = i32(local.x) + 2;
  let cy = i32(local.y) + 2;
  mcTileB[u32(cy * 20 + cx)] = mcStep1(cx, cy, minL, maxL);
  if (lane < 68u) {
    let r = mcRing18(lane);
    mcTileB[u32(r.y * 20 + r.x)] = mcStep1(r.x, r.y, minL, maxL);
  }
  workgroupBarrier();

  if (any(id.xy >= vec2<u32>(params.inputSize))) { return; }
  // Pass 2 (16x16 core -> [2..17], 1 pixel per thread).
  let y0 = clamp(cy - 1, minL.y, maxL.y) * 20;
  let y1 = clamp(cy, minL.y, maxL.y) * 20;
  let y2 = clamp(cy + 1, minL.y, maxL.y) * 20;
  let x0 = clamp(cx - 1, minL.x, maxL.x);
  let x1 = clamp(cx, minL.x, maxL.x);
  let x2 = clamp(cx + 1, minL.x, maxL.x);
  var v = unpack2x16float(mcTileB[u32(y0 + x0)]);
  var lo = v; var hi = v;
  v = unpack2x16float(mcTileB[u32(y0 + x1)]); lo = min(lo, v); hi = max(hi, v);
  v = unpack2x16float(mcTileB[u32(y0 + x2)]); lo = min(lo, v); hi = max(hi, v);
  v = unpack2x16float(mcTileB[u32(y1 + x0)]); lo = min(lo, v); hi = max(hi, v);
  v = unpack2x16float(mcTileB[u32(y1 + x1)]); lo = min(lo, v); hi = max(hi, v);
  v = unpack2x16float(mcTileB[u32(y1 + x2)]); lo = min(lo, v); hi = max(hi, v);
  v = unpack2x16float(mcTileB[u32(y2 + x0)]); lo = min(lo, v); hi = max(hi, v);
  v = unpack2x16float(mcTileB[u32(y2 + x1)]); lo = min(lo, v); hi = max(hi, v);
  v = unpack2x16float(mcTileB[u32(y2 + x2)]); lo = min(lo, v); hi = max(hi, v);

  let own = unpack2x16float(mcTileA[u32(y1 + x1)]);
  let inputC2 = min(max(own.x, lo.x), hi.x);
  let historyC2 = min(max(own.y, lo.y), hi.y);
  let pixel = vec2<i32>(id.xy);
  let rawSceneTap = temporalUpscalerLoadIn(moireOpaqueTex, pixel);
  let hasSepTrans = (params.resurrection.w & 1u) != 0u;
  let sceneGcs = select(
    temporalUpscalerLinearToGcs(rawSceneTap.rgb * temporalUpscalerSceneToExposed(params.flicker.z, params.preExposure.x)),
    rawSceneTap.rgb,
    hasSepTrans,
  );
  let sceneLuma = dot(sceneGcs * sceneGcs, vec3<f32>(1.0 / 3.0));
  var modification = max(abs(own.x - sceneLuma) - TEMPORAL_UPSCALER_MOIRE_LUMA_ENCODING_ERROR, 0.0);
  if (hasSepTrans) {
    modification = max(modification, clamp(1.0 - rawSceneTap.a, 0.0, 1.0));
  }
  textureStore(moireFieldOutput, pixel, vec4<f32>(inputC2, historyC2, modification, own.x));
}
