
@compute @workgroup_size(__FX_TPL_0__)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slot = gid.x;
  if (slot >= u32(u.verdict.y)) { return; }
  let width = u32(u.verdict.x);
  let texel = vec2<i32>(i32(slot % width), i32(slot / width));
  if (slot >= s_bounds.header.y) {
    textureStore(t_verdict, texel, vec4<f32>(0.0));
    return;
  }
  let row = s_rows[s_bounds.header.x + slot];
  var seen = 1.0;
  why = 5.0;
  read_level = 0.0;
  if (row < s_bounds.header.z) { seen = visible(s_bounds.rows[row]); }
__FX_TPL_1__
  textureStore(
    t_verdict,
    texel,
    vec4<f32>(
      (seen * 128.0 + read_level) / 255.0,
      f32(row & 255u) / 255.0,
      f32((row >> 8u) & 255u) / 255.0,
      (200.0 + why) / 255.0,
    ),
  );
}
