  var fb_contact_vis = 1.0;
  if (recv_shadow && !is_transparent && u_scene.shadow_params.w > 0.5) {
    let cm_dims = vec2<i32>(textureDimensions(t_contact_mask, 0));
    let cm_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), cm_dims - vec2<i32>(1));
    fb_contact_vis = textureLoad(t_contact_mask, cm_px, 0).r;
  }