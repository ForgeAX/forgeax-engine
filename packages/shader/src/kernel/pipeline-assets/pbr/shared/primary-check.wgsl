        if (is_primary_dir && !is_transparent) {
          let dir_sh = decode_light_shadow_params(light.extra);
          atten = mix(1.0, _fsd_sun_shadow, dir_sh.x);
          contact_applied = true;
        } else if (is_primary_dir || light.flags_meta.z > 0u) {