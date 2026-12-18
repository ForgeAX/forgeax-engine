
      if (!contact_applied) {
        contact_applied = true;
        if (!is_transparent && in.obj_meta.x != 0u && shadow_idx == 0xffffffffu) {
          atten = atten * _fsd_sun_shadow;
        }
      }