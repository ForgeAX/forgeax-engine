
        let _signed_nl = dot(n, l);
        let _cornea_nl = max(_signed_nl, 0.0);
        let _terms = halfVectorTerms(_signed_nl, dot(n, v), dot(v, l));
        let _alpha_r = roughness * roughness;
        let _spec_brdf = vec3<f32>(d_ggx(_terms.x, _alpha_r) * v_ggx_smith_correlated(ndotv, max(_cornea_nl, 1e-4), _alpha_r)) * kernel_f_schlick(_terms.y, f0, spec_f90) * ms_comp;
        let _elobes = eyeDirectLobes(l, _cornea_nl, base * (1.0 / PI), _spec_brdf, radiance, f0, _terms.y);
        direct_diffuse = direct_diffuse + _elobes.diffuse;
        direct_specular = direct_specular + _elobes.specular;