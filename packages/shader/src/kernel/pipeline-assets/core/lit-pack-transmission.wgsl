  let _mat_meta = u32(max(u_mat.uv_xform1.w, 0.0) + 0.5);
  let _model_code = _mat_meta & 255u;
  let probe_row = 0u;
  let skip_fog_bit = select(0u, 0x100000u, skip_fog);
  let ctx_word = probe_row | skip_fog_bit | select(STANDARD_GBUFFER_NO_RECEIVE_BIT, 0u, in.obj_meta.x != 0u);
  if (_model_code == 10u) {
    out.normal_packed = encodeFullWaterGBufferNormal(n, roughness, alpha, 3u);
    out.specular_packed = encodeFullWaterGBufferSpecular(0.02, alpha);
    out.albedo_packed = encodeStandardReflectance(base, 0.0);
    out.context_packed = vec2<u32>(ctx_word, 0u);
    out.receiver_packed = vec2<u32>(encodeStandardReceiverNormal(geom_n), in.obj_meta.y);
  } else {
    var nr_packed = encodeStandardGBufferNormal(n, roughness, ao, false);
    var custom_d = 0u;
    if (_model_code == 2u || _model_code == 3u) {
      nr_packed.y = nr_packed.y | STANDARD_GBUFFER_SUBSURFACE_BIT | select(0u, STANDARD_GBUFFER_PREINTEGRATED_SKIN_BIT, _model_code == 3u);
      custom_d = encodeSubsurfaceMaterial(u_mat.subsurface.rgb, u_mat.subsurface.a);
    } else if (u_mat.subsurface.a > 0.1 && any(u_mat.subsurface.rgb > vec3<f32>(0.0))) {
      custom_d = pack4x8unorm(clamp(u_mat.subsurface, vec4<f32>(0.0), vec4<f32>(1.0)));
    } else if (_model_code == 6u || u_mat.clip_control.w > 0.0) {
      let _dt_f = clamp(u_mat.clip_control.w, 0.0, 1.0);
      let _dt_rgb = select(vec3<f32>(1.0), u_mat.subsurface.rgb, any(u_mat.subsurface.rgb > vec3<f32>(0.0)));
      nr_packed.y = nr_packed.y | (u32(round(_dt_f * 255.0)) << STANDARD_GBUFFER_DIFFUSE_TRANSMISSION_SHIFT);
      custom_d = encodeStandardDiffuseTransmission(vec4<f32>(_dt_rgb, _dt_f), false);
    }
    out.normal_packed = nr_packed;
    out.specular_packed = encodeStandardReflectance(f0_dielectric, spec_f90);
    out.albedo_packed = encodeStandardReflectance(base, metallic);
    out.context_packed = vec2<u32>(ctx_word, custom_d);
    out.receiver_packed = vec2<u32>(encodeStandardReceiverNormal(geom_n), in.obj_meta.y);
  }__FX_TPL_0__