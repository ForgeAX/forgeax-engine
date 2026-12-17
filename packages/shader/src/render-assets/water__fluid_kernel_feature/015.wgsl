
__FX_RTPL_0__
fn fluid_elevation(p: vec2<i32>, dims: vec2<i32>) -> f32 {
  return textureLoad(t_state, p, 0).r;
}
__FX_RTPL_1__
