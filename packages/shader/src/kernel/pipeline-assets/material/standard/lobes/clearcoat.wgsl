
        if (clearcoat_factor > 0.0) {
          let _cc_a = clearcoat_rough * clearcoat_rough;
          let _cc_layer = ClearcoatLayer(clearcoat_factor, clearcoat_rough, _cc_a, clearcoat_n);
          var _cc_res = evaluateClearcoatDirect(_cc_layer, v, l, 1.0);
          if (kind == 0u) {
            if (_sun_sin > 0.0) {
              let _cc_snl = dot(clearcoat_n, l);
              let _cc_disc = sunDiscSpecularTerms(_cc_snl, dot(clearcoat_n, v), dot(v, l), _sun_sin, max(_cc_a, 0.0004));
              _cc_res = evaluateClearcoatDirectFromTerms(_cc_layer, max(_cc_snl, 0.0), _cc_disc.x, _cc_disc.y, _cc_disc.z);
            }
          } else {
            let _cc_ps = punctual_specular_source(l, to_l, light.source_ext, clearcoat_n, v, _cc_a);
            _cc_res = evaluateClearcoatDirect(_cc_layer, v, _cc_ps.l, _cc_ps.energy);
          }
          _diff_lobe = _diff_lobe * _cc_res.baseScale;
          _spec_lobe = _spec_lobe * _cc_res.baseScale + vec3<f32>(_cc_res.coatSpecular);
        }