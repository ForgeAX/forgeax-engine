
fn sample_point_shadow_pcf(
  _cube_layer: u32,
  _light_pos: vec3<f32>,
  _near_z: f32,
  _far_z: f32,
  _world_pos: vec3<f32>,
  _n: vec3<f32>,
  _depth_bias: f32,
  _normal_bias: f32,
  _pixel_xy: vec2<f32>,
) -> f32 {
  return 1.0;
}
