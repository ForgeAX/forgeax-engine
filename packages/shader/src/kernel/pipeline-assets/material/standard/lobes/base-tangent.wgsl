
#ifdef STD_COMPUTE_MODE
  let _n_duv_dx = duv_arr_dx[0];
  let _n_duv_dy = duv_arr_dy[0];
#else
  let _n_duv_dx = dpdx(uv_arr[0]);
  let _n_duv_dy = dpdy(uv_arr[0]);
#endif
  if ((mat_flags & 4u) != 0u) {
    let _tn = scaleTangentSpaceNormal(decodeTangentSpaceNormalRg(n_sample_raw.xy), u_mat.normal_extra.xy);
    let _t_flipped = vec4<f32>(select(-in.world_t.xyz, in.world_t.xyz, eff_front), in.world_t.w);
    n = applyTBNOrDerivatives(geom_n, _t_flipped, dpos_dx, dpos_dy, _n_duv_dx, _n_duv_dy, _tn);
  }
