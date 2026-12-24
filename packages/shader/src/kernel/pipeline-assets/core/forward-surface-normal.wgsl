  let in_n_len2 = dot(in.world_n, in.world_n);
  let use_flat = (__FX_NORMAL_FLAGS__ & 128u) != 0u || in_n_len2 < 1e-6;
__FX_FACE_NORMAL__
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(safe_in_n, flat_n, use_flat);
  // Derivatives already give the raster-facing flat normal. Custom hooks also consume raw_n.
  let geom_n = select(-raw_n, raw_n, eff_front || use_flat);
