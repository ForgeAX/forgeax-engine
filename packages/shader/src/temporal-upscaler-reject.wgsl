// Ultra-lean 20x20 LDS compute TemporalUpscalerRejectShading final stage (Median3x3 -> MaxRGBMinA3x3 + Guide/Decision).
// 16x16 output core inside 20x20 tile (2-pixel apron, 8,008 B LDS, zero spills, ballot-gated resurrection).
@group(0) @binding(0) var temporalUpscalerInput: texture_2d<f32>;
@group(0) @binding(1) var temporalUpscalerHistory: texture_2d<f32>;
@group(0) @binding(2) var temporalUpscalerRaw: texture_2d<f32>;
@group(0) @binding(3) var temporalUpscalerDelta: texture_2d<f32>;
@group(0) @binding(4) var temporalUpscalerDecimate: texture_2d<f32>;
@group(0) @binding(5) var temporalUpscalerResurrected: texture_2d<f32>;
@group(0) @binding(6) var temporalUpscalerResurrectedRaw: texture_2d<f32>;
@group(0) @binding(7) var temporalUpscalerResurrectedDelta: texture_2d<f32>;
@group(0) @binding(8) var linearSampler: sampler;
@group(0) @binding(9) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(10) var guideOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(11) var decisionOutput: texture_storage_2d<rgba8unorm, write>;

@group(0) @binding(20) var<storage, read_write> reprojectionField: array<vec4<u32>>;

fn temporalUpscalerOverwriteReprojectionFieldWithResurrection(pixel: vec2<i32>, resurrectActive: bool) {
  if (!resurrectActive) { return; }
  let viewportMax = max(vec2<u32>(params.inputSize), vec2<u32>(1u));
  let idx = u32(pixel.y) * viewportMax.x + u32(pixel.x);
  if (idx >= arrayLength(&reprojectionField)) { return; }
  let rf = reprojectionField[idx];
  if ((rf.z & 0x03fffff0u) == 0u) { return; }
  let currDeviceZ = temporalUpscalerUnpackRfCurrDeviceZ(rf.w, params.depthModel.z > 0.0);
  let uv = (vec2<f32>(pixel) + 0.5) / params.inputSize - params.jitter;
  let ndc = vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let resClip = params.clipToResurrectionClip * vec4<f32>(ndc, currDeviceZ, 1.0);
  if (resClip.w <= 1e-6) { return; }
  let invW = 1.0 / resClip.w;
  let resMotionUv = uv - temporalUpscalerScreenToUv(resClip.xy * invW);
  let inW = max(params.inputSize.x, 1.0);
  let inH = max(params.inputSize.y, 1.0);
  let j0 = vec2<f32>(
    1.0 - params.clipToResurrectionClip[0].x * invW,
    params.clipToResurrectionClip[0].y * (inH / inW) * invW,
  );
  let j1 = vec2<f32>(
    params.clipToResurrectionClip[1].x * (inW / inH) * invW,
    1.0 - params.clipToResurrectionClip[1].y * invW,
  );
  reprojectionField[idx] = vec4<u32>(
    encodeSceneVelocity(resMotionUv),
    temporalUpscalerEncodeReprojectionJacobian(j0, j1),
    rf.z | TEMPORAL_UPSCALER_RF_FLAG_RESURRECTED,
    rf.w,
  );
}


var<workgroup> rjTileA: array<vec2<u32>, 400>;
var<workgroup> rjTileB: array<vec2<u32>, 400>;
var<workgroup> rjAux: array<u32, 400>;
var<workgroup> rjAnyRes: atomic<u32>;
var<workgroup> rjDoRes: u32;

fn rjPack4(v: vec4<f32>) -> vec2<u32> {
  return vec2<u32>(pack2x16float(v.xy), pack2x16float(v.zw));
}
fn rjUnpack4(p: vec2<u32>) -> vec4<f32> {
  return vec4<f32>(unpack2x16float(p.x), unpack2x16float(p.y));
}
fn rjDivMod20(n: u32) -> vec2<i32> {
  let y = (n * 3277u) >> 16u;
  return vec2<i32>(i32(n - y * 20u), i32(y));
}
fn rjDivMod18(n: u32) -> vec2<i32> {
  let y = (n * 3641u) >> 16u;
  return vec2<i32>(i32(n - y * 18u), i32(y));
}
fn rjRing18(lane: u32) -> vec2<i32> {
  if (lane < 18u) { return vec2<i32>(i32(lane) + 1, 1); }
  if (lane < 36u) { return vec2<i32>(i32(lane) - 17, 18); }
  if (lane < 52u) { return vec2<i32>(1, i32(lane) - 34); }
  return vec2<i32>(18, i32(lane) - 50);
}

fn rjMedian3x3(lx: i32, ly: i32, minL: vec2<i32>, maxL: vec2<i32>) -> vec2<u32> {
  let y0 = clamp(ly - 1, minL.y, maxL.y) * 20;
  let y1 = clamp(ly, minL.y, maxL.y) * 20;
  let y2 = clamp(ly + 1, minL.y, maxL.y) * 20;
  let x0 = clamp(lx - 1, minL.x, maxL.x);
  let x1 = clamp(lx, minL.x, maxL.x);
  let x2 = clamp(lx + 1, minL.x, maxL.x);

  var a = rjUnpack4(rjTileA[u32(y0 + x0)]);
  var b = rjUnpack4(rjTileA[u32(y1 + x0)]);
  var c = rjUnpack4(rjTileA[u32(y2 + x0)]);
  var lows = min(a, min(b, c)); var highs = max(a, max(b, c));
  let mid0 = temporalUpscalerMedian3(a, b, c);

  a = rjUnpack4(rjTileA[u32(y0 + x1)]);
  b = rjUnpack4(rjTileA[u32(y1 + x1)]);
  c = rjUnpack4(rjTileA[u32(y2 + x1)]);
  lows = max(lows, min(a, min(b, c))); highs = min(highs, max(a, max(b, c)));
  let mid1 = temporalUpscalerMedian3(a, b, c);

  a = rjUnpack4(rjTileA[u32(y0 + x2)]);
  b = rjUnpack4(rjTileA[u32(y1 + x2)]);
  c = rjUnpack4(rjTileA[u32(y2 + x2)]);
  lows = max(lows, min(a, min(b, c))); highs = min(highs, max(a, max(b, c)));
  let mid2 = temporalUpscalerMedian3(a, b, c);
  return rjPack4(temporalUpscalerMedian3(lows, temporalUpscalerMedian3(mid0, mid1, mid2), highs));
}

fn rjMaxMin3x3(cx: i32, cy: i32, minL: vec2<i32>, maxL: vec2<i32>, delta: vec3<f32>) -> TemporalUpscalerBlend {
  let y0 = clamp(cy - 1, minL.y, maxL.y) * 20;
  let y1 = clamp(cy, minL.y, maxL.y) * 20;
  let y2 = clamp(cy + 1, minL.y, maxL.y) * 20;
  let x0 = clamp(cx - 1, minL.x, maxL.x);
  let x1 = clamp(cx, minL.x, maxL.x);
  let x2 = clamp(cx + 1, minL.x, maxL.x);

  var m = rjUnpack4(rjTileB[u32(y0 + x0)]);
  var energy = m.rgb; var clampBlend = m.a;
  m = rjUnpack4(rjTileB[u32(y0 + x1)]); energy = max(energy, m.rgb); clampBlend = min(clampBlend, m.a);
  m = rjUnpack4(rjTileB[u32(y0 + x2)]); energy = max(energy, m.rgb); clampBlend = min(clampBlend, m.a);
  m = rjUnpack4(rjTileB[u32(y1 + x0)]); energy = max(energy, m.rgb); clampBlend = min(clampBlend, m.a);
  m = rjUnpack4(rjTileB[u32(y1 + x1)]); energy = max(energy, m.rgb); clampBlend = min(clampBlend, m.a);
  m = rjUnpack4(rjTileB[u32(y1 + x2)]); energy = max(energy, m.rgb); clampBlend = min(clampBlend, m.a);
  m = rjUnpack4(rjTileB[u32(y2 + x0)]); energy = max(energy, m.rgb); clampBlend = min(clampBlend, m.a);
  m = rjUnpack4(rjTileB[u32(y2 + x1)]); energy = max(energy, m.rgb); clampBlend = min(clampBlend, m.a);
  m = rjUnpack4(rjTileB[u32(y2 + x2)]); energy = max(energy, m.rgb); clampBlend = min(clampBlend, m.a);
  return TemporalUpscalerBlend(temporalUpscalerMin3(saturate(vec3<f32>(1.0) - energy / delta)), clampBlend);
}

fn rjCooperativeCloser(groupOrigin: vec2<i32>, local: vec2<i32>, lane: u32, checkSelf: bool) -> bool {
  let diffOrigin = groupOrigin - vec2<i32>(2);
  let p0 = diffOrigin + rjDivMod20(lane);
  let in0 = temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerInput, p0).rgb);
  let d0 = abs(in0 - temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerHistory, p0).rgb)) - abs(in0 - temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerResurrected, p0).rgb));
  rjAux[lane] = bitcast<u32>(d0.x + d0.y + d0.z);
  if (lane < 144u) {
    let n1 = lane + 256u;
    let p1 = diffOrigin + rjDivMod20(n1);
    let in1 = temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerInput, p1).rgb);
    let d1 = abs(in1 - temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerHistory, p1).rgb)) - abs(in1 - temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerResurrected, p1).rgb));
    rjAux[n1] = bitcast<u32>(d1.x + d1.y + d1.z);
  }
  workgroupBarrier();

  let s0c = rjDivMod18(lane) + vec2<i32>(1);
  let ry0 = (s0c.y - 1) * 20; let ry1 = s0c.y * 20; let ry2 = (s0c.y + 1) * 20;
  let sum0 =
    bitcast<f32>(rjAux[u32(ry0 + s0c.x - 1)]) + bitcast<f32>(rjAux[u32(ry0 + s0c.x)]) + bitcast<f32>(rjAux[u32(ry0 + s0c.x + 1)]) +
    bitcast<f32>(rjAux[u32(ry1 + s0c.x - 1)]) + bitcast<f32>(rjAux[u32(ry1 + s0c.x)]) + bitcast<f32>(rjAux[u32(ry1 + s0c.x + 1)]) +
    bitcast<f32>(rjAux[u32(ry2 + s0c.x - 1)]) + bitcast<f32>(rjAux[u32(ry2 + s0c.x)]) + bitcast<f32>(rjAux[u32(ry2 + s0c.x + 1)]);
  rjTileA[lane].x = select(0u, 1u, sum0 > 1.35);
  if (lane < 68u) {
    let m1 = lane + 256u;
    let s1c = rjDivMod18(m1) + vec2<i32>(1);
    let qy0 = (s1c.y - 1) * 20; let qy1 = s1c.y * 20; let qy2 = (s1c.y + 1) * 20;
    let sum1 =
      bitcast<f32>(rjAux[u32(qy0 + s1c.x - 1)]) + bitcast<f32>(rjAux[u32(qy0 + s1c.x)]) + bitcast<f32>(rjAux[u32(qy0 + s1c.x + 1)]) +
      bitcast<f32>(rjAux[u32(qy1 + s1c.x - 1)]) + bitcast<f32>(rjAux[u32(qy1 + s1c.x)]) + bitcast<f32>(rjAux[u32(qy1 + s1c.x + 1)]) +
      bitcast<f32>(rjAux[u32(qy2 + s1c.x - 1)]) + bitcast<f32>(rjAux[u32(qy2 + s1c.x)]) + bitcast<f32>(rjAux[u32(qy2 + s1c.x + 1)]);
    rjTileA[m1].x = select(0u, 1u, sum1 > 1.35);
  }
  workgroupBarrier();
  if (!checkSelf) { return false; }
  let cx = local.x + 1; let cy = local.y + 1;
  let cy0 = (cy - 1) * 18; let cy1 = cy * 18; let cy2 = (cy + 1) * 18;
  let count =
    rjTileA[u32(cy0 + cx - 1)].x + rjTileA[u32(cy0 + cx)].x + rjTileA[u32(cy0 + cx + 1)].x +
    rjTileA[u32(cy1 + cx - 1)].x + rjTileA[u32(cy1 + cx)].x + rjTileA[u32(cy1 + cx + 1)].x +
    rjTileA[u32(cy2 + cx - 1)].x + rjTileA[u32(cy2 + cx)].x + rjTileA[u32(cy2 + cx + 1)].x;
  return count > 4u;
}

@compute @workgroup_size(16, 16)
fn temporal_upscaler_reject(
  @builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>,
  @builtin(local_invocation_id) local: vec3<u32>,
  @builtin(local_invocation_index) lane: u32,
) {
  let groupOrigin = vec2<i32>(group.xy * 16u);
  let tileOrigin = groupOrigin - vec2<i32>(2);
  let minL = max(vec2<i32>(0), -tileOrigin);
  let maxL = min(vec2<i32>(19), vec2<i32>(params.inputSize) - 1 - tileOrigin);
  let inside = all(id.xy < vec2<u32>(params.inputSize));
  let pixel = vec2<i32>(id.xy);
  let cx = i32(local.x) + 2;
  let cy = i32(local.y) + 2;

  if (lane == 0u) {
    atomicStore(&rjAnyRes, 0u);
    rjDoRes = 0u;
  }

  // Load 20x20 raw energy/factor into rjTileA.
  rjTileA[lane] = rjPack4(temporalUpscalerLoadIn(temporalUpscalerRaw, tileOrigin + rjDivMod20(lane)));
  if (lane < 144u) {
    let n1 = lane + 256u;
    rjTileA[n1] = rjPack4(temporalUpscalerLoadIn(temporalUpscalerRaw, tileOrigin + rjDivMod20(n1)));
  }
  workgroupBarrier();

  // Median3x3 (18x18 -> [1..18]) into rjTileB.
  rjTileB[u32(cy * 20 + cx)] = rjMedian3x3(cx, cy, minL, maxL);
  if (lane < 68u) {
    let r = rjRing18(lane);
    rjTileB[u32(r.y * 20 + r.x)] = rjMedian3x3(r.x, r.y, minL, maxL);
  }
  workgroupBarrier();

  var blend = TemporalUpscalerBlend(0.0, 1.0);
  if (inside) {
    blend = rjMaxMin3x3(cx, cy, minL, maxL, temporalUpscalerLoadIn(temporalUpscalerDelta, pixel).rgb);
  }

  var resurrection = vec4<f32>(0.0, 0.0, 0.0, -1.0);
  var resurrect = false;
  if (params.resurrection.x != 0u) {
    let prevQ = temporalUpscalerHalf(blend.rejection);
    if (inside && prevQ < temporalUpscalerHalf(0.5)) {
      atomicOr(&rjAnyRes, 1u);
    }
    workgroupBarrier();
    if (lane == 0u) { rjDoRes = atomicLoad(&rjAnyRes); }
    workgroupBarrier();
    if (workgroupUniformLoad(&rjDoRes) != 0u) {
      if (inside) {
        resurrection = temporalUpscalerLoadIn(temporalUpscalerResurrected, pixel);
      }
      let resOnScreen = inside && resurrection.a >= 0.0;
      let closer = rjCooperativeCloser(groupOrigin, vec2<i32>(local.xy), lane, resOnScreen);
      if (lane == 0u) { atomicStore(&rjAnyRes, 0u); }
      workgroupBarrier();
      // Tile-level trigger: any valid pixel in the 16x16 tile has closer && prevRejection < 0.5.
      if (closer && prevQ < temporalUpscalerHalf(0.5)) { atomicOr(&rjAnyRes, 1u); }
      workgroupBarrier();
      if (lane == 0u) { rjDoRes = atomicLoad(&rjAnyRes); }
      workgroupBarrier();
      if (workgroupUniformLoad(&rjDoRes) != 0u) {
        rjTileA[lane] = rjPack4(temporalUpscalerLoadIn(temporalUpscalerResurrectedRaw, tileOrigin + rjDivMod20(lane)));
        if (lane < 144u) {
          let n1 = lane + 256u;
          rjTileA[n1] = rjPack4(temporalUpscalerLoadIn(temporalUpscalerResurrectedRaw, tileOrigin + rjDivMod20(n1)));
        }
        workgroupBarrier();
        rjTileB[u32(cy * 20 + cx)] = rjMedian3x3(cx, cy, minL, maxL);
        if (lane < 68u) {
          let r = rjRing18(lane);
          rjTileB[u32(r.y * 20 + r.x)] = rjMedian3x3(r.x, r.y, minL, maxL);
        }
        workgroupBarrier();
        // Per-pixel acceptance inside a triggered tile: valid, closer, and gain strictly > quantized 0.1.
        if (closer) {
          let candidate = rjMaxMin3x3(cx, cy, minL, maxL, temporalUpscalerLoadIn(temporalUpscalerResurrectedDelta, pixel).rgb);
          if (temporalUpscalerHalf(candidate.rejection) - prevQ > temporalUpscalerHalf(0.1)) {
            resurrect = true;
            blend = candidate;
          }
        }
      }
    }
  }

  // Cooperative 18x18 load of temporalUpscalerDecimate.rg (always needed) and ballot-gated 18x18 SMCS temporalUpscalerInput
  // (only needed when at least one pixel in the tile has rejection < 0.25 or disoccluded).
  let rawHistory = select(vec4<f32>(0.0, 0.0, 0.0, 1.0), temporalUpscalerLoadIn(temporalUpscalerHistory, pixel), inside);
  let disoccluded = rawHistory.a < 0.5;
  let freshHistory = disoccluded && !resurrect;
  if (lane == 0u) {
    atomicStore(&rjAnyRes, 0u);
    rjDoRes = 0u;
  }
  workgroupBarrier();
  if (inside && (blend.rejection < 0.25 || freshHistory)) {
    atomicOr(&rjAnyRes, 1u);
  }
  let epOrigin = groupOrigin - vec2<i32>(1);
  let ec0 = rjDivMod18(lane);
  let ep0 = epOrigin + ec0;
  rjAux[lane] = pack4x8unorm(vec4<f32>(temporalUpscalerLoadIn(temporalUpscalerDecimate, ep0).rg, 0.0, 0.0));
  if (lane < 68u) {
    let en1 = lane + 256u;
    let ep1 = epOrigin + rjDivMod18(en1);
    rjAux[en1] = pack4x8unorm(vec4<f32>(temporalUpscalerLoadIn(temporalUpscalerDecimate, ep1).rg, 0.0, 0.0));
  }
  workgroupBarrier();
  if (lane == 0u) { rjDoRes = atomicLoad(&rjAnyRes); }
  workgroupBarrier();

  let doAlias = workgroupUniformLoad(&rjDoRes) != 0u;
  if (doAlias) {
    rjTileA[lane] = rjPack4(vec4<f32>(temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerInput, ep0).rgb), 0.0));
    if (lane < 68u) {
      let en1 = lane + 256u;
      let ep1 = epOrigin + rjDivMod18(en1);
      rjTileA[en1] = rjPack4(vec4<f32>(temporalUpscalerSmcs(temporalUpscalerLoadIn(temporalUpscalerInput, ep1).rgb), 0.0));
    }
    workgroupBarrier();
  }

  if (!inside) { return; }
  let dx = i32(local.x) + 1;
  let dy = i32(local.y) + 1;
  let dr0 = (dy - 1) * 18; let dr1 = dy * 18; let dr2 = (dy + 1) * 18;

  var aliasingVisible = false;
  if (doAlias && (blend.rejection < 0.25 || freshHistory)) {
    var c = rjUnpack4(rjTileA[u32(dr0 + dx - 1)]).rgb;
    var boxLow = c; var boxHigh = c;
    c = rjUnpack4(rjTileA[u32(dr0 + dx)]).rgb; boxLow = min(boxLow, c); boxHigh = max(boxHigh, c);
    c = rjUnpack4(rjTileA[u32(dr0 + dx + 1)]).rgb; boxLow = min(boxLow, c); boxHigh = max(boxHigh, c);
    c = rjUnpack4(rjTileA[u32(dr1 + dx - 1)]).rgb; boxLow = min(boxLow, c); boxHigh = max(boxHigh, c);
    c = rjUnpack4(rjTileA[u32(dr1 + dx)]).rgb; boxLow = min(boxLow, c); boxHigh = max(boxHigh, c);
    c = rjUnpack4(rjTileA[u32(dr1 + dx + 1)]).rgb; boxLow = min(boxLow, c); boxHigh = max(boxHigh, c);
    c = rjUnpack4(rjTileA[u32(dr2 + dx - 1)]).rgb; boxLow = min(boxLow, c); boxHigh = max(boxHigh, c);
    c = rjUnpack4(rjTileA[u32(dr2 + dx)]).rgb; boxLow = min(boxLow, c); boxHigh = max(boxHigh, c);
    c = rjUnpack4(rjTileA[u32(dr2 + dx + 1)]).rgb; boxLow = min(boxLow, c); boxHigh = max(boxHigh, c);
    aliasingVisible = dot(boxHigh - boxLow, vec3<f32>(0.299, 0.587, 0.114)) > 0.05;
  }

  let centerDec = unpack4x8unorm(rjAux[u32(dr1 + dx)]);
  let inputUncertainty = centerDec.r;
  var historyUncertainty = select(centerDec.g, resurrection.a, resurrect);
  historyUncertainty = min(historyUncertainty, unpack4x8unorm(rjAux[u32(dr0 + dx - 1)]).g);
  historyUncertainty = min(historyUncertainty, unpack4x8unorm(rjAux[u32(dr0 + dx)]).g);
  historyUncertainty = min(historyUncertainty, unpack4x8unorm(rjAux[u32(dr0 + dx + 1)]).g);
  historyUncertainty = min(historyUncertainty, unpack4x8unorm(rjAux[u32(dr1 + dx - 1)]).g);
  historyUncertainty = min(historyUncertainty, unpack4x8unorm(rjAux[u32(dr1 + dx + 1)]).g);
  historyUncertainty = min(historyUncertainty, unpack4x8unorm(rjAux[u32(dr2 + dx - 1)]).g);
  historyUncertainty = min(historyUncertainty, unpack4x8unorm(rjAux[u32(dr2 + dx)]).g);
  historyUncertainty = min(historyUncertainty, unpack4x8unorm(rjAux[u32(dr2 + dx + 1)]).g);

  let input = temporalUpscalerLoadIn(temporalUpscalerInput, pixel).rgb;
  let historyRgb = select(rawHistory.rgb, resurrection.rgb, resurrect);
  let rejection = blend.rejection;
  let spatialAntiAlias = aliasingVisible && (rejection < 0.25 || freshHistory);
  let inputRatioS = temporalUpscalerInputResolutionFraction(params);
  let theoric = 1.0 / (1.0 + temporalUpscalerDecodeMaxHistorySamples(params) / max(inputRatioS * inputRatioS, 1e-6));
  let total = select(saturate(1.0 - rejection * 4.0), 1.0, disoccluded);
  let blendFinal = max(max(theoric, 1.0 - rejection), total);
  let exposedInput = temporalUpscalerAddPerceptionAdd(temporalUpscalerGcsToLinear(input));
  let exposedHistory = temporalUpscalerAddPerceptionAdd(temporalUpscalerGcsToLinear(historyRgb));
  let guide = temporalUpscalerLinearToGcs(temporalUpscalerRemovePerceptionAdd(
    exposedInput * blendFinal - exposedHistory * (blendFinal - 1.0)));

  let disableClamp = select(min(blend.clampBlend, min(inputUncertainty, historyUncertainty)), 0.0, freshHistory);
  let increaseValidity = select(blend.clampBlend, 0.0, freshHistory);
  let mask = (select(0.0, 1.0, spatialAntiAlias) + select(0.0, 2.0, resurrect)) * (1.0 / 255.0);
  textureStore(guideOutput, pixel, vec4<f32>(guide, inputUncertainty));
  textureStore(decisionOutput, pixel, vec4<f32>(rejection, disableClamp, 1.0 - increaseValidity, mask));
  temporalUpscalerOverwriteReprojectionFieldWithResurrection(pixel, resurrect);
}
