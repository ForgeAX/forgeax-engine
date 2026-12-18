
      if (!contact_applied) {
        contact_applied = true;
        if ((u_view.view_flags.x & 64u) != 0u && shadow_idx == 0xffffffffu && !is_transparent && in.obj_meta.x != 0u) {
          atten = atten * dir_shadow;
        }
      }