
  let view_pos = u_view.view_mat * vec4<f32>(in.world_pos, 1.0);
  let view_depth = max(-view_pos.z, 0.0);
  return vec4<f32>(0.0, 0.0, log2(1.0 + view_depth), 1.0 - surface_reactive);