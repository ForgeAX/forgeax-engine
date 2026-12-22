
  let _fx_inst_meta = __FX_TPL_1__;
  let _surf_in = SurfaceInput(
    in.local_pos,
    in.world_pos,
    geom_n,
    safe_in_n,
    in.world_t,
    v_dir_early,
    uv_arr[0], uv_arr[1], uv_arr[2], uv_arr[3],
    uv_arr[4], uv_arr[5], uv_arr[6], uv_arr[7],
    __FX_TPL_0__,
    eff_front,
    vec4<f32>(0.0),
    vec4<f32>(0.0),
    obj_to_world,
    frame_time_fs,
    surface_mip_bias,
    bitcast<f32>(_fx_inst_meta.x),
    in.tint.rgb,
    _fx_inst_meta.z,
    _fx_inst_meta.y,
  );