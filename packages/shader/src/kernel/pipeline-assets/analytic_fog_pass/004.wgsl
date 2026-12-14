
__FX_TPL_0__
@group(0) @binding(2) var scene_depth_msaa: texture_depth_multisampled_2d;

@fragment fn fs_msaa(
  input: FullscreenOutput,
  @builtin(sample_index) sample: u32,
) -> @location(0) vec4<f32> {
  let size = textureDimensions(scene_depth_msaa);
  let pixel = clamp(vec2<i32>(input.position.xy), vec2<i32>(0), vec2<i32>(size) - vec2<i32>(1));
  return fog_at_depth(input.position.xy, size, textureLoad(scene_depth_msaa, pixel, i32(sample)));
}

@fragment fn fs_resolve_depth(input: FullscreenOutput) -> @builtin(frag_depth) f32 {
  let size = textureDimensions(scene_depth_msaa);
  let pixel = clamp(vec2<i32>(input.position.xy), vec2<i32>(0), vec2<i32>(size) - vec2<i32>(1));
  var depth = 0.0;
  for (var sample = 0u; sample < textureNumSamples(scene_depth_msaa); sample++) {
    depth = max(depth, textureLoad(scene_depth_msaa, pixel, i32(sample)));
  }
  return depth;
}
