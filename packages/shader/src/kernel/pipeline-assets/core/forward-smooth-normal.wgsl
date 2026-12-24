  // A singular transform or opposing interpolated normals can still collapse
  // after mesh preparation. Keep the result finite without rebuilding a face.
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(vec3<f32>(0.0, 1.0, 0.0), safe_in_n, in_n_len2 >= 1e-6);
  let geom_n = select(-raw_n, raw_n, eff_front);
