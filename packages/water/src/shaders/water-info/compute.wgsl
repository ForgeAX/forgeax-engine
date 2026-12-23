__FX_RTPL_0__
#ifdef WATER_INFO_FINALIZE
@group(0) @binding(2) var out_info: texture_storage_2d<__FX_RTPL_1__, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let size = vec2<i32>(i32(u.a.x), i32(u.a.y));
  let p = vec2<i32>(gid.xy);
  if (p.x >= size.x || p.y >= size.y) {
    return;
  }
  textureStore(out_info, p, eval_water_info_finalize(p, size));
}
#else
@group(0) @binding(4) var out_info: texture_storage_2d<__FX_RTPL_1__, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let size = vec2<i32>(i32(u.a.x), i32(u.a.y));
  let p = vec2<i32>(gid.xy);
  if (p.x >= size.x || p.y >= size.y) {
    return;
  }
  textureStore(out_info, p, eval_water_info_merge(p, size));
}
#endif
