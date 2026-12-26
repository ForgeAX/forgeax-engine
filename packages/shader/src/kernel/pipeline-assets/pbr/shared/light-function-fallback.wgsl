fn kernel_light_in_range(light_index: u32, light: SceneLightGpu, world_pos: vec3<f32>) -> bool {
  return true;
}
fn kernel_light_is_deferred_screen_space(light_index: u32) -> bool {
  return false;
}
fn kernel_light_modifiers_only(light_index: u32, light: SceneLightGpu, world_pos: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(1.0);
}
fn kernel_light_modulation(light_index: u32, light: SceneLightGpu, world_pos: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(1.0);
}
fn kernel_cloud_shadow(to_light: vec3<f32>, world_pos: vec3<f32>) -> f32 {
  return 1.0;
}
fn kernel_light_function_uv(light_index: u32, uv: vec2<f32>) -> vec3<f32> {
  return vec3<f32>(1.0);
}