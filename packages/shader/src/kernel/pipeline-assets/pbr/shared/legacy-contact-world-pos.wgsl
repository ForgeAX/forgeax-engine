      if (i == shadow_idx && (light.flags_meta.y & 1u) != 0u) {
        let dir_sh_int = decode_light_shadow_params(light.extra).x;
        atten = mix(1.0, dir_shadow, dir_sh_int);
      } else if (
        in.obj_meta.x != 0u &&
        (light.flags_meta.y & 1u) != 0u &&
        light.flags_meta.z > 0u &&
        u_view.light_meta.y != 0u
      ) {
        let dir_slot = min(light.flags_meta.z - 1u, 3u);
        let dir_sh = decode_light_shadow_params(light.extra);
        let dir_sp = sample_cascade_pcf(dir_slot, in.world_pos, geom_n, in.pos.xy, true, dir_sh.y, dir_sh.z);
        if (dir_sp.y > 0.5) {
          atten = mix(1.0, dir_sp.x, dir_sh.x);
        }
      }
#ifdef KERNEL_LEGACY_CONTACT
KERNEL_LEGACY_CONTACT_STMT
#endif