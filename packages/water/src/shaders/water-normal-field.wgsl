//  T_Water_TilingNormal_With_Height_02_Softened / RiverFlowmap_Normal /
// T_WaterFlow_01_Foam_Tiled / LowResBlurredNoise zero-byte GPU procedural generator.
// Pure 1-periodic isotropic radial-surflet multi-octave capillary/gravity micro-wave
// heightfield on the unit torus [0, 1)^2 with zero discrete directional sine waves,
// zero square-lattice axial streaks, and C^3 compact support.
#define_import_path forgeax_material::water_normal_field

const TWO_PI: f32 = 6.283185307179586;
const SURFLET_MAX_DISK_JITTER: f32 = 0.34;
const SURFLET_CUTOFF_RADIUS_SQ: f32 = 1.2996; // 1.14^2 < (1.5 - 0.34)^2 = 1.3456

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

// Evaluates one 1-periodic isotropic radial-surflet octave at integer torus frequency `period`.
// Polar disk jitter + SO(2)-invariant radial C^3 window (1 - r^2 / R^2)^4 eliminates axial bias.
fn evaluateTorusRadialSurfletOctave(uv: vec2<f32>, period: i32, octaveSeed: u32) -> f32 {
  let periodF = f32(period);
  let scaledPos = fract(uv) * periodF;
  let baseCellF = floor(scaledPos);
  let baseCellI = vec2<i32>(baseCellF);
  var sumValue = 0.0;

  for (var offsetY = -1; offsetY <= 1; offsetY++) {
    for (var offsetX = -1; offsetX <= 1; offsetX++) {
      let neighborOffsetF = vec2<f32>(f32(offsetX), f32(offsetY));
      let wrappedCellX = wrapTorusIndex(baseCellI.x + offsetX, period);
      let wrappedCellY = wrapTorusIndex(baseCellI.y + offsetY, period);
      let randoms = hashUnitFloat3(wrappedCellX, wrappedCellY, octaveSeed);

      let jitterRadius = SURFLET_MAX_DISK_JITTER * sqrt(randoms.x);
      let jitterAngle = TWO_PI * randoms.y;
      let jitterOffset = vec2<f32>(cos(jitterAngle), sin(jitterAngle)) * jitterRadius;
      let surfletCenter = baseCellF + neighborOffsetF + vec2<f32>(0.5) + jitterOffset;

      let displacement = scaledPos - surfletCenter;
      let distSq = dot(displacement, displacement);
      if (distSq < SURFLET_CUTOFF_RADIUS_SQ) {
        let gradAngle = TWO_PI * randoms.z;
        let gradDir = vec2<f32>(cos(gradAngle), sin(gradAngle));
        let falloffBase = max(1.0 - distSq / SURFLET_CUTOFF_RADIUS_SQ, 0.0);
        let falloffSq = falloffBase * falloffBase;
        let radialWeight = falloffSq * falloffSq;
        sumValue += radialWeight * dot(gradDir, displacement) * 2.35;
      }
    }
  }
  return sumValue;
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

fn evaluatePeriodicDomainWarp(uv: vec2<f32>, seedBase: u32, coarseAmp: f32, mediumAmp: f32) -> vec2<f32> {
  let warpCoarseX = evaluateTorusRadialSurfletOctave(uv, 3, seedBase + 11u);
  let warpCoarseY = evaluateTorusRadialSurfletOctave(uv, 3, seedBase + 29u);
  let warpMediumX = evaluateTorusRadialSurfletOctave(uv, 7, seedBase + 47u);
  let warpMediumY = evaluateTorusRadialSurfletOctave(uv, 7, seedBase + 71u);
  return vec2<f32>(warpCoarseX, warpCoarseY) * coarseAmp + vec2<f32>(warpMediumX, warpMediumY) * mediumAmp;
}

// Low-frequency dominant softened water swell heightfield in [-0.5, 0.5].
// Coprime frequencies {2, 4, 7, 13, 23, 41} concentrate ~89% of slope energy in k <= 16
// with < 4.5% in k >= 25, without recursive per-octave UV shear or quadratic harmonic folding.
fn evaluateWaterMicroWaveHeight(uv: vec2<f32>, seedOffset: u32) -> f32 {
  let warpedUv = uv + evaluatePeriodicDomainWarp(uv, 101u + seedOffset, 0.036, 0.014);
  let periods = array<i32, 6>(2, 4, 7, 13, 23, 41);
  let weights = array<f32, 6>(0.48, 0.27, 0.145, 0.075, 0.022, 0.008);

  var accumulatedHeight = 0.0;
  for (var octaveIndex = 0u; octaveIndex < 6u; octaveIndex++) {
    let rawSurflet = evaluateTorusRadialSurfletOctave(
      warpedUv,
      periods[octaveIndex],
      313u + seedOffset + octaveIndex * 97u,
    );
    accumulatedHeight += weights[octaveIndex] * rawSurflet;
  }
  return clamp(accumulatedHeight * 0.55, -0.49, 0.49);
}

// Smooth advected river ripple heightfield without recursive per-octave UV shear.
fn evaluateWaterRiverFlowHeight(uv: vec2<f32>, seedOffset: u32) -> f32 {
  let warpedUv = uv + evaluatePeriodicDomainWarp(uv, 101u + seedOffset, 0.032, 0.012);
  let periods = array<i32, 6>(4, 7, 13, 23, 41, 73);
  let weights = array<f32, 6>(0.38, 0.26, 0.17, 0.10, 0.06, 0.03);

  var accumulatedHeight = 0.0;
  for (var octaveIndex = 0u; octaveIndex < 6u; octaveIndex++) {
    let rawSurflet = evaluateTorusRadialSurfletOctave(
      warpedUv,
      periods[octaveIndex],
      313u + seedOffset + octaveIndex * 97u,
    );
    accumulatedHeight += weights[octaveIndex] * rawSurflet;
  }
  return clamp(accumulatedHeight * 0.55, -0.49, 0.49);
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
) -> vec4<f32> {
  let dHeightDu =
    ((3.0 * hTopRight + 10.0 * hMidRight + 3.0 * hBotRight) -
      (3.0 * hTopLeft + 10.0 * hMidLeft + 3.0 * hBotLeft)) /
    (32.0 * texelStep);
  let dHeightDv =
    ((3.0 * hBotLeft + 10.0 * hBotCenter + 3.0 * hBotRight) -
      (3.0 * hTopLeft + 10.0 * hTopCenter + 3.0 * hTopRight)) /
    (32.0 * texelStep);

  let tangentNormal = normalize(vec3<f32>(-dHeightDu * slopeStrength, -dHeightDv * slopeStrength, 1.0));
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
  );
}

fn evaluateWaterFoamDensity(uv: vec2<f32>) -> vec2<f32> {
  let warpX = evaluateTorusRadialSurfletOctave(uv, 4, 918u);
  let warpY = evaluateTorusRadialSurfletOctave(uv, 4, 936u);
  let warpedUv = uv + vec2<f32>(warpX, warpY) * 0.036;

  let cloudCoarse = evaluateTorusRadialSurfletOctave(warpedUv, 3, 1051u);
  let cloudMedium = evaluateTorusRadialSurfletOctave(warpedUv, 7, 1153u);
  let cloudFine = evaluateTorusRadialSurfletOctave(warpedUv, 13, 1259u);
  let cloudEnvelope = clamp(
    0.5 + 0.36 * cloudCoarse + 0.22 * cloudMedium + 0.13 * cloudFine,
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
    0.635,
  );
  return vec4<f32>(
    normalHeight.xy * 0.5 + vec2<f32>(0.5),
    normalHeight.w,
    normalHeight.z,
  );
}

// Pass 2 of two-pass procedural bake for river flow normal + height (3x3 torus Scharr derivative).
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
    0.070,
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

//  T_Water_TilingNormal_With_Height_02_Softened (WaterTextureSurface):
// RG = softened normal XY in [0, 1] centered at 0.5; B = softened height in [0, 1] centered at 0.5; A = normal Z.
@fragment
fn fs_water_normal_field(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  let normalHeight = evaluateWaterMicroWaveNormalAndHeight(uv, 1.0 / 512.0, 0.635, 0u);
  return vec4<f32>(
    normalHeight.xy * 0.5 + vec2<f32>(0.5),
    normalHeight.w,
    normalHeight.z,
  );
}

//  RiverFlowmap_Normal (WaterRiverFlowmaps, TC_Normalmap):
// RGB = tangent-space normal * 0.5 + 0.5; A = ripple height in [0, 1].
@fragment
fn fs_water_flow_normal(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  let normalHeight = evaluateWaterRiverFlowNormalAndHeight(uv, 1.0 / 512.0, 0.070, 1777u);
  return vec4<f32>(
    normalHeight.xyz * 0.5 + vec3<f32>(0.5),
    normalHeight.w,
  );
}

//  T_WaterFlow_01_Foam_Tiled + T_WaterFlow_01_Foam_Tiled_N (BeachFoam / SampleFluidSimulation):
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

//  LowResBlurredNoise (WaterRiverFlowmaps Export[47], Break Up Time):
// Seamless low-frequency grayscale modulation in [0, 1].
@fragment
fn fs_water_low_res_noise(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  let lowA = evaluateTorusRadialSurfletOctave(uv, 2, 2411u);
  let lowB = evaluateTorusRadialSurfletOctave(uv, 5, 2657u);
  let blurredNoise = clamp(0.5 + 0.36 * lowA + 0.18 * lowB, 0.0, 1.0);
  return vec4<f32>(blurredNoise, blurredNoise, blurredNoise, 1.0);
}
