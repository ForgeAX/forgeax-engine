
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let flip_y = (mat_flags & 16u) != 0u;
  let uv_base = eval_tier0_uv(uv_arr[0], false);
  let uv_base_flipped = eval_tier0_uv(uv_arr[0], flip_y);