__FX_TPL_0__
  let hemi_dir = u_view.fog_params2.yzw;
  let hemi_up = select(vec3<f32>(0.0, 1.0, 0.0), normalize(hemi_dir), dot(hemi_dir, hemi_dir) > 1e-8);
  let sky_col = u_view.sky_color_intensity.rgb;
  let sky_i = u_view.sky_color_intensity.w;
  let hemi_irr = mix(u_view.ground_color_bias.rgb, sky_col, dot(n, hemi_up) * 0.5 + 0.5) * sky_i;
  let ibl_n = __FX_TPL_1__;
  let r2 = roughness * roughness;
  let off_s = saturate(1.0 - r2);
  let r_dir = normalize(mix(ibl_n, reflect(-v, ibl_n), off_s * (sqrt(off_s) + r2)));
  let cc_r2 = clearcoat_rough * clearcoat_rough;
  let cc_off = saturate(1.0 - cc_r2);
  let cc_r_dir = normalize(mix(clearcoat_n, reflect(-v, clearcoat_n), cc_off * (sqrt(cc_off) + cc_r2)));
__FX_TPL_2__
  let _env_dfg = __FX_TPL_3__;
  let _ems = saturate(1.0 - _env_dfg.x - _env_dfg.y);
  let _sd = f0_dielectric_ibl * _env_dfg.x + vec3<f32>(_env_dfg.y * spec_f90);
  let _md = environmentMultiScattering(_sd, _ems, f0_dielectric_ibl);
  let _sm = f0_metallic_ibl * _env_dfg.x + vec3<f32>(_env_dfg.y);
  let _mm = environmentMultiScattering(_sm, _ems, f0_metallic_ibl);
  let _single = mix(_sd, _sm, metallic);
  let _multi = mix(_md, _mm, metallic);
  let _spec_ao = saturate(pow(max(ndotv + ao, 0.0), r2) - 1.0 + ao)
    * standardHorizonSpecularOcclusion(r_dir, geom_n);
  let _kd_ibl = max(vec3<f32>(1.0) - _sd - _md, vec3<f32>(0.0)) * (1.0 - metallic);
  let _diff_ao = kernel_ao_multi_bounce(ao, base * (1.0 - metallic));
  var indirect_diffuse = (__FX_TPL_11__) * (_kd_ibl * env_irr + light_map_rgb * light_map_intensity) * _diff_ao;
  var indirect_specular = __FX_TPL_4__;__FX_TPL_5__
  var ambient = indirect_diffuse + indirect_specular;__FX_TPL_6__
  var emissive_out = emissive;__FX_TPL_7__
  var lit_sum = ambient + direct_diffuse + direct_specular + emissive_out;__FX_TPL_8____FX_TPL_9____FX_TPL_10__