
        if (cloth_weight > 0.0 && _nl > 0.0) {
          let _sl = evaluateDirectSheen(_raw_diff, _raw_spec, SheenLayer(sheen_tint, sheen_rough, cloth_weight), ndotv, _nl, _nh, _vh);
          _raw_diff = _sl.diffuse;
          _raw_spec = _sl.specular;
        }