
struct TemporalUpscalerResponseParams {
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
@group(0) @binding(3) var decimateInTex: texture_2d<f32>;
@group(0) @binding(4) var linearSampler: sampler;
@group(0) @binding(5) var<uniform> params: TemporalUpscalerResponseParams;

struct TemporalUpscalerTranslucentResponseOut {
  @location(0) decimate: vec4<f32>,
  @location(1) response: vec4<f32>,
};

fn temporalUpscalerLoadRawShare(p: vec2<i32>, maxIn: vec2<i32>) -> f32 {
  return textureLoad(moireFieldTex, clamp(p, vec2<i32>(0), maxIn), 0).z;
}

fn temporalUpscalerLoadShare(p: vec2<i32>, maxIn: vec2<i32>) -> f32 {
  if ((params.resurrection.w & 8u) == 0u) {
    return 0.0;
  }
  let raw = temporalUpscalerLoadRawShare(p, maxIn);
  if ((params.resurrection.z & 8u) == 0u) {
    return saturate(raw * 4.0);
  }
  if (raw <= 1e-4) {
    return 0.0;
  }
  let c = raw * 0.25;
  let edges = (
    temporalUpscalerLoadRawShare(p + vec2<i32>(-1, 0), maxIn) +
    temporalUpscalerLoadRawShare(p + vec2<i32>(1, 0), maxIn) +
    temporalUpscalerLoadRawShare(p + vec2<i32>(0, -1), maxIn) +
    temporalUpscalerLoadRawShare(p + vec2<i32>(0, 1), maxIn)
  ) * 0.125;
  let corners = (
    temporalUpscalerLoadRawShare(p + vec2<i32>(-1, -1), maxIn) +
    temporalUpscalerLoadRawShare(p + vec2<i32>(1, -1), maxIn) +
    temporalUpscalerLoadRawShare(p + vec2<i32>(-1, 1), maxIn) +
    temporalUpscalerLoadRawShare(p + vec2<i32>(1, 1), maxIn)
  ) * 0.0625;
  return saturate(max(raw, c + edges + corners) * 4.0);
}

fn temporalUpscalerLoadPrevResponse(p: vec2<i32>, maxIn: vec2<i32>) -> vec4<f32> {
  let cp = clamp(p, vec2<i32>(0), maxIn);
  let uv = (vec2<f32>(cp) + vec2<f32>(0.5)) / max(params.inputSize, vec2<f32>(1.0));
  let motionUv = textureLoad(dilatedTex, cp, 0).xy;
  let prevUv = uv - motionUv;
  if (prevUv.x < 0.0 || prevUv.x > 1.0 || prevUv.y < 0.0 || prevUv.y > 1.0) {
    return vec4<f32>(0.0);
  }
  let prevSize = max(vec2<f32>(textureDimensions(prevResponseTex)), vec2<f32>(1.0));
  let low = vec2<f32>(0.5) / prevSize;
  let high = max((params.prevInputSize - vec2<f32>(0.5)) / prevSize, low);
  let sampleUv = clamp(prevUv * params.prevInputSize / prevSize, low, high);
  return textureSampleLevel(prevResponseTex, linearSampler, sampleUv, 0.0);
}

fn evalTemporalUpscalerTranslucentResponse(pixel: vec2<i32>) -> TemporalUpscalerTranslucentResponseOut {
  let maxIn = max(vec2<i32>(params.inputSize) - vec2<i32>(1), vec2<i32>(0));
  let cp = clamp(pixel, vec2<i32>(0), maxIn);
  let decIn = textureLoad(decimateInTex, cp, 0);
  let rawOwn = select(0.0, clamp(temporalUpscalerLoadRawShare(cp, maxIn) * 4.0, 0.0, 1.0), (params.resurrection.w & 8u) != 0u);
  let share = temporalUpscalerLoadShare(cp, maxIn);
  var prev1 = share;
  var prev2 = share;
  var depart1 = 0.0;
  var depart2 = 0.0;
  var arrive = 0.0;
  var departNear = false;
  if (params.historyValid != 0u && params.analysisValid != 0u) {
    let prev = temporalUpscalerLoadPrevResponse(cp, maxIn);
    prev1 = prev.r;
    prev2 = prev.g;
    depart1 = smoothstep(0.03, 0.15, prev1 - share);
    depart2 = smoothstep(0.03, 0.15, prev2 - max(prev1, share));
    arrive = smoothstep(0.03, 0.15, share - prev1);
    if (rawOwn < 0.05 && depart1 <= 0.25 && depart2 <= 0.25) {
      for (var dy = -2; dy <= 2; dy = dy + 1) {
        for (var dx = -2; dx <= 2; dx = dx + 1) {
          if (dx == 0 && dy == 0) { continue; }
          let np = clamp(pixel + vec2<i32>(dx, dy), vec2<i32>(0), maxIn);
          let ns = temporalUpscalerLoadShare(np, maxIn);
          let nprev = temporalUpscalerLoadPrevResponse(np, maxIn);
          if (max(nprev.r, nprev.g) - ns > 0.15 || ns - nprev.r > 0.15) {
            departNear = true;
          }
        }
      }
    }
  }
  let hasHist = params.historyValid != 0u && params.analysisValid != 0u;
  let prevOwn = select(rawOwn, temporalUpscalerLoadPrevResponse(cp, maxIn).a, hasHist);
  let departOwn = select(0.0, smoothstep(0.03, 0.15, prevOwn - rawOwn), hasHist);
  let arriveOwn = select(0.0, smoothstep(0.03, 0.15, rawOwn - prevOwn), hasHist);
  let baseReject = max(max(departOwn, arriveOwn), max(depart1, arrive));
  let uncovered = rawOwn < 0.05;
  let directDepart = uncovered && (departOwn > 0.25 || depart1 > 0.25 || depart2 > 0.25);
  let nearDepart = uncovered && !directDepart && departNear;
  var bits = u32(round(decIn.b * 255.0)) & 0x0fu;
  if (!uncovered) { bits = bits | 0x10u; }
  if (directDepart) { bits = bits | 0x20u; }
  if (nearDepart) { bits = bits | 0x40u; }
  let atten = select(baseReject, max(0.65, departOwn), uncovered && departOwn > 0.25);
  let decOut = vec4<f32>(decIn.r, decIn.g, f32(bits) * (1.0 / 255.0), atten);
  return TemporalUpscalerTranslucentResponseOut(decOut, vec4<f32>(share, prev1, baseReject, rawOwn));
}
