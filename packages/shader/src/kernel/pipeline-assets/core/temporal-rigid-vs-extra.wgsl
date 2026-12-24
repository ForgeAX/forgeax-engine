  let _t_cand = u32(max(obj.params1.w, 0.0) + 0.5);
  let _t_prev_obj = s_prev_objects[_t_cand];
  out.temporal_flags = select(0u, _t_prev_obj.temporal_meta.x, _t_cand > 0u);
  let _t_curr_clip = u_temporal_view.curr_vp * wp;
  let _t_prev_wp = select(wp, _t_prev_obj.prev_world * vec4<f32>(pos, 1.0), _t_cand > 0u);
  let _t_prev_clip = u_temporal_view.prev_vp * _t_prev_wp;
  out.clip_delta = _t_curr_clip - _t_prev_clip;