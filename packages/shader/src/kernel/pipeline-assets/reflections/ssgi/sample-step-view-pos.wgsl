
struct SsgiDepthSample {
  valid: bool,
  view_pos: vec3<f32>,
  raw_depth: f32,
  from_hzb: bool,
};

fn sample_step_view_pos(
  sample_uv: vec2<f32>,
  stride_px: f32,
  dims: vec2<i32>,
) -> SsgiDepthSample {
  let _unused_stride = stride_px;
  let d = sample_depth_uv(sample_uv, dims);
  if (is_sky_depth(d)) {
    return SsgiDepthSample(false, vec3<f32>(0.0), d, false);
  }
  return SsgiDepthSample(true, reconstruct_view_pos(sample_uv, d), d, false);
}
