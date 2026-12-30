
  let _s_planes = array<vec4<f32>, 6>(
    u_view.clip_plane,
    u_view.clip_plane1,
    vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0),
  );
  let _s_cnt = select(0.0, select(1.0, 2.0, dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0), u_view.clip_meta.x > 0.5 && (dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0 || dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0));
#ifdef STD_HAS_LOCAL_CLIP
  applyViewClipping(in.world_pos, true, _s_planes, vec4<f32>(_s_cnt, u_view.clip_meta.y, 1.0, 0.0));
#else
  applySceneClipping(in.world_pos, true, _s_planes, vec4<f32>(_s_cnt, u_view.clip_meta.y, 1.0, 0.0));
#endif
  applyLocalClipping(in.world_pos, true, u_mat.clip_planes, u_mat.clip_control);
