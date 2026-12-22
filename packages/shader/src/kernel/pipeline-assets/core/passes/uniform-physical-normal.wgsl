  if (fb_aniso > 0.001) {
    let fb_at = cross(fb_aniso_geom_b, v);
    let fb_bn = cross(fb_at, fb_aniso_geom_b);
    let fb_bn_l2 = dot(fb_bn, fb_bn);
    if (fb_bn_l2 > 1e-8) {
      let fb_keep = saturate(1.0 - fb_aniso * (1.0 - roughness));
      let fb_k2 = fb_keep * fb_keep;
      fb_ibl_n = normalize(mix(fb_bn * inverseSqrt(fb_bn_l2), n, fb_k2 * fb_k2));
    }
  }
