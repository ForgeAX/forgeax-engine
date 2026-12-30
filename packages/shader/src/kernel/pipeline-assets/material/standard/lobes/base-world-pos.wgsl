
  if ((mat_flags & 4u) == 0u && (mat_flags & 16384u) != 0u) {
    let _buv = eval_tier1_slot_uv(STD_BUMP_UV_REC_IDX, uv_arr, frame_time_fs, parallax_delta, parallax_ch);
#ifdef STD_COMPUTE_MODE
    let _bdux = eval_tier1_slot_uv_grad(STD_BUMP_UV_REC_IDX, duv_arr_dx);
    let _bduy = eval_tier1_slot_uv_grad(STD_BUMP_UV_REC_IDX, duv_arr_dy);
#else
    let _bdux = dpdx(_buv);
    let _bduy = dpdy(_buv);
#endif
    let _bh0 = textureSampleGrad(t_bump, STD_BUMP_SAMPLER, _buv, _bdux, _bduy).r;
    let _bhx = textureSampleGrad(t_bump, STD_BUMP_SAMPLER, _buv + _bdux, _bdux, _bduy).r;
    let _bhy = textureSampleGrad(t_bump, STD_BUMP_SAMPLER, _buv + _bduy, _bdux, _bduy).r;
#ifdef STD_COMPUTE_MODE
    n = perturbBumpNormalAnalytic(dpos_dx, dpos_dy, n, u_mat.physical2.w * vec2<f32>(_bhx - _bh0, _bhy - _bh0), select(-1.0, 1.0, eff_front));
#else
    n = perturbBumpNormal(in.world_pos, n, u_mat.physical2.w * vec2<f32>(_bhx - _bh0, _bhy - _bh0), select(-1.0, 1.0, eff_front));
#endif
  }
