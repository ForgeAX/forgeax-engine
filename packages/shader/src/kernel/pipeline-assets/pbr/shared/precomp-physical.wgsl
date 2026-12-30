#ifdef KERNEL_STANDARD_PBR_ONLY
  let ms_comp = pbr_comp_from_energy(f0, shared_dfg.energy);
#else
  let ms_comp = pbr_multiscatter_comp(f0, roughness, ndotv);
#endif
  let kd_one_minus_m = max(1.0 - metallic, 0.0);
  let kd_f0_d = select(
    vec3<f32>(0.04),
#ifdef KERNEL_MIXED_F0_OVERRIDE
    saturate((f0 - base * metallic) / max(kd_one_minus_m, 1e-4)),
#elif KERNEL_STANDARD_PBR_ONLY
    saturate(f0_dielectric),
#else
    saturate(f0_irid_d),
#endif
    kd_one_minus_m > 1e-3,
  );