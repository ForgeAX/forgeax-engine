__FX_TPL_0__
  var _lumen_tr_gi = vec4<f32>(0.0);
  if (is_transparent && (u_view.subsurface_profile_meta.w & 1u) != 0u) {
    _lumen_tr_gi = kernel_sample_lumen_translucency_gi(in.world_pos, u_view.camera_pos_exposure.xyz);
  }
  var ssr_hit = vec4<f32>(0.0);
  let _lumen_tr_ssr = is_transparent && (u_view.subsurface_profile_meta.w & 2u) != 0u;
  let _ssr_rough = __FX_TPL_1__;
  let _want_ssr = (u_view.ssr_params.x > 0.5 && !is_transparent && _ssr_rough < u_view.ssr_params.w) || (_lumen_tr_ssr && _ssr_rough < max(u_view.ssr_params.w, 0.5));
  if (_want_ssr) {
    let ssr_r = normalize(reflect(-v, n));
    var _ssr_vp = u_view.ssr_prev_view_proj;
    if (_lumen_tr_ssr) {
      _ssr_vp = u_view.view_proj;
    }
    let _ssr_p = select(u_view.ssr_params, vec4<f32>(1.0, max(u_view.ssr_params.y, 16.0), max(u_view.ssr_params.z, 0.25), max(u_view.ssr_params.w, 0.5)), _lumen_tr_ssr);
    let raw_ssr = kernel_trace_inline_ssr(
      in.world_pos,
      n,
      ssr_r,
      _ssr_rough,
      u_view.view_proj,
      _ssr_vp,
      _ssr_p,
      u_view.ssr_proj_meta,
    );
    ssr_hit = vec4<f32>(raw_ssr.rgb / max(u_view.camera_pos_exposure.w, 1e-4), raw_ssr.a);
  }