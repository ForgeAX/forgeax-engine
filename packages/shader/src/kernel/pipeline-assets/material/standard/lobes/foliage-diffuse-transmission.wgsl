
        if (diff_trans_factor > 0.0) {
          let _wrap = saturate((0.5 - _signed_nl) / 2.25);
          let _fol_t = _wrap * d_ggx(saturate(-dot(v, l)), 0.6);
          _diff_lobe = _diff_lobe + (diff_trans_color * diff_trans_factor * (1.0 - metallic)) * _fol_t;
        }