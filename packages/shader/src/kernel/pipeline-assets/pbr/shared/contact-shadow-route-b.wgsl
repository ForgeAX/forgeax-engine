
      if (!contact_applied && u_view.shadow_pcss_params.z <= 0.5) {
        contact_applied = true;
        if (!is_transparent && in.obj_meta.x != 0u) {
          atten = atten * _fsd_contact;
        }
      }