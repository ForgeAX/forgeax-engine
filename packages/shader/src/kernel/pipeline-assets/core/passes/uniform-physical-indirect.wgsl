  if (fb_sheen > 0.0) {
    let fb_sh_alb = ibl_sheen_brdf(ndotv, fb_sheen_rough);
    let fb_sh_max = max(fb_sheen_color.r, max(fb_sheen_color.g, fb_sheen_color.b));
    ambient = ambient * saturate(1.0 - fb_sheen * fb_sh_max * fb_sh_alb) + env_irr * fb_sheen_color * fb_sheen * fb_sh_alb * ao;
  }
__FX_COAT_INDIRECT__
  if (fb_clearcoat > 0.0) {
    let fb_cc_dfg = env_approximate_dfg(fb_cc_rough, ndotv);
    let fb_f_cc = 0.04 * fb_cc_dfg.x + fb_cc_dfg.y;
    let fb_cc_rad = select(u_scene.sky_color_intensity.rgb * sky_i, env_rad, u_scene.fog_params2.y > 0.5);
    let fb_cc_r2 = fb_cc_rough * fb_cc_rough;
    let fb_cc_off = saturate(1.0 - fb_cc_r2);
    let fb_cc_r_dir = normalize(mix(n, reflect(-v, n), fb_cc_off * (sqrt(fb_cc_off) + fb_cc_r2)));
    let fb_cc_ao = saturate(pow(max(ndotv + ao, 0.0), fb_cc_r2) - 1.0 + ao)
      * standardHorizonSpecularOcclusion(fb_cc_r_dir, geom_n);
    ambient = ambient * (1.0 - fb_clearcoat * fb_f_cc) + fb_cc_rad * (fb_clearcoat * fb_f_cc) * fb_cc_ao;
    emissive_out = emissive_out * (1.0 - fb_clearcoat * fb_f_cc);
  }
