  let fs_atlas_dims = textureDimensions(t_contact_mask, 0);
  let fs_screen_size = max(fs_atlas_dims / vec2<u32>(2u, 2u), vec2<u32>(1u, 1u));
  let fs_screen_ready = !is_transparent && fs_atlas_dims.x >= 2u && fs_atlas_dims.y >= 2u;
  if (fs_screen_ready) {
    let fs_decal_c = sampleStandardScreenData(in.world_pos, u_scene.view_proj, fs_screen_size, 1u, t_contact_mask);
    let fs_decal_n = sampleStandardScreenData(in.world_pos, u_scene.view_proj, fs_screen_size, 2u, t_contact_mask);
    let fs_decal_r = sampleStandardScreenData(in.world_pos, u_scene.view_proj, fs_screen_size, 3u, t_contact_mask);
    let fs_decal = applyStandardScreenDecals(base, n, roughness, fs_decal_c, fs_decal_n, fs_decal_r);
    base = fs_decal.baseColor;
    n = fs_decal.normalWS;
    roughness = clamp(fs_decal.roughness, 0.045, 1.0);
  }