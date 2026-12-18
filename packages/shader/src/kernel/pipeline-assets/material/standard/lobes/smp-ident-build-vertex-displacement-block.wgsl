
  let _disp_uv = eval_tier1_slot_uv(__FX_TPL_0__u, uv_arr, frame_time_vs, vec2<f32>(0.0), 99u);
  let _disp_h = clamp(textureSampleLevel(t_displacement, __FX_TPL_1__, _disp_uv, 0.0).r, 0.0, 1.0);
  let _disp_n_len2 = dot(local_n, local_n);
  let _disp_dir = select(vec3<f32>(0.0, 1.0, 0.0), local_n * inverseSqrt(_disp_n_len2), _disp_n_len2 > 1e-12);
  local_pos = local_pos + _disp_dir * (_disp_h * u_mat.extra[6].x + u_mat.extra[6].y);