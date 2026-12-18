
  let _subsurf_mm = vec4<f32>(u_mat.subsurface.rgb * 12.0, select(sss_scatter_weight, 0.0, __FX_TPL_0__));
  let _g_out = encodeStandardGBuffer(
    n, geom_n, roughness, base, metallic, vec4<f32>(f0_dielectric, spec_f90), ao,
    emissive, alpha, 0u, in.obj_meta.x != 0u, in.obj_meta.y, _subsurf_mm,
    __FX_TPL_1__, vec4<f32>(diff_trans_color, diff_trans_factor),
  );
  let _skip_fog_bit = select(0u, 0x100000u, skip_fog);
  out.normal_packed = vec2<u32>(_g_out.normal_roughness.x, _g_out.normal_roughness.y | (__FX_TPL_2__));
  out.specular_packed = _g_out.dielectric_specular;
  out.albedo_packed = _g_out.albedo_metallic;
  let _fol_ctx_y = pack_rgba8_unorm_u32(vec4<f32>(sqrt(clamp(diff_trans_color, vec3<f32>(0.0), vec3<f32>(1.0))), 0.0));
  out.context_packed = vec2<u32>(
    _g_out.lighting_context.x | _skip_fog_bit,
    __FX_TPL_3__,
  );
  out.receiver_packed = _g_out.receiver_geometry;__FX_TPL_4__