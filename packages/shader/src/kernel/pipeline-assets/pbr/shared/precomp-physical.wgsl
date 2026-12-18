  let ms_comp = pbr_multiscatter_comp(f0, roughness, ndotv);
  let kd_one_minus_m = max(1.0 - metallic, 0.0);
  let kd_f0_d = select(
    vec3<f32>(0.04),
    clamp((f0 - base * metallic) / max(kd_one_minus_m, 1e-4), vec3<f32>(0.0), vec3<f32>(1.0)),
    kd_one_minus_m > 1e-3,
  );
