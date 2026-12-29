
  var _cc_base_atten = 1.0;
  if (clearcoat_factor > 0.0) {
    let _cc_ndotv = max(dot(clearcoat_n, v), 0.001);
    let _cc_dfg = approximateDirectDfg(clearcoat_rough, _cc_ndotv);
    let _cc_f = saturate(0.04 * _cc_dfg.x + _cc_dfg.y);
    let _cc_ao = saturate(pow(max(_cc_ndotv + ao, 0.0), cc_r2) - 1.0 + ao)
      * standardHorizonSpecularOcclusion(cc_r_dir, geom_n);
    ambient = evaluateClearcoatEnvironment(ambient, env_cc * _cc_f * _cc_ao, _cc_dfg, clearcoat_factor);
    _cc_base_atten = 1.0 - clearcoat_factor * _cc_f;
    emissive_out = emissive_out * _cc_base_atten;
  }