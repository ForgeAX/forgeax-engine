#ifdef KERNEL_SHADING_MODEL
  let f0_dielectric = _sm_surf.f0Dielectric;
  let dielectric_f90 = _sm_surf.dielectricF90;
#else
  let f0_dielectric = u_mat.dielectric_f0_f90.rgb;
  let dielectric_f90 = u_mat.dielectric_f0_f90.w;
#endif
  let spec_f90 = mix(dielectric_f90, 1.0, metallic);
  let f0 = mix(f0_dielectric, base, metallic);
  let shared_dfg = directDfgTerms(roughness, ndotv);
