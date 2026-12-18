
  if (clearcoat_factor > 0.0) {
    let _cc_dfg = approximateDirectDfg(clearcoat_rough, max(dot(clearcoat_n, v), 0.001));
    let _cc_f = clamp(0.04 * _cc_dfg.x + _cc_dfg.y, 0.0, 1.0);
    let _cc_ao = clamp(pow(max(ndotv + ao, 0.0), cc_r2) - 1.0 + ao, 0.0, 1.0);
    ambient = evaluateClearcoatEnvironment(ambient, env_cc * _cc_f * _cc_ao, _cc_dfg, clearcoat_factor);
    emissive_out = emissive_out * (1.0 - clearcoat_factor * _cc_f);
  }