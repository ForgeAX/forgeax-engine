
fn fluid_field_eval(p: vec2<i32>, dims: vec2<i32>) -> vec4<f32> {
  if (u.params.x < 0.5) {
    return vec4<f32>(0.0);
  }
  let last = dims - vec2<i32>(1);
  let here = fluid_elevation(p, dims);
  let left = fluid_elevation(clamp(p + vec2<i32>(-1, 0), vec2<i32>(0), last), dims);
  let right = fluid_elevation(clamp(p + vec2<i32>(1, 0), vec2<i32>(0), last), dims);
  let up = fluid_elevation(clamp(p + vec2<i32>(0, -1), vec2<i32>(0), last), dims);
  let down = fluid_elevation(clamp(p + vec2<i32>(0, 1), vec2<i32>(0), last), dims);
  let foam = textureLoad(t_state, p, 0).g;
  return vec4<f32>(here, foam, (right - left) * u.params.y, (down - up) * u.params.z);
}
