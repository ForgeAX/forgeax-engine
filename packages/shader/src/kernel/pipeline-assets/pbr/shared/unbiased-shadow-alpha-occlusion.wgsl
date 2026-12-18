  if ((mat_flags & 32768u) != 0u) {
    alpha *= textureSample(t_occlusion, s_albedo, sample_uv).r;
  }
