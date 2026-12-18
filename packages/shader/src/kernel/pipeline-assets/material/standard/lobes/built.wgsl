__FX_TPL_0__
  let tex_albedo = __FX_TPL_1__;
  let n_sample_raw = __FX_TPL_2__.xyz;
  let mr_tex = __FX_TPL_3__;
  let emissive_tex = __FX_TPL_4__.rgb;
  let occ_sample = __FX_TPL_5__;
  let split_metallic = __FX_TPL_6__;
  let split_roughness = __FX_TPL_7__;__FX_TPL_8__
  let split_alpha = __FX_TPL_9__;
  let v_rgba = select(vec4<f32>(1.0), in.v_color_rgba, (mat_flags & 32u) != 0u);
  var base = tex_albedo.rgb * u_mat.albedo.rgb * in.tint.rgb * v_rgba.rgb;
  var alpha = clamp(tex_albedo.a * split_alpha * u_mat.albedo.a * in.tint.a * v_rgba.a, 0.0, 1.0);
  var alpha_cutoff = u_mat.pbr_params.z;
  var n = geom_n;
__FX_TPL_10__
  let geom_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  let shade_spread = select(0.0, shadingNormalSpread(n), !use_flat && (mat_flags & 16388u) != 0u);
  let normal_spread = max(geom_spread, shade_spread);
  var roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * mr_tex.g * split_roughness, 0.045), normal_spread), 0.045, 1.0);
  var metallic = clamp(u_mat.pbr_params.y * mr_tex.b * split_metallic, 0.0, 1.0);
  var ao = mix(1.0, occ_sample, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  var emissive = u_mat.emissive_occ.rgb * emissive_tex;
  var surface_reactive = 0.0;
__FX_TPL_11____FX_TPL_12__