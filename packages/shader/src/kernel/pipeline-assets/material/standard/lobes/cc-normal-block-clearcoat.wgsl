
  {
    let _cc_raw = __FX_TPL_0__.xy;
    let _cc_scale = __FX_TPL_1__;
    let _cc_tn = scaleTangentSpaceNormal(decodeTangentSpaceNormalRg(_cc_raw), _cc_scale);
    clearcoat_n = applyTBNOrDerivatives(geom_n, in.world_t, dpos_dx, dpos_dy, dpdx(uv_arr[0]), dpdy(uv_arr[0]), _cc_tn);
  }