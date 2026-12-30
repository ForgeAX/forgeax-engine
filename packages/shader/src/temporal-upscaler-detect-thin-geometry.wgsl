// Coverage-history thin-geometry detection stage (32x32 LDS tile around 16x16 output core, 12 KiB LDS).
// Combines reprojection-offset coverage boundary fetch, point-reprojected history coverage,
// horizontal/vertical 3x3 thin-edge detection on DeviceZ & FlickeringLuma, Bernoulli 3x3 Student-t
// similarity test (T < 20.754), 5x5 neighborhood gates, explicit pixel-animation exclusion,
// foliage 2-pass unnormalized relaxation dilation vs lightweight non-foliage relaxation,
// stochastic high-contrast line decay, and HadTranslucency history rejection.
@group(0) @binding(0) var currentCoverageTex: texture_2d<f32>;
@group(0) @binding(1) var prevHistoryCoverageTex: texture_2d<f32>;
@group(0) @binding(2) var dilatedTemporalTex: texture_2d<f32>;
@group(0) @binding(3) var dilateEdgeTex: texture_2d<f32>;
@group(0) @binding(4) var decimateMaskTex: texture_2d<f32>;
@group(0) @binding(5) var flickeringLumaTex: texture_2d<f32>;
@group(0) @binding(6) var sceneDepthTex: texture_depth_2d;
@group(0) @binding(7) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(8) var<uniform> thinParams: TemporalUpscalerThinParams;
@group(0) @binding(9) var thinGeometryOut: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(10) var historyCoverageOut: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(11) var opaqueSceneTex: texture_2d<f32>;

var<workgroup> dtCov: array<u32, 1024>;
var<workgroup> dtAux: array<u32, 1024>;
var<workgroup> dtScratch: array<u32, 1024>;
var<workgroup> wgRegularPass: atomic<u32>;
var<workgroup> wgAnyFoliage: atomic<u32>;
var<workgroup> wgRegularUniform: u32;
var<workgroup> wgAnyFoliageUniform: u32;

fn dtIdx(lx: i32, ly: i32) -> u32 {
  return u32(ly * 32 + lx);
}

fn dtDivMod(n: u32, w: u32, mul: u32) -> vec2<i32> {
  let y = (n * mul) >> 16u;
  return vec2<i32>(i32(n - y * w), i32(y));
}

fn dtLoadTilePixel(
  n: u32,
  tileOrigin: vec2<i32>,
  maxIn: vec2<i32>,
  prevUseLine: bool,
  prevUseTrans: bool,
  isVarying: bool,
) {
  let lx = i32(n & 31u);
  let ly = i32(n >> 5u);
  let p = clamp(tileOrigin + vec2<i32>(lx, ly), vec2<i32>(0), maxIn);

  let ownSample = textureLoad(currentCoverageTex, p, 0);
  let ownCov = ownSample.r;
  let edgeSample = textureLoad(dilateEdgeTex, p, 0);
  let rawDilateG = i32(round(edgeSample.g * 255.0));
  let hasReprojOffset = rawDilateG >= 128 && rawDilateG <= 138;
  let reprojOffset = temporalUpscalerDecodeDilateOffset(edgeSample.g);
  let offsetP = clamp(p + reprojOffset, vec2<i32>(0), maxIn);
  let offsetCov = textureLoad(currentCoverageTex, offsetP, 0).r;
  let rawCurrCov = select(0.0, max(ownCov, offsetCov), hasReprojOffset);

  var matMask = 0u;
  var currCov = 0.0;
  if (isVarying) {
    matMask = u32(rawCurrCov * 2.01);
    currCov = ceil(rawCurrCov);
  } else {
    matMask = select(0u, 2u, rawCurrCov >= 0.99);
    currCov = floor(rawCurrCov);
  }

  let decMask = u32(round(textureLoad(decimateMaskTex, p, 0).b * 255.0));
  let dilTuple = textureLoad(dilatedTemporalTex, p, 0);
  let hasPixelAnim = ((decMask & 0x04u) != 0u) || (dilTuple.z >= 0.0 && dilTuple.w >= 3.99);

  let inSizeF = max(vec2<f32>(thinParams.inputSize), vec2<f32>(1.0));
  let uv = (vec2<f32>(p) + 0.5) / inSizeF;
  var motionUv = dilTuple.xy;
  if (dilTuple.z < 0.0) {
    let ndc = vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
    let farD = select(1e4, params.depthModel.z, params.depthModel.z > 0.0);
    let rotClip = params.rotationalClipToPrevClip * temporalUpscalerClipAtDepth(ndc, farD, params.projectionZ);
    let skyPrevUv = select(uv, temporalUpscalerScreenToUv(rotClip.xy / rotClip.w), abs(rotClip.w) >= 1e-6);
    motionUv = uv - skyPrevUv;
  }
  let prevUv = uv - motionUv;
  let historyValid = (thinParams.flags & TEMPORAL_UPSCALER_THIN_FLAG_HISTORY_VALID) != 0u;
  let isOffScreen =
    !historyValid ||
    ((decMask & 0x01u) != 0u) ||
    any(prevUv < vec2<f32>(0.0)) ||
    any(prevUv > vec2<f32>(1.0));

  let prevDims = max(vec2<i32>(textureDimensions(prevHistoryCoverageTex)), vec2<i32>(1));
  let prevSizeI = clamp(vec2<i32>(thinParams.prevInputSize), vec2<i32>(1), prevDims);
  let prevPx = clamp(
    vec2<i32>(floor(prevUv * vec2<f32>(thinParams.prevInputSize))),
    vec2<i32>(0),
    prevSizeI - vec2<i32>(1),
  );
  let rawHist = select(textureLoad(prevHistoryCoverageTex, prevPx, 0).r, 0.0, isOffScreen);
  let decHist = temporalUpscalerDecodeCoverageByte(rawHist, prevUseLine, prevUseTrans);

  let depthMax = max(vec2<i32>(textureDimensions(sceneDepthTex)) - vec2<i32>(1), vec2<i32>(0));
  let deviceZ = textureLoad(sceneDepthTex, clamp(p, vec2<i32>(0), depthMax), 0);
  let lumaMax = max(vec2<i32>(textureDimensions(flickeringLumaTex)) - vec2<i32>(1), vec2<i32>(0));
  let guideLuma = textureLoad(flickeringLumaTex, clamp(p, vec2<i32>(0), lumaMax), 0).r;
  let opMax = max(vec2<i32>(textureDimensions(opaqueSceneTex)) - vec2<i32>(1), vec2<i32>(0));
  let opRgb = textureLoad(opaqueSceneTex, clamp(p, vec2<i32>(0), opMax), 0).rgb;
  let opGluma = temporalUpscalerFlickerLuma(opRgb * thinParams.weights1.w);
  let usePostFwdOpaque = thinParams.gbufferMode > 0u && deviceZ > 0.0 && guideLuma <= 1e-4;
  let flickLuma = select(guideLuma, opGluma, usePostFwdOpaque);

  dtCov[n] = pack2x16float(vec2<f32>(decHist.coverage, currCov));
  dtAux[n] = pack2x16float(vec2<f32>(deviceZ, flickLuma));
  let packedFlags =
    (matMask & 3u) |
    select(0u, 4u, hasPixelAnim) |
    select(0u, 8u, decHist.highContrastLine > 0.5) |
    select(0u, 16u, decHist.hadTranslucency > 0.5);
  dtScratch[n] = packedFlags;

  if (lx >= 7 && lx <= 24 && ly >= 7 && ly <= 24) {
    if (currCov > 0.0 && !hasPixelAnim) {
      atomicOr(&wgRegularPass, 1u);
    }
    if (matMask == 2u && !hasPixelAnim) {
      atomicOr(&wgAnyFoliage, 1u);
    }
  }
}

fn dtPotentialHoriz(lx: i32, ly: i32, thresh: vec2<f32>) -> vec2<f32> {
  let c = unpack2x16float(dtAux[dtIdx(lx, ly)]);
  let t = unpack2x16float(dtAux[dtIdx(lx, ly - 1)]);
  let d = unpack2x16float(dtAux[dtIdx(lx, ly + 1)]);
  return vec2<f32>(
    select(0.0, 1.0, c.x - t.x > thresh.x) + select(0.0, 1.0, c.x - d.x > thresh.x),
    select(0.0, 1.0, c.y - t.y > thresh.y) + select(0.0, 1.0, c.y - d.y > thresh.y),
  );
}

fn dtPotentialVert(lx: i32, ly: i32, thresh: vec2<f32>) -> vec2<f32> {
  let c = unpack2x16float(dtAux[dtIdx(lx, ly)]);
  let l = unpack2x16float(dtAux[dtIdx(lx - 1, ly)]);
  let r = unpack2x16float(dtAux[dtIdx(lx + 1, ly)]);
  return vec2<f32>(
    select(0.0, 1.0, c.x - l.x > thresh.x) + select(0.0, 1.0, c.x - r.x > thresh.x),
    select(0.0, 1.0, c.y - l.y > thresh.y) + select(0.0, 1.0, c.y - r.y > thresh.y),
  );
}

fn dtComputeStudentT(lx: i32, ly: i32) -> f32 {
  var sumExp = 0.0;
  var sumObs = 0.0;
  var sumVar = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let hc = unpack2x16float(dtCov[dtIdx(lx + dx, ly + dy)]);
      sumExp += hc.x;
      sumObs += hc.y;
      sumVar += hc.x * (1.0 - hc.x);
    }
  }
  let xAvg = sumExp - sumObs;
  if (xAvg <= 0.0) {
    return 0.0;
  }
  let s = sqrt(sumVar + 1e-6) * sqrt((0.1 / 1.9) * 72.0);
  return abs(xAvg / max(s, 1e-6));
}

fn dtComputeThinEdges(lx: i32, ly: i32, errMult: f32, lineContrast: f32) -> vec2<f32> {
  let zCenter = unpack2x16float(dtAux[dtIdx(lx, ly)]).x;
  let zErr = temporalUpscalerPixelDeviceZErrorAtDeviceZ(zCenter, params.depthModel, params.projectionZ) * errMult;
  let thresh = vec2<f32>(zErr, lineContrast);

  // Horizontal 3x3 thin edge (EDGE_HORIZONTAL_VERTICAL_DIAGNAL)
  let phC = dtPotentialHoriz(lx, ly, thresh);
  let phL = dtPotentialHoriz(lx - 1, ly, thresh);
  let phR = dtPotentialHoriz(lx + 1, ly, thresh);
  let lrSum = (phL + phR) * saturate(phC - vec2<f32>(1.0));
  let hEdge = saturate((lrSum - vec2<f32>(2.0)) * 0.5);

  // Vertical 3x3 thin edge (EDGE_HORIZONTAL_VERTICAL_DIAGNAL)
  let pvC = dtPotentialVert(lx, ly, thresh);
  let pvT = dtPotentialVert(lx, ly - 1, thresh);
  let pvB = dtPotentialVert(lx, ly + 1, thresh);
  let tbSum = (pvT + pvB) * saturate(pvC - vec2<f32>(1.0));
  let vEdge = saturate((tbSum - vec2<f32>(2.0)) * 0.5);

  let sumEdge = hEdge + vEdge;
  return vec2<f32>(sumEdge.x, saturate(ceil(sumEdge.y)));
}

@compute @workgroup_size(16, 16)
fn temporal_upscaler_detect_thin_geometry(
  @builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>,
  @builtin(local_invocation_id) local: vec3<u32>,
  @builtin(local_invocation_index) lane: u32,
) {
  if (lane == 0u) {
    atomicStore(&wgRegularPass, 0u);
    atomicStore(&wgAnyFoliage, 0u);
  }
  workgroupBarrier();

  let tileOrigin = vec2<i32>(group.xy * 16u) - vec2<i32>(8);
  let maxIn = max(vec2<i32>(thinParams.inputSize) - vec2<i32>(1), vec2<i32>(0));
  let useLine = (thinParams.flags & TEMPORAL_UPSCALER_THIN_FLAG_INTENSITY_LINE) != 0u;
  let useTrans = (thinParams.flags & TEMPORAL_UPSCALER_THIN_FLAG_TRANSLUCENCY_BIT) != 0u;
  let prevUseLine = (thinParams.flags & TEMPORAL_UPSCALER_THIN_FLAG_PREV_INTENSITY_LINE) != 0u;
  let prevUseTrans = (thinParams.flags & TEMPORAL_UPSCALER_THIN_FLAG_PREV_TRANSLUCENCY_BIT) != 0u;
  let isVarying = thinParams.shadingRange == TEMPORAL_UPSCALER_SHADING_RANGE_VARYING;

  dtLoadTilePixel(lane, tileOrigin, maxIn, prevUseLine, prevUseTrans, isVarying);
  dtLoadTilePixel(lane + 256u, tileOrigin, maxIn, prevUseLine, prevUseTrans, isVarying);
  dtLoadTilePixel(lane + 512u, tileOrigin, maxIn, prevUseLine, prevUseTrans, isVarying);
  dtLoadTilePixel(lane + 768u, tileOrigin, maxIn, prevUseLine, prevUseTrans, isVarying);
  workgroupBarrier();
  if (lane == 0u) {
    wgRegularUniform = atomicLoad(&wgRegularPass);
    wgAnyFoliageUniform = atomicLoad(&wgAnyFoliage);
  }

  let pixel = vec2<i32>(id.xy);
  let coreLx = i32(local.x) + 8;
  let coreLy = i32(local.y) + 8;
  let coreIdx = dtIdx(coreLx, coreLy);

  let regularPass = workgroupUniformLoad(&wgRegularUniform) != 0u;
  let anyFoliageTile = workgroupUniformLoad(&wgAnyFoliageUniform) != 0u;
  if (!regularPass) {
    if (all(id.xy < thinParams.inputSize)) {
      let hc = unpack2x16float(dtCov[coreIdx]);
      let ownMat = textureLoad(currentCoverageTex, clamp(pixel, vec2<i32>(0), maxIn), 0).g;
      let moving = textureLoad(dilateEdgeTex, clamp(pixel, vec2<i32>(0), maxIn), 0).a;
      let hasAnim = (dtScratch[coreIdx] & 4u) != 0u;
      let dither = temporalUpscalerInterleavedGradientNoise(vec2<f32>(pixel), thinParams.frameRandom);
      let encCov = temporalUpscalerEncodeCoverageByte(hc.y, false, dither, useLine, useTrans);
      textureStore(thinGeometryOut, pixel, vec4<f32>(0.0, hc.y, ownMat, moving));
      textureStore(historyCoverageOut, pixel, vec4<f32>(encCov, hc.y, 1.0, select(0.0, 1.0, hasAnim)));
    }
    return;
  }

  // Stage 1 (28x28 -> [2..29], 784 elements): Student-t T and 3x3 thin edges (DeviceZ & Luma).
  let errMult = select(
    thinParams.weights0.w,
    max(thinParams.weights0.w * 0.05, 1.0),
    isVarying,
  );
  let lineContrast = thinParams.weights0.y;
  var s1T = vec4<f32>(0.0);
  var s1E0 = vec2<f32>(0.0);
  var s1E1 = vec2<f32>(0.0);
  var s1E2 = vec2<f32>(0.0);
  var s1E3 = vec2<f32>(0.0);
  let c1_0 = dtDivMod(lane, 28u, 2341u) + vec2<i32>(2);
  s1T.x = dtComputeStudentT(c1_0.x, c1_0.y);
  s1E0 = dtComputeThinEdges(c1_0.x, c1_0.y, errMult, lineContrast);
  let c1_1 = dtDivMod(lane + 256u, 28u, 2341u) + vec2<i32>(2);
  s1T.y = dtComputeStudentT(c1_1.x, c1_1.y);
  s1E1 = dtComputeThinEdges(c1_1.x, c1_1.y, errMult, lineContrast);
  let c1_2 = dtDivMod(lane + 512u, 28u, 2341u) + vec2<i32>(2);
  s1T.z = dtComputeStudentT(c1_2.x, c1_2.y);
  s1E2 = dtComputeThinEdges(c1_2.x, c1_2.y, errMult, lineContrast);
  let n1_3 = lane + 768u;
  var c1_3 = vec2<i32>(0);
  if (n1_3 < 784u) {
    c1_3 = dtDivMod(n1_3, 28u, 2341u) + vec2<i32>(2);
    s1T.w = dtComputeStudentT(c1_3.x, c1_3.y);
    s1E3 = dtComputeThinEdges(c1_3.x, c1_3.y, errMult, lineContrast);
  }
  workgroupBarrier();

  // Reuse dtAux for (T, thinEdge) and pack currentLineEdge bit into dtScratch bit 5.
  let idx1_0 = dtIdx(c1_0.x, c1_0.y);
  dtAux[idx1_0] = pack2x16float(vec2<f32>(s1T.x, s1E0.x));
  dtScratch[idx1_0] = dtScratch[idx1_0] | select(0u, 32u, s1E0.y > 0.5);
  let idx1_1 = dtIdx(c1_1.x, c1_1.y);
  dtAux[idx1_1] = pack2x16float(vec2<f32>(s1T.y, s1E1.x));
  dtScratch[idx1_1] = dtScratch[idx1_1] | select(0u, 32u, s1E1.y > 0.5);
  let idx1_2 = dtIdx(c1_2.x, c1_2.y);
  dtAux[idx1_2] = pack2x16float(vec2<f32>(s1T.z, s1E2.x));
  dtScratch[idx1_2] = dtScratch[idx1_2] | select(0u, 32u, s1E2.y > 0.5);
  if (n1_3 < 784u) {
    let idx1_3 = dtIdx(c1_3.x, c1_3.y);
    dtAux[idx1_3] = pack2x16float(vec2<f32>(s1T.w, s1E3.x));
    dtScratch[idx1_3] = dtScratch[idx1_3] | select(0u, 32u, s1E3.y > 0.5);
  }
  workgroupBarrier();

  // Stage 2 (24x24 -> [4..27], 576 elements): Max5x5(T), Max5x5(CurrCov), updated history coverage,
  // cluster-hole bit, and stochastic high-contrast line OR decay.
  var upd0 = vec2<f32>(0.0);
  var upd1 = vec2<f32>(0.0);
  var upd2 = vec2<f32>(0.0);
  var flg0 = 0u;
  var flg1 = 0u;
  var flg2 = 0u;
  for (var k = 0u; k < 3u; k++) {
    let n2 = lane + k * 256u;
    if (n2 < 576u) {
      let c2 = dtDivMod(n2, 24u, 2731u) + vec2<i32>(4);
      let i2 = dtIdx(c2.x, c2.y);
      var maxT = 0.0;
      var maxCurr = 0.0;
      for (var dy = -2; dy <= 2; dy++) {
        for (var dx = -2; dx <= 2; dx++) {
          let ii = dtIdx(c2.x + dx, c2.y + dy);
          maxT = max(maxT, unpack2x16float(dtAux[ii]).x);
          maxCurr = max(maxCurr, unpack2x16float(dtCov[ii]).y);
        }
      }
      let te = unpack2x16float(dtAux[i2]);
      let hc = unpack2x16float(dtCov[i2]);
      let fBits = dtScratch[i2];
      let hasAnim = (fBits & 4u) != 0u;
      let prevHigh = select(0.0, 1.0, (fBits & 8u) != 0u);
      let currLine = select(0.0, 1.0, (fBits & 32u) != 0u);
      let sameDist = te.x < 20.754;
      let notAbsMatch = maxT > 0.0;
      let validCurr = maxCurr > 0.0;
      let acceptHist = validCurr && sameDist && notAbsMatch && !hasAnim;
      let sampleW = select(1.0, 0.1, acceptHist);
      let updCov = mix(hc.x, hc.y, sampleW);
      let isHole = updCov > (0.99 / 127.0);

      var intEdge = 0.0;
      if (useLine) {
        let gp = clamp(tileOrigin + c2, vec2<i32>(0), maxIn);
        let noise = temporalUpscalerInterleavedGradientNoise(vec2<f32>(gp), thinParams.frameRandom);
        let bDark = 1.0 - currLine;
        let decayProb = select(thinParams.weights1.x, thinParams.weights1.y, isHole);
        let bDecay = bDark * select(0.0, 1.0, decayProb > noise);
        intEdge = max(currLine, prevHigh) * (1.0 - bDecay);
      }
      let gatedEdge = select(0.0, te.y, validCurr);
      let newFlags =
        (fBits & 63u) |
        select(0u, 64u, sameDist) |
        select(0u, 128u, validCurr) |
        select(0u, 256u, isHole);
      if (k == 0u) {
        upd0 = vec2<f32>(updCov, intEdge);
        flg0 = (newFlags & 0xffffu) | (pack2x16float(vec2<f32>(gatedEdge, 0.0)) << 16u);
      } else if (k == 1u) {
        upd1 = vec2<f32>(updCov, intEdge);
        flg1 = (newFlags & 0xffffu) | (pack2x16float(vec2<f32>(gatedEdge, 0.0)) << 16u);
      } else {
        upd2 = vec2<f32>(updCov, intEdge);
        flg2 = (newFlags & 0xffffu) | (pack2x16float(vec2<f32>(gatedEdge, 0.0)) << 16u);
      }
    }
  }
  workgroupBarrier();

  for (var k = 0u; k < 3u; k++) {
    let n2 = lane + k * 256u;
    if (n2 < 576u) {
      let c2 = dtDivMod(n2, 24u, 2731u) + vec2<i32>(4);
      let i2 = dtIdx(c2.x, c2.y);
      let uVal = select(select(upd2, upd1, k == 1u), upd0, k == 0u);
      let fVal = select(select(flg2, flg1, k == 1u), flg0, k == 0u);
      dtAux[i2] = pack2x16float(uVal);
      dtScratch[i2] = fVal;
    }
  }
  workgroupBarrier();

  // Stage 3 (20x20 -> [6..25], 400 elements): Min5x5(updCov), Max5x5(intEdge), pre-dilation weight.
  var pre0 = vec2<f32>(0.0);
  var pre1 = vec2<f32>(0.0);
  var maxInt0 = 0.0;
  var maxInt1 = 0.0;
  for (var k = 0u; k < 2u; k++) {
    let n3 = lane + k * 256u;
    if (n3 < 400u) {
      let c3 = dtDivMod(n3, 20u, 3277u) + vec2<i32>(6);
      let i3 = dtIdx(c3.x, c3.y);
      var minHist = 1e4;
      var maxInt = 0.0;
      for (var dy = -2; dy <= 2; dy++) {
        for (var dx = -2; dx <= 2; dx++) {
          let ui = unpack2x16float(dtAux[dtIdx(c3.x + dx, c3.y + dy)]);
          minHist = min(minHist, ui.x);
          maxInt = max(maxInt, ui.y);
        }
      }
      let ownUi = unpack2x16float(dtAux[i3]);
      let fVal = dtScratch[i3];
      let thinEdge = unpack2x16float(fVal >> 16u).x;
      let sameDist = (fVal & 64u) != 0u;
      let validCurr = (fVal & 128u) != 0u;
      let d = abs(ownUi.x - 0.5) + 0.02;
      let bell = d * exp(d * -20.0) * (10.0 / 0.184);
      let w = select(0.0, bell, minHist > 0.0 && validCurr && sameDist);
      if (k == 0u) {
        pre0 = vec2<f32>(thinEdge, w);
        maxInt0 = maxInt;
      } else {
        pre1 = vec2<f32>(thinEdge, w);
        maxInt1 = maxInt;
      }
    }
  }
  let ownUpdCore = unpack2x16float(dtAux[coreIdx]);
  workgroupBarrier();

  // Store pre-dilation (thinEdge, weight) into dtCov[6..25] and max5Int into upper half of dtAux[6..25].
  for (var k = 0u; k < 2u; k++) {
    let n3 = lane + k * 256u;
    if (n3 < 400u) {
      let c3 = dtDivMod(n3, 20u, 3277u) + vec2<i32>(6);
      let i3 = dtIdx(c3.x, c3.y);
      let pv = select(pre1, pre0, k == 0u);
      let mi = select(maxInt1, maxInt0, k == 0u);
      let prevCurrCov = unpack2x16float(dtCov[i3]).y;
      dtCov[i3] = pack2x16float(pv);
      dtAux[i3] = pack2x16float(vec2<f32>(prevCurrCov, mi));
    }
  }
  workgroupBarrier();

  // Stage 4a (18x18 -> [7..24], 324 elements): unnormalized WeightedSum3x3 with (0.8, 1.0, 0.8).
  var d1_0 = vec2<f32>(0.0);
  var d1_1 = vec2<f32>(0.0);
  for (var k = 0u; k < 2u; k++) {
    let n4 = lane + k * 256u;
    if (n4 < 324u) {
      let y = n4 / 18u;
      let x = n4 - y * 18u;
      let cx = i32(x) + 7;
      let cy = i32(y) + 7;
      var acc = vec2<f32>(0.0);
      for (var dy = -1; dy <= 1; dy++) {
        let wy = select(0.8, 1.0, dy == 0);
        for (var dx = -1; dx <= 1; dx++) {
          let wx = select(0.8, 1.0, dx == 0);
          acc += unpack2x16float(dtCov[dtIdx(cx + dx, cy + dy)]) * (wx * wy);
        }
      }
      let scaled = vec2<f32>(acc.x, saturate(acc.y * thinParams.weights0.x));
      if (k == 0u) { d1_0 = scaled; } else { d1_1 = scaled; }
    }
  }
  let nonFoliageCore = unpack2x16float(dtCov[coreIdx]);
  workgroupBarrier();

  for (var k = 0u; k < 2u; k++) {
    let n4 = lane + k * 256u;
    if (n4 < 324u) {
      let y = n4 / 18u;
      let x = n4 - y * 18u;
      dtCov[dtIdx(i32(x) + 7, i32(y) + 7)] = pack2x16float(select(d1_1, d1_0, k == 0u));
    }
  }
  workgroupBarrier();

  if (any(id.xy >= thinParams.inputSize)) {
    return;
  }

  // Stage 4b (16x16 core -> [8..23]): unnormalized WeightedSum3x3 with (0.5, 1.0, 0.5) on weight.
  var thinEdge = unpack2x16float(dtCov[coreIdx]).x;
  var accW2 = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    let wy = select(0.5, 1.0, dy == 0);
    for (var dx = -1; dx <= 1; dx++) {
      let wx = select(0.5, 1.0, dx == 0);
      accW2 += unpack2x16float(dtCov[dtIdx(coreLx + dx, coreLy + dy)]).y * (wx * wy);
    }
  }
  var relaxW = saturate(accW2);

  let fCore = dtScratch[coreIdx] & 0xffffu;
  let matMask = fCore & 3u;
  let hasAnim = (fCore & 4u) != 0u;
  let hadTrans = select(0.0, 1.0, (fCore & 16u) != 0u);
  let currLine = select(0.0, 1.0, (fCore & 32u) != 0u);
  let sameDist = (fCore & 64u) != 0u;
  let isHole = (fCore & 256u) != 0u;

  if (isVarying) {
    if (!anyFoliageTile || matMask == 1u) {
      thinEdge = nonFoliageCore.x;
      relaxW = nonFoliageCore.y;
    }
  }

  let auxCore = unpack2x16float(dtAux[coreIdx]);
  let currCov = auxCore.x;
  var intEdge = ownUpdCore.y;
  if (useLine) {
    let intW = auxCore.y * (1.0 - currLine);
    relaxW = select(intW * thinParams.weights0.z, relaxW, relaxW > 0.0);
  }

  if (useTrans) {
    let transRej = 1.0 - hadTrans;
    relaxW *= transRej;
    thinEdge *= transRej;
    intEdge *= transRej;
  }

  relaxW = select(0.0, relaxW, sameDist && !hasAnim);
  thinEdge = select(thinEdge, 0.0, hasAnim);

  let encThin = temporalUpscalerEncodeThinGeometryWeight(thinEdge, isHole, relaxW);
  let dither = temporalUpscalerInterleavedGradientNoise(vec2<f32>(pixel), thinParams.frameRandom);
  let updCov = saturate(ownUpdCore.x);
  let encCov = temporalUpscalerEncodeCoverageByte(updCov, useLine && intEdge > 0.0, dither, useLine, useTrans);
  let ownMat = textureLoad(currentCoverageTex, clamp(pixel, vec2<i32>(0), maxIn), 0).g;
  let moving = textureLoad(dilateEdgeTex, clamp(pixel, vec2<i32>(0), maxIn), 0).a;

  textureStore(thinGeometryOut, pixel, vec4<f32>(f32(encThin) * (1.0 / 255.0), currCov, ownMat, moving));
  textureStore(
    historyCoverageOut,
    pixel,
    vec4<f32>(encCov, updCov, select(0.0, 1.0, sameDist), select(0.0, 1.0, hasAnim)),
  );
}
