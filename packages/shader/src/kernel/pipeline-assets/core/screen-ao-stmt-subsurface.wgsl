  let _curr_frame_ssr = (u_view.subsurface_profile_meta.w & 32u) != 0u;
  var _lumen_tr_gi = vec4<f32>(0.0);
  if ((is_transparent || _curr_frame_ssr) && (u_view.subsurface_profile_meta.w & 1u) != 0u) {
    _lumen_tr_gi = kernel_sample_lumen_translucency_gi(in.world_pos, u_view.camera_pos_exposure.xyz);
  }
  var ssr_hit = vec4<f32>(0.0);
  let _lumen_tr_hwrt = is_transparent && !_curr_frame_ssr && (u_view.subsurface_profile_meta.w & 8u) != 0u;
  let _lumen_tr_ssr = (is_transparent || _curr_frame_ssr) && !_lumen_tr_hwrt && (u_view.subsurface_profile_meta.w & 2u) != 0u;
  let _ssr_rough = __FX_TPL_1__;
  let _want_ssr = (__FX_ALLOW_SSR__u_view.ssr_params.x > 0.5 && (!is_transparent || _curr_frame_ssr) && _ssr_rough < u_view.ssr_params.w) || (_lumen_tr_ssr && _ssr_rough < max(u_view.ssr_params.w, 0.5));
  if (_lumen_tr_hwrt) {
    // UE 5.9.0 FrontLayerTranslucencyReflection: front-most transparent surface consumes HWRT Lumen reflections
    // (bound at t_ssr_history) gated by exact front-layer depth match (bound at t_hzb).
    let _fl_dims = vec2<i32>(textureDimensions(t_ssr_history, 0));
    if (_fl_dims.x > 1 || _fl_dims.y > 1) {
      let _fl_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), _fl_dims - vec2<i32>(1));
      let _fl_d_dims = vec2<i32>(textureDimensions(t_hzb, 0));
      let _fl_d_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), _fl_d_dims - vec2<i32>(1));
      let _fl_depth = textureLoad(t_hzb, _fl_d_px, 0).r;
      let _fl_match = _fl_depth > 0.0 && abs(in.pos.z - _fl_depth) <= max(_fl_depth * 0.02, 1e-4);
      if (_fl_match) {
        let _fl_tap = textureLoad(t_ssr_history, _fl_px, 0);
        if (_fl_tap.r >= 0.0 && _fl_tap.a > 0.0) {
          let _fl_fade = saturate((0.55 - _ssr_rough) / 0.12);
          ssr_hit = vec4<f32>(max(_fl_tap.rgb, vec3<f32>(0.0)) / max(u_view.camera_pos_exposure.w, 1e-4), _fl_fade);
        }
      }
    }
  } else if (_want_ssr) {
    let ssr_r = normalize(reflect(-v, n));
    var _ssr_vp = u_view.ssr_prev_view_proj;
    if (_lumen_tr_ssr || _curr_frame_ssr) {
      _ssr_vp = u_view.view_proj;
    }
    let _ssr_p = select(u_view.ssr_params, vec4<f32>(1.0, max(u_view.ssr_params.y, 16.0), max(u_view.ssr_params.z, 0.25), max(u_view.ssr_params.w, 0.5)), _lumen_tr_ssr);