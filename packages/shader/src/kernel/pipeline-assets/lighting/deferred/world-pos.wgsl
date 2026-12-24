
      if (recv_shadow && atten > 0.0 && dot(n, l) > 0.0) {
        atten = atten * deferred_directional_capsule_shadow(world_pos, px, l);
      }