
  if (!is_front && _view_plane_cnt > 0.5 && u_view.clip_meta.z > 0.5) {
    let _cap = viewClippingCap(in.world_pos, is_front, v_dir_early, _view_planes, _view_clip_ctrl);
    if (_cap.capped) {
      n = safeNormalizeNormal(_cap.normalWS);
    }
  }