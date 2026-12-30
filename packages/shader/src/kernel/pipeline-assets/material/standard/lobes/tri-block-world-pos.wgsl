
  let tri_obj = u_mat.extra[9].w > 0.5;
  let tri_pos = select(in.world_pos, in.local_pos, tri_obj);
  let tri_norm = select(geom_n, normalize(select(in.local_pos, in.world_n, dot(in.world_n, in.world_n) > 1e-6)), tri_obj);
#ifdef STD_COMPUTE_MODE
  let tri_dpos_dx = select(dpos_dx, dlocal_pos_dx, tri_obj);
  let tri_dpos_dy = select(dpos_dy, dlocal_pos_dy, tri_obj);
#endif
