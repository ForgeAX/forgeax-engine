
        let _signed_nl = dot(n, l);
        let _nl = max(_signed_nl, 0.0);
        let _signed_nls = dot(n, spec_l);
        let _nls = max(_signed_nls, 0.0);
        let _vl = dot(v, spec_l);
        let _sun_sin = select(0.0, clamp(sin(u_view.translated_world_origin.w), 0.0, 0.2), kind == 0u);
        let _disc = sunDiscSpecularTerms(_signed_nls, dot(n, v), _vl, _sun_sin, roughness * roughness);
        let _nh = _disc.x;
        let _vh = _disc.y;
        let _d_energy = spec_energy * _disc.z;
        var _dv = d_ggx(_nh, roughness * roughness) * _d_energy * v_ggx_smith_correlated(ndotv, max(_nls, 1e-4), roughness * roughness);
STD_DIRECT_ANISO_STMT
#ifdef STD_HAS_IRIDESCENCE
        let _f_d_vh = kernel_f_schlick(_vh, f0_dielectric, spec_f90);
        let _f_m_vh = kernel_f_schlick(_vh, base, 1.0);
        let _f_d_direct = evaluateIridescenceDirectFresnel(f0_dielectric, _f_d_vh, irid_strength, irid_ior, irid_thickness_nm, _vh);
        let _f_m_direct = evaluateIridescenceDirectFresnel(base, _f_m_vh, irid_strength, irid_ior, irid_thickness_nm, _vh);
        var _raw_spec = _dv * mix(_f_d_direct, _f_m_direct, metallic) * ms_comp;
        let _kd = max(vec3<f32>(1.0) - _f_d_direct, vec3<f32>(0.0)) * (1.0 - metallic);
#else
        var _raw_spec = _dv * kernel_f_schlick(_vh, f0, spec_f90) * ms_comp;
        let _kd = max(vec3<f32>(1.0) - kernel_f_schlick(_vh, f0_dielectric, spec_f90), vec3<f32>(0.0)) * (1.0 - metallic);
#endif
        var _raw_diff = _kd * base_diff * (1.0 / PI);
STD_DIRECT_SHEEN_STMT
        var _diff_lobe = _raw_diff * _nl;
        var _spec_lobe = _raw_spec * _nls;
STD_DIRECT_CLEARCOAT_STMT
STD_DIRECT_FOLIAGE_STMT
#ifdef STD_HAS_SUBSURFACE
        _diff_lobe = _diff_lobe + subsurfaceTransmission(_signed_nl, dot(v, l), 1.0);
#endif
        direct_diffuse = direct_diffuse + _diff_lobe * radiance;
        direct_specular = direct_specular + _spec_lobe * radiance;
