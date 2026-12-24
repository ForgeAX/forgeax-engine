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
