
  let tri_obj = u_mat.extra[9].w > 0.5;
  let tri_pos = select(in.world_pos, in.local_pos, tri_obj);
  let tri_norm = select(geom_n, normalize(select(in.local_pos, in.world_n, dot(in.world_n, in.world_n) > 1e-6)), tri_obj);