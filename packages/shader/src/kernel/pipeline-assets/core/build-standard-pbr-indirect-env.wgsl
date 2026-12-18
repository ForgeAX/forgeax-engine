    let _dfg = env_approximate_dfg(roughness, ndotv);
    let _ems = clamp(1.0 - _dfg.x - _dfg.y, 0.0, 1.0);
    let _single_d = f0_dielectric * _dfg.x + vec3<f32>(_dfg.y * dielectric_f90);
    let _favg_d = f0_dielectric + (vec3<f32>(1.0) - f0_dielectric) * (1.0 / 21.0);
    let _multi_d = _single_d * _favg_d * _ems / max(vec3<f32>(1.0) - _ems * _favg_d, vec3<f32>(1e-6));
    let _single_m = base * _dfg.x + vec3<f32>(_dfg.y);
    let _favg_m = base + (vec3<f32>(1.0) - base) * (1.0 / 21.0);
    let _multi_m = _single_m * _favg_m * _ems / max(vec3<f32>(1.0) - _ems * _favg_m, vec3<f32>(1e-6));
    let _single = mix(_single_d, _single_m, metallic);
    let _multi = mix(_multi_d, _multi_m, metallic);
    let _spec_ao = clamp(pow(max(ndotv + ao, 0.0), r2) - 1.0 + ao, 0.0, 1.0);
    indirect_specular = env_rad * _single * _spec_ao + env_irr * _multi * ao;
    let _kd = max(vec3<f32>(1.0) - _single_d - _multi_d, vec3<f32>(0.0)) * (1.0 - metallic);
    indirect_diffuse = base_diff * _kd * env_irr * ao;
__FX_TPL_0__
    ambient = indirect_diffuse + indirect_specular;