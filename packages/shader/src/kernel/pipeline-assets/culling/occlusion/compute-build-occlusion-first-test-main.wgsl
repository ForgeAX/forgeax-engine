
@compute @workgroup_size(OCCLUSION_GROUP)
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
#ifdef OCCLUSION_DRAW
  let target_draw = s_slot_draw[slot];
  if (target_draw != 0xffffffffu) {
    if (seen > 0.5) {
      let place = atomicAdd(&s_args[target_draw].instance_count, 1u);
      s_visible[s_args[target_draw].first_instance + place] = row;
    } else if (s_bounds.header.w != 0xffffffffu) {
      atomicAdd(&s_args[s_bounds.header.w].instance_count, 1u);
    }
  }
  // No verdict texel means no retest. Submit the tail once in the first draw.
  let capacity = u32(u.verdict.y);
  for (var extra = slot + capacity; extra < s_bounds.header.y; extra += capacity) {
    let draw = s_slot_draw[extra];
    if (draw != 0xffffffffu) {
      let offset = atomicAdd(&s_args[draw].instance_count, 1u);
      s_visible[s_args[draw].first_instance + offset] = s_rows[s_bounds.header.x + extra];
    }
  }
#endif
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
