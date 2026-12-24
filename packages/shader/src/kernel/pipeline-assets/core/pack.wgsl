
  let _curr_clip_f = u_temporal_view.curr_vp * vec4<f32>(in.world_pos, 1.0);
  let temporal_out = packSceneTemporalV1WithValidity(
    _curr_clip_f,
    _curr_clip_f - in.clip_delta,
    u_temporal_view.temporal_projection,
    f32(in.temporal_flags & 1u),
    (in.temporal_flags & 2u) == 0u,
  );