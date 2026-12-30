  let _mat_meta = u32(max(u_mat.uv_xform1.w, 0.0) + 0.5);
  let _model_code = _mat_meta & 255u;
  let _compact_prof_id = max((_mat_meta >> 8u) & 255u, 1u);
  let obj_flags = select(0u, 1u, in.obj_meta.x != 0u) | select(0u, 2u, skip_fog);
  let dielectric_f0_s = dot(f0_dielectric, vec3<f32>(0.2126, 0.7152, 0.0722));
  var shading_model = COMPACT_DEFAULT_LIT;
  var custom_d = 0u;
  if (_model_code == 2u) {
    shading_model = COMPACT_SUBSURFACE;
    custom_d = encodeSubsurfaceMaterial(u_mat.subsurface.rgb, u_mat.subsurface.a);
  } else if (_model_code == 3u) {
    shading_model = COMPACT_PREINTEGRATED_SKIN;
    custom_d = encodeSubsurfaceMaterial(u_mat.subsurface.rgb, u_mat.subsurface.a);
  }
#ifdef SURFACE_DIFFUSE_TRANSMISSION
  else if (_model_code == 0u) {
    let dt = encodeStandardDiffuseTransmission(_fx_surf.diffuseTransmission, true);
    if ((dt >> 24u) != 0u) {
      shading_model = COMPACT_TWO_SIDED_FOLIAGE;
      custom_d = dt;
    }
  }
#endif
  else if (_model_code == 6u || u_mat.clip_control.w > 0.0) {
    shading_model = select(
      COMPACT_TWO_SIDED_FOLIAGE,
      COMPACT_TWO_SIDED_FOLIAGE | COMPACT_TWO_SIDED_FOLIAGE_WRAP_BIT,
      _model_code == 6u,
    );
    let _dt_rgb = select(vec3<f32>(1.0), u_mat.subsurface.rgb, any(u_mat.subsurface.rgb > vec3<f32>(0.0)));
    custom_d = encodeStandardDiffuseTransmission(vec4<f32>(_dt_rgb, saturate(u_mat.clip_control.w)), true);
  } else if (u_mat.subsurface.a > 0.1 && any(u_mat.subsurface.rgb > vec3<f32>(0.0))) {
    shading_model = COMPACT_SUBSURFACE_PROFILE;
    custom_d = (u32(round(saturate(u_mat.subsurface.a) * 255.0)) << 24u) | _compact_prof_id;
  } else if (u_mat.physical0.x > 0.001) {
    shading_model = COMPACT_CLEAR_COAT;
    let cc_rough_aa = clamp(specularAntiAliasedRoughness(max(u_mat.physical0.y, 0.045), normal_spread), 0.045, 1.0);
    custom_d = pack4x8unorm(vec4<f32>(saturate(u_mat.physical0.x), cc_rough_aa, 0.0, 0.0));
  }
  let compact_words = encodeCompactGBuffer(n, metallic, dielectric_f0_s, roughness, base, ao, shading_model, obj_flags);
  out.gbuffer_a = compact_words.x;
  out.gbuffer_b = compact_words.y;
  out.gbuffer_c = compact_words.z;
  out.gbuffer_d = custom_d;
#ifdef COMPACT_CHANNELS
  out.receiver_channels = in.obj_meta.y;
#endif
#ifdef WITH_TEMPORAL
  out.temporal = temporal_out;
#endif
