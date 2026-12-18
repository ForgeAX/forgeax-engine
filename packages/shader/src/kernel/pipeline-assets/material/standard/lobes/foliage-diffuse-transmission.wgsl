
        if (diff_trans_factor > 0.0) {
          let _wrap = clamp((0.5 - _signed_nl) / 2.25, 0.0, 1.0);
          let _fol_t = _wrap * d_ggx(clamp(-dot(v, l), 0.0, 1.0), 0.36);
          _diff_lobe = _diff_lobe + (diff_trans_color * diff_trans_factor * (1.0 - metallic)) * _fol_t;
        }