
  let _is_tr_mat = (mat_flags & 1u) != 0u;
  if (!__FX_SIMPLE_VIEW__) {
    if (u_view.ssr_proj_meta.w > 0.5 && !_is_tr_mat) {
      let _ao_dims = vec2<i32>(textureDimensions(t_ssao_mask, 0));
      let _ao_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), _ao_dims - vec2<i32>(1));
      ao = ao * textureLoad(t_ssao_mask, _ao_px, 0).r;
    }
  }
  var _lumen_tr_gi = vec4<f32>(0.0);
  if (_is_tr_mat && !__FX_SIMPLE_VIEW__ && (u_view.subsurface_profile_meta.w & 1u) != 0u) {
    _lumen_tr_gi = kernel_sample_lumen_translucency_gi(in.world_pos, u_view.camera_pos_exposure.xyz);
  }
  var ssr_hit = vec4<f32>(0.0);
  let _lumen_tr_ssr = _is_tr_mat && !__FX_SIMPLE_VIEW__ && (u_view.subsurface_profile_meta.w & 2u) != 0u;
  // UE 5.8 ScreenSpaceReflections.usf GetRoughness(SHADINGMODELID_CLEAR_COAT): blend to clearcoat roughness/normal by clearcoat factor.
  let _ssr_rough = mix(roughness, clearcoat_rough, clearcoat_factor);
  let _ssr_n_raw = mix(n, clearcoat_n, clearcoat_factor);
  let _ssr_n = select(clearcoat_n, normalize(_ssr_n_raw), dot(_ssr_n_raw, _ssr_n_raw) > 1e-6);
  let _want_ssr = (__FX_ALLOW_SSR__u_view.ssr_params.x > 0.5 && !_is_tr_mat && _ssr_rough < u_view.ssr_params.w) || (_lumen_tr_ssr && _ssr_rough < max(u_view.ssr_params.w, 0.5));
  if (_want_ssr) {
    var _ssr_vp = u_view.ssr_prev_view_proj;
    if (_lumen_tr_ssr) {
      _ssr_vp = u_view.view_proj;
    }
    let _ssr_p = select(u_view.ssr_params, vec4<f32>(1.0, max(u_view.ssr_params.y, 16.0), max(u_view.ssr_params.z, 0.25), max(u_view.ssr_params.w, 0.5)), _lumen_tr_ssr);
    let _raw_ssr = kernel_trace_inline_ssr(in.world_pos, _ssr_n, normalize(reflect(-v, _ssr_n)), _ssr_rough, u_view.view_proj, _ssr_vp, _ssr_p, u_view.ssr_proj_meta);
    ssr_hit = vec4<f32>(_raw_ssr.rgb / max(u_view.camera_pos_exposure.w, 1e-4), _raw_ssr.a);
  }