
        if (aniso_lobe.strength > 0.0) {
          _dv = anisotropicDVisibility(aniso_lobe, spec_l, _vl, ndotv, _nls, _nh) * _d_energy;
        }