
@group(0) @binding(0) var t_src: texture_2d<f32>;
__FX_TPL_0__
@fragment
fn fs_ssr_history_copy(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_src, 0));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), dims - vec2<i32>(1));
  return textureLoad(t_src, px, 0);
}
