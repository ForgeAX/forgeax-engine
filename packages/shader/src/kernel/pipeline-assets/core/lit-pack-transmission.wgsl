  let _mat_meta = u32(max(u_mat.uv_xform1.w, 0.0) + 0.5);
  let _model_code = _mat_meta & 255u;
  let probe_row = 0u;
  let skip_fog_bit = select(0u, 0x100000u, skip_fog);
  let ctx_word = probe_row | skip_fog_bit | select(STANDARD_GBUFFER_NO_RECEIVE_BIT, 0u, in.obj_meta.x != 0u);
  var nr_packed = encodeStandardGBufferNormal(n, roughness, ao, false);
  var custom_d = 0u;
  if (_model_code == 2u || _model_code == 3u) {
    nr_packed.y = nr_packed.y | STANDARD_GBUFFER_SUBSURFACE_BIT | select(0u, STANDARD_GBUFFER_PREINTEGRATED_SKIN_BIT, _model_code == 3u);
    custom_d = encodeSubsurfaceMaterial(u_mat.subsurface.rgb, u_mat.subsurface.a);
  } else if (u_mat.subsurface.a > 0.1 && any(u_mat.subsurface.rgb > vec3<f32>(0.0))) {
    custom_d = pack4x8unorm(saturate(u_mat.subsurface));
  } else if (_model_code == 6u || u_mat.clip_control.w > 0.0) {
    let _dt_f = saturate(u_mat.clip_control.w);
    let _dt_rgb = select(vec3<f32>(1.0), u_mat.subsurface.rgb, any(u_mat.subsurface.rgb > vec3<f32>(0.0)));
    nr_packed.y = nr_packed.y | (u32(round(_dt_f * 255.0)) << STANDARD_GBUFFER_DIFFUSE_TRANSMISSION_SHIFT);
    custom_d = encodeStandardDiffuseTransmission(vec4<f32>(_dt_rgb, _dt_f), false);
  } else if (u_mat.physical0.x > 0.001) {
    nr_packed.y = nr_packed.y | STANDARD_GBUFFER_CLEAR_COAT_BIT;
    let cc_rough_aa = clamp(specularAntiAliasedRoughness(max(u_mat.physical0.y, 0.045), normal_spread), 0.045, 1.0);
    custom_d = pack4x8unorm(vec4<f32>(saturate(u_mat.physical0.x), cc_rough_aa, 0.0, 0.0));
  }
  out.normal_packed = nr_packed;
  out.specular_packed = encodeStandardReflectance(f0_dielectric, spec_f90);
  out.albedo_packed = encodeStandardReflectance(base, metallic);
  out.context_packed = vec2<u32>(ctx_word, custom_d);
#ifndef DYNAMIC_GI_FILL_ONLY
  out.receiver_packed = vec2<u32>(encodeStandardReceiverNormal(geom_n), in.obj_meta.y);
#endif
#ifdef WITH_TEMPORAL
  out.temporal = temporal_out;
#endif