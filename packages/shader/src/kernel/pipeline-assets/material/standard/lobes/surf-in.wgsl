
#ifdef STD_COMPUTE_MODE
  let _fx_inst_meta = vec3<u32>(0u, 0u, 0u);
#else
  let _fx_inst_meta = _fx_instance_meta(in.obj_meta.w);
#endif
  let _surf_in = SurfaceInput(
    in.local_pos,
    in.world_pos,
    geom_n,
    safe_in_n,
    in.world_t,
    v_dir_early,
    uv_arr[0], uv_arr[1], uv_arr[2], uv_arr[3],
    uv_arr[4], uv_arr[5], uv_arr[6], uv_arr[7],
#ifdef STD_HAS_EVALUATE_SURFACE
    in.v_color_rgba,
#else
    v_rgba,
#endif
    eff_front,
#ifdef STD_COMPUTE_MODE
    vec4<f32>(max(length(duv_arr_dx[0]), length(duv_arr_dy[0])), max(length(duv_arr_dx[1]), length(duv_arr_dy[1])), max(length(duv_arr_dx[2]), length(duv_arr_dy[2])), max(length(duv_arr_dx[3]), length(duv_arr_dy[3]))),
    vec4<f32>(max(length(duv_arr_dx[4]), length(duv_arr_dy[4])), max(length(duv_arr_dx[5]), length(duv_arr_dy[5])), max(length(duv_arr_dx[6]), length(duv_arr_dy[6])), max(length(duv_arr_dx[7]), length(duv_arr_dy[7]))),
#else
    vec4<f32>(0.0),
    vec4<f32>(0.0),
#endif
    obj_to_world,
    frame_time_fs,
    surface_mip_bias,
    bitcast<f32>(_fx_inst_meta.x),
    in.tint.rgb,
    _fx_inst_meta.z,
    _fx_inst_meta.y,
  );
