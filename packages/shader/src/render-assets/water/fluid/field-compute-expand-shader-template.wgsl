
__FX_RTPL_0__
@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(out_field));
  let p = vec2<i32>(gid.xy);
  if (p.x >= dims.x || p.y >= dims.y) {
    return;
  }
  textureStore(out_field, p, fluid_field_eval(p, dims));
}
