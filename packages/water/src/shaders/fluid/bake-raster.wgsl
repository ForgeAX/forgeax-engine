__FX_RTPL_0__
@group(0) @binding(2) var t_bed: texture_2d<f32>;
__FX_RTPL_1__
__FX_RTPL_2__

struct BakeRasterOut {
  @location(0) grid: vec4<f32>,
  @location(1) normal: vec4<f32>,
};

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> BakeRasterOut {
  let dims = max(vec2<i32>(textureDimensions(t_state, 0)), vec2<i32>(1, 1));
  let p = clamp(vec2<i32>(pos.xy), vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
  let res = fluid_bake_eval(p, dims);
  return BakeRasterOut(res.grid, res.normal);
}
