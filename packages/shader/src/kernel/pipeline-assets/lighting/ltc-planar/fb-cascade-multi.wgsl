  let cascade_count = clamp(u32(u_scene.shadow_params.x + 0.5), 1u, 4u);
  let chosen = pick_cascade_layer(fb_shadow_view_depth(world_pos), cascade_count);
  let first = fb_sample_dir_cascade(chosen, world_pos, geom_n, pixel_xy);
  if (first.y > 0.5) {
    return first.x;
  }
  if (chosen + 1u >= cascade_count) {
    return 1.0;
  }
  let next = fb_sample_dir_cascade(chosen + 1u, world_pos, geom_n, pixel_xy);
  return select(1.0, next.x, next.y > 0.5);
