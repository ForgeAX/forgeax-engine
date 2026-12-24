
  let light_map_rgb = __FX_TPL_0__;
  __FX_COAT_LOOKUP__
  var clearcoat_factor = saturate(u_mat.physical0.x * __FX_TPL_1__.r);
  var clearcoat_rough = clamp(specularAntiAliasedRoughness(max(u_mat.physical0.y * __FX_TPL_2__.g, 0.045), normal_spread), 0.045, 1.0);
  var clearcoat_n = geom_n;__FX_TPL_3__
  let sheen_tex = __FX_TPL_4__.rgb;
  let sheen_rough_tex = __FX_TPL_5__.a;
  var sheen_weight = u_mat.normal_extra.w;
  var sheen_tint = u_mat.physical1.rgb * sheen_tex;
  var sheen_rough = clamp(u_mat.physical0.z * sheen_rough_tex, 0.07, 1.0);
  let irid_tex = __FX_TPL_6__.r;
  let irid_thick_t = __FX_TPL_7__.g;
  let irid_strength = saturate(__FX_TPL_8__ * irid_tex);
  let irid_ior = __FX_TPL_9__;
  let irid_thickness_nm = mix(__FX_TPL_10__, __FX_TPL_11__, irid_thick_t);
  let aniso_sample = __FX_TPL_12__;
  let aniso_dir = __FX_TPL_13__;
  let aniso_strength = clamp(u_mat.physical2.x * aniso_sample.b, -1.0, 1.0);
  let spec_tex_a = __FX_TPL_14__.a;
  let spec_col_tex = __FX_TPL_15__.rgb;
  var specular_intensity = max(u_mat.physical2.z * spec_tex_a, 0.0);
  var specular_color = max(u_mat.physical3.rgb * spec_col_tex, vec3<f32>(0.0));__FX_TPL_16__