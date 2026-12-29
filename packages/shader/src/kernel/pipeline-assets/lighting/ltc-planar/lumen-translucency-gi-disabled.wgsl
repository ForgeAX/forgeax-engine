
fn kernel_sample_lumen_translucency_gi(
  _world_pos: vec3<f32>,
  _world_normal: vec3<f32>,
  _cam_pos: vec3<f32>,
) -> vec4<f32> {
  return vec4<f32>(0.0);
}
fn kernel_lumen_refl_max_roughness() -> f32 {
  return 0.4;
}
fn kernel_lumen_refl_enabled() -> bool {
  return false;
}

fn kernel_sample_lumen_translucency_rc_refl(
  _world_pos: vec3<f32>,
  _cam_pos: vec3<f32>,
  _refl_dir: vec3<f32>,
  _roughness: f32,
) -> vec4<f32> {
  return vec4<f32>(0.0);
}
