  __FX_TPL_0__
  let sss_active = diffuse_to_subsurface;
  let total_diff_irr = (direct_diff_irr + indirect_diff_irr) * u_view.camera_pos_exposure.w;
  let split_spec_raw = (direct_spec + direct_area + direct_trans) * u_view.camera_pos_exposure.w;
  let full_dd_raw = (diffuse_albedo * (direct_diff_irr + indirect_diff_irr) + direct_spec + direct_area + direct_trans) * u_view.camera_pos_exposure.w;
  let dd_raw = select(full_dd_raw, split_spec_raw, sss_active);
  let lit_diffuse_direct = kernel_sanitize_hdr(select(apply_view_fog(dd_raw, world_pos, true), dd_raw, skip_inline_fog));
  let refl_raw = indirect_specular * u_view.camera_pos_exposure.w;
  let refl_fallback = kernel_sanitize_hdr(select(apply_view_fog(refl_raw, world_pos, true), refl_raw, skip_inline_fog));
  let sss_diff_out = select(vec3<f32>(0.0), kernel_sanitize_hdr(total_diff_irr), sss_active);
  let scatter_row = select(0u, sss_profile & 255u, is_compact && sss_active && packed_normal.x != 0u);
  let eff_ssr_rough = mix(roughness, clearcoat_rough, clearcoat_factor);
  return DeferredLightingReflSssOut(
    vec4<f32>(lit_diffuse_direct, 0.0),
    vec4<f32>(refl_fallback, 1.0),
    vec4<f32>(spec_env_response, eff_ssr_rough),
    vec4<f32>(sss_diff_out, f32(scatter_row)),
  );