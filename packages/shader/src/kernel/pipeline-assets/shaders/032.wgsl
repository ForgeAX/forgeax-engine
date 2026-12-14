
@group(0) @binding(0) var t_depth: texture_depth_2d;
__FX_TPL_0__
@fragment
fn fs_hzb_seed(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_depth, 0));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), dims - vec2<i32>(1));
  let d = textureLoad(t_depth, px, 0);
  return vec4<f32>(d, 0.0, 0.0, 1.0);
}
