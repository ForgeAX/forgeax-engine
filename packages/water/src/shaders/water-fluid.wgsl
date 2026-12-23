// SI-metric (m, m/s) & ForgeaX RH Y-up implementation of ShallowWater surface sampling:
// - ABI-3 Resource Contract: packages/shader-compiler/src/material/resource-contract.ts:47-61
//   (@group(1) @binding(13) fluidTexture, @binding(18) simDescriptor, @binding(19..22) optional VelocityRT / BakedSim)
#define_import_path forgeax_material::water_fluid

// SampleFluidSimulation (@ 0x20dcd): MaxFluidDisplacement = 1024.0 cm -> 10.24 m
const WATER_FLUID_MAX_DISPLACEMENT_M: f32 = 10.24;
// SampleFluidSimulation (@ 0x52b, 0x1326, 0xffb0, 0x1de64): BoxMask-2D Edge Falloff = 100.0 cm -> 1.00 m
const WATER_FLUID_BOX_EDGE_FALLOFF_M: f32 = 1.0;
// shallow-water body solver (SimStage[3, 4, 11]): BorderWidth = 2 collider cells at grid perimeter
const WATER_FLUID_BORDER_FEATHER_CELLS: f32 = 2.0;

struct WaterSimDescriptor {
  // xy = moving shallow-water grid center in world XZ (m), zw = grid extent in world XZ (m)
  fluidGrid: vec4<f32>,
  // x = OceanFFT tiling domain size in meters (default 1.50 m), y = active flag (> 0.5),
  // z = optional normalDomainSizeM override (> 0.0), w = normal strength multiplier
  oceanMeta: vec4<f32>,
};

@group(1) @binding(18) var<uniform> waterSimDescriptor: WaterSimDescriptor;

#if WATER_FLUID_SIMULATION == true
@group(1) @binding(13) var waterFluidTexture: texture_2d<f32>;
#endif

#if WATER_FLUID_VELOCITY_BINDING == true
@group(1) @binding(19) var waterFluidVelocityTexture: texture_2d<f32>;
@group(1) @binding(20) var waterFluidVelocitySampler: sampler;
#endif

#if WATER_BAKED_SIMULATION == true
@group(1) @binding(21) var waterBakedSimTexture: texture_2d<f32>;
@group(1) @binding(22) var waterBakedSimSampler: sampler;
#endif

fn sanitizeFluidSample(raw: vec4<f32>) -> vec4<f32> {
  let nx = select(0.0, clamp(raw.x, -1.0, 1.0), raw.x == raw.x);
  let nz = select(0.0, clamp(raw.y, -1.0, 1.0), raw.y == raw.y);
  let heightM = select(
    0.0,
    clamp(raw.z, -WATER_FLUID_MAX_DISPLACEMENT_M, WATER_FLUID_MAX_DISPLACEMENT_M),
    raw.z == raw.z,
  );
  let foam = select(0.0, clamp(raw.w, 0.0, 1.0), raw.w == raw.w);
  return vec4<f32>(nx, nz, heightM, foam);
}

fn bilinearLoadClampedFluid(tex: texture_2d<f32>, uv: vec2<f32>) -> vec4<f32> {
  let dimsU = max(textureDimensions(tex, 0), vec2<u32>(1u, 1u));
  let dimsF = vec2<f32>(dimsU);
  let maxCoord = vec2<i32>(dimsU) - vec2<i32>(1, 1);

  let texelCoord = uv * dimsF - vec2<f32>(0.5, 0.5);
  let baseCoord = vec2<i32>(floor(texelCoord));
  let fracWeight = fract(texelCoord);

  let coordNW = clamp(baseCoord, vec2<i32>(0, 0), maxCoord);
  let coordNE = clamp(baseCoord + vec2<i32>(1, 0), vec2<i32>(0, 0), maxCoord);
  let coordSW = clamp(baseCoord + vec2<i32>(0, 1), vec2<i32>(0, 0), maxCoord);
  let coordSE = clamp(baseCoord + vec2<i32>(1, 1), vec2<i32>(0, 0), maxCoord);

  let sampleNW = textureLoad(tex, coordNW, 0);
  let sampleNE = textureLoad(tex, coordNE, 0);
  let sampleSW = textureLoad(tex, coordSW, 0);
  let sampleSE = textureLoad(tex, coordSE, 0);

  return mix(mix(sampleNW, sampleNE, fracWeight.x), mix(sampleSW, sampleSE, fracWeight.x), fracWeight.y);
}

fn computeFluidUnitSpaceUv(positionXZ: vec2<f32>) -> vec2<f32> {
  let gridExtentXZ = max(waterSimDescriptor.fluidGrid.zw, vec2<f32>(1.0e-5, 1.0e-5));
  return (positionXZ - waterSimDescriptor.fluidGrid.xy) / gridExtentXZ + vec2<f32>(0.5, 0.5);
}

#if WATER_FLUID_SIMULATION == true
fn waterFluidActive(bodyIndex: u32) -> bool {
  _ = bodyIndex;
  return waterSimDescriptor.fluidGrid.z > 0.0 && waterSimDescriptor.fluidGrid.w > 0.0;
}

// Samples NormalAndHeight / Velocity / BakedSim fields in ForgeaX RH Y-up SI meters:
// - field == 0u (NormalAndHeight): returns (Normal.x, Normal.z, Height_m, Foam)
// - field == 1u (VelocityRT when bound): returns (Velocity.x, Velocity.z, 0.0, 0.0) in m/s
// - field == 2u (BakedWaterSim when bound): returns (HeightOffset_m, Depth_m, Velocity.x, Velocity.z)
fn waterFluidSample(bodyIndex: u32, positionXZ: vec2<f32>, field: u32) -> vec4<f32> {
  if (!waterFluidActive(bodyIndex)) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }

  let uv = computeFluidUnitSpaceUv(positionXZ);
  if (uv.x <= 0.0 || uv.x >= 1.0 || uv.y <= 0.0 || uv.y >= 1.0) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }

#if WATER_FLUID_VELOCITY_BINDING == true
  if (field == 1u) {
    let velSample = textureSampleLevel(waterFluidVelocityTexture, waterFluidVelocitySampler, uv, 0.0);
    return vec4<f32>(velSample.xy, 0.0, 0.0);
  }
#endif

#if WATER_BAKED_SIMULATION == true
  if (field == 2u) {
    return textureSampleLevel(waterBakedSimTexture, waterBakedSimSampler, uv, 0.0);
  }
#endif

  if (field != 0u) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }

  let dimsU = max(textureDimensions(waterFluidTexture, 0), vec2<u32>(1u, 1u));
  let dimsF = vec2<f32>(dimsU);
  let gridExtentXZ = max(waterSimDescriptor.fluidGrid.zw, vec2<f32>(1.0e-4, 1.0e-4));
  let halfBoundsXZ = 0.5 * gridExtentXZ;
  let borderPadXZ = WATER_FLUID_BORDER_FEATHER_CELLS * (gridExtentXZ / dimsF);
  let activeHalfBoundsXZ = max(halfBoundsXZ - borderPadXZ, vec2<f32>(1.0e-4, 1.0e-4));
  let falloffWidthXZ = min(
    vec2<f32>(WATER_FLUID_BOX_EDGE_FALLOFF_M, WATER_FLUID_BOX_EDGE_FALLOFF_M),
    0.5 * activeHalfBoundsXZ,
  );
  let distFromCenterXZ = abs(positionXZ - waterSimDescriptor.fluidGrid.xy);
  let boxRampXZ = clamp(
    (activeHalfBoundsXZ - distFromCenterXZ) / max(falloffWidthXZ, vec2<f32>(1.0e-4, 1.0e-4)),
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 1.0),
  );
  let smoothMaskXZ = smoothstep(vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0), boxRampXZ);
  let borderFade = smoothMaskXZ.x * smoothMaskXZ.y;
  if (borderFade <= 0.0) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }

  let loaded = sanitizeFluidSample(bilinearLoadClampedFluid(waterFluidTexture, uv));
  return loaded * borderFade;
}
#else
fn waterFluidActive(bodyIndex: u32) -> bool {
  _ = bodyIndex;
  return false;
}

fn waterFluidSample(bodyIndex: u32, positionXZ: vec2<f32>, field: u32) -> vec4<f32> {
  _ = bodyIndex;
  _ = positionXZ;
  _ = field;
  return vec4<f32>(0.0, 0.0, 0.0, 0.0);
}
#endif
