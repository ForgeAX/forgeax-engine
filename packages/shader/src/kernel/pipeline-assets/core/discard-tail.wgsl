  if (((mat_flags & 2u) != 0u || alpha_cutoff > 0.0) && alpha <= alpha_cutoff) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < _fb_ah_t) {
    discard;
  }