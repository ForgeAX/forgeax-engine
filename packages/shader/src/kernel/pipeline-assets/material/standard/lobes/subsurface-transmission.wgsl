
  let trans_tex_r = STD_TRANSMISSION_SAMPLE.r;
  let thick_tex_g = STD_THICKNESS_SAMPLE.g;
  var transmission_factor = saturate(u_mat.physical1.w * trans_tex_r);
  let thickness_val = max(u_mat.transmission0.x * thick_tex_g, 0.0);
  let diff_trans_a = STD_DIFF_TRANS_SAMPLE.a;
  let diff_trans_col_tex = STD_DIFF_TRANS_COLOR_SAMPLE.rgb;
#ifdef STD_TIER1
  let diff_trans_factor = saturate(u_mat.extra[1].w * diff_trans_a);
  let diff_trans_color = saturate(u_mat.extra[1].rgb * diff_trans_col_tex);
#else
  let diff_trans_factor = saturate(u_mat.clip_control.w * diff_trans_a);
  let diff_trans_color = saturate(vec3<f32>(1.0) * diff_trans_col_tex);
#endif
  let scatter_mask_tex = STD_SCATTER_MASK_SAMPLE.r;
  var sss_scatter_weight = saturate(u_mat.subsurface.a * scatter_mask_tex);
#ifdef STD_TIER1
  var sss_color = u_mat.extra[2].rgb;
  var sss_opacity = saturate(u_mat.extra[2].w * scatter_mask_tex);
  var thin_tint = u_mat.extra[3].rgb;
  var thin_coverage = u_mat.extra[3].w;
  let thin_coating = u_mat.extra[7].w;
  var eye_iris = vec4<f32>(geom_n, u_mat.extra[4].z);
  let eye_caustic_depth = u_mat.extra[4].w;
  var hair_tangent_ws = in.world_t.xyz;
  let hair_backlit = u_mat.extra[5].x;
  let cloth_weight = u_mat.extra[5].y;
  let phong_shininess = u_mat.extra[5].z;
  let light_map_intensity = u_mat.extra[5].w;
#else
  var sss_color = saturate(u_mat.subsurface.rgb);
  var sss_opacity = saturate(u_mat.subsurface.a * scatter_mask_tex);
  var thin_tint = saturate(base);
  var thin_coverage = 1.0;
  let thin_coating = 0.0;
  var eye_iris = vec4<f32>(geom_n, 0.25);
  let eye_caustic_depth = 0.35;
  var hair_tangent_ws = in.world_t.xyz;
  let hair_backlit = 1.0;
  let cloth_weight = 1.0;
  let phong_shininess = 30.0;
  let light_map_intensity = 1.0;
#endif
