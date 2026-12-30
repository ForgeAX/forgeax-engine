// Post-simulation normal/elevation extraction uniform layout for the shallow-water solver & river bake.
const SW_FIELD_MAX_COLLIDERS: u32 = 12u;
const SW_FIELD_MAX_IMPACTS: u32 = 16u;

struct FluidFieldUniforms {
  // x = stateValid (>0.5), y = dxX_m, z = dxZ_m, w = useWaterInfo (>0.5)
  params: vec4<f32>,
  // xy = grid center in world XZ (m), zw = grid extent in world XZ (m)
  grid: vec4<f32>,
  // xy = WaterZone center in world XZ (m), zw = 1 / WaterZone extent in world XZ (m^-1)
  zoneBounds: vec4<f32>,
  // xy = WaterZone unit right axis XZ, zw = WaterZone unit forward axis XZ
  zoneAxes: vec4<f32>,
  // x = groundMinY (m), y = waterYMin (m), z = waterYMax (m), w = flatRestDepth (m)
  zoneHeights: vec4<f32>,
  // x = referenceWaterY (m), y = smoothingHeightCutoff (0.50 m), z = maxFluidDisplacement (10.24 m), w = outputMode (0 = NormalAndHeight, 1 = VelocityRT)
  postSim: vec4<f32>,
  // x = SDFSoftCollisionFalloff (0.30 m), y = MinColliderRelSpeed (0.30 m/s), z = ImpactSoftFalloffRatio (0.80), w = MaxVelocity (20.0 m/s)
  collisionParams: vec4<f32>,
  // x = colliderCount, y = impactCount, z = reserved, w = borderWidthCells (2.0)
  counts: vec4<f32>,
  // 12 rigid colliders * 4 vec4
  colliders: array<vec4<f32>, 48>,
  // 16 transient impact / impulse spheres * 2 vec4
  impacts: array<vec4<f32>, 32>,
};

@group(0) @binding(0) var<uniform> u: FluidFieldUniforms;
@group(0) @binding(1) var t_state: texture_2d<f32>;
