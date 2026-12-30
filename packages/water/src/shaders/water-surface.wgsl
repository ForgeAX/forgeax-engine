// SI-metric (m, m/s, m^-1) ForgeaX Y-up implementation of Water Surface material graph:
#define_import_path forgeax_material::water_surface

#import forgeax_material::single_layer_water_surface_v1::{SingleLayerWaterSurfaceInput, SingleLayerWaterSurfaceData}
#import forgeax_material::parameters::{material, waterNormalTexture, waterNormalTexture_sampler, riverFlowNormalTexture, riverFlowNormalTexture_sampler, waterFoamTexture, waterFoamTexture_sampler, riverTimeNoiseTexture, riverTimeNoiseTexture_sampler}
#import forgeax_material::water_waves::{WaterHeightMappingResult, waterMaterialDrawData, waterMeshTileIsFar, waterMeshTileWaveBodyIndex, waterHeightMappingVS, waterHeightMappingFixed, waterBodyVelocity, evaluateWaterWaveCrestFields, readWaterBodyData}
#if WATER_FLUID_SIMULATION == true
#import forgeax_material::water_fluid::{waterFluidActive, waterFluidSample}
#endif
#if WATER_OCEAN_PATCH == true
#import forgeax_material::water_advanced_sampling::{evaluateAdvectedOceanPatchSample}
#endif

const WATER_INV_THREE: f32 = 0.33333334;
const WATER_INV_PI: f32 = 0.318309886;
const WATER_TAP1_DIVISOR: f32 = 1.618;
const WATER_TAP2_DIVISOR: f32 = 1.236094;
const WATER_TAP1_OFFSET: vec2<f32> = vec2<f32>(0.4181, 0.3548);
const WATER_TAP2_OFFSET: vec2<f32> = vec2<f32>(0.864861, 0.148384);
const WATER_FAR_FRESNEL_BASE_REFLECT: f32 = 0.04;
// Shallow-water simulation flowmap density (s/m) and advection cycle frequency (half-cycles/s).
const WATER_FLUID_SIM_FLOW_DENSITY: f32 = 0.25;
const WATER_FLUID_SIM_FLOWMAP_HALF_CYCLE_HZ: f32 = 0.75;
// Blurred foam scattering mip level.
const WATER_FOAM_SCATTERING_MIP_LEVEL: f32 = 8.0;

struct WaterScreenDerivatives {
  dPosXzDx: vec2<f32>,
  dPosXzDy: vec2<f32>,
  dOrigXzDx: vec2<f32>,
  dOrigXzDy: vec2<f32>,
};

struct WaterHeightLerpOutput {
  alpha: f32,
  alphaNoContrast: f32,
};

struct WaterFoamResult {
  opacityMask: f32,
  scatteringMask: f32,
  albedo: vec3<f32>,
  emissive: vec3<f32>,
  normalYUp: vec3<f32>,
};

// Spherical-mean distant sky scattered luminance; returns vec3(0.0) in dark night scenes so foam never glows unlit.
fn evaluateDistantSkyScatteredLuminance() -> vec3<f32> {
#if SLW_KERNEL_4BGL_LOWERING == true
  return slwDistantSkyScatteredLuminance();
#else
  return vec3<f32>(0.0);
#endif
}

// Schlick-style grazing Fresnel falloff: (1 - N.V)^exponent * (1 - base) + base.
fn evaluateSchlickFresnelPower(nDotV: f32, exponent: f32, baseReflectFraction: f32) -> f32 {
  let oneMinusCos = max(abs(1.0 - max(0.0, nDotV)), 1e-4);
  return pow(oneMinusCos, max(exponent, 1e-4)) * (1.0 - baseReflectFraction) + baseReflectFraction;
}

// Reoriented Normal Mapping (RNM) detail-normal blend in ForgeaX RH Y-up coordinates:
// reorients detailNormalYUp onto baseNormalYUp around the +Y up axis.
fn blendAngleCorrectedNormalsYUp(baseNormalYUp: vec3<f32>, detailNormalYUp: vec3<f32>) -> vec3<f32> {
  let bZUp = vec3<f32>(baseNormalYUp.x, baseNormalYUp.z, baseNormalYUp.y + 1.0);
  let dZUp = vec3<f32>(-detailNormalYUp.x, -detailNormalYUp.z, detailNormalYUp.y);
  let rZUp = bZUp * dot(bZUp, dZUp) - dZUp * bZUp.z;
  let lenSq = dot(rZUp, rZUp);
  if (lenSq <= 1e-12) {
    return vec3<f32>(0.0, 1.0, 0.0);
  }
  let nZUp = rZUp * inverseSqrt(lenSq);
  return vec3<f32>(nZUp.x, nZUp.z, nZUp.y);
}

// Linear contrast expansion around 0.5 and height-modulated mask transition.
fn evaluateCheapContrast(value: f32, contrast: f32) -> f32 {
  return clamp(mix(0.0 - contrast, 1.0 + contrast, value), 0.0, 1.0);
}

fn evaluateHeightLerp(transitionPhase: f32, heightTexture: f32, contrast: f32) -> WaterHeightLerpOutput {
  let rawAlpha = clamp(mix(-1.0, 1.0, transitionPhase) + heightTexture, 0.0, 1.0);
  return WaterHeightLerpOutput(evaluateCheapContrast(rawAlpha, contrast), rawAlpha);
}

// Maps dielectric specular [0, 1] -> F0 = 0.08 * specular -> physical IOR via F0 = ((n-1)/(n+1))^2.
fn dielectricSpecularToPhysicalIor(specular: f32) -> f32 {
  let fZero = clamp(0.08 * max(specular, 0.0), 0.0, 0.99);
  return 2.0 / (1.0 - sqrt(fZero)) - 1.0;
}

// Three-tap multi-scale panning detail-normal sample averaged by 1/3 to suppress tile repetition.
fn sampleWaterTextureWaves3Tap(
  worldXZ: vec2<f32>,
  scaleM: f32,
  timeSeconds: f32,
  speed: f32,
  derivs: WaterScreenDerivatives,
) -> vec4<f32> {
  let invScale = 1.0 / max(scaleM, 1e-3);
  let baseUv = worldXZ * invScale;
  let dUvBaseDx = derivs.dPosXzDx * invScale;
  let dUvBaseDy = derivs.dPosXzDy * invScale;
  let pan = timeSeconds * speed;

  let uvA = baseUv + vec2<f32>(pan * -0.02, pan * -0.03);
  let uvB = baseUv / WATER_TAP1_DIVISOR + WATER_TAP1_OFFSET + vec2<f32>(pan * 0.025, pan * -0.016);
  let uvC = baseUv / WATER_TAP2_DIVISOR + WATER_TAP2_OFFSET + vec2<f32>(pan * -0.018, pan * 0.022);

  let tapA = textureSampleGrad(waterNormalTexture, waterNormalTexture_sampler, uvA, dUvBaseDx, dUvBaseDy);
  let tapB = textureSampleGrad(
    waterNormalTexture,
    waterNormalTexture_sampler,
    uvB,
    dUvBaseDx / WATER_TAP1_DIVISOR,
    dUvBaseDy / WATER_TAP1_DIVISOR,
  );
  let tapC = textureSampleGrad(
    waterNormalTexture,
    waterNormalTexture_sampler,
    uvC,
    dUvBaseDx / WATER_TAP2_DIVISOR,
    dUvBaseDy / WATER_TAP2_DIVISOR,
  );

  return (tapA + tapB + tapC) * WATER_INV_THREE;
}

// Multi-distance 3-tap detail normal blending between near and distant wave scales at waterDistantNormalOffsetM,
// relying on hardware anisotropic mipmap filtering without sub-pixel derivative roughness inflation.
fn evaluateWaterTextureSurfaceNormalYUp(
  worldXZ: vec2<f32>,
  pixelDepthM: f32,
  timeSeconds: f32,
  viewDirWS: vec3<f32>,
  derivs: WaterScreenDerivatives,
) -> vec3<f32> {
  let distantOffsetM = max(material.waterDistantNormalOffsetM, 1e-3);
  let distantLengthM = max(material.waterDistantNormalLengthM, 1e-3);
  let nearAtten = 1.0 - 0.35 * clamp(pixelDepthM / distantOffsetM, 0.0, 1.0);
  let farBlendAlpha = clamp((pixelDepthM - distantOffsetM) / distantLengthM, 0.0, 1.0);

  let planeNDotV = clamp(viewDirWS.y, 0.0, 1.0);
  let farFresnel = evaluateSchlickFresnelPower(
    planeNDotV,
    material.farNormalFresnelPower,
    WATER_FAR_FRESNEL_BASE_REFLECT,
  );
  let farStrength = mix(
    material.distantNormalStrengthB,
    material.distantNormalStrength,
    farFresnel,
  );
  let nearStrength = material.nearNormalStrength * nearAtten;

  var nearNormalYUp = vec3<f32>(0.0, 1.0, 0.0);
  if (farBlendAlpha < 1.0) {
    let nearTexSample = sampleWaterTextureWaves3Tap(
      worldXZ,
      material.nearWaterScaleM,
      timeSeconds,
      material.distantWaterSpeed,
      derivs,
    );
    let nearCenteredRG = nearTexSample.rg - vec2<f32>(0.5);
    let nearSlopeXZ = nearCenteredRG * nearStrength;
    nearNormalYUp = normalize(vec3<f32>(nearSlopeXZ.x, 1.0, nearSlopeXZ.y));
  }

  var farNormalYUp = vec3<f32>(0.0, 1.0, 0.0);
  if (farBlendAlpha > 0.0) {
    let farTexSample = sampleWaterTextureWaves3Tap(
      worldXZ,
      material.distantWaterScaleM,
      timeSeconds,
      material.distantWaterSpeed,
      derivs,
    );
    let farCenteredRG = farTexSample.rg - vec2<f32>(0.5);
    let farSlopeXZ = farCenteredRG * farStrength;
    farNormalYUp = normalize(vec3<f32>(farSlopeXZ.x, 1.0, farSlopeXZ.y));
  }

  return normalize(mix(nearNormalYUp, farNormalYUp, farBlendAlpha));
}

// Dual-phase river flowmap normal evaluation with depth-modulated advection and unbiased bank detection:
// - 1 - exp(-density * (waterDepth + depthBias)) modulates advection flow velocity;
// - 1 - exp(-density * waterDepth) modulates flow detection fade at shallow riverbanks.
fn evaluateWaterRiverFlowmapNormalYUp(
  worldXZ: vec2<f32>,
  waterDepthM: f32,
  flowVelocityXZ: vec2<f32>,
  timeSeconds: f32,
  derivs: WaterScreenDerivatives,
) -> vec4<f32> {
  if (material.enableRiver <= 0.5) {
    return vec4<f32>(0.0, 1.0, 0.0, 0.0);
  }
  let density = max(material.riverFlowmapDepthDensityPerM, 0.0);
  let clampedDepthM = max(waterDepthM, 0.0);
  let biasedDepthM = max(waterDepthM + material.riverFlowmapDepthBiasM, 0.0);
  let advectionDepthFactor = 1.0 - exp(-density * biasedDepthM);
  let detectionDepthFactor = 1.0 - exp(-density * clampedDepthM);

  let detectionVelocityMps = max(material.riverFlowmapDetectionVelocityMps, 1e-4);
  let flowDetect = clamp(
    length(flowVelocityXZ * detectionDepthFactor) / detectionVelocityMps,
    0.0,
    1.0,
  );
  if (flowDetect <= 1e-5) {
    return vec4<f32>(0.0, 1.0, 0.0, 0.0);
  }

  let invNoiseScale = 1.0 / max(material.riverTimeModulationSizeM, 1e-3);
  let noiseSample = textureSampleGrad(
    riverTimeNoiseTexture,
    riverTimeNoiseTexture_sampler,
    worldXZ * invNoiseScale,
    derivs.dPosXzDx * invNoiseScale,
    derivs.dPosXzDy * invNoiseScale,
  ).r;
  let flowTime = timeSeconds * 0.5 + noiseSample * 0.25;
  let phaseA = fract(flowTime);
  let phaseB = fract(flowTime + 0.5);
  let phaseBlend = abs(2.0 * phaseA - 1.0);

  let invFoamScale = 1.0 / max(material.riverFoamScaleM, 1e-3);
  let baseFlowUv = worldXZ * invFoamScale;
  let dFlowDx = derivs.dPosXzDx * invFoamScale;
  let dFlowDy = derivs.dPosXzDy * invFoamScale;
  let advectVec = flowVelocityXZ * (advectionDepthFactor * material.riverFlowmapSpeedPerMps);

  let uvA = baseFlowUv - advectVec * phaseA;
  let uvB = baseFlowUv - advectVec * phaseB + vec2<f32>(0.5, 0.5);

  let sampleA = textureSampleGrad(
    riverFlowNormalTexture,
    riverFlowNormalTexture_sampler,
    uvA,
    dFlowDx,
    dFlowDy,
  ).rgb * 2.0 - vec3<f32>(1.0);
  let sampleB = textureSampleGrad(
    riverFlowNormalTexture,
    riverFlowNormalTexture_sampler,
    uvB,
    dFlowDx,
    dFlowDy,
  ).rgb * 2.0 - vec3<f32>(1.0);

  let blendedTangentZUp = mix(sampleA, sampleB, phaseBlend);
  let flattenedZUp = mix(blendedTangentZUp, vec3<f32>(0.0, 0.0, 1.0), clamp(material.riverNormalFlatness, 0.0, 1.0));
  let riverNormalYUp = normalize(vec3<f32>(flattenedZUp.x, max(flattenedZUp.z, 1e-4), flattenedZUp.y));
  return vec4<f32>(riverNormalYUp, flowDetect);
}

fn frontFoamVolumeHash(cell: vec3<u32>, seed: u32) -> f32 {
  var value = (cell.x * 1597334677u) ^ (cell.y * 3812015801u) ^ (cell.z * 958689923u) ^ seed;
  value = (value ^ (value >> 16u)) * 2246822507u;
  value = (value ^ (value >> 13u)) * 3266489909u;
  return f32(value ^ (value >> 16u)) * (1.0 / 4294967295.0);
}

fn frontFoamVolumeLayer(uv: vec3<f32>, period: u32, seed: u32) -> f32 {
  let wrappedPos = fract(uv) * f32(period);
  let grid = vec3<u32>(floor(wrappedPos));
  let low = grid % vec3<u32>(period);
  let high = (grid + 1u) % vec3<u32>(period);
  let frac = fract(wrappedPos);
  let fade = frac * frac * frac * (frac * (frac * 6.0 - 15.0) + 10.0);
  let lowerA = mix(
    frontFoamVolumeHash(vec3<u32>(low.x, low.y, low.z), seed),
    frontFoamVolumeHash(vec3<u32>(high.x, low.y, low.z), seed),
    fade.x,
  );
  let lowerB = mix(
    frontFoamVolumeHash(vec3<u32>(low.x, high.y, low.z), seed),
    frontFoamVolumeHash(vec3<u32>(high.x, high.y, low.z), seed),
    fade.x,
  );
  let upperA = mix(
    frontFoamVolumeHash(vec3<u32>(low.x, low.y, high.z), seed),
    frontFoamVolumeHash(vec3<u32>(high.x, low.y, high.z), seed),
    fade.x,
  );
  let upperB = mix(
    frontFoamVolumeHash(vec3<u32>(low.x, high.y, high.z), seed),
    frontFoamVolumeHash(vec3<u32>(high.x, high.y, high.z), seed),
    fade.x,
  );
  return mix(mix(lowerA, lowerB, fade.y), mix(upperA, upperB, fade.y), fade.z);
}

fn evaluateFrontFoamVolumeSampleR(worldPosM: vec3<f32>, invFrontScale: f32) -> f32 {
  let volUv = worldPosM * invFrontScale;
  let octaveCoarse = frontFoamVolumeLayer(volUv, 8u, 131u);
  let octaveFine = frontFoamVolumeLayer(volUv, 19u, 577u);
  let combined = clamp((0.65 * octaveCoarse + 0.35 * octaveFine - 0.12) / 0.76, 0.0, 1.0);
  return clamp(0.75 + 0.22 * pow(combined, 0.72), 0.75, 0.97);
}

// Per-fragment breaking threshold & leeward wake accumulation on unclamped signed horizontal
// Jacobian convergence (C_signed, W_signed) -> pow(phase, foamPower) * foamBoost.
fn computeGerstnerCrestFoamPhaseAndDriver(
  input: SingleLayerWaterSurfaceInput,
  activeBodyIndex: u32,
  mappedWaterDepthM: f32,
  baseWaterHeightM: f32,
  flowVelocityXZ: vec2<f32>,
) -> vec2<f32> {
  if (material.enableOceanFoam <= 0.5 || material.enableWaves <= 0.5) {
    return vec2<f32>(0.0, 0.0);
  }
  let farBlendAlpha = clamp(
    (input.pixelDepthM - max(material.waterDistantNormalOffsetM, 1e-3)) /
      max(material.waterDistantNormalLengthM, 1e-3),
    0.0,
    1.0,
  );
  let farWaveKeep = 1.0 - farBlendAlpha;
  if (farWaveKeep <= 1e-5) {
    return vec2<f32>(0.0, 0.0);
  }
#ifdef SLW_KERNEL_4BGL_LOWERING
  let crestFields = input.uv7;
  let waveBodyChanged = (input.eventRangeCount & 4u) != 0u;
#else
  let waveBodyIndex = waterMeshTileWaveBodyIndex(input.instanceIndex, activeBodyIndex);
  let waveBodyChanged = waveBodyIndex != activeBodyIndex;
  let crestFields = evaluateWaterWaveCrestFields(
    waveBodyIndex,
    input.originalPositionWS.xz,
    mappedWaterDepthM,
    input.frameTime,
  );
#endif
  var waveVelocityFactor = 1.0;
  if (material.enableWaveVelocityMask > 0.5 || waveBodyChanged) {
    let velocityMaskThresholdMps = max(material.velocityToMaskWavesMps, 1e-4);
    waveVelocityFactor = 1.0 - clamp(length(flowVelocityXZ) / velocityMaskThresholdMps, 0.0, 1.0);
  }
  waveVelocityFactor = waveVelocityFactor * farWaveKeep;
  let crestSigned = crestFields.x * waveVelocityFactor;
  let leewardSigned = crestFields.y * waveVelocityFactor;
  let waveElevM = input.positionWS.y - baseWaterHeightM;
  let elevGate = clamp((waveElevM + 0.06) / 0.24, 0.0, 1.0);
  let breakingThreshold = 0.28;
  let excessCrest = max(crestSigned - breakingThreshold, 0.0);
  let excessWake = max(leewardSigned - breakingThreshold, 0.0) * 0.50;
  let crestSource = max(excessCrest, excessWake) * elevGate;
  let waveCrestPhase = clamp(1.0 - exp(-1.85 * crestSource), 0.0, 1.0);
  if (waveCrestPhase <= 1e-6) {
    return vec2<f32>(0.0, 0.0);
  }
  let waveFoamDriver = pow(waveCrestPhase, max(material.foamPower, 1.0e-3)) * material.foamBoost;
  return vec2<f32>(waveCrestPhase, clamp(waveFoamDriver, 0.0, 64.0));
}

// Evaluates shoreline, breaking-crest, and dynamic shallow-water simulation foam:
// - Two-sided foam normal orientation;
// - Foam-attachment blend between displaced and rest surface coordinates;
// - Height-lerp opacity/scattering masks with contact depth fade;
// - Dual-phase flowmap-advected shallow-water simulation foam;
// - Distant sky scattered-luminance modulation so night scenes never emit unlit glow.
fn evaluateWaterSurfaceFoam(
  input: SingleLayerWaterSurfaceInput,
  activeBodyIndex: u32,
  inNormalYUp: vec3<f32>,
  mappedWaterDepthM: f32,
  baseWaterHeightM: f32,
  viewDirWS: vec3<f32>,
  fluidFoam: f32,
  flowVelocityXZ: vec2<f32>,
  derivs: WaterScreenDerivatives,
) -> WaterFoamResult {
  let twoSidedSign = select(-1.0, 1.0, input.frontFacing);
  let rawThicknessM = input.sceneDepthWithoutWaterM - input.pixelDepthM;

  // Ocean shoreline/crest foam is gated by material.enableOceanFoam (1.0 on ocean, 0.0 on lake/river/custom/far-mesh)
  // while preserving dynamic shallow-water simulation foam below.
  var foamOpacityMask = 0.0;
  var foamScatterMask = 0.0;
  var foamDetailXZ = vec2<f32>(0.0, 0.0);

  if (material.enableOceanFoam > 0.5) {
    // Shallow-depth gate for obstacle/shoreline foam.
    let nonNegDepthM = max(mappedWaterDepthM, 0.0);
    let depthDfGate = clamp(nonNegDepthM / max(material.depthForDfFoamM, 1e-3), 0.0, 1.0);
    let foamDistSpanM = max(material.foamDistanceM, 1e-3);

    // Derivative-free shallow-water decay + perspective cosine-corrected obstacle proximity gate
    let shoreDepthSpanM = max(material.depthForDfFoamM, foamDistSpanM * 0.25);
    let shoreTerm = 1.0 - clamp(nonNegDepthM / max(shoreDepthSpanM, 1e-3), 0.0, 1.0);

    let viewCosInv = clamp(length(input.viewDirectionWS) / max(input.pixelDepthM, 1e-3), 1.0, 4.0);
    let verticalSceneDepthM = max(rawThicknessM, 0.0) * viewCosInv * max(viewDirWS.y, 0.0);
    let obstacleGate =
      smoothstep(0.10, 0.45, nonNegDepthM - verticalSceneDepthM) *
      select(0.0, 1.0, input.frontFacing && rawThicknessM > 0.0 && viewDirWS.y > 0.05);
    let obstacleProximity =
      (1.0 - clamp(verticalSceneDepthM / max(shoreDepthSpanM, 1e-3), 0.0, 1.0)) *
      depthDfGate *
      obstacleGate;
    let shoreFoamDriver = max(shoreTerm, obstacleProximity);

    // Combine wave-crest and shoreline foam drivers.
    let crest = computeGerstnerCrestFoamPhaseAndDriver(
      input,
      activeBodyIndex,
      mappedWaterDepthM,
      baseWaterHeightM,
      flowVelocityXZ,
    );
    let waveCrestPhase = crest.x;
    let oceanCrestDriver = crest.y;
    let baseDriver = clamp(max(oceanCrestDriver, shoreFoamDriver), 0.0, 64.0);

    // Contact depth fade at thin water/geometry intersections.
    let contactDepthFade = clamp(rawThicknessM / max(material.foamDepthMinM, 1e-3), 0.0, 1.0);

    // Blend between displaced and undisplaced world position according to foamAttachment.
    let attachAlpha = clamp(material.foamAttachment, 0.0, 1.0);
    let attachedFoamPosWS = mix(input.positionWS, input.originalPositionWS, attachAlpha);
    let attachedFoamXZ = attachedFoamPosWS.xz;
    let dAttachedDx = mix(derivs.dPosXzDx, derivs.dOrigXzDx, attachAlpha);
    let dAttachedDy = mix(derivs.dPosXzDy, derivs.dOrigXzDy, attachAlpha);

    let invMacroScale = 1.0 / max(material.foamMacroScaleM, 1e-3);
    let invFrontScale = 1.0 / max(material.frontFoamScaleM, 1e-3);
    let macroUv = attachedFoamXZ * invMacroScale;

    let macroSample = textureSampleGrad(
      waterFoamTexture,
      waterFoamTexture_sampler,
      macroUv,
      dAttachedDx * invMacroScale,
      dAttachedDy * invMacroScale,
    );
    let macroScatterSample = textureSampleLevel(
      waterFoamTexture,
      waterFoamTexture_sampler,
      macroUv,
      WATER_FOAM_SCATTERING_MIP_LEVEL,
    );

    // Blend macro tiled foam with 3D volumetric wave-front foam on breaking crests.
    let blendFactor = clamp(
      (waveCrestPhase - material.foamTextureBlendMin) / max(material.foamTextureBlendWidth, 1e-4),
      0.0,
      1.0,
    );
    var frontNoiseHeight = material.frontFoamHeightBias;
    if (blendFactor > 1e-4) {
      let frontVolR = evaluateFrontFoamVolumeSampleR(attachedFoamPosWS, invFrontScale);
      frontNoiseHeight = frontVolR * frontVolR + material.frontFoamHeightBias;
    }
    let opacityHeightTex = mix(macroSample.r + material.foamHeightBias, frontNoiseHeight, blendFactor);
    let scatterHeightTex = mix(
      min(macroSample.a, macroScatterSample.r) + material.foamHeightBias + material.foamScatterBias,
      frontNoiseHeight,
      blendFactor,
    );

    let opacityHeightLerp = evaluateHeightLerp(baseDriver, opacityHeightTex, material.foamContrast);
    let scatterHeightLerp = evaluateHeightLerp(baseDriver, scatterHeightTex, material.foamContrast);

    foamOpacityMask = clamp(opacityHeightLerp.alpha * contactDepthFade, 0.0, 1.0);
    foamScatterMask = clamp(scatterHeightLerp.alpha * contactDepthFade, 0.0, foamOpacityMask);
    foamDetailXZ = (macroSample.gb * 2.0 - vec2<f32>(1.0)) * material.foamNormalIntensity;
  }

  // Dual-phase flowmap-advected dynamic shallow-water foam driven by simulationFlowmapSpeed.
  if (fluidFoam > 1e-5) {
    let invSimScale = 1.0 / max(material.simFoamScaleM, 1e-3);
    let baseSimUv = input.positionWS.xz * invSimScale;
    let dSimDx = derivs.dPosXzDx * invSimScale;
    let dSimDy = derivs.dPosXzDy * invSimScale;

    let flowMagMps = length(flowVelocityXZ);
    let simFlowDensity = 1.0 - exp(-flowMagMps * WATER_FLUID_SIM_FLOW_DENSITY);
    let simAdvectUv =
      flowVelocityXZ * (simFlowDensity * material.simulationFlowmapSpeed * invSimScale);

    let simPhaseTime = input.frameTime * WATER_FLUID_SIM_FLOWMAP_HALF_CYCLE_HZ;
    let simPhaseA = fract(simPhaseTime);
    let simPhaseB = fract(simPhaseTime + 0.5);
    let simPhaseBlend = abs(2.0 * simPhaseA - 1.0);

    let simSampleA = textureSampleGrad(
      waterFoamTexture,
      waterFoamTexture_sampler,
      baseSimUv - simAdvectUv * simPhaseA,
      dSimDx,
      dSimDy,
    );
    let simSampleB = textureSampleGrad(
      waterFoamTexture,
      waterFoamTexture_sampler,
      baseSimUv - simAdvectUv * simPhaseB + vec2<f32>(0.5, 0.5),
      dSimDx,
      dSimDy,
    );
    let simSample = mix(simSampleA, simSampleB, simPhaseBlend);

    let simContactFade = clamp(rawThicknessM / max(material.simFoamDepthMinM, 1e-3), 0.0, 1.0);
    let simDetect = 1.0 - exp(-max(fluidFoam, 0.0) / max(material.simFlowmapDetection, 1e-4));
    let simLerp = evaluateHeightLerp(simDetect, simSample.r, material.simFoamContrast);
    let simOpacity = clamp(simLerp.alpha * simContactFade, 0.0, 1.0);
    if (simOpacity > foamOpacityMask) {
      foamDetailXZ = (simSample.gb * 2.0 - vec2<f32>(1.0)) * material.foamNormalIntensity;
    }
    foamOpacityMask = max(foamOpacityMask, simOpacity);
    foamScatterMask = max(
      foamScatterMask,
      clamp(simLerp.alphaNoContrast * simSample.a * simContactFade, 0.0, simOpacity),
    );
  }

  // Combine oriented surface wave normal with unpacked foam micro-normal.
  let foamNormalYUp = normalize(
    vec3<f32>(
      (inNormalYUp.x + foamDetailXZ.x) * twoSidedSign,
      max(material.foamWaveNormalZ, 1e-3),
      (inNormalYUp.z + foamDetailXZ.y) * twoSidedSign,
    ),
  );

  // Sky-modulated foam emissive so sunlit foam catches sky bounce while dark night scenes stay unlit.
  let clampedFoamOpacity = clamp(foamOpacityMask * material.foamOpacity, 0.0, 1.0);
  let skyScatteredLuminance = evaluateDistantSkyScatteredLuminance();
  let foamEmissive = material.foamEmissive * clampedFoamOpacity * skyScatteredLuminance;

  return WaterFoamResult(
    clampedFoamOpacity,
    clamp(foamScatterMask, 0.0, 1.0),
    material.waterAlbedo,
    foamEmissive,
    foamNormalYUp,
  );
}

fn evaluate_surface(input: SingleLayerWaterSurfaceInput) -> SingleLayerWaterSurfaceData {
  // WGSL §15.3 uniform control-flow derivatives at function entry
  let dOrigXzDx = dpdx(input.originalPositionWS.xz);
  let dOrigXzDy = dpdy(input.originalPositionWS.xz);
  let derivs = WaterScreenDerivatives(
    dpdx(input.positionWS.xz),
    dpdy(input.positionWS.xz),
    dOrigXzDx,
    dOrigXzDy,
  );

  let activeBodyIndex = select(
    waterMaterialDrawData.bodyIndex,
    input.eventRangeStart,
    input.eventRangeCount > 0u,
  );

  // Horizon far-mesh ring evaluates fixed elevation and fixed depth without WaterInfo sampling.
#ifdef SLW_KERNEL_4BGL_LOWERING
  let isFarMesh = (input.eventRangeCount & 2u) != 0u;
#else
  let isFarMesh = waterMeshTileIsFar(input.instanceIndex);
#endif
  var mapped: WaterHeightMappingResult;
  var flowVelocityXZ = vec2<f32>(0.0);
  if (isFarMesh) {
    mapped = waterHeightMappingFixed(activeBodyIndex, input.originalPositionWS);
  } else {
    mapped = waterHeightMappingVS(activeBodyIndex, input.originalPositionWS, vec3<f32>(0.0));
    flowVelocityXZ = waterBodyVelocity(
      activeBodyIndex,
      input.originalPositionWS.xz,
      input.vertexFlowXZ,
    );
  }
  let mappedWaterDepthM = mapped.waterDepthM;

  let viewLenSq = dot(input.viewDirectionWS, input.viewDirectionWS);
  let viewDirWS = select(
    vec3<f32>(0.0, 1.0, 0.0),
    input.viewDirectionWS * inverseSqrt(max(viewLenSq, 1e-12)),
    viewLenSq > 1e-12,
  );

  // 1. Base geometric normal (carries single-pass wave depth attenuation & transition flow masking from VS)
  let geomLenSq = dot(input.geometricNormalWS, input.geometricNormalWS);
  var surfaceNormalYUp = select(
    vec3<f32>(0.0, 1.0, 0.0),
    input.geometricNormalWS * inverseSqrt(max(geomLenSq, 1e-12)),
    geomLenSq > 1e-12,
  );

  let farBlendAlpha = clamp(
    (input.pixelDepthM - max(material.waterDistantNormalOffsetM, 1e-3)) /
      max(material.waterDistantNormalLengthM, 1e-3),
    0.0,
    1.0,
  );

  // 2. Multi-distance 3-tap detail normal (rg - 0.5 softened slope)
  let detailNormalYUp = evaluateWaterTextureSurfaceNormalYUp(
    input.positionWS.xz,
    input.pixelDepthM,
    input.frameTime,
    viewDirWS,
    derivs,
  );
#ifdef SLW_KERNEL_4BGL_LOWERING
  let fsFarFlatten = smoothstep(0.90, 1.0, farBlendAlpha);
#else
  let fsFarFlatten = farBlendAlpha;
#endif
  if (!isFarMesh && fsFarFlatten > 0.0) {
    surfaceNormalYUp = normalize(mix(surfaceNormalYUp, vec3<f32>(0.0, 1.0, 0.0), fsFarFlatten));
  }
  surfaceNormalYUp = blendAngleCorrectedNormalsYUp(surfaceNormalYUp, detailNormalYUp);

  // 3. Dual-phase advected river flowmap normal with unbiased shallow bank fade
  let riverFlow = evaluateWaterRiverFlowmapNormalYUp(
    input.positionWS.xz,
    mappedWaterDepthM,
    flowVelocityXZ,
    input.frameTime,
    derivs,
  );
  if (riverFlow.w > 1e-5) {
    surfaceNormalYUp = normalize(mix(surfaceNormalYUp, riverFlow.xyz, riverFlow.w));
  }

  // 4. Optional shallow-water simulation height/normal/foam & flow-advected spectral OceanFFT normal patch
  var fluidDepthM = 0.0;
  var fluidFoam = 0.0;
#if WATER_FLUID_SIMULATION == true
  if (waterFluidActive(activeBodyIndex)) {
    let fluidSample = waterFluidSample(activeBodyIndex, input.positionWS.xz, 0u);
    let fluidNormalXZ = fluidSample.rg;
    let fluidNormalY = sqrt(max(1.0 - dot(fluidNormalXZ, fluidNormalXZ), 1e-4));
    let fluidNormalYUp = normalize(vec3<f32>(fluidNormalXZ.x, fluidNormalY, fluidNormalXZ.y));
    surfaceNormalYUp = blendAngleCorrectedNormalsYUp(surfaceNormalYUp, fluidNormalYUp);
    fluidDepthM = max(mappedWaterDepthM + fluidSample.b, 0.0);
    fluidFoam = max(fluidSample.a, 0.0);
#if WATER_FLUID_VELOCITY_BINDING == true
    let simVelXZ = waterFluidSample(activeBodyIndex, input.positionWS.xz, 1u).xy;
    if (dot(simVelXZ, simVelXZ) > 1e-8) {
      flowVelocityXZ = simVelXZ;
    }
#endif
  }
#endif
#if SLW_KERNEL_4BGL_LOWERING == true
  let causticsWaterLevelY = select(
    input.originalPositionWS.y,
    mapped.waterHeightM,
    (readWaterBodyData(activeBodyIndex).header.w & 5) != 0,
  );
  let causticsEffIntensity = select(
    max(material.causticsMaxIntensity, 0.0) * (1.0 - farBlendAlpha),
    0.0,
    isFarMesh,
  );
  slwRecordCausticsSurfaceContext(causticsWaterLevelY, flowVelocityXZ, causticsEffIntensity);
#endif
#if WATER_OCEAN_PATCH == true
  let oceanPatch = evaluateAdvectedOceanPatchSample(
    input.positionWS.xz,
    flowVelocityXZ,
    surfaceNormalYUp,
    input.frameTime,
    material.oceanPatchDomainSizeM,
    derivs.dPosXzDx,
    derivs.dPosXzDy,
  );
  let oceanNormalYUp = normalize(vec3<f32>(oceanPatch.x, max(oceanPatch.z, 1e-4), oceanPatch.y));
  surfaceNormalYUp = blendAngleCorrectedNormalsYUp(surfaceNormalYUp, oceanNormalYUp);
#endif

  // 5. Shoreline, breaking-crest, and dynamic shallow-water foam (two-sided normal + sky-modulated emissive)
  let foam = evaluateWaterSurfaceFoam(
    input,
    activeBodyIndex,
    surfaceNormalYUp,
    mappedWaterDepthM,
    mapped.waterHeightM,
    viewDirWS,
    fluidFoam,
    flowVelocityXZ,
    derivs,
  );
  if (foam.opacityMask > 1e-5) {
    surfaceNormalYUp = normalize(mix(surfaceNormalYUp, foam.normalYUp, foam.opacityMask));
  }

  // Orient normal toward the camera hemisphere via two-sided sign (!frontFacing flips underside normal downward)
  let isUnderwaterUnderside = !input.frontFacing;
  var orientedNormalWS = surfaceNormalYUp;
  if (isUnderwaterUnderside) {
    orientedNormalWS = -surfaceNormalYUp;
  } else if (orientedNormalWS.y < 0.05) {
    orientedNormalWS = normalize(vec3<f32>(orientedNormalWS.x, 0.05, orientedNormalWS.z));
  }
  let nDotV = clamp(dot(orientedNormalWS, viewDirWS), 0.0, 1.0);

  // 6. Grazing Fresnel roughness & specular modulation (baseReflectFraction = 0.0, default exponent = 5.0)
  let waterFresnel = evaluateSchlickFresnelPower(nDotV, material.waterFresnelExponent, 0.0);
  let roughness = clamp(
    mix(material.waterRoughness, material.waterFresnelRoughness, waterFresnel) +
      material.foamRoughness * foam.opacityMask,
    0.02,
    1.0,
  );
  let inSpecular = mix(material.waterSpecular, material.fresnelSpecular, waterFresnel);
  let inOpacity = foam.opacityMask;
  let refrDistAlpha = clamp(
    input.pixelDepthM / max(material.refractionDistanceM, 1e-3),
    0.0,
    1.0,
  );
  let inRefraction = mix(material.refractionNear, material.refractionFar, refrDistAlpha);

  // 7. Participating medium absorption & scattering (SI m^-1)
  let safeAbsScale = max(material.absorptionScale, 1e-4);
  let baseAbsorption = vec3<f32>(1.0) /
    max(material.absorptionDistanceM * safeAbsScale, vec3<f32>(1e-5));
  let baseScattering = material.scatteringColor * max(material.scatteringScalePerM, 0.0) +
    material.foamScatteringColor * (max(material.foamScatteringScalePerM, 0.0) * foam.scatteringMask);

  // 8. Underwater surface underside total internal reflection (evaluated before shoreline depth fade)
  var undersideOpacity = inOpacity;
  var undersideSpecular = inSpecular;
  var undersideScattering = baseScattering;
  var undersideAbsorption = baseAbsorption;
  var undersideRefraction = inRefraction;
  let baseColor = foam.albedo;

  if (isUnderwaterUnderside) {
    let backTir = clamp(
      (material.criticalAngleDot - nDotV) / max(material.criticalAngleWidth, 1e-5),
      0.0,
      1.0,
    );
    let safeBendWidth = select(
      min(material.criticalAngleBendWidth, -1e-5),
      max(material.criticalAngleBendWidth, 1e-5),
      material.criticalAngleBendWidth >= 0.0,
    );
    let lipAlpha = 1.0 - clamp((material.criticalAngleDot - nDotV) / safeBendWidth, 0.0, 1.0);
    let bottomRefraction = mix(1.0, inRefraction, material.refractionBottomAmount);

    undersideOpacity = mix(inOpacity, 1.0, backTir);
    undersideSpecular = mix(inSpecular, 1.0, backTir);
    undersideScattering = baseScattering * backTir;
    undersideAbsorption = baseAbsorption * backTir;
    undersideRefraction = mix(bottomRefraction, material.lipRefraction, lipAlpha);
  }

  // 9. Shallow-shoreline depth opacity mask (1 cm transition ramp synchronously fading opacity, specular, and refraction)
  let depthRamp = max(
    clamp((mappedWaterDepthM - material.waterOpacityMaskOffsetM) * 100.0, 0.0, 1.0),
    clamp(fluidDepthM * 100.0, 0.0, 1.0),
  );
  let depthOpacityMask = select(clamp(2.0 * depthRamp - 1.0, 0.0, 1.0), 1.0, isFarMesh);

  let finalOpacity = undersideOpacity * depthOpacityMask;
  let finalSpecular = undersideSpecular * depthOpacityMask;
  let finalRefraction = mix(1.0, undersideRefraction, depthOpacityMask);
  let finalAbsorption = undersideAbsorption * depthOpacityMask;
  let finalScattering = undersideScattering * depthOpacityMask;

  let physicalIor = dielectricSpecularToPhysicalIor(finalSpecular);
  let phaseG = clamp(material.anisotropy, -0.99, 0.99);

  return SingleLayerWaterSurfaceData(
    orientedNormalWS,
    roughness,
    1.0,
    foam.opacityMask,
    finalAbsorption,
    finalScattering,
    physicalIor,
    phaseG,
    finalRefraction,
    material.refractionDepthBiasM,
    material.colorScaleBehindWater,
    baseColor,
    clamp(finalOpacity, 0.0, 1.0),
    foam.emissive,
  );
}
