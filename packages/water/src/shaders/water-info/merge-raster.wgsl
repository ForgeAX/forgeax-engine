__FX_RTPL_0__
@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  return vec4<f32>(positions[vid], 0.0, 1.0);
}

#ifdef WATER_INFO_FINALIZE
@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let size = max(vec2<i32>(i32(u.a.x), i32(u.a.y)), vec2<i32>(1));
  let p = clamp(vec2<i32>(pos.xy), vec2<i32>(0), size - vec2<i32>(1));
  return eval_water_info_finalize(p, size);
}
#else
@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let size = max(vec2<i32>(i32(u.a.x), i32(u.a.y)), vec2<i32>(1));
  let p = clamp(vec2<i32>(pos.xy), vec2<i32>(0), size - vec2<i32>(1));
  return eval_water_info_merge(p, size);
}
#endif
