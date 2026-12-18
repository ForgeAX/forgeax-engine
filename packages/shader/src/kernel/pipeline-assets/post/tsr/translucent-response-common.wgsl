
struct TsrResponseParams {
  jitter: vec2<f32>,
  prevJitter: vec2<f32>,
  inputSize: vec2<f32>,
  prevInputSize: vec2<f32>,
  historyValid: u32,
  analysisValid: u32,
  frameIndex: u32,
  hasSecondary: u32,
  hasCoverage: u32,
  deltaSeconds: f32,
  outputSize: vec2<f32>,
  depthModel: vec4<f32>,
  flicker: vec4<f32>,
  clipToPrevClip: mat4x4<f32>,
  rotationalClipToPrevClip: mat4x4<f32>,
  projectionZ: vec4<f32>,
  clipToResurrectionClip: mat4x4<f32>,
  resurrection: vec4<u32>,
};
@group(0) @binding(0) var moireFieldTex: texture_2d<f32>;
@group(0) @binding(1) var dilatedTex: texture_2d<f32>;
@group(0) @binding(2) var prevResponseTex: texture_2d<f32>;
@group(0) @binding(3) var decisionInTex: texture_2d<f32>;
@group(0) @binding(4) var guideInTex: texture_2d<f32>;
@group(0) @binding(5) var inputGcsTex: texture_2d<f32>;
@group(0) @binding(6) var historyGcsTex: texture_2d<f32>;
@group(0) @binding(7) var resurrectedTex: texture_2d<f32>;
@group(0) @binding(8) var secondaryReactivityTex: texture_2d<f32>;
@group(0) @binding(9) var linearSampler: sampler;
@group(0) @binding(10) var<uniform> params: TsrResponseParams;

struct TsrTranslucentResponseOut {
  @location(0) guide: vec4<f32>,
  @location(1) decision: vec4<f32>,
  @location(2) response: vec4<f32>,
};

fn tsrLoadRawShare(p: vec2<i32>, maxIn: vec2<i32>) -> f32 {
  return textureLoad(moireFieldTex, clamp(p, vec2<i32>(0), maxIn), 0).z;
}

fn tsrLoadShare(p: vec2<i32>, maxIn: vec2<i32>) -> f32 {
  if (params.resurrection.w == 0u) {
    return 0.0;
  }
  let raw = tsrLoadRawShare(p, maxIn);
  if ((params.resurrection.z & 8u) == 0u) {
    return clamp(raw * 4.0, 0.0, 1.0);
  }
  if (raw <= 1e-4) {
    return 0.0;
  }
  let c = raw * 0.25;
  let edges = (
    tsrLoadRawShare(p + vec2<i32>(-1, 0), maxIn) +
    tsrLoadRawShare(p + vec2<i32>(1, 0), maxIn) +
    tsrLoadRawShare(p + vec2<i32>(0, -1), maxIn) +
    tsrLoadRawShare(p + vec2<i32>(0, 1), maxIn)
  ) * 0.125;
  let corners = (
    tsrLoadRawShare(p + vec2<i32>(-1, -1), maxIn) +
    tsrLoadRawShare(p + vec2<i32>(1, -1), maxIn) +
    tsrLoadRawShare(p + vec2<i32>(-1, 1), maxIn) +
    tsrLoadRawShare(p + vec2<i32>(1, 1), maxIn)
  ) * 0.0625;
  return clamp(max(raw, c + edges + corners) * 4.0, 0.0, 1.0);
}

fn tsrLoadSecondaryReactivity(p: vec2<i32>, maxIn: vec2<i32>) -> f32 {
  if (params.hasSecondary == 0u) {
    return 0.0;
  }
  let cp = clamp(p, vec2<i32>(0), maxIn);
  let secDims = max(vec2<i32>(textureDimensions(secondaryReactivityTex)), vec2<i32>(1));
  let uv = (vec2<f32>(cp) + vec2<f32>(0.5)) / max(params.inputSize, vec2<f32>(1.0));
  let secPx = clamp(vec2<i32>(uv * vec2<f32>(secDims)), vec2<i32>(0), secDims - vec2<i32>(1));
  let v = textureLoad(secondaryReactivityTex, secPx, 0).r;
  if (v != v || abs(v) > 3.402823e+38) {
    return 1.0;
  }
  return clamp(v, 0.0, 1.0);
}

fn tsrLoadPrevResponse(p: vec2<i32>, maxIn: vec2<i32>) -> vec4<f32> {
  let cp = clamp(p, vec2<i32>(0), maxIn);
  let uv = (vec2<f32>(cp) + vec2<f32>(0.5)) / max(params.inputSize, vec2<f32>(1.0));
  let motionUv = textureLoad(dilatedTex, cp, 0).xy;
  // Reproject from current jittered lattice (uv = unjittered + jitter) to previous jittered lattice
  // (prevUnjittered + prevJitter = uv - motionUv + prevJitter - jitter).
  let prevUv = uv - motionUv + (params.prevJitter - params.jitter);
  if (prevUv.x < 0.0 || prevUv.x > 1.0 || prevUv.y < 0.0 || prevUv.y > 1.0) {
    return vec4<f32>(0.0);
  }
  let prevSize = max(vec2<f32>(textureDimensions(prevResponseTex)), vec2<f32>(1.0));
  let low = vec2<f32>(0.5) / prevSize;
  let high = max((params.prevInputSize - vec2<f32>(0.5)) / prevSize, low);
  let sampleUv = clamp(prevUv * params.prevInputSize / prevSize, low, high);
  return textureSampleLevel(prevResponseTex, linearSampler, sampleUv, 0.0);
}

fn evalTsrTranslucentResponse(pixel: vec2<i32>) -> TsrTranslucentResponseOut {
  let maxIn = max(vec2<i32>(params.inputSize) - vec2<i32>(1), vec2<i32>(0));
  let cp = clamp(pixel, vec2<i32>(0), maxIn);
  let share = tsrLoadShare(cp, maxIn);
  let secReactive = tsrLoadSecondaryReactivity(cp, maxIn);
  var prev1 = share;
  var prev2 = share;
  var depart1 = 0.0;
  var depart2 = 0.0;
  var arrive = 0.0;
  var departNear = false;
  if (params.historyValid != 0u && params.analysisValid != 0u) {
    let prev = tsrLoadPrevResponse(cp, maxIn);
    prev1 = prev.r;
    prev2 = prev.g;
    if (params.resurrection.w != 0u) {
      // UE 5.8 jitter-compensated translucent response: check the 5-tap plus neighborhood
      // (subpixel jitter stays within <=0.5 px) so static fog/aerial/cloud silhouettes never
      // false-reject while moving translucent overlays still reject immediately at their edge.
      var currMin = share;
      var currMax = share;
      var prev1Min = prev1;
      var prev1Max = prev1;
      var prev2Min = prev2;
      let offsets = array<vec2<i32>, 4>(
        vec2<i32>(-1, 0),
        vec2<i32>(1, 0),
        vec2<i32>(0, -1),
        vec2<i32>(0, 1),
      );
      for (var oi = 0; oi < 4; oi = oi + 1) {
        let op = clamp(cp + offsets[oi], vec2<i32>(0), maxIn);
        let os = tsrLoadShare(op, maxIn);
        currMin = min(currMin, os);
        currMax = max(currMax, os);
        let oprev = tsrLoadPrevResponse(op, maxIn);
        prev1Min = min(prev1Min, oprev.r);
        prev1Max = max(prev1Max, oprev.r);
        prev2Min = min(prev2Min, oprev.g);
      }
      let departDiff1 = max(prev1 - currMax, prev1Min - share);
      let departDiff2 = max(prev2 - max(prev1Max, currMax), prev2Min - max(prev1, share));
      let arriveDiff = max(share - prev1Max, currMin - prev1);
      depart1 = smoothstep(0.03, 0.15, departDiff1);
      depart2 = smoothstep(0.03, 0.15, departDiff2);
      arrive = smoothstep(0.03, 0.15, arriveDiff);
      if (share < 0.05 && secReactive < 0.05 && depart1 <= 0.25 && depart2 <= 0.25) {
        for (var dy = -2; dy <= 2; dy = dy + 1) {
          for (var dx = -2; dx <= 2; dx = dx + 1) {
            if (dx == 0 && dy == 0) { continue; }
            let np = clamp(pixel + vec2<i32>(dx, dy), vec2<i32>(0), maxIn);
            let ns = tsrLoadShare(np, maxIn);
            let nprev = tsrLoadPrevResponse(np, maxIn);
            if (max(nprev.r, nprev.g) - ns > 0.15 || ns - nprev.r > 0.15) {
              departNear = true;
            }
          }
        }
      }
    }
  }
  let reject = max(max(depart1, arrive), secReactive);
  var dec = textureLoad(decisionInTex, cp, 0);
  var guide = textureLoad(guideInTex, cp, 0);
  let inp = textureLoad(inputGcsTex, cp, 0);
  let isResurrected = dec.a * 255.0 >= 1.5;
  let wantsResurrect =
    !isResurrected &&
    params.resurrection.x != 0u &&
    share < 0.05 &&
    secReactive < 0.05 &&
    (depart1 > 0.25 || depart2 > 0.25 || (departNear && dec.r < 0.95));
  var resurrectedHere = false;
  if (wantsResurrect) {
    let res = textureLoad(resurrectedTex, cp, 0);
    if (res.a >= 0.0) {
      var errRes = 0.0;
      var errHist = 0.0;
      var validCount = 0u;
      for (var ry = -1; ry <= 1; ry = ry + 1) {
        for (var rx = -1; rx <= 1; rx = rx + 1) {
          let np = clamp(pixel + vec2<i32>(rx, ry), vec2<i32>(0), maxIn);
          if (tsrLoadShare(np, maxIn) >= 0.05) { continue; }
          let nr = textureLoad(resurrectedTex, np, 0);
          if (nr.a >= 0.0) {
            let ni = textureLoad(inputGcsTex, np, 0);
            let nh = textureLoad(historyGcsTex, np, 0);
            errRes = errRes + dot(abs(ni.rgb * ni.rgb - nr.rgb * nr.rgb), vec3<f32>(1.0));
            errHist = errHist + dot(abs(ni.rgb * ni.rgb - nh.rgb * nh.rgb), vec3<f32>(1.0));
            validCount = validCount + 1u;
          }
        }
      }
      let margin = select(0.0, 0.15 * f32(validCount) / 9.0, depart1 <= 0.25);
      if (validCount > 0u && errRes <= errHist + margin) {
        resurrectedHere = true;
        let bits = u32(dec.a * 255.0 + 0.5) | 2u;
        dec = vec4<f32>(1.0, 1.0, 0.0, f32(bits) * (1.0 / 255.0));
        guide = vec4<f32>(res.rgb, guide.a);
      }
    }
  }
  if (!isResurrected && !resurrectedHere && reject > 0.0) {
    dec.r = dec.r * (1.0 - reject);
    dec.g = dec.g * (1.0 - reject);
    dec.b = max(dec.b, reject);
    // UE 5.8 TSRShadingAnalysis.ush:206-211 (ShouldSpatialAntiAlias): when rejection drops
    // below 0.25, enable spatial AA bit 0 so tsr-spatial smooths newly rejected edges.
    if (dec.r < 0.25) {
      let bits = u32(dec.a * 255.0 + 0.5) | 1u;
      dec.a = f32(bits) * (1.0 / 255.0);
    }
    guide = vec4<f32>(mix(guide.rgb, inp.rgb, reject), guide.a);
  }
  return TsrTranslucentResponseOut(guide, dec, vec4<f32>(share, prev1, reject, 1.0));
}
