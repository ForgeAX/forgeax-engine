
struct FluidField {
  params: vec4<f32>, // x = state valid, yz = slope per elevation difference two texels apart (x, z), w = dry depth
  grid: vec4<f32>,   // xy = centre (world x, z), zw = extent in meters
  bed: vec4<f32>,    // xy = bed texture origin (world x, z), zw = 1 / span
  flags: vec4<f32>,  // x = bed valid, y = flat rest depth, z = bed level offset
};
@group(0) @binding(0) var<uniform> u: FluidField;
@group(0) @binding(1) var t_state: texture_2d<f32>;
