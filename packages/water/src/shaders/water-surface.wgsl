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
// SampleFluidSimulation (@ 0x1f25d FluidsimFlowDensity = 0.25, @ 0x1f3a2 SimFlowmapSpeed = 1.5 -> 0.75 half-cycles/s)
const WATER_FLUID_SIM_FLOW_DENSITY: f32 = 0.25;
const WATER_FLUID_SIM_FLOWMAP_HALF_CYCLE_HZ: f32 = 0.75;
// BeachFoam (@ 0x2748d): Foam Scattering Mip = 8.0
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

// MaterialTemplate:2464-2471 — MaterialExpressionSkyAtmosphereDistantLightScatteredLuminance (GetViewDistanceSkyLightColor).
// Returns vec3(0.0) in pitch-black night scenes so BeachFoam never glows unlit in the dark.
fn evaluateDistantSkyScatteredLuminance() -> vec3<f32> {
#if SLW_KERNEL_4BGL_LOWERING == true
  return slwDistantSkyScatteredLuminance();
#else
  return vec3<f32>(0.0);
#endif
}

// UMaterialExpressionFresnel::Compile (MaterialExpressions.cpp:11936-11953)
fn evaluateUeFresnel(nDotV: f32, exponent: f32, baseReflectFraction: f32) -> f32 {
  let oneMinusCos = max(abs(1.0 - max(0.0, nDotV)), 1e-4);
  return pow(oneMinusCos, max(exponent, 1e-4)) * (1.0 - baseReflectFraction) + baseReflectFraction;
}

// BlendAngleCorrectedNormals adapted 1:1 from Z-up (x, y, z) to ForgeaX RH Y-up (x, y_up, z):
// swizzle Y-up -> Z-up (n.x, n.z, n.y), blend RNM, swizzle back to Y-up.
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

// CheapContrast Export[0..10] + HeightLerp Export[0..18]
fn evaluateCheapContrast(value: f32, contrast: f32) -> f32 {
  return clamp(mix(0.0 - contrast, 1.0 + contrast, value), 0.0, 1.0);
}

fn evaluateHeightLerp(transitionPhase: f32, heightTexture: f32, contrast: f32) -> WaterHeightLerpOutput {
  let rawAlpha = clamp(mix(-1.0, 1.0, transitionPhase) + heightTexture, 0.0, 1.0);
  return WaterHeightLerpOutput(evaluateCheapContrast(rawAlpha, contrast), rawAlpha);
}

// ShadingCommon:122-131 — DielectricSpecularToF0 (0.08 * Specular) & DielectricF0ToIor
fn dielectricSpecularToPhysicalIor(specular: f32) -> f32 {
  let fZero = clamp(0.08 * max(specular, 0.0), 0.0, 0.99);
  return 2.0 / (1.0 - sqrt(fZero)) - 1.0;
}

// WaterTextureWaves Exp[3, 5, 16, 19, 27..29] (V7-P1-05):
// Strictly 3 active taps averaged by Divisor = 0.333333 (1/3); Tap 3 (Exp[30]) is disconnected dead code in .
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

// WaterTextureSurface: single 3-tap normal evaluation switching near/distant scale at waterDistantNormalOffsetM,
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
  let nearFade = 1.0 - clamp(pixelDepthM / distantOffsetM, 0.0, 1.0);
  let farBlendAlpha = clamp((pixelDepthM - distantOffsetM) / distantLengthM, 0.0, 1.0);

  let useFarScale = clamp(ceil(farBlendAlpha), 0.0, 1.0);
  let activeScaleM = mix(material.nearWaterScaleM, material.distantWaterScaleM, useFarScale);
  let activeSpeed = mix(1.0, material.distantWaterSpeed, useFarScale);

  let waveTexSample = sampleWaterTextureWaves3Tap(
    worldXZ,
    activeScaleM,
    timeSeconds,
    activeSpeed,
    derivs,
  );
  let unpackedNormalXZ = waveTexSample.rg * 2.0 - vec2<f32>(1.0);

  let planeNDotV = clamp(viewDirWS.y, 0.0, 1.0);
  let farFresnel = evaluateUeFresnel(
    planeNDotV,
    material.farNormalFresnelPower,
    WATER_FAR_FRESNEL_BASE_REFLECT,
  );
  let farStrength = mix(
    material.distantNormalStrengthB,
    material.distantNormalStrength,
    farFresnel,
  ) * farBlendAlpha;
  let nearStrength = material.nearNormalStrength * nearFade;
  let totalStrength = nearStrength + farStrength;

  let slopeXZ = unpackedNormalXZ * totalStrength;
  return normalize(vec3<f32>(slopeXZ.x, 1.0, slopeXZ.y));
}

// WaterRiverFlowmaps Exp[3, 9, 11, 18, 21, 29, 30, 36] (V7-P1-06):
// Dual exponential depth density:
// - .x = 1 - exp(-Density * (WaterDepth + DepthBias)) modulates advection flow velocity;
// - .y = 1 - exp(-Density * WaterDepth) (WITHOUT DepthBias!) modulates flow detection fade at shallow riverbanks.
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

// BeachFoam Exp[61, 74, 98, 99, 118] + GerstnerWaveFunctions:117-130:
// Per-fragment breaking threshold & leeward wake accumulation on unclamped signed horizontal
// Jacobian convergence (C_signed, W_signed) -> pow(phase, FoamPower) * FoamBoost.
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

// BeachFoam Exp[0..129] & SampleFluidSimulation Exp[56..86, 176..187]:
// - Two-sided foam evaluation with TwoSidedSign normal orientation (Exp[11, 58, 69, 123]);
// - Lagged WPO FoamAttachment 3D coordinate lerp (Exp[42]: mix(positionWS, originalPositionWS, FoamAttachment));
// - Exact HeightLerp opacity/scattering & contact depth fade (Exp[28, 29, 41, 43, 46, 48, 50, 52, 53, 83]);
// - Dual-phase flowmap-advected SampleFluidSimulation foam consuming SimulationFlowmapSpeed = 0.75 (Exp[82, 86, 185, 187]);
// - SkyAtmosphereDistantLightScatteredLuminance modulation (Exp[60, 64, 113, 125]) so night scenes have 0 neon glow.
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

  //  Water_Material Exp[66, 67] (@ 0x14ce1..0x15043, StaticSwitchParameter 'Enable Ocean Foam',
  // DefaultValue = false; overridden true only on Water_Material_Ocean @ 0x15b48, inherited false on
  // Water_Material_CustomMesh @ 0x01c6c, Water_Material_Lake @ 0x15e9a, Water_Material_River):
  // bypasses Exp[43] (BeachFoam) completely when <= 0.5 while preserving downstream Exp[27] (SampleFluidSimulation).
  var foamOpacityMask = 0.0;
  var foamScatterMask = 0.0;
  var foamDetailXZ = vec2<f32>(0.0, 0.0);

  if (material.enableOceanFoam > 0.5) {
    // BeachFoam Exp[28, 78]: Saturate(WaterBodyData.WaterDepth / DepthForDFFoam)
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

    // BeachFoam Exp[50, 61, 74]: max(WaveFoamDriver, ShoreDFFoamDriver)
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

    // BeachFoam Exp[29, 52, 83, 106, 115]: Saturate((SceneDepthWithoutWater - PixelDepth) / FoamDpethMin)
    let contactDepthFade = select(
      1.0,
      clamp(rawThicknessM / max(material.foamDepthMinM, 1e-3), 0.0, 1.0),
      input.frontFacing,
    );

    // BeachFoam Exp[18, 30, 32, 42, 92, 127, 129]: Lerp(WorldPos_WPO, WorldPos_NoWPO, FoamAttachment)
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

    // BeachFoam Exp[0, 3, 8, 9, 34, 41, 43, 46, 48, 65, 80, 116]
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

  // SampleFluidSimulation Exp[56, 57, 82, 86, 176, 185, 187]:
  // Dual-phase flowmap-advected dynamic shallow-water foam driven by SimulationFlowmapSpeed (0.75).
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

    let simContactFade = select(
      1.0,
      clamp(rawThicknessM / max(material.simFoamDepthMinM, 1e-3), 0.0, 1.0),
      input.frontFacing,
    );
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

  // BeachFoam Exp[2, 11, 44, 58, 59, 69, 123]:
  // Normalize(vec3(InNormal.xz, FoamWaveNormalZ) * TwoSidedSign) + UnpackedFoamNormalXZ * FoamNormalIntensity.
  let foamNormalYUp = normalize(
    vec3<f32>(
      (inNormalYUp.x + foamDetailXZ.x) * twoSidedSign,
      max(material.foamWaveNormalZ, 1e-3),
      (inNormalYUp.z + foamDetailXZ.y) * twoSidedSign,
    ),
  );

  // BeachFoam Exp[51, 60, 64, 86, 113, 125]:
  // EmissiveColor = (FoamEmissive * Saturate(FoamOpacityMask * FoamOpacity)) * SkyAtmosphereDistantLightScatteredLuminance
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

  // Water_FarMesh (@ 0x2488..0x2b28): FarMesh forces FixedZ & FixedWaterDepth without WaterInfo sampling.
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

  // 1. Base geometric normal (carries single-pass wave depth attenuation & transition WaveVelocityMask from VS)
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

  // 2. WaterTextureSurface 3-tap detail normal (* 2.0 - 1.0 unpacked)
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

  // 3. WaterRiverFlowmaps dual-phase advected normal with unbiased shallow detection fade (V7-P1-06)
  let riverFlow = evaluateWaterRiverFlowmapNormalYUp(
    input.positionWS.xz,
    mappedWaterDepthM,
    flowVelocityXZ,
    input.frameTime,
    derivs,
  );
  if (riverFlow.w > 1e-5) {
    let riverBlended = blendAngleCorrectedNormalsYUp(surfaceNormalYUp, riverFlow.xyz);
    surfaceNormalYUp = normalize(mix(surfaceNormalYUp, riverBlended, riverFlow.w));
  }

  // 4. Optional WaterAdvanced SampleFluidSimulation & flow-advected OceanFFT (NormalDetailRT)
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

  // 5. BeachFoam (two-sided TwoSidedSign normal + sky-modulated emissive + SampleFluidSimulation flowmap foam)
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

  // Orient normal toward the camera hemisphere: true underwater underside uses -surfaceNormalYUp (TwoSidedSign = -1),
  // whereas an above-water camera seeing a steep or locally folded wave crest preserves an upper-hemisphere air-water normal.
  let cameraPosY = input.positionWS.y + input.viewDirectionWS.y;
  let isUnderwaterUnderside = !input.frontFacing && (cameraPosY <= mapped.waterHeightM);
  var orientedNormalWS = surfaceNormalYUp;
  if (isUnderwaterUnderside) {
    orientedNormalWS = -surfaceNormalYUp;
  } else {
    if (orientedNormalWS.y < 0.05) {
      orientedNormalWS = normalize(vec3<f32>(orientedNormalWS.x, 0.05, orientedNormalWS.z));
    }
    let rawNDotV = dot(orientedNormalWS, viewDirWS);
    if (rawNDotV < 0.02) {
      orientedNormalWS = normalize(orientedNormalWS + (0.02 - rawNDotV) * viewDirWS);
      if (orientedNormalWS.y < 0.05) {
        orientedNormalWS = normalize(vec3<f32>(orientedNormalWS.x, 0.05, orientedNormalWS.z));
      }
    }
  }
  let nDotV = clamp(dot(orientedNormalWS, viewDirWS), 0.0, 1.0);

  // 6. WaterAttributes (@ 0x2e49..0x43ce): BaseReflectFraction = 0.0, Exponent = 5.0
  let waterFresnel = evaluateUeFresnel(nDotV, material.waterFresnelExponent, 0.0);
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

  // 7. WaterOpacityMaskFromDepth Exp[2, 6, 7, 10, 12..20] (S1E §1.1.3 & V7-P1-07):
  // 1 cm transition ramp (* 100.0 from SI meters) synchronously masking Opacity, Specular, AND Refraction!
  let depthRamp = max(
    clamp((mappedWaterDepthM - material.waterOpacityMaskOffsetM) * 100.0, 0.0, 1.0),
    clamp(fluidDepthM * 100.0, 0.0, 1.0),
  );
  let depthOpacityMask = select(clamp(2.0 * depthRamp - 1.0, 0.0, 1.0), 1.0, isFarMesh);

  let maskedOpacity = inOpacity * depthOpacityMask;
  let maskedSpecular = inSpecular * depthOpacityMask;
  let maskedRefraction = mix(1.0, inRefraction, depthOpacityMask);

  // 8. WaterCoefficientMask Exp[6, 7]: Participating medium absorption & scattering (SI m^-1)
  let safeAbsScale = max(material.absorptionScale, 1e-4);
  let baseAbsorption = vec3<f32>(1.0) /
    max(material.absorptionDistanceM * safeAbsScale, vec3<f32>(1e-5));
  let baseScattering = material.scatteringColor * max(material.scatteringScalePerM, 0.0) +
    material.foamScatteringColor * (max(material.foamScatteringScalePerM, 0.0) * foam.scatteringMask);

  let maskedAbsorption = baseAbsorption * depthOpacityMask;
  let maskedScattering = baseScattering * depthOpacityMask;

  // 9. Water_Underside V7 binary truth (S1E §1.1.2 & V7-P0-01):
  // CriticalAngleDot = 0.225, CriticalAngleWidth = 0.01, CriticalAngleBendWidth = -0.75, LipRefraction = 0.95.
  // Scoped strictly to genuine underwater upward views (isUnderwaterUnderside); WaterAttributes Exp[20]
  // keeps MP_BaseColor = foam.albedo untouched on both sides.
  var finalOpacity = maskedOpacity;
  var finalSpecular = maskedSpecular;
  var finalScattering = maskedScattering;
  var finalAbsorption = maskedAbsorption;
  var finalRefraction = maskedRefraction;
  var baseColor = foam.albedo;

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
    let bottomRefraction = mix(1.0, maskedRefraction, material.refractionBottomAmount);

    finalOpacity = mix(maskedOpacity, 1.0, backTir);
    finalSpecular = mix(maskedSpecular, 1.0, backTir);
    finalScattering = vec3<f32>(0.0);
    finalAbsorption = vec3<f32>(0.0);
    finalRefraction = mix(bottomRefraction, material.lipRefraction, lipAlpha);
    // Clear water outside Snell's window undergoes total internal reflection rather than diffuse foam shading.
    baseColor = mix(foam.albedo, vec3<f32>(0.0), backTir * (1.0 - maskedOpacity));
  }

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
