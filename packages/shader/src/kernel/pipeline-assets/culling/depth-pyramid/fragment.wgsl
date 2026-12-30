#ifdef MSAA_DEPTH
@group(0) @binding(1) var t_depth: texture_depth_multisampled_2d;
#else
@group(0) @binding(1) var t_depth: texture_depth_2d;
#endif
@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
#ifdef MSAA_DEPTH
  let source_size = vec2<i32>(textureDimensions(t_depth));
#else
  let source_size = vec2<i32>(textureDimensions(t_depth, 0));
#endif
  let range = covered(vec2<i32>(pos.xy), vec2<i32>(u_target.size.xy), source_size);
  var farthest = 1.0;
  for (var y = range.y; y <= min(range.w, range.y + 3); y++) {
    for (var x = range.x; x <= min(range.z, range.x + 3); x++) {
#ifdef MSAA_DEPTH
      for (var s = 0; s < 4; s++) { farthest = min(farthest, textureLoad(t_depth, vec2<i32>(x, y), s)); }
#else
      farthest = min(farthest, textureLoad(t_depth, vec2<i32>(x, y), 0));
#endif
    }
  }
  return vec4<f32>(farthest, 0.0, 0.0, 1.0);
}
