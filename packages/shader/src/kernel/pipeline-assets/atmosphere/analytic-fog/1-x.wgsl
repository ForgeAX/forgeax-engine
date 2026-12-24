
__FX_TPL_0__
@group(0) @binding(1) var scene_depth: texture_depth_2d;

@fragment fn fs_main(input: FullscreenOutput) -> @location(0) vec4<f32> {
  let size = textureDimensions(scene_depth);
  let pixel = clamp(vec2<i32>(input.position.xy), vec2<i32>(0), vec2<i32>(size) - vec2<i32>(1));
  return fog_at_depth(input.position.xy, size, textureLoad(scene_depth, pixel, 0));
}
