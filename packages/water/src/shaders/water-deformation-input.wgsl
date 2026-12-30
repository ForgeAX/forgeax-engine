// SI-metric (m, m/s) ForgeaX RH Y-up vertex flow decoding and WaterDeformationInput assembly.
#define_import_path forgeax_material::water_deformation_input

#import forgeax_material::water_deformation_v1::{WaterDeformationInput}
#import forgeax_material::water_waves::{waterBodyData}

const WATER_DEFORMATION_TWO_PI: f32 = 6.283185307179586;
// Default maximum representable horizontal river flow speed in SI meters per second.
const WATER_DEFAULT_MAX_FLOW_VELOCITY_MPS: f32 = 10.24;

// Unpacks normalized [0, 1] polar flow from river vertex color (R = speed / maxVelocity, G = angle / 2*PI)
// into a world-space horizontal XZ vector scaled by normalized speed in [0, 1],
// paired with body-geometry.ts:computeRiverFlowColor.
fn waterVertexFlowXZ(color: vec4<f32>, localToWorld: mat4x4<f32>) -> vec2<f32> {
  let normalizedSpeed = clamp(color.r, 0.0, 1.0);
  if (normalizedSpeed <= 0.0) {
    return vec2<f32>(0.0);
  }
  let angle = color.g * WATER_DEFORMATION_TWO_PI;
  let localFlowDir = vec3<f32>(cos(angle), 0.0, sin(angle));
  let worldFlowDir = (localToWorld * vec4<f32>(localFlowDir, 0.0)).xz;
  let worldDirLen = length(worldFlowDir);
  let unitWorldDir = select(localFlowDir.xz, worldFlowDir / worldDirLen, worldDirLen > 1.0e-6);
  return unitWorldDir * normalizedSpeed;
}

// Scales normalized [0, 1] horizontal flow vector to SI meters per second (m/s).
fn waterVertexFlowMPerSec(normalizedFlowXZ: vec2<f32>) -> vec2<f32> {
  return normalizedFlowXZ * WATER_DEFAULT_MAX_FLOW_VELOCITY_MPS;
}

// ABI-1 (cook.ts:1061-1071 & packages/types/src/material/deformation.ts:9-25):
// Constructs the 15-field WaterDeformationInput record from tile/mesh vertex attributes and GPU WaterBodyData.
fn waterDeformationInput(
  bodyRenderIndex: u32,
  waveBodyRenderIndex: u32,
  positionM: vec3<f32>,
  previousPositionM: vec3<f32>,
  normalYUp: vec3<f32>,
  viewOriginM: vec3<f32>,
  waveRelativeXZ: vec2<f32>,
  displacementMode: u32,
  vertexFlowMPerSec: vec2<f32>,
) -> WaterDeformationInput {
  let bodyCount = arrayLength(&waterBodyData);
  let resolvedWaveBodyIndex = select(bodyRenderIndex, waveBodyRenderIndex, waveBodyRenderIndex != 0u);

  var timeSeconds = 0.0;
  var prevTimeSeconds = 0.0;
  var waterInfoSlice = 0u;
  var waterInfoEncoding = 0u;
  var waveFirst = 0u;
  var waveCount = 0u;
  var scaledVertexFlowMps = vertexFlowMPerSec;

  if (bodyCount > 0u && bodyRenderIndex < bodyCount) {
    let body = waterBodyData[bodyRenderIndex];
    waterInfoSlice = u32(max(body.header.x, 0));
    waterInfoEncoding = u32(max(body.header.w, 0));
    if (body.depthsAndHeight.w > 0.0) {
      scaledVertexFlowMps = vertexFlowMPerSec * (body.depthsAndHeight.w / WATER_DEFAULT_MAX_FLOW_VELOCITY_MPS);
    }
  }
  if (bodyCount > 0u && resolvedWaveBodyIndex < bodyCount) {
    let waveBody = waterBodyData[resolvedWaveBodyIndex];
    timeSeconds = waveBody.timeAndMask.x;
    prevTimeSeconds = waveBody.timeAndMask.y;
    waveFirst = u32(max(waveBody.header.y, 0));
    waveCount = u32(max(waveBody.header.z, 0));
  }

  return WaterDeformationInput(
    positionM,
    previousPositionM,
    normalYUp,
    viewOriginM,
    waveRelativeXZ,
    scaledVertexFlowMps,
    timeSeconds,
    prevTimeSeconds,
    bodyRenderIndex,
    resolvedWaveBodyIndex,
    waterInfoSlice,
    waterInfoEncoding,
    waveFirst,
    waveCount,
    displacementMode,
  );
}
