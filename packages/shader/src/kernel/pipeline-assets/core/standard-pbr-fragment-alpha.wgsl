
  let is_transparent = false;
  let is_no_blending = (mat_flags & 2048u) != 0u;
  if (!is_no_blending) {
    alpha = 1.0;
  }