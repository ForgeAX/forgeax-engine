if (clearcoat > 0.0) {
    // UE 5.9 ClearCoatBxDF (ShadingModels.ush:394-424): clearcoat computes its
    // own representative-point direction & energy normalization from cc_rough.
    let cc_r = max(cc_rough, 0.045);
    let cc_a = cc_r * cc_r;
    let cc_ps = punctual_specular_source(l, cc_to_light, cc_source_ext, n, v, cc_a);
    let cc_h_raw = cc_ps.l + v;
    let cc_h_len = length(cc_h_raw);
    let cc_h = select(n, cc_h_raw / cc_h_len, cc_h_len > 1e-5);
    let cc_ndoth = max(dot(n, cc_h), 0.0);
    let cc_hdotv = max(dot(cc_h, v), 0.0);
    let cc_ndotl = max(dot(n, cc_ps.l), 0.0);
    let cc_d = d_ggx(cc_ndoth, cc_a);
    let cc_v = 1.0 / (4.0 * cc_hdotv * cc_hdotv + 1e-5);
    let cc_f = 0.04 + 0.96 * pow(saturate(1.0 - cc_hdotv), 5.0);
    let cc_spec = cc_d * cc_v * cc_f * cc_ps.energy * cc_ndotl;
    out = out * (1.0 - clearcoat * cc_f) + vec3<f32>(clearcoat * cc_spec);
  }
