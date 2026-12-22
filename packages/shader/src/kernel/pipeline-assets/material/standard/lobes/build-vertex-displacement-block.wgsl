
  let _sv_inst_meta = _fx_instance_meta(s_instance_rows[inst]);
  let _sv_in = SurfaceVertexInput(
    local_pos,
    local_n,
    uv_arr[0], uv_arr[1], uv_arr[2], uv_arr[3],
    uv_arr[4], uv_arr[5], uv_arr[6], uv_arr[7],
    frame_time_vs,
    bitcast<f32>(_sv_inst_meta.x),
    _sv_inst_meta.z,
    _sv_inst_meta.y,
  );
  let _sv_out = deform_vertex(_sv_in);
  local_pos = _sv_out.positionOS;
  local_n = _sv_out.normalOS;
  uv_arr[0] = _sv_out.uv0;
  uv_arr[1] = _sv_out.uv1;
  uv_arr[2] = _sv_out.uv2;
  uv_arr[3] = _sv_out.uv3;
  uv_arr[4] = _sv_out.uv4;
  uv_arr[5] = _sv_out.uv5;
  uv_arr[6] = _sv_out.uv6;
  uv_arr[7] = _sv_out.uv7;