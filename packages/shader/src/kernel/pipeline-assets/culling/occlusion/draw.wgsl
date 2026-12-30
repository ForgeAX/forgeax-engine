
struct Cull {
  // The view-projection the pyramid's depth was drawn with.
  view_proj: mat4x4<f32>,
  // x: verdict width, y: verdict capacity in slots
  verdict: vec4<f32>,
};
struct Aabb { lo: vec4<f32>, hi: vec4<f32> };
struct Bounds {
  // x: candidate slot base, y: candidate slot count, z: rows held,
  // w: argument record that counts rejected rows (0xffffffff: none)
  header: vec4<u32>,
  rows: array<Aabb>,
};
@group(0) @binding(0) var<uniform> u: Cull;
@group(0) @binding(1) var t_pyramid: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> s_bounds: Bounds;
@group(0) @binding(3) var<storage, read> s_rows: array<u32>;
#ifdef OCCLUSION_RETEST
@group(0) @binding(4) var t_first: texture_2d<f32>;
#else
@group(0) @binding(4) var t_verdict: texture_storage_2d<rgba8unorm, write>;
#endif
