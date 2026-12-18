
  if ((mat_flags & 4u) != 0u) {
    let _obj_n = n_sample_raw * 2.0 - vec3<f32>(1.0);
    let _wn = (obj_to_world * _obj_n);
    n = safeNormalizeNormal(select(-_wn, _wn, eff_front));
  }__FX_TPL_0__