
      if (!contact_applied) {
        contact_applied = true;
        if (!is_transparent && in.obj_meta.x != 0u) {
          atten = atten * _fsd_contact;
        }
      }