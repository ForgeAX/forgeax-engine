
@group(0) @binding(0) var sourceDepth: texture_depth_2d;

@vertex
fn vs_main(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fs_copy_depth(@builtin(position) position: vec4<f32>) -> @builtin(frag_depth) f32 {
  let dims = vec2<i32>(textureDimensions(sourceDepth, 0));
  let px = clamp(vec2<i32>(position.xy), vec2<i32>(0), max(dims - vec2<i32>(1), vec2<i32>(0)));
  return textureLoad(sourceDepth, px, 0);
}
