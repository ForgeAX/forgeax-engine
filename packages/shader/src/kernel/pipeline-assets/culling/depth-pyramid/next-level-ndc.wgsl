__FX_TPL_0__
@group(0) @binding(1) var t_level: texture_2d<f32>;
@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let source_size = vec2<i32>(textureDimensions(t_level, 0));
  let range = covered(vec2<i32>(pos.xy), vec2<i32>(u_target.size.xy), source_size);
  var farthest = 1.0;
  for (var y = range.y; y <= min(range.w, range.y + 3); y++) {
    for (var x = range.x; x <= min(range.z, range.x + 3); x++) {
      farthest = min(farthest, textureLoad(t_level, vec2<i32>(x, y), 0).r);
    }
  }
  return vec4<f32>(farthest, 0.0, 0.0, 1.0);
}
