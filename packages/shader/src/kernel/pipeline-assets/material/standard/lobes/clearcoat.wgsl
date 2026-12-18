
        if (clearcoat_factor > 0.0) {
          let _cc_res = evaluateClearcoatDirect(ClearcoatLayer(clearcoat_factor, clearcoat_rough, clearcoat_rough * clearcoat_rough, clearcoat_n), v, spec_l, _d_energy);
          _diff_lobe = _diff_lobe * _cc_res.baseScale;
          _spec_lobe = _spec_lobe * _cc_res.baseScale + vec3<f32>(_cc_res.coatSpecular);
        }