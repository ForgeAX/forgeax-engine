
@group(0) @binding(0) var t_depth: texture_depth_multisampled_2d;
__FX_TPL_0__
@fragment
fn fs_hzb_seed_msaa(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_depth));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), max(dims - vec2<i32>(1), vec2<i32>(0)));
  var nearest = 0.0;
  let numSamples = textureNumSamples(t_depth);
  for (var s: u32 = 0u; s < numSamples; s = s + 1u) {
    nearest = max(nearest, textureLoad(t_depth, px, i32(s)));
  }
  return vec4<f32>(nearest, 0.0, 0.0, 1.0);
}
