  __FX_TPL_0__
  let lit_dd_raw = (diffuse_albedo * (direct_diff_irr + indirect_diff_irr) + direct_spec + direct_area + direct_trans) * u_view.camera_pos_exposure.w;
  let lit_diffuse_direct = kernel_sanitize_hdr(select(apply_view_fog(lit_dd_raw, world_pos, true), lit_dd_raw, skip_inline_fog));
  let refl_raw = indirect_specular * u_view.camera_pos_exposure.w;
  let refl_fallback = kernel_sanitize_hdr(select(apply_view_fog(refl_raw, world_pos, true), refl_raw, skip_inline_fog));
  return DeferredLightingReflOut(
    vec4<f32>(lit_diffuse_direct, 0.0),
    vec4<f32>(refl_fallback, 1.0),
    vec4<f32>(spec_env_response, roughness),
  );