
#ifndef MOTION_BLUR_CONSTANTS
const MOTION_BLUR_MAX_OBJECTS: u32 = 32u;
const MOTION_BLUR_TILE_MASK_VEC4_COUNT: u32 = 64u;
#endif

struct MotionBlurUniform {
  inv_curr_vp: mat4x4<f32>,
  prev_vp: mat4x4<f32>,
  // x: velocityScale, y: maxRadiusPx, z: sampleCount, w: cameraMoving (0.0 or 1.0)
  params: vec4<f32>,
  // xy: size, zw: invSize
  screen: vec4<f32>,
  // (minU, minV, maxU, maxV) in [0..1] screen UV
  obj_bounds: array<vec4<f32>, MOTION_BLUR_MAX_OBJECTS>,
  // (velU, velV, depthMin, depthMax)
  obj_vel_depth: array<vec4<f32>, MOTION_BLUR_MAX_OBJECTS>,
  // 16x16 screen tile classification bitmasks (1 bit per dynamic object, 64 x vec4<u32> = 256 tiles)
  tile_masks: array<vec4<u32>, MOTION_BLUR_TILE_MASK_VEC4_COUNT>,
  // Perspective Reverse-Z (finite & infinite): x = p14, y = p10, z = 0.0
  // Orthographic Reverse-Z: x = near, y = far, z = 1.0
  depth_params: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}
