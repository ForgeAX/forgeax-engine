  let target_draw = s_slot_draw[slot];
  if (target_draw != 0xffffffffu) {
    if (seen > 0.5) {
      let place = atomicAdd(&s_args[target_draw].instance_count, 1u);
      s_visible[s_args[target_draw].first_instance + place] = row;
    } else if (s_bounds.header.w != 0xffffffffu) {
      atomicAdd(&s_args[s_bounds.header.w].instance_count, 1u);
    }
  }