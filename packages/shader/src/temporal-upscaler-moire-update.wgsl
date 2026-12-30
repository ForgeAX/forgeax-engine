// Ultra-lean 20x20 LDS compute ComputeMoireError update stage (Median3x3 -> MaxRMinG3x3 + gradient test).
// 16x16 output core inside 20x20 tile (2-pixel apron, 3,200 B LDS, 2 barriers, zero spills).
@group(0) @binding(0) var moireRawTex: texture_2d<f32>;
@group(0) @binding(1) var moireFieldTex: texture_2d<f32>;
@group(0) @binding(2) var moireHistoryTex: texture_2d<f32>;
@group(0) @binding(3) var linearSampler: sampler;
@group(0) @binding(4) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(5) var moireUpdateOutput: texture_storage_2d<rgba16float, write>;

var<workgroup> muTileA: array<u32, 400>;
var<workgroup> muTileB: array<u32, 400>;

fn muDivMod20(n: u32) -> vec2<i32> {
  let y = (n * 3277u) >> 16u;
  return vec2<i32>(i32(n - y * 20u), i32(y));
}
fn muRing18(lane: u32) -> vec2<i32> {
  if (lane < 18u) { return vec2<i32>(i32(lane) + 1, 1); }
  if (lane < 36u) { return vec2<i32>(i32(lane) - 17, 18); }
  if (lane < 52u) { return vec2<i32>(1, i32(lane) - 34); }
  return vec2<i32>(18, i32(lane) - 50);
}
fn muMedian3(a: vec2<f32>, b: vec2<f32>, c: vec2<f32>) -> vec2<f32> {
  return max(min(a, b), min(max(a, b), c));
}
fn muMedian3x3(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> u32 {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 20;
  let y1 = clamp(ly, minL.y, maxL.y) * 20;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 20;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  var a = unpack2x16float(muTileA[u32(y0 + x0)]);
  var b = unpack2x16float(muTileA[u32(y1 + x0)]);
  var c = unpack2x16float(muTileA[u32(y2 + x0)]);
  var lows = min(a, min(b, c)); var highs = max(a, max(b, c));
  let mid0 = muMedian3(a, b, c);

  a = unpack2x16float(muTileA[u32(y0 + x1)]);
  b = unpack2x16float(muTileA[u32(y1 + x1)]);
  c = unpack2x16float(muTileA[u32(y2 + x1)]);
  lows = max(lows, min(a, min(b, c))); highs = min(highs, max(a, max(b, c)));
  let mid1 = muMedian3(a, b, c);

  a = unpack2x16float(muTileA[u32(y0 + x2)]);
  b = unpack2x16float(muTileA[u32(y1 + x2)]);
  c = unpack2x16float(muTileA[u32(y2 + x2)]);
  lows = max(lows, min(a, min(b, c))); highs = min(highs, max(a, max(b, c)));
  let mid2 = muMedian3(a, b, c);
  return pack2x16float(muMedian3(lows, muMedian3(mid0, mid1, mid2), highs));
}

@compute @workgroup_size(16, 16)
fn temporal_upscaler_moire_update(
  @builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>,
  @builtin(local_invocation_id) local: vec3<u32>,
  @builtin(local_invocation_index) lane: u32,
) {
  let tileOrigin = vec2<i32>(group.xy * 16u) - vec2<i32>(2);
  let minL = max(vec2<i32>(0), -tileOrigin);
  let maxL = min(vec2<i32>(19), vec2<i32>(params.inputSize) - 1 - tileOrigin);

  muTileA[lane] = pack2x16float(temporalUpscalerLoadIn(moireRawTex, tileOrigin + muDivMod20(lane)).xy);
  if (lane < 144u) {
    let n1 = lane + 256u;
    muTileA[n1] = pack2x16float(temporalUpscalerLoadIn(moireRawTex, tileOrigin + muDivMod20(n1)).xy);
  }
  workgroupBarrier();

  let cx = i32(local.x) + 2;
  let cy = i32(local.y) + 2;
  muTileB[u32(cy * 20 + cx)] = muMedian3x3(cx, cy, minL, maxL);
  if (lane < 68u) {
    let r = muRing18(lane);
    muTileB[u32(r.y * 20 + r.x)] = muMedian3x3(r.x, r.y, minL, maxL);
  }
  workgroupBarrier();

  if (any(id.xy >= vec2<u32>(params.inputSize))) { return; }
  let y0 = clamp(cy - 1, minL.y, maxL.y) * 20;
  let y1 = clamp(cy, minL.y, maxL.y) * 20;
  let y2 = clamp(cy + 1, minL.y, maxL.y) * 20;
  let x0 = clamp(cx - 1, minL.x, maxL.x);
  let x1 = clamp(cx, minL.x, maxL.x);
  let x2 = clamp(cx + 1, minL.x, maxL.x);

  var m = unpack2x16float(muTileB[u32(y0 + x0)]);
  var energy = m.x; var clampBlend = m.y;
  m = unpack2x16float(muTileB[u32(y0 + x1)]); energy = max(energy, m.x); clampBlend = min(clampBlend, m.y);
  m = unpack2x16float(muTileB[u32(y0 + x2)]); energy = max(energy, m.x); clampBlend = min(clampBlend, m.y);
  m = unpack2x16float(muTileB[u32(y1 + x0)]); energy = max(energy, m.x); clampBlend = min(clampBlend, m.y);
  m = unpack2x16float(muTileB[u32(y1 + x1)]); energy = max(energy, m.x); clampBlend = min(clampBlend, m.y);
  m = unpack2x16float(muTileB[u32(y1 + x2)]); energy = max(energy, m.x); clampBlend = min(clampBlend, m.y);
  m = unpack2x16float(muTileB[u32(y2 + x0)]); energy = max(energy, m.x); clampBlend = min(clampBlend, m.y);
  m = unpack2x16float(muTileB[u32(y2 + x1)]); energy = max(energy, m.x); clampBlend = min(clampBlend, m.y);
  m = unpack2x16float(muTileB[u32(y2 + x2)]); energy = max(energy, m.x); clampBlend = min(clampBlend, m.y);

  let pixel = vec2<i32>(id.xy);
  let own = temporalUpscalerLoadIn(moireRawTex, pixel);
  let blendFinal = saturate(1.0 - max(energy, 0.0) / own.z);
  let input = temporalUpscalerLoadIn(moireFieldTex, pixel).w;
  let l = temporalUpscalerLoadIn(moireFieldTex, pixel + vec2<i32>(-1, 0)).w;
  let r = temporalUpscalerLoadIn(moireFieldTex, pixel + vec2<i32>(1, 0)).w;
  let t = temporalUpscalerLoadIn(moireFieldTex, pixel + vec2<i32>(0, -1)).w;
  let d = temporalUpscalerLoadIn(moireFieldTex, pixel + vec2<i32>(0, 1)).w;
  let low = min(input, min(min(l, r), min(t, d)));
  let high = max(input, max(max(l, r), max(t, d)));
  let previous = temporalUpscalerLoadIn(moireHistoryTex, pixel);
  let previousLuma = previous.x * previous.x;
  let finalPrevious = mix(min(max(previousLuma, low), high), previousLuma, clampBlend);
  let finalBlend = max(1.0 - blendFinal, TEMPORAL_UPSCALER_MOIRE_MIN_BLEND);
  let finalHistory = input * finalBlend - finalPrevious * (finalBlend - 1.0);
  let ghosting = input * TEMPORAL_UPSCALER_MOIRE_MIN_BLEND - previousLuma * (TEMPORAL_UPSCALER_MOIRE_MIN_BLEND - 1.0);
  let rawGradient = finalHistory - ghosting;
  let hasThinRelax = own.w < -0.5;
  let filtMod = select(own.w, -own.w - 1.0, hasThinRelax);
  let gradient = sign(rawGradient) * max(abs(rawGradient) - filtMod, 0.0);
  let previousGradient = temporalUpscalerMoireGradient(previous.y);
  var withinError = abs(gradient) < TEMPORAL_UPSCALER_MOIRE_ENCODING_ERROR || abs(previousGradient) < TEMPORAL_UPSCALER_MOIRE_ENCODING_ERROR;
  let anyGrad = abs(gradient) > TEMPORAL_UPSCALER_MOIRE_VALID_GEOMETRY_GRADIENT_THRESHOLD ||
    abs(previousGradient) > TEMPORAL_UPSCALER_MOIRE_VALID_GEOMETRY_GRADIENT_THRESHOLD;
  let thinGradRegion = hasThinRelax && anyGrad && withinError;
  withinError = select(withinError, false, thinGradRegion);
  let isFlicker = select(1.0, 0.0,
    gradient * previousGradient > 0.0 || withinError || params.historyValid == 0u);
  let histOut = sqrt(max(finalHistory, 0.0));
  textureStore(
    moireUpdateOutput,
    pixel,
    vec4<f32>(
      min(abs(previousGradient), abs(gradient)) * isFlicker,
      isFlicker,
      gradient,
      select(histOut, -(histOut + 1.0), thinGradRegion),
    ),
  );
}
