      if (recv_shadow && (light.flags_meta.y & 1u) != 0u && i == shadow_idx) {
        let dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
        let projection = textureLoad(t_scene_backdrop, clamp(px, vec2<i32>(0), dims - vec2<i32>(1)), 0);
        let projected_visibility = dot(round(projection.gb * 255.0), vec2<f32>(256.0, 1.0)) / 65535.0;
        atten = mix(1.0, projected_visibility, decode_light_shadow_params(light.extra).x);
        sss_trans_vis = atten;
      }
