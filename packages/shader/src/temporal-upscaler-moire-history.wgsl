// Ultra-lean 20x20 LDS compute ComputeMoireError history stage (separable 5+5 max dilation).
// 16x16 output core inside 20x20 tile (2-pixel apron, 2,880 B LDS, 2 barriers, zero spills).
@group(0) @binding(0) var moireUpdateTex: texture_2d<f32>;
@group(0) @binding(1) var moireFieldTex: texture_2d<f32>;
@group(0) @binding(2) var moirePreviousTex: texture_2d<f32>;
@group(0) @binding(3) var moireGuideTex: texture_2d<f32>;
@group(0) @binding(4) var moireEdgeTex: texture_2d<f32>;
@group(0) @binding(5) var linearSampler: sampler;
@group(0) @binding(6) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(7) var moireHistoryOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var moireErrorOutput: texture_storage_2d<rgba16float, write>;

var<workgroup> mhTileIn: array<u32, 400>;
var<workgroup> mhTileH: array<u32, 320>;

fn mhDivMod20(n: u32) -> vec2<i32> {
  let y = (n * 3277u) >> 16u;
  return vec2<i32>(i32(n - y * 20u), i32(y));
}

@compute @workgroup_size(16, 16)
fn temporal_upscaler_moire_history(
  @builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>,
  @builtin(local_invocation_id) local: vec3<u32>,
  @builtin(local_invocation_index) lane: u32,
) {
  let tileOrigin = vec2<i32>(group.xy * 16u) - vec2<i32>(2);
  let minL = max(vec2<i32>(0), -tileOrigin);
  let maxL = min(vec2<i32>(19), vec2<i32>(params.inputSize) - 1 - tileOrigin);

  mhTileIn[lane] = pack2x16float(temporalUpscalerLoadIn(moireUpdateTex, tileOrigin + mhDivMod20(lane)).xy);
  if (lane < 144u) {
    let n1 = lane + 256u;
    mhTileIn[n1] = pack2x16float(temporalUpscalerLoadIn(moireUpdateTex, tileOrigin + mhDivMod20(n1)).xy);
  }
  workgroupBarrier();

  // Separable 5-tap horizontal max: 16 cols ([2..17]) x 20 rows ([0..19]) = 320 elements.
  let hx0 = i32(lane & 15u) + 2;
  let hy0 = i32(lane >> 4u);
  let row0 = clamp(hy0, minL.y, maxL.y) * 20;
  var hm0 = unpack2x16float(mhTileIn[u32(row0 + clamp(hx0 - 2, minL.x, maxL.x))]);
  hm0 = max(hm0, unpack2x16float(mhTileIn[u32(row0 + clamp(hx0 - 1, minL.x, maxL.x))]));
  hm0 = max(hm0, unpack2x16float(mhTileIn[u32(row0 + clamp(hx0, minL.x, maxL.x))]));
  hm0 = max(hm0, unpack2x16float(mhTileIn[u32(row0 + clamp(hx0 + 1, minL.x, maxL.x))]));
  hm0 = max(hm0, unpack2x16float(mhTileIn[u32(row0 + clamp(hx0 + 2, minL.x, maxL.x))]));
  mhTileH[lane] = pack2x16float(hm0);
  if (lane < 64u) {
    let n1 = lane + 256u;
    let hx1 = i32(n1 & 15u) + 2;
    let hy1 = i32(n1 >> 4u);
    let row1 = clamp(hy1, minL.y, maxL.y) * 20;
    var hm1 = unpack2x16float(mhTileIn[u32(row1 + clamp(hx1 - 2, minL.x, maxL.x))]);
    hm1 = max(hm1, unpack2x16float(mhTileIn[u32(row1 + clamp(hx1 - 1, minL.x, maxL.x))]));
    hm1 = max(hm1, unpack2x16float(mhTileIn[u32(row1 + clamp(hx1, minL.x, maxL.x))]));
    hm1 = max(hm1, unpack2x16float(mhTileIn[u32(row1 + clamp(hx1 + 1, minL.x, maxL.x))]));
    hm1 = max(hm1, unpack2x16float(mhTileIn[u32(row1 + clamp(hx1 + 2, minL.x, maxL.x))]));
    mhTileH[n1] = pack2x16float(hm1);
  }
  workgroupBarrier();

  if (any(id.xy >= vec2<u32>(params.inputSize))) { return; }
  let pixel = vec2<i32>(id.xy);
  let vx = i32(local.x);
  let vy = i32(local.y) + 2;
  var max5 = unpack2x16float(mhTileH[u32((vy - 2) * 16 + vx)]);
  max5 = max(max5, unpack2x16float(mhTileH[u32((vy - 1) * 16 + vx)]));
  max5 = max(max5, unpack2x16float(mhTileH[u32(vy * 16 + vx)]));
  max5 = max(max5, unpack2x16float(mhTileH[u32((vy + 1) * 16 + vx)]));
  max5 = max(max5, unpack2x16float(mhTileH[u32((vy + 2) * 16 + vx)]));

  let own = temporalUpscalerLoadIn(moireUpdateTex, pixel);
  let previous = temporalUpscalerLoadIn(moirePreviousTex, pixel);
  let isStatic = 1.0 - temporalUpscalerLoadIn(moireEdgeTex, pixel).a;
  let previousGradient = temporalUpscalerMoireGradient(previous.y);
  let previousVariation = previous.z * (1.0 - TEMPORAL_UPSCALER_MOIRE_MIN_BLEND) * isStatic;
  let previousCount = previous.w * TEMPORAL_UPSCALER_MOIRE_MAX_COUNT * (1.0 - TEMPORAL_UPSCALER_MOIRE_MIN_BLEND) * isStatic;
  var gradient = previousGradient * (TEMPORAL_UPSCALER_MOIRE_MIN_BLEND - 1.0) * (own.y - 1.0) + own.z;
  var variation = previousVariation + max5.x;
  var count = previousCount + max5.y;
  if (temporalUpscalerLoadIn(moireGuideTex, pixel).a < 0.5) {
    gradient = 0.0;
    variation = 0.0;
    count = 0.0;
  }
  let quantized = floor(count * (255.0 / TEMPORAL_UPSCALER_MOIRE_MAX_COUNT)) * (TEMPORAL_UPSCALER_MOIRE_MAX_COUNT / 255.0);
  let inverseCount = select(0.0, 1.0 / count, count > 0.0);
  variation = variation * quantized * inverseCount;
  let thinGradRegion = own.w < -0.5;
  let finalHistSqrt = select(own.w, -own.w - 1.0, thinGradRegion);
  let oneMinusFlicker = clamp(1.0 - params.flicker.x, 0.0, 1.0);
  let thinInvThresh = 1.0 - oneMinusFlicker * oneMinusFlicker * oneMinusFlicker;
  let invThresh = select(params.flicker.x, thinInvThresh, thinGradRegion);
  let fadeIn = saturate(count * invThresh - 0.5);
  let error = (abs(variation * inverseCount) + count * TEMPORAL_UPSCALER_MOIRE_ENCODING_ERROR) * fadeIn;
  let modification = temporalUpscalerLoadIn(moireFieldTex, pixel).z;
  let flags = temporalUpscalerDecodeFeatureFlags(params.resurrection.z);
  let edgeTap = temporalUpscalerLoadIn(moireEdgeTex, pixel);
  let decThin = temporalUpscalerDecodeThinGeometryNorm(edgeTap.r);
  textureStore(moireHistoryOutput, pixel,
    vec4<f32>(finalHistSqrt, gradient * (127.0 / 255.0) + 127.0 / 255.0, variation, quantized / TEMPORAL_UPSCALER_MOIRE_MAX_COUNT));
  var moireOut = vec4<f32>(saturate(error * isStatic - modification), 0.0, 0.0, 0.0);
  if (flags.thinGeometry) {
    moireOut = vec4<f32>(moireOut.x, decThin.weight, select(0.0, 1.0, decThin.isClusterHole), edgeTap.g);
  }
  textureStore(moireErrorOutput, pixel, moireOut);
}
