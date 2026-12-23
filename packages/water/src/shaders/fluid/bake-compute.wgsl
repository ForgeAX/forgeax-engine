__FX_RTPL_0__
@group(0) @binding(2) var out_grid: texture_storage_2d<__FX_RTPL_2__, write>;
@group(0) @binding(3) var t_bed: texture_2d<f32>;
@group(0) @binding(4) var out_normal: texture_storage_2d<__FX_RTPL_2__, write>;
__FX_RTPL_1__

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(out_grid));
  let p = vec2<i32>(gid.xy);
  if (p.x >= dims.x || p.y >= dims.y) {
    return;
  }
  let res = fluid_bake_eval(p, dims);
  textureStore(out_grid, p, res.grid);
  textureStore(out_normal, p, res.normal);
}
