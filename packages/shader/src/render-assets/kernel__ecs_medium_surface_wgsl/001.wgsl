
@group(1) @binding(__FX_RTPL_0__) var t_opaque_depth: texture_depth_2d;
@group(1) @binding(__FX_RTPL_1__) var<storage, read> s_dyn_records: array<u32>;
struct MediumFrameUniform {
  inv_view_proj: mat4x4<f32>,
  // x: frameTime, y: isOrtho (0 or 1), z: viewportWidth, w: viewportHeight
  frame_meta: vec4<f32>,
  // x: defaultRangeStart, y: defaultRangeCount, z: defaultInstanceIndex, w: hasDynamicInput
  range_meta: vec4<u32>,
};
@group(1) @binding(__FX_RTPL_2__) var<uniform> u_medium_frame: MediumFrameUniform;
@group(1) @binding(__FX_RTPL_3__) var<storage, read> s_dyn_ranges: array<vec4<u32>>;
@group(1) @binding(__FX_RTPL_4__) var planarReflectionTexture: texture_2d<f32>;
@group(1) @binding(__FX_RTPL_5__) var<uniform> planarReflection: PlanarReflectionUniform;
