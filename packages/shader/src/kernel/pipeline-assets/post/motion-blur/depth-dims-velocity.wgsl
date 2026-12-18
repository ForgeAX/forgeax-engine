
__FX_TPL_0__
@group(0) @binding(0) var<uniform> u_mb: MotionBlurUniform;
@group(0) @binding(1) var t_depth: __FX_TPL_1__;
__FX_TPL_2__

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let camera_moving = u_mb.params.w > 0.5;
  let span_uv = vec2<f32>(16.0) * u_mb.screen.zw;
  let half_span = span_uv * 0.5;
  let uv_min = clamp(in.uv - half_span, vec2<f32>(0.0), vec2<f32>(1.0));
  let uv_max = clamp(in.uv + half_span, vec2<f32>(0.0), vec2<f32>(1.0));
  let corner_mask =
    read_tile_mask(uv_min) |
    read_tile_mask(vec2<f32>(uv_max.x, uv_min.y)) |
    read_tile_mask(vec2<f32>(uv_min.x, uv_max.y)) |
    read_tile_mask(uv_max);
  if (corner_mask == 0u && !camera_moving) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  let d_dims = __FX_TPL_3__;
  var best_vel = vec2<f32>(0.0);
  var best_speed = 0.0;
  let step_uv = span_uv * 0.25;
  let origin_uv = in.uv - half_span + step_uv * 0.5;
  for (var sy: i32 = 0; sy < 4; sy = sy + 1) {
    for (var sx: i32 = 0; sx < 4; sx = sx + 1) {
      let suv = clamp(
        origin_uv + vec2<f32>(f32(sx), f32(sy)) * step_uv,
        vec2<f32>(0.0),
        vec2<f32>(1.0),
      );
      let s_mask = read_tile_mask(suv);
      if (s_mask == 0u && !camera_moving) {
        continue;
      }
      let s_depth = load_depth(suv, d_dims);
      let s_lin = linearize_reverse_z(s_depth);
      let v = compute_pixel_velocity(suv, s_depth, s_lin, camera_moving, s_mask);
      let spd = length(v * u_mb.screen.xy);
      if (spd > best_speed) {
        best_speed = spd;
        best_vel = v;
      }
    }
  }
  return vec4<f32>(best_vel.x, best_vel.y, 0.0, 1.0);
}
