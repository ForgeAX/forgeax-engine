// SI-metric (m, m/s) ForgeaX Y-up implementation of Water vertex deformation:
#define_import_path forgeax_material::water_deformation_default

#import forgeax_material::water_deformation_v1::{WaterDeformationInput, WaterDeformationOutput}
#import forgeax_material::water_waves::{waterHeightMappingVS, evaluateWaterWavesForward, waterBodyVelocity, waterBodyData, latestWaterWaveCrestFields, recordCurrentVertexCrestFields, waterZoneBorderWaveFade}
#if WATER_SURFACE_MATERIAL_PARAMETERS == true
#import forgeax_material::parameters::{material}
#endif
#if WATER_FLUID_SIMULATION == true
#import forgeax_material::water_fluid::{waterFluidActive, waterFluidSample}
#endif

// WaterBodyData flags matching water-waves.wgsl:25-27 (USE_WATER_INFO = 1, USE_FIXED_Z = 4)
const WATER_DEFORM_FLAG_ENABLE_VS_MAPPING_MASK: u32 = 5u;
// WaveVelocityMask @ 0x1ae2e (0000c842) — Velocity to Mask waves = 100.0 cm/s -> 1.0 m/s
const WATER_WAVE_VELOCITY_MASK_THRESHOLD_MPS: f32 = 1.0;

fn deform_water_vertex(input: WaterDeformationInput) -> WaterDeformationOutput {
  let bodyCount = arrayLength(&waterBodyData);
  let bodyIndex = input.bodyRenderIndex;
  let waveBodyIndex = select(bodyIndex, input.waveBodyRenderIndex, input.waveBodyRenderIndex != 0u);
  let hasWaveBody = bodyCount > 0u && waveBodyIndex < bodyCount;

  // 1. WaterHeightMappingVS: evaluate base water height (m) and water depth (m) from WaterInfoTexture or FixedZ.
  let currentMapped = waterHeightMappingVS(bodyIndex, input.positionM, vec3<f32>(0.0));
  let previousMapped = waterHeightMappingVS(bodyIndex, input.previousPositionM, vec3<f32>(0.0));

  // Water_Material enables VS height mapping on QuadTree bodies (USE_WATER_INFO | USE_FIXED_Z),
  // whereas Water_Material_CustomMesh sets Enable Water VS Mapping = false to preserve 3D mesh Y.
  let enableVsHeightMapping = (input.waterInfoEncoding & WATER_DEFORM_FLAG_ENABLE_VS_MAPPING_MASK) != 0u;
  let baseCurrentPositionM = select(input.positionM, currentMapped.worldPositionM, enableVsHeightMapping);
  let basePreviousPositionM = select(input.previousPositionM, previousMapped.worldPositionM, enableVsHeightMapping);

  // 2. Water_Material Exp[64, 67, 68] & WaveVelocityMask Exp[10] material parameter controls.
#if WATER_SURFACE_MATERIAL_PARAMETERS == true
  let materialWavesEnabled = material.enableWaves > 0.5;
  let materialVelocityMaskEnabled = material.enableWaveVelocityMask > 0.5;
  let velocityMaskThresholdMps = max(material.velocityToMaskWavesMps, 1.0e-4);
#else
  let materialWavesEnabled = true;
  let materialVelocityMaskEnabled = false;
  let velocityMaskThresholdMps = WATER_WAVE_VELOCITY_MASK_THRESHOLD_MPS;
#endif

  // 3. GerstnerWaveFunctions:358-375, 423-431: loop-external unified depth-attenuated Gerstner waves.
  var currentTimeSeconds = input.timeSeconds;
  var prevTimeSeconds = input.prevTimeSeconds;
  var numWaves = input.waveCount;
  if (hasWaveBody) {
    let waveBody = waterBodyData[waveBodyIndex];
    currentTimeSeconds = waveBody.timeAndMask.x;
    prevTimeSeconds = waveBody.timeAndMask.y;
    numWaves = u32(max(waveBody.header.z, 0));
  }

  let hasWaves = materialWavesEnabled && numWaves > 0u;
  var currentDisplacementM = vec3<f32>(0.0);
  var previousDisplacementM = vec3<f32>(0.0);
  var currentNormalYUp = input.normalYUp;
  var previousNormalYUp = input.normalYUp;
  var waterMask = 1.0;
  var currentCrestFields = vec2<f32>(0.0);

  if (hasWaves) {
    let currentWaves = evaluateWaterWavesForward(
      waveBodyIndex,
      input.positionM.xz,
      currentMapped.waterDepthM,
      currentTimeSeconds,
    );
    currentCrestFields = latestWaterWaveCrestFields();
    // Exact previous-frame wave evaluation at prevTimeSeconds for TAA / TSR motion vectors.
    let previousWaves = evaluateWaterWavesForward(
      waveBodyIndex,
      input.previousPositionM.xz,
      previousMapped.waterDepthM,
      prevTimeSeconds,
    );
    currentDisplacementM = currentWaves.displacement;
    previousDisplacementM = previousWaves.displacement;
    currentNormalYUp = currentWaves.normal;
    previousNormalYUp = previousWaves.normal;
    waterMask = currentWaves.attenuation;

    // 4. WaveVelocityMask Exp[5, 6] (River->Lake / River->Ocean transitions):
    // Linearly masks wave WPO -> 0 and WaveNormal -> (0, 1, 0) without re-normalization as river speed reaches velocityToMaskWavesMps (1.0 m/s).
    // Apply uniformly on WaterInfo-backed QuadTree vertices where decoded flow velocity is non-zero so shared
    // transition <-> ocean/lake tile edges evaluate identical 3D WPO (open lake/ocean has exact 0 flow and skips).
    let usesSharedWaterInfoFlow = (input.waterInfoEncoding & 1u) != 0u;
    let isTransition =
      materialVelocityMaskEnabled ||
      usesSharedWaterInfoFlow ||
      (waveBodyIndex != bodyIndex) ||
      (input.displacementMode == 1u);
    if (isTransition) {
      let flowVelocityXZ = waterBodyVelocity(bodyIndex, input.positionM.xz, input.vertexFlowMPerSec);
      let flowSpeedMps = length(flowVelocityXZ);
      if (flowSpeedMps > 1.0e-4) {
        let velocityMaskAlpha = clamp(flowSpeedMps / velocityMaskThresholdMps, 0.0, 1.0);
        let upNormalYUp = vec3<f32>(0.0, 1.0, 0.0);
        currentDisplacementM = mix(currentDisplacementM, vec3<f32>(0.0), velocityMaskAlpha);
        previousDisplacementM = mix(previousDisplacementM, vec3<f32>(0.0), velocityMaskAlpha);
        currentNormalYUp = mix(currentNormalYUp, upNormalYUp, velocityMaskAlpha);
        previousNormalYUp = mix(previousNormalYUp, upNormalYUp, velocityMaskAlpha);
      }
    }
    // Taper Gerstner WPO & geometric normal smoothly across distant camera LODs and the outer WaterZone border
    // where WaterZone meets flat FarMesh, preventing coarse outer QuadTree grazing wave folding.
    let currentBorderFade = waterZoneBorderWaveFade(baseCurrentPositionM.xz);
    let previousBorderFade = waterZoneBorderWaveFade(basePreviousPositionM.xz);
#if WATER_SURFACE_MATERIAL_PARAMETERS == true
    let distantNormalOffsetM = max(material.waterDistantNormalOffsetM, 1.0e-3);
    let distantNormalLengthM = max(material.waterDistantNormalLengthM, 1.0e-3);
    let currentFarFade = max(
      clamp(
        (length(baseCurrentPositionM - input.viewOriginM) - distantNormalOffsetM) / distantNormalLengthM,
        0.0,
        1.0,
      ),
      currentBorderFade,
    );
    let previousFarFade = max(
      clamp(
        (length(basePreviousPositionM - input.viewOriginM) - distantNormalOffsetM) / distantNormalLengthM,
        0.0,
        1.0,
      ),
      previousBorderFade,
    );
#else
    let currentFarFade = currentBorderFade;
    let previousFarFade = previousBorderFade;
#endif
    if (currentFarFade > 0.0 || previousFarFade > 0.0) {
      let farUpNormalYUp = vec3<f32>(0.0, 1.0, 0.0);
      currentDisplacementM = currentDisplacementM * (1.0 - currentFarFade);
      previousDisplacementM = previousDisplacementM * (1.0 - previousFarFade);
      currentNormalYUp = normalize(mix(currentNormalYUp, farUpNormalYUp, currentFarFade));
      previousNormalYUp = normalize(mix(previousNormalYUp, farUpNormalYUp, previousFarFade));
    }
  }

  // 5. SampleFluidSimulation Exp[20, 38, 54, 182, 191, 205] & MF_SampleInteractiveSim Exp[6, 16, 29]:
  // ShallowWater heightfield vertical WPO displacement clamped to [-10.24 m, +10.24 m] and border-feathered.
#if WATER_FLUID_SIMULATION == true
  if (waterFluidActive(bodyIndex)) {
    let currentFluidSample = waterFluidSample(bodyIndex, baseCurrentPositionM.xz, 0u);
    let previousFluidSample = waterFluidSample(bodyIndex, basePreviousPositionM.xz, 0u);
    currentDisplacementM.y = currentDisplacementM.y + currentFluidSample.b;
    previousDisplacementM.y = previousDisplacementM.y + previousFluidSample.b;
  }
#endif

  recordCurrentVertexCrestFields(currentCrestFields);
  return WaterDeformationOutput(
    baseCurrentPositionM + currentDisplacementM,
    basePreviousPositionM + previousDisplacementM,
    currentNormalYUp,
    previousNormalYUp,
    waterMask,
    waveBodyIndex,
  );
}
