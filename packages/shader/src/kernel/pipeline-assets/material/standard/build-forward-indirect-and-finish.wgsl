
  if (diff_trans_factor > 0.0) {
    let _back_irr = mix(u_view.ground_color_bias.rgb, sky_col, dot(-n, hemi_up) * 0.5 + 0.5) * sky_i;
    indirect_diffuse = indirect_diffuse + (diff_trans_color * diff_trans_factor * (1.0 - metallic)) * _back_irr * ao;
  }