// SI-metric (m, m/s) & ForgeaX RH Y-up implementation of WaterAdvanced & OceanFFT sampling:
//   BracketAngle, BracketValue, CalculateUV, ComputeMipLevel, Compute3Phases, Compute2Phases,
//   AdvectionInterpolation2, AdvectionInterpolation3)
//   (@ 0x2cf71 PulseLength = 1.0 s, @ 0x2d8ab BracketAngleDelta = 5.0 deg, @ 0x2d9f0 BracketMagnitudeDelta = 50.0 cm/s -> 0.50 m/s)
//   (@ 0x54c5 LowVelocityWaveScale = 0.10, @ 0x5cef WaveAttenMax = 200.0 cm/s -> 2.00 m/s, @ 0x76d4 Bracketing = true, @ 0x792a ThreePhase = true)
//   (ScratchModule005 @ 0x24f6b1: OceanDomainSize = 150.0 cm -> 1.50 m, PostSimulate mipmapped rgba16float OceanNormalRT)
#define_import_path forgeax_material::water_advanced_sampling

#import forgeax_material::parameters::{waterOceanPatchTexture}
#import forgeax_material::water_fluid::{waterSimDescriptor}

const WATER_ADVANCED_PI: f32 = 3.141592653589793;
const WATER_ADVANCED_TWO_PI: f32 = 6.283185307179586;
// Grid2D_OceanPatch ScratchModule005 (@ 0x24f6b1, 0x2cbc3d): OceanDomainSize = 150.0 cm -> 1.50 m
const WATER_OCEAN_PATCH_DEFAULT_DOMAIN_SIZE_M: f32 = 1.50;
// WaterAdvanced:132-133, 154-156: PseudoRandom * 1024.0 (dimensionless UV space) / 10.24 m (SI meter space)
const WATER_ADVECTION_RANDOM_CYCLE_UV_SCALE: f32 = 1024.0;
// MF_ShallowWaterRiver (@ 0x2cf71, 0x2d8ab, 0x2d9f0) & SW_Water_Material_River (@ 0x54c5..0x6033)
const WATER_ADVECTION_PULSE_LENGTH_SECONDS: f32 = 1.0;
const WATER_ADVECTION_BRACKET_ANGLE_DELTA_DEG: f32 = 5.0;
const WATER_ADVECTION_BRACKET_MAGNITUDE_DELTA_MPS: f32 = 0.50;
const WATER_ADVECTION_LOW_VELOCITY_WAVE_SCALE: f32 = 0.10;
const WATER_ADVECTION_WAVE_ATTEN_MAX_MPS: f32 = 2.00;

struct BracketAngleResult {
  velocityDirFirst: vec2<f32>,
  velocityDirSecond: vec2<f32>,
  blendAlpha: f32,
};

struct BracketValueResult {
  valueFirst: f32,
  valueSecond: f32,
  blendAlpha: f32,
};

struct AdvectionPhasesTriple {
  lerpFirst: f32,
  lerpSecond: f32,
  lerpThird: f32,
  timeFirst: f32,
  timeSecond: f32,
  timeThird: f32,
  cycleCount: vec3<f32>,
};

struct AdvectionPhasesPair {
  lerpV: f32,
  timeFirst: f32,
  timeSecond: f32,
  cycleCount: vec2<f32>,
};

// shader fmod(x, y): x - trunc(x / y) * y
fn waterAdvancedFmod(x: f32, y: f32) -> f32 {
  if (abs(y) <= 1.0e-12) {
    return 0.0;
  }
  return x - trunc(x / y) * y;
}

// shader frac(x): x - floor(x), always in [0, 1)
fn waterAdvancedFracVec(v: vec2<f32>) -> vec2<f32> {
  return v - floor(v);
}

fn waterAdvancedFracScalar(v: f32) -> f32 {
  return v - floor(v);
}

// ForgeaX PseudoRandom (Engine/Shaders/Private/Random:16-22)
fn pseudoRandomUe(xy: vec2<f32>) -> f32 {
  let pos = waterAdvancedFracVec(xy / 128.0) * 128.0 + vec2<f32>(-64.340622, -72.465622);
  return waterAdvancedFracScalar(
    dot(pos.xyx * pos.xyy, vec3<f32>(20.390625, 60.703125, 2.4281209)),
  );
}

// ForgeaX BracketAngle (WaterAdvanced:11-42)
fn bracketAngle(velocity: vec2<f32>, bracketAngleDeltaDegrees: f32) -> BracketAngleResult {
  let velLenSq = dot(velocity, velocity);
  if (velLenSq <= 1.0e-12) {
    return BracketAngleResult(vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 0.0), 0.0);
  }
  if (bracketAngleDeltaDegrees > 1.0e-5) {
    let angleDelta = bracketAngleDeltaDegrees * WATER_ADVANCED_PI / 180.0;
    let cosDelta = cos(angleDelta);
    let sinDelta = sin(angleDelta);

    var angle = atan2(velocity.y, velocity.x);
    if (angle < 0.0) {
      angle = angle + WATER_ADVANCED_TWO_PI;
    }

    let fractional = waterAdvancedFmod(angle, angleDelta);
    let snappedAngle = angle - fractional;
    let dirFirst = vec2<f32>(cos(snappedAngle), sin(snappedAngle));
    // shader mul(VelocityDir0, float2x2(cos, sin, -sin, cos)): row-vector * 2x2 matrix
    let dirSecond = vec2<f32>(
      dirFirst.x * cosDelta - dirFirst.y * sinDelta,
      dirFirst.x * sinDelta + dirFirst.y * cosDelta,
    );
    let blendAlpha = fractional / angleDelta;
    return BracketAngleResult(dirFirst, dirSecond, blendAlpha);
  }

  let dir = velocity * inverseSqrt(velLenSq);
  return BracketAngleResult(dir, dir, 0.0);
}

// ForgeaX BracketValue (WaterAdvanced:45-61)
fn bracketValue(value: f32, bracketMagnitudeDelta: f32) -> BracketValueResult {
  if (bracketMagnitudeDelta > 1.0e-5) {
    let fractional = waterAdvancedFmod(value, bracketMagnitudeDelta);
    let valFirst = value - fractional;
    let valSecond = valFirst + bracketMagnitudeDelta;
    let blendAlpha = fractional / bracketMagnitudeDelta;
    return BracketValueResult(valFirst, valSecond, blendAlpha);
  }
  return BracketValueResult(value, value, 0.0);
}

// Explicit-derivative form of ComputeMipLevel (WaterAdvanced:77-87), callable in any control flow.
fn computeAdvectedMipLevelFromDerivatives(
  duvDx: vec2<f32>,
  duvDy: vec2<f32>,
  texSize: vec2<i32>,
) -> f32 {
  let sizeF = vec2<f32>(max(texSize, vec2<i32>(1, 1)));
  let dxVal = duvDx * sizeF;
  let dyVal = duvDy * sizeF;
  let maxLengthSquared = max(dot(dxVal, dxVal), dot(dyVal, dyVal));
  return 0.5 * log2(max(maxLengthSquared, 1.0e-8));
}

// ForgeaX Compute3Phases (WaterAdvanced:89-113)
fn computeTriplePhases(pulseLengthSeconds: f32, timeSeconds: f32) -> AdvectionPhasesTriple {
  let safePulse = max(pulseLengthSeconds, 1.0e-5);
  let timeScale = WATER_ADVANCED_TWO_PI / safePulse;
  let numPhases = 3.0;

  let phaseAngleFirst = timeScale * timeSeconds;
  let phaseAngleSecond = timeScale * timeSeconds + WATER_ADVANCED_TWO_PI / numPhases;
  let phaseAngleThird = timeScale * timeSeconds + (2.0 * WATER_ADVANCED_TWO_PI) / numPhases;

  let weightFirst = (0.5 - 0.5 * cos(phaseAngleFirst)) / 1.5;
  let weightSecond = (0.5 - 0.5 * cos(phaseAngleSecond)) / 1.5;
  let weightThird = (0.5 - 0.5 * cos(phaseAngleThird)) / 1.5;

  let shiftedFirst = timeSeconds;
  let shiftedSecond = timeSeconds + safePulse / numPhases;
  let shiftedThird = timeSeconds + (2.0 * safePulse) / numPhases;

  let localFirst = waterAdvancedFmod(shiftedFirst, safePulse);
  let localSecond = waterAdvancedFmod(shiftedSecond, safePulse);
  let localThird = waterAdvancedFmod(shiftedThird, safePulse);

  let cycleCount = vec3<f32>(
    floor(shiftedFirst / safePulse),
    floor(shiftedSecond / safePulse),
    floor(shiftedThird / safePulse),
  );
  return AdvectionPhasesTriple(
    weightFirst,
    weightSecond,
    weightThird,
    localFirst,
    localSecond,
    localThird,
    cycleCount,
  );
}

// ForgeaX Compute2Phases (WaterAdvanced:115-126)
fn computeDualPhases(pulseLengthSeconds: f32, timeSeconds: f32) -> AdvectionPhasesPair {
  let safePulse = max(pulseLengthSeconds, 1.0e-5);
  let halfPulse = 0.5 * safePulse;
  let localFirst = waterAdvancedFmod(timeSeconds, safePulse);
  let localSecond = waterAdvancedFmod(timeSeconds + halfPulse, safePulse);
  let lerpV = -abs((localSecond * 2.0) / safePulse - 1.0) + 1.0;
  let cycleCount = vec2<f32>(
    floor(timeSeconds / safePulse),
    floor((timeSeconds + halfPulse) / safePulse),
  );
  return AdvectionPhasesPair(lerpV, localFirst, localSecond, cycleCount);
}

fn bilinearLoadWrappedMip(tex: texture_2d<f32>, wrappedUv: vec2<f32>, mipLevel: i32) -> vec4<f32> {
  let dimsI = max(vec2<i32>(textureDimensions(tex, mipLevel)), vec2<i32>(1, 1));
  let dimsF = vec2<f32>(dimsI);
  let texelCoord = wrappedUv * dimsF - vec2<f32>(0.5, 0.5);
  let baseCoord = vec2<i32>(floor(texelCoord));
  let fracWeight = texelCoord - floor(texelCoord);

  // Periodic wrap matching TA_Wrap on Grid2D_OceanPatch OceanNormalRT
  let coordNW = ((baseCoord % dimsI) + dimsI) % dimsI;
  let coordNE = (((baseCoord + vec2<i32>(1, 0)) % dimsI) + dimsI) % dimsI;
  let coordSW = (((baseCoord + vec2<i32>(0, 1)) % dimsI) + dimsI) % dimsI;
  let coordSE = (((baseCoord + vec2<i32>(1, 1)) % dimsI) + dimsI) % dimsI;

  let sampleNW = textureLoad(tex, coordNW, mipLevel);
  let sampleNE = textureLoad(tex, coordNE, mipLevel);
  let sampleSW = textureLoad(tex, coordSW, mipLevel);
  let sampleSE = textureLoad(tex, coordSE, mipLevel);

  return mix(mix(sampleNW, sampleNE, fracWeight.x), mix(sampleSW, sampleSE, fracWeight.x), fracWeight.y);
}

fn sampleWrappedTrilinearMip(tex: texture_2d<f32>, unwrappedUv: vec2<f32>, mipLevel: f32) -> vec4<f32> {
  let wrappedUv = waterAdvancedFracVec(unwrappedUv);
  let maxMip = max(i32(textureNumLevels(tex)) - 1, 0);
  let clampedMip = clamp(mipLevel, 0.0, f32(maxMip));
  let mipLow = clamp(i32(floor(clampedMip)), 0, maxMip);
  let mipHigh = min(mipLow + 1, maxMip);
  let mipLerp = clampedMip - floor(clampedMip);
  let sampleLow = bilinearLoadWrappedMip(tex, wrappedUv, mipLow);
  return select(
    sampleLow,
    mix(sampleLow, bilinearLoadWrappedMip(tex, wrappedUv, mipHigh), mipLerp),
    mipHigh != mipLow && mipLerp > 1.0e-4,
  );
}

fn advectionInterpolationDualInternal(
  uv: vec2<f32>,
  velocity: vec2<f32>,
  timeFirst: f32,
  timeSecond: f32,
  lerpV: f32,
  advectedTextureScale: f32,
  texMipLevel: vec2<f32>,
  tex: texture_2d<f32>,
  cycleCount: vec2<f32>,
  randomCycleOffsetScale: f32,
) -> vec4<f32> {
  let offsetRandX = pseudoRandomUe(vec2<f32>(cycleCount.x, 0.0)) * randomCycleOffsetScale;
  let offsetRandY = pseudoRandomUe(vec2<f32>(cycleCount.y, 0.0)) * randomCycleOffsetScale;

  let advectedFirst = uv - velocity * timeFirst + vec2<f32>(offsetRandX, offsetRandX);
  let advectedSecond = uv - velocity * timeSecond + vec2<f32>(offsetRandY, offsetRandY);

  let uvFirst = advectedFirst * advectedTextureScale;
  let uvSecond = advectedSecond * advectedTextureScale;

  let sampleFirst = sampleWrappedTrilinearMip(tex, uvFirst, texMipLevel.x);
  let sampleSecond = sampleWrappedTrilinearMip(tex, uvSecond, texMipLevel.y);
  return mix(sampleFirst, sampleSecond, lerpV);
}

// ForgeaX AdvectionInterpolation2 (WaterAdvanced:128-148)
fn advectionInterpolationDual(
  uv: vec2<f32>,
  velocity: vec2<f32>,
  timeFirst: f32,
  timeSecond: f32,
  lerpV: f32,
  advectedTextureScale: f32,
  texMipLevel: vec2<f32>,
  tex: texture_2d<f32>,
  cycleCount: vec2<f32>,
) -> vec4<f32> {
  return advectionInterpolationDualInternal(
    uv,
    velocity,
    timeFirst,
    timeSecond,
    lerpV,
    advectedTextureScale,
    texMipLevel,
    tex,
    cycleCount,
    WATER_ADVECTION_RANDOM_CYCLE_UV_SCALE,
  );
}

fn advectionInterpolationTripleInternal(
  uv: vec2<f32>,
  velocity: vec2<f32>,
  timeFirst: f32,
  timeSecond: f32,
  timeThird: f32,
  lerpFirst: f32,
  lerpSecond: f32,
  lerpThird: f32,
  advectedTextureScale: f32,
  texMipLevel: vec3<f32>,
  tex: texture_2d<f32>,
  cycleCount: vec3<f32>,
  randomCycleOffsetScale: f32,
) -> vec4<f32> {
  let offsetRandX = pseudoRandomUe(vec2<f32>(cycleCount.x, 0.0)) * randomCycleOffsetScale;
  let offsetRandY = pseudoRandomUe(vec2<f32>(cycleCount.y, 0.0)) * randomCycleOffsetScale;
  let offsetRandZ = pseudoRandomUe(vec2<f32>(cycleCount.z, 0.0)) * randomCycleOffsetScale;

  let advectedFirst = uv - velocity * timeFirst + vec2<f32>(offsetRandX, offsetRandX);
  let advectedSecond = uv - velocity * timeSecond + vec2<f32>(offsetRandY, offsetRandY);
  let advectedThird = uv - velocity * timeThird + vec2<f32>(offsetRandZ, offsetRandZ);

  let uvFirst = advectedFirst * advectedTextureScale;
  let uvSecond = advectedSecond * advectedTextureScale;
  let uvThird = advectedThird * advectedTextureScale;

  let sampleFirst = sampleWrappedTrilinearMip(tex, uvFirst, texMipLevel.x);
  let sampleSecond = sampleWrappedTrilinearMip(tex, uvSecond, texMipLevel.y);
  let sampleThird = sampleWrappedTrilinearMip(tex, uvThird, texMipLevel.z);
  return sampleFirst * lerpFirst + sampleSecond * lerpSecond + sampleThird * lerpThird;
}

// ForgeaX AdvectionInterpolation3 (WaterAdvanced:150-174)
fn advectionInterpolationTriple(
  uv: vec2<f32>,
  velocity: vec2<f32>,
  timeFirst: f32,
  timeSecond: f32,
  timeThird: f32,
  lerpFirst: f32,
  lerpSecond: f32,
  lerpThird: f32,
  advectedTextureScale: f32,
  texMipLevel: vec3<f32>,
  tex: texture_2d<f32>,
  cycleCount: vec3<f32>,
) -> vec4<f32> {
  return advectionInterpolationTripleInternal(
    uv,
    velocity,
    timeFirst,
    timeSecond,
    timeThird,
    lerpFirst,
    lerpSecond,
    lerpThird,
    advectedTextureScale,
    texMipLevel,
    tex,
    cycleCount,
    WATER_ADVECTION_RANDOM_CYCLE_UV_SCALE,
  );
}

fn unpackOceanPatchStoredSample(stored: vec4<f32>, normalScale: f32) -> vec4<f32> {
  let strength = select(1.0, max(normalScale, 0.0), normalScale == normalScale);
  let nx = select(0.0, stored.x * strength, stored.x == stored.x);
  let nyUp = select(1.0, max(stored.y, 1.0e-4), stored.y == stored.y);
  let nz = select(0.0, stored.z * strength, stored.z == stored.z);
  let heightM = select(0.0, stored.w, stored.w == stored.w);
  let nYUp = normalize(vec3<f32>(nx, nyUp, nz));
  return vec4<f32>(nYUp.x, nYUp.z, nYUp.y, heightM);
}

// ForgeaX MF_TextureAdvection + MF_ShallowWaterRiver + SW_Water_Material_River:
// Projects river/fluid flow into the surface tangent plane, applies 2x2 angle/magnitude bracketing,
// evaluates seamless mip levels from continuous derivatives, and blends 3-phase (or 2-phase) advected OceanNormalRT taps.
fn evaluateAdvectedOceanPatchSample(
  positionXZ: vec2<f32>,
  flowVelocityXZ: vec2<f32>,
  surfaceNormalYUp: vec3<f32>,
  timeSeconds: f32,
  authoredDomainSizeM: f32,
  dPosXzDx: vec2<f32>,
  dPosXzDy: vec2<f32>,
) -> vec4<f32> {
  let oceanMeta = waterSimDescriptor.oceanMeta;
  if (oceanMeta.y <= 0.5) {
    return vec4<f32>(0.0, 0.0, 1.0, 0.0);
  }

  let runtimeDomainRatio = select(
    1.0,
    oceanMeta.x / WATER_OCEAN_PATCH_DEFAULT_DOMAIN_SIZE_M,
    oceanMeta.x > 0.0,
  );
  let baseDomainM =
    select(WATER_OCEAN_PATCH_DEFAULT_DOMAIN_SIZE_M, authoredDomainSizeM, authoredDomainSizeM > 0.0) *
    runtimeDomainRatio;
  let domainSizeM = max(select(baseDomainM, oceanMeta.z, oceanMeta.z > 0.0), 1.0e-4);
  let invDomainScalePerM = 1.0 / domainSizeM;

  let baseDims = max(vec2<i32>(textureDimensions(waterOceanPatchTexture, 0)), vec2<i32>(1, 1));
  let continuousMip = computeAdvectedMipLevelFromDerivatives(
    dPosXzDx * invDomainScalePerM,
    dPosXzDy * invDomainScalePerM,
    baseDims,
  );

  // Project horizontal flow velocity onto the local water surface plane (MF_TextureAdvection VelocityInPlane).
  let vel3D = vec3<f32>(flowVelocityXZ.x, 0.0, flowVelocityXZ.y);
  let projectedVel3D = vel3D - surfaceNormalYUp * dot(vel3D, surfaceNormalYUp);
  let velInPlaneXZ = projectedVel3D.xz;
  let speedMps = length(velInPlaneXZ);

  let angleBracket = bracketAngle(velInPlaneXZ, WATER_ADVECTION_BRACKET_ANGLE_DELTA_DEG);
  let magBracket = bracketValue(speedMps, WATER_ADVECTION_BRACKET_MAGNITUDE_DELTA_MPS);

  let vel00 = angleBracket.velocityDirFirst * magBracket.valueFirst;
  let vel10 = angleBracket.velocityDirSecond * magBracket.valueFirst;
  let vel01 = angleBracket.velocityDirFirst * magBracket.valueSecond;
  let vel11 = angleBracket.velocityDirSecond * magBracket.valueSecond;

  let baseUv = waterAdvancedFracVec(positionXZ * invDomainScalePerM);
  var advectedStored: vec4<f32>;
  // oceanMeta.y >= 1.5 selects 2-phase advection (Compute2Phases + AdvectionInterpolation2);
  // default oceanMeta.y == 1.0 selects 3-phase advection (SW_Water_Material_River ThreePhase = true).
  if (oceanMeta.y >= 1.5) {
    let dualPhases = computeDualPhases(WATER_ADVECTION_PULSE_LENGTH_SECONDS, timeSeconds);
    let mip2 = vec2<f32>(continuousMip, continuousMip);
    let tap00 = advectionInterpolationDual(
      baseUv,
      vel00 * invDomainScalePerM,
      dualPhases.timeFirst,
      dualPhases.timeSecond,
      dualPhases.lerpV,
      1.0,
      mip2,
      waterOceanPatchTexture,
      dualPhases.cycleCount,
    );
    if (speedMps <= 1.0e-5) {
      advectedStored = tap00;
    } else {
      let tap10 = advectionInterpolationDual(
        baseUv,
        vel10 * invDomainScalePerM,
        dualPhases.timeFirst,
        dualPhases.timeSecond,
        dualPhases.lerpV,
        1.0,
        mip2,
        waterOceanPatchTexture,
        dualPhases.cycleCount,
      );
      let tap01 = advectionInterpolationDual(
        baseUv,
        vel01 * invDomainScalePerM,
        dualPhases.timeFirst,
        dualPhases.timeSecond,
        dualPhases.lerpV,
        1.0,
        mip2,
        waterOceanPatchTexture,
        dualPhases.cycleCount,
      );
      let tap11 = advectionInterpolationDual(
        baseUv,
        vel11 * invDomainScalePerM,
        dualPhases.timeFirst,
        dualPhases.timeSecond,
        dualPhases.lerpV,
        1.0,
        mip2,
        waterOceanPatchTexture,
        dualPhases.cycleCount,
      );
      advectedStored = mix(
        mix(tap00, tap10, angleBracket.blendAlpha),
        mix(tap01, tap11, angleBracket.blendAlpha),
        magBracket.blendAlpha,
      );
    }
  } else {
    let triplePhases = computeTriplePhases(WATER_ADVECTION_PULSE_LENGTH_SECONDS, timeSeconds);
    let mip3 = vec3<f32>(continuousMip, continuousMip, continuousMip);
    let tap00 = advectionInterpolationTriple(
      baseUv,
      vel00 * invDomainScalePerM,
      triplePhases.timeFirst,
      triplePhases.timeSecond,
      triplePhases.timeThird,
      triplePhases.lerpFirst,
      triplePhases.lerpSecond,
      triplePhases.lerpThird,
      1.0,
      mip3,
      waterOceanPatchTexture,
      triplePhases.cycleCount,
    );
    if (speedMps <= 1.0e-5) {
      advectedStored = tap00;
    } else {
      let tap10 = advectionInterpolationTriple(
        baseUv,
        vel10 * invDomainScalePerM,
        triplePhases.timeFirst,
        triplePhases.timeSecond,
        triplePhases.timeThird,
        triplePhases.lerpFirst,
        triplePhases.lerpSecond,
        triplePhases.lerpThird,
        1.0,
        mip3,
        waterOceanPatchTexture,
        triplePhases.cycleCount,
      );
      let tap01 = advectionInterpolationTriple(
        baseUv,
        vel01 * invDomainScalePerM,
        triplePhases.timeFirst,
        triplePhases.timeSecond,
        triplePhases.timeThird,
        triplePhases.lerpFirst,
        triplePhases.lerpSecond,
        triplePhases.lerpThird,
        1.0,
        mip3,
        waterOceanPatchTexture,
        triplePhases.cycleCount,
      );
      let tap11 = advectionInterpolationTriple(
        baseUv,
        vel11 * invDomainScalePerM,
        triplePhases.timeFirst,
        triplePhases.timeSecond,
        triplePhases.timeThird,
        triplePhases.lerpFirst,
        triplePhases.lerpSecond,
        triplePhases.lerpThird,
        1.0,
        mip3,
        waterOceanPatchTexture,
        triplePhases.cycleCount,
      );
      advectedStored = mix(
        mix(tap00, tap10, angleBracket.blendAlpha),
        mix(tap01, tap11, angleBracket.blendAlpha),
        magBracket.blendAlpha,
      );
    }
  }

  // SW_Water_Material_River @ 0x54c5..0x5e91: LowVelocityWaveScale = 0.10 -> 1.0 over [0, 2.00 m/s]
  let baseStrength = select(1.0, max(oceanMeta.w, 0.0), oceanMeta.w == oceanMeta.w);
  let velocityWaveScale = mix(
    WATER_ADVECTION_LOW_VELOCITY_WAVE_SCALE,
    1.0,
    clamp(speedMps / WATER_ADVECTION_WAVE_ATTEN_MAX_MPS, 0.0, 1.0),
  );
  return unpackOceanPatchStoredSample(advectedStored, baseStrength * velocityWaveScale);
}

