
  let uv_arr = unpack_vs_uvs(in);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let obj_w = s_objects[in.obj_meta.w].world;
  let obj_to_world = mat3x3<f32>(obj_w[0].xyz, obj_w[1].xyz, obj_w[2].xyz);
  let raw_mat_flags = u32(u_mat.pbr_params.w + 0.5);
STD_NORMAL_BASIS_STMT
#ifdef STD_FOR_SHADOW_CASTER
  let to_cam_early = vec3<f32>(0.0, 0.0, 1.0) - in.world_pos;
#else
  let to_cam_early = u_view.camera_pos_exposure.xyz - in.world_pos;
#endif
  let cam_dist_early = length(to_cam_early);
  let v_dir_early = select(vec3<f32>(0.0, 0.0, 1.0), to_cam_early / cam_dist_early, cam_dist_early > 1e-6);
#ifdef STD_FOR_SHADOW_CASTER
  let surface_mip_bias = 0.0;
  let frame_time_fs = u_view.light_dir_pad.w;
#else
  let surface_mip_bias = bitcast<f32>(u_view.view_flags.z);
  let frame_time_fs = u_view.frame_time_viewport.x;
#endif
