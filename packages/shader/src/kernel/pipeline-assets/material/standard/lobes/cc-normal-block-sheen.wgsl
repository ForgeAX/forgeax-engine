
  let light_map_rgb = STD_LIGHT_MAP_RGB_EXPR;
#ifdef STD_SHARE_COAT_MAP
  let coat_rg = STD_CLEARCOAT_SAMPLE;
  var clearcoat_factor = saturate(u_mat.physical0.x * coat_rg.r);
  var clearcoat_rough = clamp(specularAntiAliasedRoughness(max(u_mat.physical0.y * coat_rg.g, 0.045), normal_spread), 0.045, 1.0);
#else
  var clearcoat_factor = saturate(u_mat.physical0.x * STD_CLEARCOAT_SAMPLE.r);
  var clearcoat_rough = clamp(specularAntiAliasedRoughness(max(u_mat.physical0.y * STD_CLEARCOAT_ROUGH_SAMPLE.g, 0.045), normal_spread), 0.045, 1.0);
#endif
  var clearcoat_n = geom_n;
STD_CC_NORMAL_STMT
  let sheen_tex = STD_SHEEN_COLOR_SAMPLE.rgb;
  let sheen_rough_tex = STD_SHEEN_ROUGH_SAMPLE.a;
  var sheen_weight = u_mat.normal_extra.w;
  var sheen_tint = u_mat.physical1.rgb * sheen_tex;
  var sheen_rough = clamp(u_mat.physical0.z * sheen_rough_tex, 0.07, 1.0);
  let irid_tex = STD_IRIDESCENCE_SAMPLE.r;
  let irid_thick_t = STD_IRIDESCENCE_THICK_SAMPLE.g;
#ifdef STD_TIER1
  let irid_strength = saturate(u_mat.extra[0].x * irid_tex);
  let irid_ior = u_mat.extra[0].y;
  let irid_thickness_nm = mix(u_mat.extra[0].z, u_mat.extra[0].w, irid_thick_t);
#else
  let irid_strength = saturate(u_mat.physical3.w * irid_tex);
  let irid_ior = select(1.3, 1.0 + f32(u32(max(u_mat.transmission1.w, 0.0) + 0.5) & 255u) * (2.0 / 255.0), u_mat.transmission1.w > 0.5);
  let irid_thickness_nm = mix(select(100.0, f32((u32(max(u_mat.transmission1.w, 0.0) + 0.5) >> 16u) & 255u) * 8.0, u_mat.transmission1.w > 0.5), select(400.0, f32((u32(max(u_mat.transmission1.w, 0.0) + 0.5) >> 8u) & 255u) * 8.0, u_mat.transmission1.w > 0.5), irid_thick_t);
#endif
  let aniso_sample = STD_ANISO_SAMPLE;
#ifdef STD_HAS_ANISO_TEX
  let aniso_dir = aniso_sample.rg * 2.0 - vec2<f32>(1.0);
#else
  let aniso_dir = vec2<f32>(1.0, 0.0);
#endif
  let aniso_strength = clamp(u_mat.physical2.x * aniso_sample.b, -1.0, 1.0);
  let spec_tex_a = STD_SPECULAR_SAMPLE.a;
  let spec_col_tex = STD_SPECULAR_COLOR_SAMPLE.rgb;
  var specular_intensity = max(u_mat.physical2.z * spec_tex_a, 0.0);
  var specular_color = max(u_mat.physical3.rgb * spec_col_tex, vec3<f32>(0.0));
