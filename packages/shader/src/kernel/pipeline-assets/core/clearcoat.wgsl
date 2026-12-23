      let _sheen_e_dir = select(1.0, saturate(1.0 - sheen * max(sheen_color.r, max(sheen_color.g, sheen_color.b)) * max(ibl_sheen_brdf(ndotv, sheen_rough), ibl_sheen_brdf(max(dot(n, l), 0.0), sheen_rough))), sheen > 0.0);
      direct = direct + eval_physical_brdf(n, v, l, spec_l, spec_energy, base, f0, spec_f90, roughness, metallic, ndotv, ms_comp, kd_f0_d, kd_one_minus_m, clearcoat, cc_rough, 0.0, sheen_color, sheen_rough, transmission, anisotropy, aniso_t, aniso_b, cc_to_light, cc_source_ext) * (radiance * _sheen_e_dir);
      if (sheen > 0.0) {
        sheen_direct = sheen_direct + eval_direct_sheen(n, v, l, ndotv, sheen, sheen_color, sheen_rough) * radiance;
      }