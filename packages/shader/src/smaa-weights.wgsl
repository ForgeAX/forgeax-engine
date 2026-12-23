// UE 5.9 SMAA Blending Weight Calculation Pass
// (Orthogonal Search, Diagonal Pattern Search, AreaTex 160x560 RG8, SearchTex 64x16 R8, Corner Rounding).
// Ported from UE 5.9 SMAA.ush / SMAABlendingWeightCalculationShader.usf (SMAA v2.8, MIT license).
// See packages/shader/NOTICE for SMAA license attribution.

const SMAA_AREATEX_MAX_DISTANCE: f32 = 16.0;
const SMAA_AREATEX_MAX_DISTANCE_DIAG: f32 = 20.0;
const SMAA_AREATEX_PIXEL_SIZE: vec2<f32> = vec2<f32>(1.0 / 160.0, 1.0 / 560.0);
const SMAA_AREATEX_SUBTEX_SIZE: f32 = 1.0 / 7.0;
const SMAA_SEARCHTEX_SIZE: vec2<f32> = vec2<f32>(66.0, 33.0);
const SMAA_SEARCHTEX_PACKED_SIZE: vec2<f32> = vec2<f32>(64.0, 16.0);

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

struct SmaaWeightsVsOut {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) pixcoord: vec2<f32>,
  @location(2) offset0: vec4<f32>,
  @location(3) offset1: vec4<f32>,
  @location(4) offset2: vec4<f32>,
};

@group(0) @binding(0) var edgesTex: texture_2d<f32>;
@group(0) @binding(1) var linearSampler: sampler;
@group(0) @binding(2) var areaTex: texture_2d<f32>;
@group(0) @binding(3) var searchTex: texture_2d<f32>;
@group(0) @binding(4) var<uniform> params: SmaaParams;

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> SmaaWeightsVsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  let pos = vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
  let uv = vec2<f32>(p.x, 1.0 - p.y);

  // UE 5.9 SMAABlendingWeightCalculationVS
  let pixcoord = uv * params.rtMetrics.zw;
  let offset0 = params.rtMetrics.xyxy * vec4<f32>(-0.25, -0.125,  1.25, -0.125) + uv.xyxy;
  let offset1 = params.rtMetrics.xyxy * vec4<f32>(-0.125, -0.25, -0.125,  1.25) + uv.xyxy;
  let offset2 = params.rtMetrics.xxyy
    * (vec4<f32>(-2.0, 2.0, -2.0, 2.0) * params.quality.y)
    + vec4<f32>(offset0.xz, offset1.yw);

  return SmaaWeightsVsOut(pos, uv, pixcoord, offset0, offset1, offset2);
}

fn smaaSampleEdges(uv: vec2<f32>) -> vec2<f32> {
  return textureSampleLevel(edgesTex, linearSampler, uv, 0.0).rg;
}

fn smaaSampleEdgesOffset(uv: vec2<f32>, offsetPx: vec2<f32>) -> vec2<f32> {
  return textureSampleLevel(edgesTex, linearSampler, uv + offsetPx * params.rtMetrics.xy, 0.0).rg;
}

//-----------------------------------------------------------------------------
// Diagonal Search Functions (UE 5.9 SMAA.ush)

fn smaaDecodeDiagBilinearAccess2(eIn: vec2<f32>) -> vec2<f32> {
  var e = eIn;
  e.r = e.r * abs(5.0 * e.r - 5.0 * 0.75);
  return round(e);
}

fn smaaDecodeDiagBilinearAccess4(eIn: vec4<f32>) -> vec4<f32> {
  var e = eIn;
  e.r = e.r * abs(5.0 * e.r - 5.0 * 0.75);
  e.b = e.b * abs(5.0 * e.b - 5.0 * 0.75);
  return round(e);
}

fn smaaSearchDiag1(texcoord: vec2<f32>, dir: vec2<f32>, eOut: ptr<function, vec2<f32>>) -> vec2<f32> {
  var coord = vec4<f32>(texcoord, -1.0, 1.0);
  let t = vec3<f32>(params.rtMetrics.xy, 1.0);
  let maxSteps = params.quality.z - 1.0;
  var e = vec2<f32>(0.0, 0.0);
  while (coord.z < maxSteps && coord.w > 0.9) {
    coord = vec4<f32>(t * vec3<f32>(dir, 1.0) + coord.xyz, coord.w);
    e = smaaSampleEdges(coord.xy);
    coord.w = dot(e, vec2<f32>(0.5, 0.5));
  }
  *eOut = e;
  return coord.zw;
}

fn smaaSearchDiag2(texcoord: vec2<f32>, dir: vec2<f32>, eOut: ptr<function, vec2<f32>>) -> vec2<f32> {
  var coord = vec4<f32>(texcoord.x + 0.25 * params.rtMetrics.x, texcoord.y, -1.0, 1.0);
  let t = vec3<f32>(params.rtMetrics.xy, 1.0);
  let maxSteps = params.quality.z - 1.0;
  var e = vec2<f32>(0.0, 0.0);
  while (coord.z < maxSteps && coord.w > 0.9) {
    coord = vec4<f32>(t * vec3<f32>(dir, 1.0) + coord.xyz, coord.w);
    e = smaaDecodeDiagBilinearAccess2(smaaSampleEdges(coord.xy));
    coord.w = dot(e, vec2<f32>(0.5, 0.5));
  }
  *eOut = e;
  return coord.zw;
}

fn smaaAreaDiag(dist: vec2<f32>, e: vec2<f32>, offset: f32) -> vec2<f32> {
  var texcoord = vec2<f32>(SMAA_AREATEX_MAX_DISTANCE_DIAG, SMAA_AREATEX_MAX_DISTANCE_DIAG) * e + dist;
  texcoord = SMAA_AREATEX_PIXEL_SIZE * texcoord + 0.5 * SMAA_AREATEX_PIXEL_SIZE;
  // Diagonal areas live in the right half of AreaTex (x in [80..159]):
  texcoord.x += 0.5;
  texcoord.y += SMAA_AREATEX_SUBTEX_SIZE * offset;
  return textureSampleLevel(areaTex, linearSampler, texcoord, 0.0).rg;
}

fn smaaCalculateDiagWeights(texcoord: vec2<f32>, e: vec2<f32>, subsampleIndices: vec4<f32>) -> vec2<f32> {
  var weights = vec2<f32>(0.0, 0.0);

  // Diagonal 1: (-1, +1) <-> (+1, -1)
  var d = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  var end = vec2<f32>(0.0, 0.0);
  if (e.r > 0.0) {
    let r1 = smaaSearchDiag1(texcoord, vec2<f32>(-1.0, 1.0), &end);
    d.x = r1.x + select(0.0, 1.0, end.y > 0.9);
    d.z = r1.y;
  }
  let r2 = smaaSearchDiag1(texcoord, vec2<f32>(1.0, -1.0), &end);
  d.y = r2.x;
  d.w = r2.y;

  if (d.x + d.y > 2.0) {
    let coords = vec4<f32>(-d.x + 0.25, d.x, d.y, -d.y - 0.25) * params.rtMetrics.xyxy + texcoord.xyxy;
    let cRaw = vec4<f32>(
      smaaSampleEdgesOffset(coords.xy, vec2<f32>(-1.0, 0.0)),
      smaaSampleEdgesOffset(coords.zw, vec2<f32>( 1.0, 0.0)),
    );
    let c = smaaDecodeDiagBilinearAccess4(cRaw).yxwz;
    let ccRaw = vec2<f32>(2.0, 2.0) * c.xz + c.yw;
    let cc = select(ccRaw, vec2<f32>(0.0, 0.0), vec2<bool>(d.z >= 0.9, d.w >= 0.9));
    weights += smaaAreaDiag(d.xy, cc, subsampleIndices.z);
  }

  // Diagonal 2: (-1, -1) <-> (+1, +1)
  let r3 = smaaSearchDiag2(texcoord, vec2<f32>(-1.0, -1.0), &end);
  d.x = r3.x;
  d.z = r3.y;
  if (smaaSampleEdgesOffset(texcoord, vec2<f32>(1.0, 0.0)).r > 0.0) {
    let r4 = smaaSearchDiag2(texcoord, vec2<f32>(1.0, 1.0), &end);
    d.y = r4.x + select(0.0, 1.0, end.y > 0.9);
    d.w = r4.y;
  } else {
    d.y = 0.0;
    d.w = 0.0;
  }

  if (d.x + d.y > 2.0) {
    let coords = vec4<f32>(-d.x, -d.x, d.y, d.y) * params.rtMetrics.xyxy + texcoord.xyxy;
    let cx = smaaSampleEdgesOffset(coords.xy, vec2<f32>(-1.0,  0.0)).g;
    let cy = smaaSampleEdgesOffset(coords.xy, vec2<f32>( 0.0, -1.0)).r;
    let czw = smaaSampleEdgesOffset(coords.zw, vec2<f32>( 1.0,  0.0)).gr;
    let c = vec4<f32>(cx, cy, czw.x, czw.y);
    let ccRaw = vec2<f32>(2.0, 2.0) * c.xz + c.yw;
    let cc = select(ccRaw, vec2<f32>(0.0, 0.0), vec2<bool>(d.z >= 0.9, d.w >= 0.9));
    weights += smaaAreaDiag(d.xy, cc, subsampleIndices.w).gr;
  }

  return weights;
}

//-----------------------------------------------------------------------------
// Horizontal/Vertical Search Functions (UE 5.9 SMAA.ush)

fn smaaSearchLength(e: vec2<f32>, offset: f32) -> f32 {
  var scale = SMAA_SEARCHTEX_SIZE * vec2<f32>(0.5, -1.0);
  var bias = SMAA_SEARCHTEX_SIZE * vec2<f32>(offset, 1.0);
  scale += vec2<f32>(-1.0, 1.0);
  bias += vec2<f32>(0.5, -0.5);
  scale *= 1.0 / SMAA_SEARCHTEX_PACKED_SIZE;
  bias *= 1.0 / SMAA_SEARCHTEX_PACKED_SIZE;
  return textureSampleLevel(searchTex, linearSampler, scale * e + bias, 0.0).r;
}

fn smaaSearchXLeft(texcoordIn: vec2<f32>, end: f32) -> f32 {
  var texcoord = texcoordIn;
  var e = vec2<f32>(0.0, 1.0);
  while (texcoord.x > end && e.g > 0.8281 && e.r == 0.0) {
    e = smaaSampleEdges(texcoord);
    texcoord += vec2<f32>(-2.0, 0.0) * params.rtMetrics.xy;
  }
  let offset = -(255.0 / 127.0) * smaaSearchLength(e, 0.0) + 3.25;
  return params.rtMetrics.x * offset + texcoord.x;
}

fn smaaSearchXRight(texcoordIn: vec2<f32>, end: f32) -> f32 {
  var texcoord = texcoordIn;
  var e = vec2<f32>(0.0, 1.0);
  while (texcoord.x < end && e.g > 0.8281 && e.r == 0.0) {
    e = smaaSampleEdges(texcoord);
    texcoord += vec2<f32>(2.0, 0.0) * params.rtMetrics.xy;
  }
  let offset = -(255.0 / 127.0) * smaaSearchLength(e, 0.5) + 3.25;
  return -params.rtMetrics.x * offset + texcoord.x;
}

fn smaaSearchYUp(texcoordIn: vec2<f32>, end: f32) -> f32 {
  var texcoord = texcoordIn;
  var e = vec2<f32>(1.0, 0.0);
  while (texcoord.y > end && e.r > 0.8281 && e.g == 0.0) {
    e = smaaSampleEdges(texcoord);
    texcoord += vec2<f32>(0.0, -2.0) * params.rtMetrics.xy;
  }
  let offset = -(255.0 / 127.0) * smaaSearchLength(e.gr, 0.0) + 3.25;
  return params.rtMetrics.y * offset + texcoord.y;
}

fn smaaSearchYDown(texcoordIn: vec2<f32>, end: f32) -> f32 {
  var texcoord = texcoordIn;
  var e = vec2<f32>(1.0, 0.0);
  while (texcoord.y < end && e.r > 0.8281 && e.g == 0.0) {
    e = smaaSampleEdges(texcoord);
    texcoord += vec2<f32>(0.0, 2.0) * params.rtMetrics.xy;
  }
  let offset = -(255.0 / 127.0) * smaaSearchLength(e.gr, 0.5) + 3.25;
  return -params.rtMetrics.y * offset + texcoord.y;
}

fn smaaArea(dist: vec2<f32>, e1: f32, e2: f32, offset: f32) -> vec2<f32> {
  var texcoord = vec2<f32>(SMAA_AREATEX_MAX_DISTANCE, SMAA_AREATEX_MAX_DISTANCE)
    * round(4.0 * vec2<f32>(e1, e2))
    + dist;
  texcoord = SMAA_AREATEX_PIXEL_SIZE * texcoord + 0.5 * SMAA_AREATEX_PIXEL_SIZE;
  texcoord.y = SMAA_AREATEX_SUBTEX_SIZE * offset + texcoord.y;
  return textureSampleLevel(areaTex, linearSampler, texcoord, 0.0).rg;
}

//-----------------------------------------------------------------------------
// Corner Detection Functions (UE 5.9 SMAA.ush)

fn smaaDetectHorizontalCornerPattern(weights: vec2<f32>, texcoord: vec4<f32>, d: vec2<f32>) -> vec2<f32> {
  if (params.flags.z <= 0.5) {
    return weights;
  }
  let leftRight = step(d.xy, d.yx);
  let rounding = ((1.0 - params.quality.w) * leftRight) / (leftRight.x + leftRight.y);
  var factor = vec2<f32>(1.0, 1.0);
  factor.x -= rounding.x * smaaSampleEdgesOffset(texcoord.xy, vec2<f32>(0.0,  1.0)).r;
  factor.x -= rounding.y * smaaSampleEdgesOffset(texcoord.zw, vec2<f32>(1.0,  1.0)).r;
  factor.y -= rounding.x * smaaSampleEdgesOffset(texcoord.xy, vec2<f32>(0.0, -2.0)).r;
  factor.y -= rounding.y * smaaSampleEdgesOffset(texcoord.zw, vec2<f32>(1.0, -2.0)).r;
  return weights * saturate(factor);
}

fn smaaDetectVerticalCornerPattern(weights: vec2<f32>, texcoord: vec4<f32>, d: vec2<f32>) -> vec2<f32> {
  if (params.flags.z <= 0.5) {
    return weights;
  }
  let leftRight = step(d.xy, d.yx);
  let rounding = ((1.0 - params.quality.w) * leftRight) / (leftRight.x + leftRight.y);
  var factor = vec2<f32>(1.0, 1.0);
  factor.x -= rounding.x * smaaSampleEdgesOffset(texcoord.xy, vec2<f32>( 1.0, 0.0)).g;
  factor.x -= rounding.y * smaaSampleEdgesOffset(texcoord.zw, vec2<f32>( 1.0, 1.0)).g;
  factor.y -= rounding.x * smaaSampleEdgesOffset(texcoord.xy, vec2<f32>(-2.0, 0.0)).g;
  factor.y -= rounding.y * smaaSampleEdgesOffset(texcoord.zw, vec2<f32>(-2.0, 1.0)).g;
  return weights * saturate(factor);
}

//-----------------------------------------------------------------------------
// Blending Weight Calculation Pixel Shader (Second Pass)

@fragment
fn fs_main(in: SmaaWeightsVsOut) -> @location(0) vec4<f32> {
  var weights = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  var e = smaaSampleEdges(in.uv);
  let subsampleIndices = params.subsampleIndices;

  if (e.g > 0.0) {
    // Edge at north
    var runHorizontal = true;
    if (params.flags.y > 0.5) {
      let diagW = smaaCalculateDiagWeights(in.uv, e, subsampleIndices);
      weights.r = diagW.x;
      weights.g = diagW.y;
      if (weights.r != -weights.g) {
        // Diagonal found: skip horizontal and vertical orthogonal processing
        e.r = 0.0;
        runHorizontal = false;
      }
    }

    if (runHorizontal) {
      var coords: vec3<f32>;
      coords.x = smaaSearchXLeft(in.offset0.xy, in.offset2.x);
      coords.y = in.offset1.y;
      let e1 = smaaSampleEdges(coords.xy).r;

      coords.z = smaaSearchXRight(in.offset0.zw, in.offset2.y);
      let d = abs(round(params.rtMetrics.zz * vec2<f32>(coords.x, coords.z) - in.pixcoord.xx));
      let sqrtD = sqrt(d);

      let e2 = smaaSampleEdgesOffset(coords.zy, vec2<f32>(1.0, 0.0)).r;
      var hw = smaaArea(sqrtD, e1, e2, subsampleIndices.y);

      coords.y = in.uv.y;
      hw = smaaDetectHorizontalCornerPattern(hw, coords.xyzy, d);
      weights.r = hw.x;
      weights.g = hw.y;
    }
  }

  if (e.r > 0.0) {
    // Edge at west
    var coords: vec3<f32>;
    coords.y = smaaSearchYUp(in.offset1.xy, in.offset2.z);
    coords.x = in.offset0.x;
    let e1 = smaaSampleEdges(coords.xy).g;

    coords.z = smaaSearchYDown(in.offset1.zw, in.offset2.w);
    let d = abs(round(params.rtMetrics.ww * vec2<f32>(coords.y, coords.z) - in.pixcoord.yy));
    let sqrtD = sqrt(d);

    let e2 = smaaSampleEdgesOffset(coords.xz, vec2<f32>(0.0, 1.0)).g;
    var vw = smaaArea(sqrtD, e1, e2, subsampleIndices.x);

    coords.x = in.uv.x;
    vw = smaaDetectVerticalCornerPattern(vw, coords.xyxz, d);
    weights.b = vw.x;
    weights.a = vw.y;
  }

  return weights;
}
