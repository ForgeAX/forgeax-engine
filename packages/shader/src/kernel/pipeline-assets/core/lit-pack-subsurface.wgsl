  let _mat_meta = u32(max(u_mat.uv_xform1.w, 0.0) + 0.5);
  let _model_code = _mat_meta & 255u;
  let _compact_prof_id = max((_mat_meta >> 8u) & 255u, 1u);
  let obj_flags = select(0u, 1u, in.obj_meta.x != 0u) | select(0u, 2u, skip_fog);
  let dielectric_f0_s = dot(f0_dielectric, vec3<f32>(0.2126, 0.7152, 0.0722));
  if (_model_code == 10u) {
    let _w_ab = encodeCompactWaterGBuffer(n, alpha, 0.02, roughness, 3u);
    out.gbuffer_a = _w_ab.x;
    out.gbuffer_b = _w_ab.y;
    out.gbuffer_c = encodeCompactBaseColor(base, ao);
    out.gbuffer_d = 0u;
  } else {
    var shading_model = COMPACT_DEFAULT_LIT;
    var custom_d = 0u;
    if (_model_code == 2u) {
      shading_model = COMPACT_SUBSURFACE;
      custom_d = encodeSubsurfaceMaterial(u_mat.subsurface.rgb, u_mat.subsurface.a);
    } else if (_model_code == 3u) {
      shading_model = COMPACT_PREINTEGRATED_SKIN;
      custom_d = encodeSubsurfaceMaterial(u_mat.subsurface.rgb, u_mat.subsurface.a);
    } else if (_model_code == 6u || u_mat.clip_control.w > 0.0) {
      shading_model = select(
        COMPACT_TWO_SIDED_FOLIAGE,
        COMPACT_TWO_SIDED_FOLIAGE | COMPACT_TWO_SIDED_FOLIAGE_UE5_BIT,
        _model_code == 6u,
      );
      let _dt_rgb = select(vec3<f32>(1.0), u_mat.subsurface.rgb, any(u_mat.subsurface.rgb > vec3<f32>(0.0)));
      custom_d = encodeStandardDiffuseTransmission(vec4<f32>(_dt_rgb, saturate(u_mat.clip_control.w)), true);
    } else if (u_mat.subsurface.a > 0.1 && any(u_mat.subsurface.rgb > vec3<f32>(0.0))) {
      shading_model = COMPACT_SUBSURFACE_PROFILE;
      custom_d = (u32(round(saturate(u_mat.subsurface.a) * 255.0)) << 24u) | _compact_prof_id;
    }
    let compact_words = encodeCompactGBuffer(n, metallic, dielectric_f0_s, roughness, base, ao, shading_model, obj_flags);
    out.gbuffer_a = compact_words.x;
    out.gbuffer_b = compact_words.y;
    out.gbuffer_c = compact_words.z;
    out.gbuffer_d = custom_d;
  }__FX_TPL_0____FX_TPL_1__