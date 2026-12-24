if (sheen > 0.0) {
    let h_raw = spec_l + v;
    let h_len = length(h_raw);
    let h = select(n, h_raw / h_len, h_len > 1e-5);
    let ndoth = max(dot(n, h), 0.0);
    let sheen_brdf = sheen_color * sheen * d_charlie(sheen_rough, ndoth) * v_neubelt(ndotv, max(ndotl, 1e-4)) * ndotl;
    let sheen_max = max(sheen_color.r, max(sheen_color.g, sheen_color.b));
    let sheen_albedo = max(ibl_sheen_brdf(ndotv, sheen_rough), ibl_sheen_brdf(ndotl, sheen_rough));
    let albedo_scale = saturate(1.0 - sheen * sheen_max * sheen_albedo);
    out = out * albedo_scale + sheen_brdf;
  }
