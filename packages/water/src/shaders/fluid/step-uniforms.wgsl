// Pure 1:1 SI-metric (m, m/s, m/s^2, s) & ForgeaX RH Y-up substep uniform layout for
//  shallow-water body solver (SimStage[3..10]) & AShallowWaterRiver.
const SW_MAX_COLLIDERS: u32 = 12u;
const SW_MAX_IMPACTS: u32 = 16u;
const SW_MAX_SOURCES: u32 = 8u;

struct FluidStepUniforms {
  // xy = current grid center in world XZ (m), zw = grid extent in world XZ (m)
  grid: vec4<f32>,
  // xy = previous grid center in world XZ (m), zw = MovingWindow_ShiftGrids unit-space shift (newCenter - prevCenter) / extent
  prevGridAndShift: vec4<f32>,
  // x = SimDt (s), y = dx (m), z = DtOverDx (s/m), w = Gravity (9.80 m/s^2)
  simCore: vec4<f32>,
  // x = passStage (0 = PreSim+Advect, 1 = Momentum+Depth), y = stateValid (>0.5), z = useWaterInfo (>0.5), w = referenceWaterY (m)
  simFlags: vec4<f32>,
  // xy = WaterZone center in world XZ (m), zw = 1 / WaterZone extent in world XZ (m^-1)
  zoneBounds: vec4<f32>,
  // xy = WaterZone unit right axis XZ, zw = WaterZone unit forward axis XZ
  zoneAxes: vec4<f32>,
  // x = groundMinY (m), y = waterYMin (m), z = waterYMax (m), w = flatRestDepth (m)
  zoneHeights: vec4<f32>,
  // x = Manning Friction (0.1 m^(1/3)), y = VelocityDissipation (0.999), z = MaxVelocity (20.0 m/s), w = MaxDepth (100.0 m)
  physicsParams: vec4<f32>,
  // x = IntegrationDepthMax (2.0 m/s), y = FadeOutShallowStart (0.1), z = FadeOutShallowSpeed (0.05 m/s), w = UnitSpaceFalloffStart (0.499)
  depthParams: vec4<f32>,
  // x = FoamStrength (0.05), y = FoamDamping (0.75), z = FoamHeightOffset (0.01 m), w = SecondsUntilDestroyed (s)
  foamAndFade: vec4<f32>,
  // x = SDFSoftCollisionFalloff (0.30 m), y = MinColliderRelSpeed (0.30 m/s), z = ImpactSoftFalloffRatio (0.80), w = FlowVelocityForceGain (3.0)
  collisionParams: vec4<f32>,
  // x = colliderCount, y = impactCount, z = sourceCount, w = borderWidthCells (2.0)
  counts: vec4<f32>,
  // 12 rigid colliders * 4 vec4:
  // [4*i+0] = (posX, posY, posZ, shapeKind: 0=Sphere, 1=Capsule, 2=Box)
  // [4*i+1] = (radiusOrHalfX, halfHeightOrHalfY, halfZ, weight)
  // [4*i+2] = (quatX, quatY, quatZ, quatW)
  // [4*i+3] = (velX, velY, velZ, reserved)
  colliders: array<vec4<f32>, 48>,
  // 16 NDC impacts / impulse spheres * 2 vec4:
  // [2*i+0] = (posX, posY, posZ, radiusM)
  // [2*i+1] = (velX, velY, velZ, foamBoost)
  impacts: array<vec4<f32>, 32>,
  // 8 AShallowWaterRiver source/sink boxes * 3 vec4:
  // [3*i+0] = (centerX, centerZ, halfWidthM, halfLengthM)
  // [3*i+1] = (cosYaw, sinYaw, kind_0source_1sink, depthM_or_drainKeep)
  // [3*i+2] = (velX, velZ, velMode_0none_1add_2set, reserved)
  sources: array<vec4<f32>, 24>,
};

@group(0) @binding(0) var<uniform> u: FluidStepUniforms;
