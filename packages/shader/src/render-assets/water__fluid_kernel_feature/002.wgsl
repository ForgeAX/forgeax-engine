
struct FluidStep {
  grid: vec4<f32>,   // xy = centre (world x, z), zw = extent in meters
  shift: vec4<f32>,  // xy = texels the read state lies behind this grid, zw = same for previous
  params: vec4<f32>,
  flags: vec4<f32>,  // x = read state valid, y = previous valid (ripple) or bed valid (shallow), z = impulse count, w = flat rest depth
  p2: vec4<f32>,
  p3: vec4<f32>,
  bed: vec4<f32>,    // xy = bed texture origin (world x, z), zw = 1 / span
  p4: vec4<f32>,
  impulses: array<vec4<f32>, __FX_RTPL_0__>,
  // Per source: [x, z, half x, half z], [cos yaw, sin yaw, 0 source | 1 sink, surface level | depth kept],
  // [velocity x, velocity z, 0 none | 1 add | 2 set, 0].
  sources: array<vec4<f32>, __FX_RTPL_1__>,
  // Per rigid body: [x, z, half x, half z], [underside, top (both relative to the rest surface), 1 = round, 0].
  bodies: array<vec4<f32>, __FX_RTPL_2__>,
  tail: vec4<f32>,   // x = body count, y = body column stiffness
};
@group(0) @binding(0) var<uniform> u: FluidStep;
