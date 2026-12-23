__FX_RTPL_0__
__FX_RTPL_1__

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let dims = max(vec2<i32>(textureDimensions(t_state, 0)), vec2<i32>(1, 1));
  let p = clamp(vec2<i32>(pos.xy), vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
  return fluid_field_eval(p, dims);
}
