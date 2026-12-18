
struct PrevObjectTemporalGpu {
  prev_world: mat4x4<f32>,
  bounds_min: vec4<f32>,
  bounds_max: vec4<f32>,
  temporal_meta: vec4<u32>,
};

struct TemporalViewUniform {
  curr_vp: mat4x4<f32>,
  prev_vp: mat4x4<f32>,
  temporal_projection: vec4<f32>,
};
