
  let _fin_rgba = finish_surface(_surf_in, _surf_data, SurfaceLighting(lit_sum, direct_diffuse, direct_specular, indirect_diffuse, indirect_specular, emissive_out));
  lit_sum = _fin_rgba.rgb;
  alpha = clamp(_fin_rgba.a, 0.0, 1.0);