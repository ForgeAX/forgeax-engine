  let _curr_frame_ssr = (u_view.subsurface_profile_meta.w & 32u) != 0u;
  var _lumen_tr_gi = vec4<f32>(0.0);
  if ((is_transparent || _curr_frame_ssr) && (u_view.subsurface_profile_meta.w & 1u) != 0u) {
    _lumen_tr_gi = kernel_sample_lumen_translucency_gi(in.world_pos, n, u_view.camera_pos_exposure.xyz);
  }
  var ssr_hit = vec4<f32>(0.0);
  let _lumen_tr_hwrt = is_transparent && !_curr_frame_ssr && (u_view.subsurface_profile_meta.w & 8u) != 0u && kernel_lumen_refl_enabled();
  let _lumen_tr_ssr = (is_transparent || _curr_frame_ssr) && !_lumen_tr_hwrt && (u_view.subsurface_profile_meta.w & 2u) != 0u;
  let _ssr_rough = __FX_TPL_1__;
  let _want_ssr = (__FX_ALLOW_SSR__u_view.ssr_params.x > 0.5 && (!is_transparent || _curr_frame_ssr) && _ssr_rough < u_view.ssr_params.w) || (_lumen_tr_ssr && _ssr_rough < max(u_view.ssr_params.w, 0.5));
  if (_lumen_tr_hwrt) {
    // UE 5.9.0 FrontLayerTranslucencyReflection + LumenTranslucencyRadianceCache:
    // front-most smooth transparent surface consumes HWRT Lumen reflections (t_ssr_history)
    // gated by front-layer depth match (t_hzb) and live u_lumen.refl_params.y; non-front-layer
    // and rough surfaces fall back to parallax-corrected World-Space Radiance Cache reflections.
    let _fl_max_rough = kernel_lumen_refl_max_roughness();
    var _fl_used = false;
    let _fl_dims = vec2<i32>(textureDimensions(t_ssr_history, 0));
    if (_fl_dims.x > 1 || _fl_dims.y > 1) {
      let _fl_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), _fl_dims - vec2<i32>(1));
      let _fl_d_dims = vec2<i32>(textureDimensions(t_hzb, 0));
      let _fl_d_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), _fl_d_dims - vec2<i32>(1));
      let _fl_depth = textureLoad(t_hzb, _fl_d_px, 0).r;
      // UE 5.9.0 FrontLayerTranslucencyShared.ush:35 integer Reverse-Z DeviceZ ULP match.
      let _fl_match = _fl_depth > 0.0 && abs(bitcast<i32>(in.pos.z) - bitcast<i32>(_fl_depth)) <= 1024;
      if (_fl_match) {
        let _fl_tap = textureLoad(t_ssr_history, _fl_px, 0);
        if (_fl_tap.r >= 0.0 && _fl_tap.a > 0.0) {
          let _fl_fade = saturate((_fl_max_rough - _ssr_rough) / 0.12);
          if (_fl_fade > 0.0) {
            ssr_hit = vec4<f32>(max(_fl_tap.rgb, vec3<f32>(0.0)) / select(1.0, u_view.camera_pos_exposure.w, u_view.camera_pos_exposure.w > 0.0), _fl_fade);
            _fl_used = _fl_fade >= 0.999;
          }
        }
      }
    }
    if (!_fl_used) {
      let _rc_refl = kernel_sample_lumen_translucency_rc_refl(
        in.world_pos,
        u_view.camera_pos_exposure.xyz,
        normalize(reflect(-v, n)),
        _ssr_rough,
      );
      if (_rc_refl.a > 0.0) {
        ssr_hit = vec4<f32>(mix(_rc_refl.rgb, ssr_hit.rgb, ssr_hit.a), max(ssr_hit.a, _rc_refl.a));
      }
    }
  } else if (_want_ssr) {
    let ssr_r = normalize(reflect(-v, n));
    var _ssr_vp = u_view.ssr_prev_view_proj;
    if (_lumen_tr_ssr || _curr_frame_ssr) {
      _ssr_vp = u_view.view_proj;
    }
    let _ssr_p = select(u_view.ssr_params, vec4<f32>(1.0, max(u_view.ssr_params.y, 16.0), max(u_view.ssr_params.z, 0.25), max(u_view.ssr_params.w, 0.5)), _lumen_tr_ssr);