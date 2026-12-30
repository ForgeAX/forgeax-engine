// Rows the first test rejected, against the depth the first pass drew.
@compute @workgroup_size(OCCLUSION_GROUP)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slot = gid.x;
  if (slot >= u32(u.verdict.y) || slot >= s_bounds.header.y) { return; }
  let width = u32(u.verdict.x);
  if (textureLoad(t_first, vec2<i32>(i32(slot % width), i32(slot / width)), 0).r > 0.5) { return; }
  let target_draw = s_slot_draw[slot];
  let row = s_rows[s_bounds.header.x + slot];
  if (target_draw == 0xffffffffu || row >= s_bounds.header.z) { return; }
  if (visible(s_bounds.rows[row]) > 0.5) {
    let place = atomicAdd(&s_args[target_draw].instance_count, 1u);
    s_visible[s_args[target_draw].first_instance + place] = row;
  } else if (s_bounds.header.w != 0xffffffffu) {
    atomicAdd(&s_args[s_bounds.header.w].instance_count, 1u);
  }
}
