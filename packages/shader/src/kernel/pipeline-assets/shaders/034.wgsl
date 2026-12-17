
@group(0) @binding(0) var t_src: texture_2d<f32>;
__FX_TPL_0__
@fragment
fn fs_hzb_reduce(in: VsOut) -> @location(0) vec4<f32> {
  let src_dims = vec2<i32>(textureDimensions(t_src, 0));
  let base = vec2<i32>(in.pos.xy) * 2;
  let max_coord = src_dims - vec2<i32>(1);
  let d00 = textureLoad(t_src, clamp(base, vec2<i32>(0), max_coord), 0).r;
  let d10 = textureLoad(t_src, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), max_coord), 0).r;
  let d01 = textureLoad(t_src, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), max_coord), 0).r;
  let d11 = textureLoad(t_src, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), max_coord), 0).r;
  var d_max = max(max(d00, d10), max(d01, d11));
  if ((src_dims.x & 1) != 0 && base.x + 2 < src_dims.x) {
    let d20 = textureLoad(t_src, clamp(base + vec2<i32>(2, 0), vec2<i32>(0), max_coord), 0).r;
    let d21 = textureLoad(t_src, clamp(base + vec2<i32>(2, 1), vec2<i32>(0), max_coord), 0).r;
    d_max = max(d_max, max(d20, d21));
  }
  if ((src_dims.y & 1) != 0 && base.y + 2 < src_dims.y) {
    let d02 = textureLoad(t_src, clamp(base + vec2<i32>(0, 2), vec2<i32>(0), max_coord), 0).r;
    let d12 = textureLoad(t_src, clamp(base + vec2<i32>(1, 2), vec2<i32>(0), max_coord), 0).r;
    d_max = max(d_max, max(d02, d12));
  }
  return vec4<f32>(d_max, 0.0, 0.0, 1.0);
}
