#define_import_path forgeax_material::water_deformation_default
#import forgeax_material::water_deformation_v1::{WaterDeformationInput, WaterDeformationOutput}
#import forgeax_material::water_waves::{waterBodyData, waterHeightMappingVS, waterWaveDepthAt, waterBodyVelocity, evaluateWaterWavesForward, waterWrappedPhase}
#if WATER_OCEAN_PATCH == true
#import forgeax_material::water_advanced_sampling::{oceanPatchSample, oceanPatchPreviousSample}
#endif
#if WATER_TRANSITION_AVAILABLE == true
#import forgeax_material::parameters::{material}
#endif

fn waterWaveDeformation(input: WaterDeformationInput, current: vec3<f32>, previous: vec3<f32>, currentNormal: vec3<f32>, previousNormal: vec3<f32>, waveWeight: vec2<f32>) -> WaterDeformationOutput {
  let depth = waterWaveDepthAt(input.bodyRenderIndex, input.positionM.xz, vec3<f32>(0.0));
  let currentWave = evaluateWaterWavesForward(input.waveBodyRenderIndex, input.waveRelativeXZ, select(0.0, depth.x, depth.y > 0.5), input.timeSeconds);
  let previousDepth = waterWaveDepthAt(input.bodyRenderIndex, input.previousPositionM.xz, vec3<f32>(0.0));
  let previousPhase = waterWrappedPhase(input.waveBodyRenderIndex, input.waveRelativeXZ + input.previousPositionM.xz - input.positionM.xz);
  let previousWave = evaluateWaterWavesForward(input.waveBodyRenderIndex, previousPhase, select(0.0, previousDepth.x, previousDepth.y > 0.5), input.prevTimeSeconds);
  let up = vec3<f32>(0.0, 1.0, 0.0);
  let currentCombinedNormal = normalize(currentNormal + (currentWave.normal - up) * waveWeight.x);
  let previousCombinedNormal = normalize(previousNormal + (previousWave.normal - up) * waveWeight.y);
  return WaterDeformationOutput(current + currentWave.displacement * waveWeight.x,
    previous + previousWave.displacement * waveWeight.y,
    currentCombinedNormal,previousCombinedNormal,1.0,input.bodyRenderIndex);
}

#if WATER_TRANSITION_AVAILABLE == true
fn waterTransitionDeformation(input: WaterDeformationInput, current: vec3<f32>, previous: vec3<f32>, currentNormal: vec3<f32>, previousNormal: vec3<f32>, waveWeight: vec2<f32>) -> WaterDeformationOutput {
  let velocity = waterBodyVelocity(input.bodyRenderIndex, input.positionM.xz, input.vertexFlowMPerSec);
  let previousVelocity = waterBodyVelocity(input.bodyRenderIndex, input.previousPositionM.xz, input.vertexFlowMPerSec);
  let velocityMask = clamp(vec2<f32>(length(velocity), length(previousVelocity)) / material.waveVelocityMaskThresholdMPerSec, vec2<f32>(0.0), vec2<f32>(1.0));
  return waterWaveDeformation(input, current, previous, currentNormal, previousNormal, waveWeight * (vec2<f32>(1.0) - velocityMask));
}
#endif

fn deform_water_vertex(input: WaterDeformationInput) -> WaterDeformationOutput {
  if (input.displacementMode != 0u) {
    return WaterDeformationOutput(input.positionM, input.previousPositionM, input.normalYUp, input.normalYUp, 1.0, input.bodyRenderIndex);
  }
  var current = input.positionM;
  var previous = input.previousPositionM;
  var currentNormal = input.normalYUp;
  var previousNormal = input.normalYUp;
  var waveWeight = vec2<f32>(1.0);
#if WATER_HEIGHT_MAPPING_AVAILABLE == true
  current = waterHeightMappingVS(input.bodyRenderIndex, current, vec3<f32>(0.0)).worldPositionM;
  previous = waterHeightMappingVS(input.bodyRenderIndex, previous, vec3<f32>(0.0)).worldPositionM;
#endif
  #if WATER_OCEAN_PATCH == true
  #if WATER_OCEAN_DISPLACEMENT == true
  let oceanCurrent=oceanPatchSample(current.xz);
  let oceanPrevious=oceanPatchPreviousSample(previous.xz);
  current.y+=oceanCurrent.a*waveWeight.x;
  previous.y+=oceanPrevious.a*waveWeight.y;
  currentNormal=normalize(mix(currentNormal,oceanCurrent.xzy,waveWeight.x));
  previousNormal=normalize(mix(previousNormal,oceanPrevious.xzy,waveWeight.y));
  #endif
  #endif
  var deformation=WaterDeformationOutput(current,previous,currentNormal,previousNormal,1.0,input.bodyRenderIndex);
#if WATER_ENABLE_WAVES == true
  deformation=waterWaveDeformation(input, current, previous, currentNormal, previousNormal, waveWeight);
#else
#if WATER_TRANSITION_AVAILABLE == true
  deformation=waterTransitionDeformation(input, current, previous, currentNormal, previousNormal, waveWeight);
#endif
#endif
  return deformation;
}
