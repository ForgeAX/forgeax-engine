
  let _is_tr_mat = (mat_flags & 1u) != 0u;
  if (!__FX_SIMPLE_VIEW__) {
    if (u_view.ssr_proj_meta.w > 0.5 && !_is_tr_mat) {
      let _ao_dims = vec2<i32>(textureDimensions(t_ssao_mask, 0));
      let _ao_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), _ao_dims - vec2<i32>(1));
      ao = min(ao, textureLoad(t_ssao_mask, _ao_px, 0).r);
    }
  }
  var _lumen_tr_gi = vec4<f32>(0.0);
  if (_is_tr_mat && !__FX_SIMPLE_VIEW__ && (u_view.subsurface_profile_meta.w & 1u) != 0u) {
    _lumen_tr_gi = kernel_sample_lumen_translucency_gi(in.world_pos, n, u_view.camera_pos_exposure.xyz);
  }
  var ssr_hit = vec4<f32>(0.0);
  let _lumen_tr_hwrt = _is_tr_mat && !__FX_SIMPLE_VIEW__ && (u_view.subsurface_profile_meta.w & 8u) != 0u && kernel_lumen_refl_enabled();
  let _lumen_tr_ssr = _is_tr_mat && !__FX_SIMPLE_VIEW__ && !_lumen_tr_hwrt && (u_view.subsurface_profile_meta.w & 2u) != 0u;
  // UE 5.8 ScreenSpaceReflections.usf GetRoughness(SHADINGMODELID_CLEAR_COAT): blend to clearcoat roughness/normal by clearcoat factor.
  let _ssr_rough = mix(roughness, clearcoat_rough, clearcoat_factor);
  let _ssr_n_raw = mix(n, clearcoat_n, clearcoat_factor);
  let _ssr_n = select(clearcoat_n, normalize(_ssr_n_raw), dot(_ssr_n_raw, _ssr_n_raw) > 1e-6);
  let _want_ssr = (__FX_ALLOW_SSR__u_view.ssr_params.x > 0.5 && !_is_tr_mat && _ssr_rough < u_view.ssr_params.w) || (_lumen_tr_ssr && _ssr_rough < max(u_view.ssr_params.w, 0.5));
  if (_lumen_tr_hwrt) {
    // UE 5.9.0 FrontLayerTranslucencyReflection + LumenTranslucencyRadianceCache:
    // front-most smooth transparent surface consumes HWRT Lumen reflections (bound at t_ssr_history)
    // gated by front-layer depth match (t_hzb) and live u_lumen.refl_params.y; non-front-layer
    // (back faces, multi-layer glazing, translucent behind glass) and rough surfaces fall back to
    // parallax-corrected World-Space Radiance Cache glossy reflections instead of outdoor SkyLight IBL.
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
        normalize(reflect(-v, _ssr_n)),
        _ssr_rough,
      );
      if (_rc_refl.a > 0.0) {
        ssr_hit = vec4<f32>(mix(_rc_refl.rgb, ssr_hit.rgb, ssr_hit.a), max(ssr_hit.a, _rc_refl.a));
      }
    }
  } else if (_want_ssr) {
    var _ssr_vp = u_view.ssr_prev_view_proj;
    if (_lumen_tr_ssr) {
      _ssr_vp = u_view.view_proj;
    }
    let _ssr_p = select(u_view.ssr_params, vec4<f32>(1.0, max(u_view.ssr_params.y, 16.0), max(u_view.ssr_params.z, 0.25), max(u_view.ssr_params.w, 0.5)), _lumen_tr_ssr);
    let _raw_ssr = kernel_trace_inline_ssr(in.world_pos, _ssr_n, normalize(reflect(-v, _ssr_n)), _ssr_rough, u_view.view_proj, _ssr_vp, _ssr_p, u_view.ssr_proj_meta);
    ssr_hit = vec4<f32>(_raw_ssr.rgb / select(1.0, u_view.camera_pos_exposure.w, u_view.camera_pos_exposure.w > 0.0), _raw_ssr.a);
  }