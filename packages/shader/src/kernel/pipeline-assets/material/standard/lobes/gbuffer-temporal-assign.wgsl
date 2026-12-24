
  let _temporal_view_pos = u_view.view_mat * vec4<f32>(in.world_pos, 1.0);
  out.temporal = vec4<f32>(0.0, 0.0, log2(1.0 + max(-_temporal_view_pos.z, 0.0)), surface_reactive);