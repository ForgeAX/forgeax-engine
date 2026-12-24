
__FX_TPL_0__
@group(0) @binding(0) var<uniform> u_mb: MotionBlurUniform;
@group(0) @binding(1) var t_tile_max: texture_2d<f32>;

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_tile_max, 0));
  let max_coord = max(dims - vec2<i32>(1), vec2<i32>(0));
  let tile_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), max_coord);
  var best_vel = vec2<f32>(0.0);
  var best_speed = 0.0;
  for (var dy: i32 = -1; dy <= 1; dy = dy + 1) {
    for (var dx: i32 = -1; dx <= 1; dx = dx + 1) {
      let np = clamp(tile_px + vec2<i32>(dx, dy), vec2<i32>(0), max_coord);
      let v = textureLoad(t_tile_max, np, 0).xy;
      let spd = length(v * u_mb.screen.xy);
      if (spd > best_speed) {
        best_speed = spd;
        best_vel = v;
      }
    }
  }
  return vec4<f32>(best_vel.x, best_vel.y, 0.0, 1.0);
}
