  let ior = max(u_mat.physical0.w, 1.0);
  let ior_r = (ior - 1.0) / (ior + 1.0);
  let spec_col = max(u_mat.physical3.rgb, vec3<f32>(0.0));
  let f0_dielectric = min(vec3<f32>(ior_r * ior_r) * spec_col, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);
  let dielectric_f90 = clamp(specular_intensity, 0.0, 1.0);
  let spec_f90 = mix(dielectric_f90, 1.0, metallic);
  let f0 = mix(f0_dielectric, base, metallic);