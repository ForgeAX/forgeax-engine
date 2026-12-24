  let ms_comp = __FX_COMPENSATION__;
  let kd_one_minus_m = max(1.0 - metallic, 0.0);
  let kd_f0_d = select(
    vec3<f32>(0.04),
    saturate(__FX_TPL_0__),
    kd_one_minus_m > 1e-3,
  );
