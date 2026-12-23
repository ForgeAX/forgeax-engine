// Pure 1:1 SI-metric (m, m/s) & ForgeaX RH Y-up WaterInfoTexture decoder:
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterUtils.cpp (MaxFlowVelocity = 10.24 m/s)
// - Engine/Plugins/Experimental/WaterAdvanced/Source/WaterAdvanced/Private/ShallowWaterSubsystem.cpp (lines 1293-1406)

const SW_WATER_INFO_MAX_FLOW_MPS: f32 = 10.24;
const SW_WATER_INFO_UNMAPPED_BELOW_GROUND_M: f32 = 2.56;

struct FluidBedSample {
  // Relative bed elevation b = groundY - waterSurfaceY (m); b < 0 in wet water, b > 0 on dry land above water
  bottomContourM: f32,
  // Equilibrium rest water column depth max(0, -bottomContourM) in meters
  restDepthM: f32,
  // Reference water surface elevation Y in world meters
  waterSurfaceYM: f32,
  // Horizontal flow velocity (vx, vz) in m/s decoded from WaterInfoTexture.rg
  flowVelocityXZ: vec2<f32>,
};

struct FluidBedTexelDecoded {
  groundYM: f32,
  waterYM: f32,
  flowXZ: vec2<f32>,
  isWet: bool,
};

fn decodeFluidBedTexel(
  sample: vec4<f32>,
  groundMinYM: f32,
  groundSpanM: f32,
  waterYMinM: f32,
  waterSpanM: f32,
) -> FluidBedTexelDecoded {
  // WaterDataFunctions:182-190: GroundZ = GroundZMin + Alpha * (WaterZMax - GroundZMin)
  let groundYM = groundMinYM + clamp(sample.a, 0.0, 1.0) * groundSpanM;
  // WaterDataFunctions:192-203: WaterZNormalized <= 0 -> GroundZ - 256 cm (2.56 m)
  let mapped = sample.b > 1.0e-5;
  let waterYM = select(
    groundYM - SW_WATER_INFO_UNMAPPED_BELOW_GROUND_M,
    waterYMinM + clamp(sample.b, 0.0, 1.0) * waterSpanM,
    mapped,
  );
  // WaterInfoFinalize:48-65 writes RG = (0, 0) on unmapped dry land, rim (WaterZ == GroundZ),
  // and underground dilation bands (WaterZ < GroundZ). Only genuinely wet texels carry valid RG flow.
  let isWet =
    mapped &&
    (waterYM > groundYM + 1.0e-4) &&
    (sample.r > 1.0e-4 || sample.g > 1.0e-4);
  // WaterDataFunctions:209-213: Flow = (RG * 2 - 1) * MaxFlowVelocity (10.24 m/s)
  let decodedFlow = (clamp(sample.rg, vec2<f32>(0.0), vec2<f32>(1.0)) * 2.0 - vec2<f32>(1.0)) *
    SW_WATER_INFO_MAX_FLOW_MPS;
  let flowXZ = select(vec2<f32>(0.0, 0.0), decodedFlow, isWet);
  return FluidBedTexelDecoded(groundYM, waterYM, flowXZ, isWet);
}

fn sampleFluidBedInfo(
  worldXZ: vec2<f32>,
  useWaterInfo: bool,
  referenceWaterYM: f32,
  zoneCenterAndInvExtent: vec4<f32>,
  zoneAxes: vec4<f32>,
  zoneHeights: vec4<f32>,
) -> FluidBedSample {
  let flatRestDepthM = max(zoneHeights.w, 0.0);
  if (!useWaterInfo) {
    return FluidBedSample(
      -flatRestDepthM,
      flatRestDepthM,
      referenceWaterYM,
      vec2<f32>(0.0, 0.0),
    );
  }

  let relXZ = worldXZ - zoneCenterAndInvExtent.xy;
  let localXZ = vec2<f32>(
    dot(relXZ, zoneAxes.xy),
    dot(relXZ, zoneAxes.zw),
  );
  let uv = localXZ * zoneCenterAndInvExtent.zw + vec2<f32>(0.5, 0.5);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    // Outside WaterZone bounds when useWaterInfo == true: strictly dry unmapped bed (+2.56 m)
    return FluidBedSample(
      SW_WATER_INFO_UNMAPPED_BELOW_GROUND_M,
      0.0,
      referenceWaterYM,
      vec2<f32>(0.0, 0.0),
    );
  }

  let dims = max(vec2<i32>(textureDimensions(t_bed, 0)), vec2<i32>(1, 1));
  let last = dims - vec2<i32>(1, 1);
  let tc = uv * vec2<f32>(dims) - vec2<f32>(0.5, 0.5);
  let p0 = vec2<i32>(floor(tc));
  let f = tc - floor(tc);

  let s00 = textureLoad(t_bed, clamp(p0, vec2<i32>(0, 0), last), 0);
  let s10 = textureLoad(t_bed, clamp(p0 + vec2<i32>(1, 0), vec2<i32>(0, 0), last), 0);
  let s01 = textureLoad(t_bed, clamp(p0 + vec2<i32>(0, 1), vec2<i32>(0, 0), last), 0);
  let s11 = textureLoad(t_bed, clamp(p0 + vec2<i32>(1, 1), vec2<i32>(0, 0), last), 0);

  let groundMinYM = zoneHeights.x;
  let waterYMinM = zoneHeights.y;
  let waterYMaxM = zoneHeights.z;
  let groundSpanM = max(waterYMaxM - groundMinYM, 0.0);
  let waterSpanM = max(waterYMaxM - waterYMinM, 0.0);

  let d00 = decodeFluidBedTexel(s00, groundMinYM, groundSpanM, waterYMinM, waterSpanM);
  let d10 = decodeFluidBedTexel(s10, groundMinYM, groundSpanM, waterYMinM, waterSpanM);
  let d01 = decodeFluidBedTexel(s01, groundMinYM, groundSpanM, waterYMinM, waterSpanM);
  let d11 = decodeFluidBedTexel(s11, groundMinYM, groundSpanM, waterYMinM, waterSpanM);

  let w00 = (1.0 - f.x) * (1.0 - f.y);
  let w10 = f.x * (1.0 - f.y);
  let w01 = (1.0 - f.x) * f.y;
  let w11 = f.x * f.y;

  let groundYM =
    w00 * d00.groundYM + w10 * d10.groundYM + w01 * d01.groundYM + w11 * d11.groundYM;

  let wetW00 = select(0.0, w00, d00.isWet);
  let wetW10 = select(0.0, w10, d10.isWet);
  let wetW01 = select(0.0, w01, d01.isWet);
  let wetW11 = select(0.0, w11, d11.isWet);
  let wetWeightSum = wetW00 + wetW10 + wetW01 + wetW11;

  if (wetWeightSum > 1.0e-6) {
    let invWetWeight = 1.0 / wetWeightSum;
    let wetSurfaceYM =
      (wetW00 * d00.waterYM + wetW10 * d10.waterYM + wetW01 * d01.waterYM + wetW11 * d11.waterYM) *
      invWetWeight;
    let flowVelocityXZ =
      (wetW00 * d00.flowXZ + wetW10 * d10.flowXZ + wetW01 * d01.flowXZ + wetW11 * d11.flowXZ) *
      invWetWeight;
    let bottomContourM = groundYM - wetSurfaceYM;
    let restDepthM = max(0.0, -bottomContourM);
    return FluidBedSample(bottomContourM, restDepthM, wetSurfaceYM, flowVelocityXZ);
  }

  let surfaceRefFallback = referenceWaterYM;
  let bottomContourM = max(
    groundYM - surfaceRefFallback,
    SW_WATER_INFO_UNMAPPED_BELOW_GROUND_M,
  );
  return FluidBedSample(bottomContourM, 0.0, surfaceRefFallback, vec2<f32>(0.0, 0.0));
}
