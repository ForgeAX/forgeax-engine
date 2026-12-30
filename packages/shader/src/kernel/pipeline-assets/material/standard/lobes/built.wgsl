STD_MAT_UV_SETUP_STMT
  let tex_albedo = STD_MAT_ALBEDO_SAMPLE;
  let n_sample_raw = STD_MAT_NORMAL_SAMPLE.xyz;
  let mr_tex = STD_MAT_MR_SAMPLE;
  let emissive_tex = STD_MAT_EMISSIVE_SAMPLE.rgb;
  let occ_sample = STD_MAT_OCCLUSION_EXPR;
  let split_metallic = STD_MAT_SPLIT_METALLIC_EXPR;
  let split_roughness = STD_MAT_SPLIT_ROUGHNESS_EXPR;
#ifdef STD_HAS_ALPHA_SLOT
  let _alpha_tex_raw = STD_MAT_ALPHA_SAMPLE;
  let _alpha_ch = (mat_flags >> 16u) & 3u;
  let split_alpha = select(select(_alpha_tex_raw.r, _alpha_tex_raw.g, _alpha_ch == 1u), select(_alpha_tex_raw.b, _alpha_tex_raw.a, _alpha_ch == 3u), _alpha_ch >= 2u);
#else
  let split_alpha = 1.0;
#endif
  let v_rgba = select(vec4<f32>(1.0), in.v_color_rgba, (mat_flags & 32u) != 0u);
  var base = tex_albedo.rgb * u_mat.albedo.rgb * in.tint.rgb * v_rgba.rgb;
  var alpha = saturate(tex_albedo.a * split_alpha * u_mat.albedo.a * in.tint.a * v_rgba.a);
  var alpha_cutoff = u_mat.pbr_params.z;
  var n = geom_n;
STD_MAT_NORMAL_PERTURB_STMT
  let normal_spread = STD_MAT_NORMAL_SPREAD_EXPR;
  var authored_roughness = saturate(u_mat.pbr_params.x * mr_tex.g * split_roughness);
  var roughness = clamp(specularAntiAliasedRoughness(max(authored_roughness, 0.045), normal_spread), 0.045, 1.0);
  var metallic = saturate(u_mat.pbr_params.y * mr_tex.b * split_metallic);
  var ao = mix(1.0, occ_sample, u_mat.emissive_occ.w);
  var emissive = u_mat.emissive_occ.rgb * emissive_tex;
  var surface_reactive = 0.0;
STD_MAT_EXT_SAMPLES_STMT
STD_MAT_SURFACE_EVAL_STMT
