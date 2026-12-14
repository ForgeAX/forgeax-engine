
__FX_RTPL_0__
@group(0) @binding(1) var t_current: texture_2d<f32>;
@group(0) @binding(2) var t_previous: texture_2d<f32>;
__FX_RTPL_1__
__FX_RTPL_2__
@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let dims = max(vec2<i32>(textureDimensions(t_current, 0)), vec2<i32>(1));
  let p = clamp(vec2<i32>(pos.xy), vec2<i32>(0), dims - vec2<i32>(1));
  return fluid_ripple_step(p, dims);
}
