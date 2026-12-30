// Zero-byte GPU procedural generator for the 4 tileable water detail maps
// (`tiling-normal-height`, `river-flow-normal`, `foam-tiled`, `low-res-noise`).
// Uses exact 1-periodic rotated Gaussian-integer gradient lattices on the unit
// torus [0, 1)^2 (zero Cartesian axis alignment, zero radial pinwheel singularities)
// with low-curvature trochoidal swell pillows for tiling normals and calm-plateau
// curl-rich pebble wakes for rivers.
#define_import_path forgeax_material::water_normal_field

const TWO_PI: f32 = 6.283185307179586;
const WATER_TILING_SLOPE_STRENGTH: f32 = 1.09;
const WATER_RIVER_SLOPE_STRENGTH: f32 = 0.228;
const WATER_RIVER_SWIRL_GAIN: f32 = 5.5;

fn pcgHash3(seedInput: vec3<u32>) -> vec3<u32> {
  var state = seedInput * 1664525u + vec3<u32>(1013904223u);
  state.x += state.y * state.z;
  state.y += state.z * state.x;
  state.z += state.x * state.y;
  state = state ^ (state >> vec3<u32>(16u));
  state.x += state.y * state.z;
  state.y += state.z * state.x;
  state.z += state.x * state.y;
  return state;
}

fn hashUnitFloat3(cellX: i32, cellY: i32, octaveSeed: u32) -> vec3<f32> {
  let hashed = pcgHash3(vec3<u32>(bitcast<u32>(cellX), bitcast<u32>(cellY), octaveSeed));
  return vec3<f32>(hashed) * (1.0 / 4294967296.0);
}

fn wrapTorusIndex(coord: i32, period: i32) -> i32 {
  let rem = coord % period;
  return select(rem, rem + period, rem < 0);
}

fn rotatedLatticeGradient(
  ix: i32,
  iy: i32,
  a: i32,
  b: i32,
  invDet: f32,
  octaveSeed: u32,
) -> vec2<f32> {
  let m = i32(floor(f32(a * ix + b * iy) * invDet));
  let n = i32(floor(f32(-b * ix + a * iy) * invDet));
  let rx = ix - m * a + n * b;
  let ry = iy - m * b - n * a;
  let angle = TWO_PI * hashUnitFloat3(rx, ry, octaveSeed).x;
  return vec2<f32>(cos(angle), sin(angle));
}

// Evaluates one exact 1-periodic C^2 quintic gradient octave on the rotated Gaussian-integer
// lattice M = [[a, -b], [b, a]] (frequency k = sqrt(a^2 + b^2), azimuth atan2(b, a)).
fn evaluateRotatedTorusGradOctave(uv: vec2<f32>, a: i32, b: i32, octaveSeed: u32) -> f32 {
  let af = f32(a);
  let bf = f32(b);
  let u = fract(uv.x);
  let v = fract(uv.y);
  let px = af * u - bf * v;
  let py = bf * u + af * v;
  let bx = i32(floor(px));
  let by = i32(floor(py));
  let fx = px - f32(bx);
  let fy = py - f32(by);
  let qx = fx * fx * fx * (fx * (fx * 6.0 - 15.0) + 10.0);
  let qy = fy * fy * fy * (fy * (fy * 6.0 - 15.0) + 10.0);
  let invDet = 1.0 / f32(a * a + b * b);

  let g00 = rotatedLatticeGradient(bx, by, a, b, invDet, octaveSeed);
  let g10 = rotatedLatticeGradient(bx + 1, by, a, b, invDet, octaveSeed);
  let g01 = rotatedLatticeGradient(bx, by + 1, a, b, invDet, octaveSeed);
  let g11 = rotatedLatticeGradient(bx + 1, by + 1, a, b, invDet, octaveSeed);

  let n00 = dot(g00, vec2<f32>(fx, fy));
  let n10 = dot(g10, vec2<f32>(fx - 1.0, fy));
  let n01 = dot(g01, vec2<f32>(fx, fy - 1.0));
  let n11 = dot(g11, vec2<f32>(fx - 1.0, fy - 1.0));

  let m0 = mix(n00, n10, qx);
  let m1 = mix(n01, n11, qx);
  return mix(m0, m1, qy);
}

// Evaluates one 1-periodic isotropic circular micro-bubble cluster octave on [0, 1)^2 (smooth 1 - F1 spherical caps).
fn evaluateTorusBubbleClusterOctave(uv: vec2<f32>, period: i32, octaveSeed: u32) -> f32 {
  let periodF = f32(period);
  let scaledPos = fract(uv) * periodF;
  let baseCellF = floor(scaledPos);
  let baseCellI = vec2<i32>(baseCellF);
  var nearestDist = 8.0;

  for (var offsetY = -1; offsetY <= 1; offsetY++) {
    for (var offsetX = -1; offsetX <= 1; offsetX++) {
      let neighborOffsetF = vec2<f32>(f32(offsetX), f32(offsetY));
      let wrappedCellX = wrapTorusIndex(baseCellI.x + offsetX, period);
      let wrappedCellY = wrapTorusIndex(baseCellI.y + offsetY, period);
      let randoms = hashUnitFloat3(wrappedCellX, wrappedCellY, octaveSeed);

      let jitterRadius = 0.40 * sqrt(randoms.x);
      let jitterAngle = TWO_PI * randoms.y;
      let featurePoint =
        baseCellF + neighborOffsetF + vec2<f32>(0.5) + vec2<f32>(cos(jitterAngle), sin(jitterAngle)) * jitterRadius;
      let dist = length(scaledPos - featurePoint);
      if (dist < nearestDist) {
        nearestDist = dist;
      }
    }
  }
  let cap = clamp(1.0 - nearestDist * 0.96, 0.0, 1.0);
  return cap * cap * (3.0 - 2.0 * cap);
}

// Low-curvature, non-Cartesian trochoidal swell pillow heightfield in [-0.49, 0.49].
// Multi-azimuth rotated octaves eliminate both Cartesian plaid stripes and radial pinwheels.
fn evaluateWaterMicroWaveHeight(uv: vec2<f32>, seedOffset: u32) -> f32 {
  let wx =
    evaluateRotatedTorusGradOctave(uv, 2, 1, 111u + seedOffset) * 0.018 +
    evaluateRotatedTorusGradOctave(uv, 3, -4, 131u + seedOffset) * 0.006;
  let wy =
    evaluateRotatedTorusGradOctave(uv, 1, 2, 151u + seedOffset) * 0.018 +
    evaluateRotatedTorusGradOctave(uv, 4, 3, 171u + seedOffset) * 0.006;
  let warpedUv = uv + vec2<f32>(wx, wy);

  let latticeA = array<i32, 6>(2, 3, 5, 8, 13, 15);
  let latticeB = array<i32, 6>(1, -2, 4, -7, 11, -11);
  let weights = array<f32, 6>(0.44, 0.28, 0.14, 0.068, 0.044, 0.028);

  var accumulatedHeight = 0.0;
  for (var octaveIndex = 0u; octaveIndex < 6u; octaveIndex++) {
    let g = evaluateRotatedTorusGradOctave(
      warpedUv,
      latticeA[octaveIndex],
      latticeB[octaveIndex],
      313u + seedOffset + octaveIndex * 97u,
    );
    let pillow = g - 0.22 * (sqrt(g * g + 0.09) - 0.3);
    accumulatedHeight += weights[octaveIndex] * pillow;
  }
  return clamp(accumulatedHeight * 0.65, -0.49, 0.49);
}

// Multi-directional pebble-wake river flow heightfield with smooth calm plateaus (>= 20% area)
// and natural cross-stream V-dominance (E_y / E_x ~ 1.75) without horizontal corduroy stripes.
fn evaluateWaterRiverFlowHeight(uv: vec2<f32>, seedOffset: u32) -> f32 {
  let wx =
    evaluateRotatedTorusGradOctave(uv, 3, 2, 34u + seedOffset) * 0.024 +
    evaluateRotatedTorusGradOctave(uv, 5, -4, 70u + seedOffset) * 0.009;
  let wy =
    evaluateRotatedTorusGradOctave(uv, 2, 3, 94u + seedOffset) * 0.024 +
    evaluateRotatedTorusGradOctave(uv, 4, -5, 124u + seedOffset) * 0.009;
  let warpedUv = uv + vec2<f32>(wx, wy);

  let m1 = evaluateRotatedTorusGradOctave(uv, 3, 1, 226u + seedOffset);
  let m2 = evaluateRotatedTorusGradOctave(uv, 5, -2, 276u + seedOffset);
  let plateauMask = smoothstep(0.30, 0.58, 0.5 + 0.72 * m1 + 0.36 * m2);

  let latticeA = array<i32, 6>(3, 3, 7, 5, 11, 9);
  let latticeB = array<i32, 6>(2, -2, 4, -4, 7, -7);
  let weights = array<f32, 6>(0.24, 0.34, 0.13, 0.18, 0.05, 0.06);
  let vScale = array<f32, 6>(1.0, 2.0, 1.0, 2.0, 1.0, 2.0);

  var accumulatedHeight = 0.0;
  for (var octaveIndex = 0u; octaveIndex < 6u; octaveIndex++) {
    let sampleUv = vec2<f32>(warpedUv.x, warpedUv.y * vScale[octaveIndex]);
    let g = evaluateRotatedTorusGradOctave(
      sampleUv,
      latticeA[octaveIndex],
      latticeB[octaveIndex],
      336u + seedOffset + octaveIndex * 97u,
    );
    accumulatedHeight += weights[octaveIndex] * g;
  }
  return clamp(accumulatedHeight * plateauMask * 0.72, -0.49, 0.49);
}

fn composeWaterMicroWaveNormalAndHeight(
  hTopLeft: f32,
  hTopCenter: f32,
  hTopRight: f32,
  hMidLeft: f32,
  hCenter: f32,
  hMidRight: f32,
  hBotLeft: f32,
  hBotCenter: f32,
  hBotRight: f32,
  texelStep: f32,
  slopeStrength: f32,
  swirlGain: f32,
) -> vec4<f32> {
  let dHeightDu =
    ((3.0 * hTopRight + 10.0 * hMidRight + 3.0 * hBotRight) -
      (3.0 * hTopLeft + 10.0 * hMidLeft + 3.0 * hBotLeft)) /
    (32.0 * texelStep);
  let dHeightDv =
    ((3.0 * hBotLeft + 10.0 * hBotCenter + 3.0 * hBotRight) -
      (3.0 * hTopLeft + 10.0 * hTopCenter + 3.0 * hTopRight)) /
    (32.0 * texelStep);

  var gx = -dHeightDu * slopeStrength;
  var gy = -dHeightDv * slopeStrength;
  if (swirlGain != 0.0) {
    let phi = hCenter * swirlGain;
    let c = cos(phi);
    let s = sin(phi);
    let rx = gx * c - gy * s;
    let ry = gx * s + gy * c;
    gx = rx;
    gy = ry;
  }

  let tangentNormal = normalize(vec3<f32>(gx, gy, 1.0));
  let heightNormalized = clamp(hCenter + 0.5, 0.0, 1.0);
  return vec4<f32>(tangentNormal, heightNormalized);
}

fn composeWaterFoamField(
  centerFoam: vec2<f32>,
  foamRight: f32,
  foamLeft: f32,
  foamDown: f32,
  foamUp: f32,
  texelStep: f32,
) -> vec4<f32> {
  let gradX = (foamRight - foamLeft) / (2.0 * texelStep);
  let gradY = (foamDown - foamUp) / (2.0 * texelStep);
  let foamNormal = normalize(vec3<f32>(-gradX * 0.006, -gradY * 0.006, 1.0));
  return vec4<f32>(
    centerFoam.x,
    foamNormal.x * 0.5 + 0.5,
    foamNormal.y * 0.5 + 0.5,
    centerFoam.y,
  );
}

// 8-tap isotropic Scharr [3, 10, 3] gradient filter on the 1-periodic heightfield.
fn evaluateWaterMicroWaveNormalAndHeight(
  uv: vec2<f32>,
  texelStep: f32,
  slopeStrength: f32,
  seedOffset: u32,
) -> vec4<f32> {
  let stepX = vec2<f32>(texelStep, 0.0);
  let stepY = vec2<f32>(0.0, texelStep);

  let hTopLeft = evaluateWaterMicroWaveHeight(uv - stepX - stepY, seedOffset);
  let hTopCenter = evaluateWaterMicroWaveHeight(uv - stepY, seedOffset);
  let hTopRight = evaluateWaterMicroWaveHeight(uv + stepX - stepY, seedOffset);
  let hMidLeft = evaluateWaterMicroWaveHeight(uv - stepX, seedOffset);
  let hCenter = evaluateWaterMicroWaveHeight(uv, seedOffset);
  let hMidRight = evaluateWaterMicroWaveHeight(uv + stepX, seedOffset);
  let hBotLeft = evaluateWaterMicroWaveHeight(uv - stepX + stepY, seedOffset);
  let hBotCenter = evaluateWaterMicroWaveHeight(uv + stepY, seedOffset);
  let hBotRight = evaluateWaterMicroWaveHeight(uv + stepX + stepY, seedOffset);

  return composeWaterMicroWaveNormalAndHeight(
    hTopLeft,
    hTopCenter,
    hTopRight,
    hMidLeft,
    hCenter,
    hMidRight,
    hBotLeft,
    hBotCenter,
    hBotRight,
    texelStep,
    slopeStrength,
    0.0,
  );
}

fn evaluateWaterRiverFlowNormalAndHeight(
  uv: vec2<f32>,
  texelStep: f32,
  slopeStrength: f32,
  seedOffset: u32,
) -> vec4<f32> {
  let stepX = vec2<f32>(texelStep, 0.0);
  let stepY = vec2<f32>(0.0, texelStep);

  let hTopLeft = evaluateWaterRiverFlowHeight(uv - stepX - stepY, seedOffset);
  let hTopCenter = evaluateWaterRiverFlowHeight(uv - stepY, seedOffset);
  let hTopRight = evaluateWaterRiverFlowHeight(uv + stepX - stepY, seedOffset);
  let hMidLeft = evaluateWaterRiverFlowHeight(uv - stepX, seedOffset);
  let hCenter = evaluateWaterRiverFlowHeight(uv, seedOffset);
  let hMidRight = evaluateWaterRiverFlowHeight(uv + stepX, seedOffset);
  let hBotLeft = evaluateWaterRiverFlowHeight(uv - stepX + stepY, seedOffset);
  let hBotCenter = evaluateWaterRiverFlowHeight(uv + stepY, seedOffset);
  let hBotRight = evaluateWaterRiverFlowHeight(uv + stepX + stepY, seedOffset);

  return composeWaterMicroWaveNormalAndHeight(
    hTopLeft,
    hTopCenter,
    hTopRight,
    hMidLeft,
    hCenter,
    hMidRight,
    hBotLeft,
    hBotCenter,
    hBotRight,
    texelStep,
    slopeStrength,
    WATER_RIVER_SWIRL_GAIN,
  );
}

fn evaluateWaterFoamDensity(uv: vec2<f32>) -> vec2<f32> {
  let warpX = evaluateRotatedTorusGradOctave(uv, 3, 2, 918u);
  let warpY = evaluateRotatedTorusGradOctave(uv, 2, -3, 936u);
  let warpedUv = uv + vec2<f32>(warpX, warpY) * 0.036;

  let cloudCoarse = evaluateRotatedTorusGradOctave(warpedUv, 2, 1, 1051u);
  let cloudMedium = evaluateRotatedTorusGradOctave(warpedUv, 5, -4, 1153u);
  let cloudFine = evaluateRotatedTorusGradOctave(warpedUv, 9, 7, 1259u);
  let cloudEnvelope = clamp(
    0.5 + 0.42 * cloudCoarse + 0.26 * cloudMedium + 0.15 * cloudFine,
    0.0,
    1.0,
  );

  let bubblesPrimary = evaluateTorusBubbleClusterOctave(warpedUv, 29, 1361u);
  let bubblesSecondary = evaluateTorusBubbleClusterOctave(warpedUv, 59, 1471u);
  let bubblesMicro = evaluateTorusBubbleClusterOctave(warpedUv, 97, 1583u);
  let bubbleCluster = 0.56 * bubblesPrimary + 0.30 * bubblesSecondary + 0.14 * bubblesMicro;

  let rawFoam = (0.38 + 0.62 * bubbleCluster) * (0.36 + 0.92 * cloudEnvelope);
  let detailedFoam = clamp(1.02 * rawFoam + 0.035, 0.0, 1.0);
  let macroScatterFoam = clamp(0.18 + 0.76 * cloudEnvelope, 0.0, 1.0);
  return vec2<f32>(detailedFoam, macroScatterFoam);
}

// Pass 1 of two-pass procedural bake: evaluates each scalar height/density field once per texel.
// R = tiling micro-wave height; G = river flow micro-wave height; BA = detailed & macro foam density.
@fragment
fn fs_water_scalar_fields(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  let tilingHeight = evaluateWaterMicroWaveHeight(uv, 0u);
  let flowHeight = evaluateWaterRiverFlowHeight(uv, 1777u);
  let foamDensity = evaluateWaterFoamDensity(uv);
  return vec4<f32>(tilingHeight, flowHeight, foamDensity.x, foamDensity.y);
}

@group(0) @binding(0) var waterBakedScalarFields: texture_2d<f32>;

fn loadWrappedWaterScalarFields(
  baseCoord: vec2<i32>,
  offset: vec2<i32>,
  dims: vec2<i32>,
) -> vec4<f32> {
  let wrappedX = wrapTorusIndex(baseCoord.x + offset.x, dims.x);
  let wrappedY = wrapTorusIndex(baseCoord.y + offset.y, dims.y);
  return textureLoad(waterBakedScalarFields, vec2<i32>(wrappedX, wrappedY), 0);
}

// Pass 2 of two-pass procedural bake for tiling normal + height (3x3 torus Scharr derivative).
@fragment
fn fs_water_normal_from_scalar(@builtin(position) fragCoord: vec4<f32>) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(waterBakedScalarFields, 0));
  let base = vec2<i32>(floor(fragCoord.xy));
  let normalHeight = composeWaterMicroWaveNormalAndHeight(
    loadWrappedWaterScalarFields(base, vec2<i32>(-1, -1), dims).x,
    loadWrappedWaterScalarFields(base, vec2<i32>(0, -1), dims).x,
    loadWrappedWaterScalarFields(base, vec2<i32>(1, -1), dims).x,
    loadWrappedWaterScalarFields(base, vec2<i32>(-1, 0), dims).x,
    loadWrappedWaterScalarFields(base, vec2<i32>(0, 0), dims).x,
    loadWrappedWaterScalarFields(base, vec2<i32>(1, 0), dims).x,
    loadWrappedWaterScalarFields(base, vec2<i32>(-1, 1), dims).x,
    loadWrappedWaterScalarFields(base, vec2<i32>(0, 1), dims).x,
    loadWrappedWaterScalarFields(base, vec2<i32>(1, 1), dims).x,
    1.0 / f32(max(dims.x, 1)),
    WATER_TILING_SLOPE_STRENGTH,
    0.0,
  );
  return vec4<f32>(
    normalHeight.xy * 0.5 + vec2<f32>(0.5),
    normalHeight.w,
    normalHeight.z,
  );
}

// Pass 2 of two-pass procedural bake for river flow normal + height (3x3 torus Scharr derivative + curl).
@fragment
fn fs_water_flow_normal_from_scalar(@builtin(position) fragCoord: vec4<f32>) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(waterBakedScalarFields, 0));
  let base = vec2<i32>(floor(fragCoord.xy));
  let normalHeight = composeWaterMicroWaveNormalAndHeight(
    loadWrappedWaterScalarFields(base, vec2<i32>(-1, -1), dims).y,
    loadWrappedWaterScalarFields(base, vec2<i32>(0, -1), dims).y,
    loadWrappedWaterScalarFields(base, vec2<i32>(1, -1), dims).y,
    loadWrappedWaterScalarFields(base, vec2<i32>(-1, 0), dims).y,
    loadWrappedWaterScalarFields(base, vec2<i32>(0, 0), dims).y,
    loadWrappedWaterScalarFields(base, vec2<i32>(1, 0), dims).y,
    loadWrappedWaterScalarFields(base, vec2<i32>(-1, 1), dims).y,
    loadWrappedWaterScalarFields(base, vec2<i32>(0, 1), dims).y,
    loadWrappedWaterScalarFields(base, vec2<i32>(1, 1), dims).y,
    1.0 / f32(max(dims.x, 1)),
    WATER_RIVER_SLOPE_STRENGTH,
    WATER_RIVER_SWIRL_GAIN,
  );
  return vec4<f32>(
    normalHeight.xyz * 0.5 + vec3<f32>(0.5),
    normalHeight.w,
  );
}

// Pass 2 of two-pass procedural bake for foam height + normal + macro scatter (5-tap torus derivative).
@fragment
fn fs_water_foam_from_scalar(@builtin(position) fragCoord: vec4<f32>) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(waterBakedScalarFields, 0));
  let base = vec2<i32>(floor(fragCoord.xy));
  let centerSample = loadWrappedWaterScalarFields(base, vec2<i32>(0, 0), dims);
  let foamRight = loadWrappedWaterScalarFields(base, vec2<i32>(1, 0), dims).z;
  let foamLeft = loadWrappedWaterScalarFields(base, vec2<i32>(-1, 0), dims).z;
  let foamDown = loadWrappedWaterScalarFields(base, vec2<i32>(0, 1), dims).z;
  let foamUp = loadWrappedWaterScalarFields(base, vec2<i32>(0, -1), dims).z;
  return composeWaterFoamField(
    centerSample.zw,
    foamRight,
    foamLeft,
    foamDown,
    foamUp,
    1.0 / f32(max(dims.x, 1)),
  );
}

// Procedural `tiling-normal-height` micro-wave detail texture:
// RG = softened normal XY in [0, 1] centered at 0.5; B = softened height in [0, 1] centered at 0.5; A = normal Z.
@fragment
fn fs_water_normal_field(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  let normalHeight = evaluateWaterMicroWaveNormalAndHeight(uv, 1.0 / 512.0, WATER_TILING_SLOPE_STRENGTH, 0u);
  return vec4<f32>(
    normalHeight.xy * 0.5 + vec2<f32>(0.5),
    normalHeight.w,
    normalHeight.z,
  );
}

// Procedural `river-flow-normal` tangent-space flow ripple texture:
// RGB = tangent-space normal * 0.5 + 0.5; A = ripple height in [0, 1].
@fragment
fn fs_water_flow_normal(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  let normalHeight = evaluateWaterRiverFlowNormalAndHeight(uv, 1.0 / 512.0, WATER_RIVER_SLOPE_STRENGTH, 1777u);
  return vec4<f32>(
    normalHeight.xyz * 0.5 + vec3<f32>(0.5),
    normalHeight.w,
  );
}

// Procedural `foam-tiled` surface foam density and normal texture:
// R = detailed foam height [0, 1]; GB = foam tangent normal XY * 0.5 + 0.5; A = blurred macro scatter foam [0, 1].
@fragment
fn fs_water_foam_field(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  let texelStep = 1.0 / 512.0;
  let centerFoam = evaluateWaterFoamDensity(uv);
  let foamRight = evaluateWaterFoamDensity(uv + vec2<f32>(texelStep, 0.0)).x;
  let foamLeft = evaluateWaterFoamDensity(uv - vec2<f32>(texelStep, 0.0)).x;
  let foamDown = evaluateWaterFoamDensity(uv + vec2<f32>(0.0, texelStep)).x;
  let foamUp = evaluateWaterFoamDensity(uv - vec2<f32>(0.0, texelStep)).x;
  return composeWaterFoamField(centerFoam, foamRight, foamLeft, foamDown, foamUp, texelStep);
}

// Procedural `low-res-noise` flow-phase breakup texture:
// Seamless low-frequency grayscale modulation in [0, 1].
@fragment
fn fs_water_low_res_noise(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  let lowA = evaluateRotatedTorusGradOctave(uv, 2, 1, 2411u);
  let lowB = evaluateRotatedTorusGradOctave(uv, 4, -3, 2657u);
  let blurredNoise = clamp(0.5 + 0.42 * lowA + 0.22 * lowB, 0.0, 1.0);
  return vec4<f32>(blurredNoise, blurredNoise, blurredNoise, 1.0);
}
