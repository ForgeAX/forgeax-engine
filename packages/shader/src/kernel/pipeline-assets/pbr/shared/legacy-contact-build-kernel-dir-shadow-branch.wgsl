
      if (!contact_applied) {
        contact_applied = true;
        if (!__FX_SIMPLE_VIEW__ && (u_view.view_flags.x & 64u) != 0u && !is_transparent && in.obj_meta.x != 0u) {
          let c_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
          let c_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
          atten = atten * textureLoad(t_scene_backdrop, c_px, 0).r;
        }
      }