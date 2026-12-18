  var unlit_air = unlit_raw;
  if (is_transparent) {
    unlit_air = apply_transparent_aerial(unlit_raw, in.world_pos, is_additive);
  }