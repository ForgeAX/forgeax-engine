
@group(0) @binding(0) var<uniform> u_mb: MotionBlurUniform;
@group(0) @binding(1) var t_color: texture_2d<f32>;
#ifdef MSAA_DEPTH
@group(0) @binding(2) var t_depth: texture_depth_multisampled_2d;
#else
@group(0) @binding(2) var t_depth: texture_depth_2d;
#endif
@group(0) @binding(3) var s_lin: sampler;
@group(0) @binding(4) var t_neighbor_max: texture_2d<f32>;

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_color, 0));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), dims - vec2<i32>(1));
  let center = textureLoad(t_color, px, 0);

  let tile_dims = vec2<i32>(textureDimensions(t_neighbor_max, 0));
  let tile_px = clamp(vec2<i32>(in.uv * vec2<f32>(tile_dims)), vec2<i32>(0), max(tile_dims - vec2<i32>(1), vec2<i32>(0)));
  let neighbor_vel = textureLoad(t_neighbor_max, tile_px, 0).xy;
  let neighbor_speed = length(neighbor_vel * u_mb.screen.xy);

  let tile_mask = read_tile_mask(in.uv);
  let camera_moving = u_mb.params.w > 0.5;
  if (neighbor_speed < 1e-4 && tile_mask == 0u && !camera_moving) {
    return center;
  }

#ifdef MSAA_DEPTH
  let d_dims = vec2<i32>(textureDimensions(t_depth));
#else
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
#endif
  let center_depth = load_depth(in.uv, d_dims);
  let center_lin = linearize_reverse_z(center_depth);
  let own_vel = compute_pixel_velocity(in.uv, center_depth, center_lin, camera_moving, tile_mask);
  let own_speed = length(own_vel * u_mb.screen.xy);
  let vel_uv = select(own_vel, neighbor_vel, neighbor_speed > own_speed);

  let scaled_uv = vel_uv * u_mb.params.x;
  let scaled_px = scaled_uv * u_mb.screen.xy;
  let speed_px = length(scaled_px);
  if (speed_px < 1e-4) {
    return center;
  }
  let max_px = max(u_mb.params.y, 1.0);
  let effective_px = min(speed_px + 0.75, max_px);
  let clamped_uv = scaled_uv * (effective_px / speed_px);

  let taps = clamp(i32(u_mb.params.z + 0.5), 4, 16);
  let half_taps = max(f32(taps - 1), 1.0);
  let fg_tol = max(0.01, center_lin * 0.05);
  let bg_weight = select(0.15, 0.45, own_speed > 0.5);
  var accum = center.rgb;
  var weight_sum = 1.0;
  for (var s: i32 = 0; s < taps; s = s + 1) {
    let t = (f32(s) / half_taps) - 0.5;
    let suv = saturate(in.uv + clamped_uv * t);
    let s_depth = load_depth(suv, d_dims);
    let sample_lin = linearize_reverse_z(s_depth);
    let same_or_fg = sample_lin <= center_lin + fg_tol;
    let w = select(bg_weight, 1.0, same_or_fg);
    accum = accum + textureSampleLevel(t_color, s_lin, suv, 0.0).rgb * w;
    weight_sum = weight_sum + w;
  }
  return vec4<f32>(accum / max(weight_sum, 1e-4), center.a);
}
