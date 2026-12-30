
#ifdef STD_GBUFFER_COLORED_SSS
  let _subsurf_mm = vec4<f32>(u_mat.subsurface.rgb * 12.0, select(sss_scatter_weight, 0.0, true));
#else
  let _subsurf_mm = vec4<f32>(u_mat.subsurface.rgb * 12.0, select(sss_scatter_weight, 0.0, false));
#endif
  let _g_out = encodeStandardGBuffer(
    n, geom_n, roughness, base, metallic, vec4<f32>(f0_dielectric, spec_f90), ao,
    emissive, alpha, 0u, in.obj_meta.x != 0u, in.obj_meta.y, _subsurf_mm,
#ifdef STD_GBUFFER_HAS_DIRECT_DFG
    true, vec4<f32>(diff_trans_color, diff_trans_factor),
#else
    false, vec4<f32>(diff_trans_color, diff_trans_factor),
#endif
  );
  let _skip_fog_bit = select(0u, 0x100000u, skip_fog);
  out.normal_packed = vec2<u32>(_g_out.normal_roughness.x, _g_out.normal_roughness.y | (STD_GBUFFER_EXTRA_BITS_EXPR));
  out.specular_packed = _g_out.dielectric_specular;
  out.albedo_packed = _g_out.albedo_metallic;
  let _fol_ctx_y = pack_rgba8_unorm_u32(vec4<f32>(sqrt(saturate(diff_trans_color)), 0.0));
  out.context_packed = vec2<u32>(
    _g_out.lighting_context.x | _skip_fog_bit,
#ifdef STD_GBUFFER_COLORED_SSS
    pack_rgba8_unorm_u32(vec4<f32>(sqrt(saturate(sss_color)), saturate(sss_opacity))),
#elif STD_GBUFFER_CLEARCOAT
    select(_g_out.lighting_context.y, pack_rgba8_unorm_u32(vec4<f32>(clearcoat_factor, clearcoat_rough, 0.0, 0.0)), clearcoat_factor > 0.0 && sss_scatter_weight <= 0.1),
#else
    select(_g_out.lighting_context.y, _fol_ctx_y, diff_trans_factor > 0.0 && sss_scatter_weight <= 0.1),
#endif
  );
  out.receiver_packed = _g_out.receiver_geometry;
