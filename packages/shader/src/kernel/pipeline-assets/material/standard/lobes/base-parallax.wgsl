
  parallax_ch = min(u32(max(u_mat.extra[10u + STD_PARALLAX_REC_IDX * 3u + 1u].x, 0.0) + 0.5), 7u);
  let _p_uv0 = eval_tier1_slot_uv(STD_PARALLAX_REC_IDX, uv_arr, frame_time_fs, vec2<f32>(0.0), 99u);
#ifdef STD_COMPUTE_MODE
  let _p_dx = eval_tier1_slot_uv_grad(STD_PARALLAX_REC_IDX, duv_arr_dx);
  let _p_dy = eval_tier1_slot_uv_grad(STD_PARALLAX_REC_IDX, duv_arr_dy);
#else
  let _p_dx = dpdx(_p_uv0);
  let _p_dy = dpdy(_p_uv0);
#endif
  if (abs(in.world_t.w) > 1e-4 && abs(u_mat.extra[9].y) > 1e-6) {
    let _pt = normalize(in.world_t.xyz - geom_n * dot(in.world_t.xyz, geom_n));
    let _pb = cross(geom_n, _pt) * select(-1.0, 1.0, in.world_t.w >= 0.0);
    let _p_v = vec3<f32>(dot(v_dir_early, _pt), dot(v_dir_early, _pb), max(abs(dot(v_dir_early, geom_n)), 0.15));
    let _p_full = -(_p_v.xy / _p_v.z) * u_mat.extra[9].y;
    let _p_steps = 8u;
    let _p_step_d = 1.0 / f32(_p_steps);
    let _p_step_uv = _p_full * _p_step_d;
    var _p_cur_uv = _p_uv0 - (_p_v.xy / _p_v.z) * u_mat.extra[9].z;
    var _p_cur_layer = 0.0;
    var _p_cur_depth = 1.0 - textureSampleGrad(STD_PARALLAX_TEX, STD_PARALLAX_SAMPLER, _p_cur_uv, _p_dx, _p_dy).r;
    var _p_prev_uv = _p_cur_uv;
    var _p_prev_diff = _p_cur_depth;
    for (var _pi: u32 = 0u; _pi < _p_steps; _pi = _pi + 1u) {
      if (_p_cur_layer >= _p_cur_depth) { break; }
      _p_prev_uv = _p_cur_uv;
      _p_prev_diff = _p_cur_depth - _p_cur_layer;
      _p_cur_uv = _p_cur_uv + _p_step_uv;
      _p_cur_layer = _p_cur_layer + _p_step_d;
      _p_cur_depth = 1.0 - textureSampleGrad(STD_PARALLAX_TEX, STD_PARALLAX_SAMPLER, _p_cur_uv, _p_dx, _p_dy).r;
    }
    let _p_after = _p_cur_depth - _p_cur_layer;
    let _p_w = saturate(_p_after / select(_p_after - _p_prev_diff, 1e-5, abs(_p_after - _p_prev_diff) < 1e-5));
    parallax_delta = mix(_p_cur_uv, _p_prev_uv, _p_w) - _p_uv0;
  }
