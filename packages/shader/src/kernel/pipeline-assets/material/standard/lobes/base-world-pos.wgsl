
  if ((mat_flags & 4u) == 0u && (mat_flags & 16384u) != 0u) {
    let _buv = eval_tier1_slot_uv(__FX_TPL_0__u, uv_arr, frame_time_fs, parallax_delta, parallax_ch);
    let _bdux = dpdx(_buv);
    let _bduy = dpdy(_buv);
    let _bh0 = textureSampleGrad(t_bump, __FX_TPL_1__, _buv, _bdux, _bduy).r;
    let _bhx = textureSampleGrad(t_bump, __FX_TPL_2__, _buv + _bdux, _bdux, _bduy).r;
    let _bhy = textureSampleGrad(t_bump, __FX_TPL_3__, _buv + _bduy, _bdux, _bduy).r;
    n = perturbBumpNormal(in.world_pos, n, u_mat.physical2.w * vec2<f32>(_bhx - _bh0, _bhy - _bh0), select(-1.0, 1.0, eff_front));
  }