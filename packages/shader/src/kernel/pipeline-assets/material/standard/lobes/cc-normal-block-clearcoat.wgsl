
  {
    let _cc_raw = STD_CC_NORMAL_SAMPLE.xy;
#ifdef STD_TIER1
    let _cc_scale = u_mat.extra[6].zw;
#else
    let _cc_scale = vec2<f32>(1.0);
#endif
    let _cc_tn = scaleTangentSpaceNormal(decodeTangentSpaceNormalRg(_cc_raw), _cc_scale);
#ifdef STD_COMPUTE_MODE
    clearcoat_n = applyTBNOrDerivatives(geom_n, in.world_t, dpos_dx, dpos_dy, duv_arr_dx[0], duv_arr_dy[0], _cc_tn);
#else
    clearcoat_n = applyTBNOrDerivatives(geom_n, in.world_t, dpos_dx, dpos_dy, dpdx(uv_arr[0]), dpdy(uv_arr[0]), _cc_tn);
#endif
  }
