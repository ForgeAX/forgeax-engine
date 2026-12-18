  var fb_contact_vis = 1.0;
  if (recv_shadow && fs_screen_ready) {
    fb_contact_vis = sampleStandardContactShadow(in.world_pos, u_scene.view_proj, fs_screen_size, t_contact_mask);
  }