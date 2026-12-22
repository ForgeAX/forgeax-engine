#ifdef WATER_SLW_HOOK_SPECULAR
  f0_dielectric = vec3<f32>(_slw_f0 * _slw_refl_scale);
  spec_f90 = _slw_refl_scale;
  f0 = mix(vec3<f32>(_slw_f0 * _slw_refl_scale), vec3<f32>(0.04) * _slw_refl_scale, _slw_foam_cov);
#endif
#ifdef WATER_SLW_HOOK_DIRECT
      let _slw_refracted_ray = refract(-v, n, select(1.0 / _slw_ior, _slw_ior, _slw_underwater_face));
      let _slw_schlick_k = 1.55 * _slw_phase_g - 0.55 * _slw_phase_g * _slw_phase_g * _slw_phase_g;
      let _slw_phase_denom = max(1.0 + _slw_schlick_k * dot(l, _slw_refracted_ray), 1e-4);
      let _slw_phase = select(0.0, (1.0 - _slw_schlick_k * _slw_schlick_k) / (12.5663706144 * _slw_phase_denom * _slw_phase_denom), dot(_slw_refracted_ray, _slw_refracted_ray) > 0.0);
      let _slw_macro_up = select(_slw_geom_normal, -_slw_geom_normal, _slw_underwater_face);
      let _slw_light_horizon = select(1.0, smoothstep(-0.02, 0.04, dot(_slw_macro_up, l)), kind == 0u);
      let _slw_crest_sss = max(0.0, in.water_meta.z) * pow(clamp(dot(v, -l + n * 0.65), 0.0, 1.0), 3.0) * _slw_sigma_s * 2.2;
      direct = direct + (_slw_scatter_int * _slw_phase + _slw_crest_sss) * radiance * _slw_scatter_open * _slw_light_horizon;
      if (kind == 0u && _slw_behind_hit && !_slw_underwater_face && _slw_caustics_intensity > 0.001) {
        let _slw_caustics_mod = slwEvalSeabedCaustics(
          _slw_behind_world,
          _slw_water_level_y,
          _slw_light_distance_m,
          l,
          _slw_ior,
          _slw_time_s,
          _slw_flow_advection,
        );
        let _slw_caustics_scale = clamp(_slw_caustics_mod * clamp(atten, 0.0, 1.0) * _slw_caustics_intensity, vec3<f32>(-0.35), vec3<f32>(3.0));
        emissive = max(emissive + _slw_transmitted * _slw_caustics_scale, vec3<f32>(0.0));
      }
#endif
#ifdef WATER_SLW_HOOK_INDIRECT
    // UE 5.9.0 SingleLayerWaterComposite.usf:159-165, 250-252: apply one shared EnvBRDF + specular scale
    // and ShoreOpacity fade to both IBL and screen reflections, preserving planar_refl priority.
    let _slw_dfg = env_approximate_dfg(roughness, ndotv);
    let _slw_env_brdf = f0_dielectric * _slw_dfg.x + vec3<f32>(_slw_dfg.y);
    let _slw_screen_w = _slw_screen_refl.a * (1.0 - planar_refl.a);
    indirect_specular = mix(indirect_specular, _slw_screen_refl.rgb * _slw_env_brdf * (1.0 - _slw_foam_cov), _slw_screen_w) * _slw_refl_scale * _slw_shore_opacity;
    // UE 5.9.0 SingleLayerWaterShading.ush:216: IsotropicPhase() * PI = 0.25 ambient sky in-scattering;
    // foam emissive (M_Water_Master water-surface.wgsl:324) is modulated by sky ambient irradiance rather than constant self-glow.
    let _slw_sky_amb = env_irr_out * 0.25;
    indirect_diffuse = indirect_diffuse + _slw_scatter_int * _slw_sky_amb * _slw_scatter_open + max(u_mat.extra[12u].xyz, vec3<f32>(0.0)) * _slw_foam_cov * _slw_sky_amb;
#endif
