
  let uv_arr = unpack_vs_uvs(in);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let obj_w = s_objects[in.obj_meta.w].world;
  let obj_to_world = mat3x3<f32>(obj_w[0].xyz, obj_w[1].xyz, obj_w[2].xyz);
  let raw_mat_flags = u32(u_mat.pbr_params.w + 0.5);
__FX_TPL_3__
  let to_cam_early = __FX_TPL_0__ - in.world_pos;
  let cam_dist_early = length(to_cam_early);
  let v_dir_early = select(vec3<f32>(0.0, 0.0, 1.0), to_cam_early / cam_dist_early, cam_dist_early > 1e-6);
  let surface_mip_bias = __FX_TPL_1__;
  let frame_time_fs = __FX_TPL_2__;