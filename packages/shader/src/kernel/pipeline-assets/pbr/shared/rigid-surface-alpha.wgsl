  // Evaluate coverage before any non-uniform discard. Raster derivatives belong
  // to this projection. No lighting or default albedo/occlusion lookup is needed.
  let _fx_obj = s_objects[in.obj_idx];
  let _fx_meta = _fx_instance_meta(in.obj_idx);
  var _fx_in: SurfaceInput;
  _fx_in.positionOS = in.local_pos;
  _fx_in.positionWS = in.world_pos;
  _fx_in.uv0 = mat_uv;
  _fx_in.uv1 = mat_uv;
  _fx_in.uv2 = mat_uv;
  _fx_in.uv3 = mat_uv;
  _fx_in.uv4 = mat_uv;
  _fx_in.uv5 = mat_uv;
  _fx_in.uv6 = mat_uv;
  _fx_in.uv7 = mat_uv;
  _fx_in.vertexColor = vec4<f32>(in.v_color, in.v_alpha);
  _fx_in.frontFacing = is_front;
  _fx_in.uvFootprint0 = vec4<f32>(dpdx(mat_uv), dpdy(mat_uv));
  _fx_in.uvFootprint1 = _fx_in.uvFootprint0;
  _fx_in.objectToWorld = mat3x3<f32>(_fx_obj.world[0].xyz, _fx_obj.world[1].xyz, _fx_obj.world[2].xyz);
  _fx_in.frameTime = KERNEL_DEPTH_FRAME_TIME;
  _fx_in.materialTextureMipBias = KERNEL_DEPTH_MIP_BIAS;
  _fx_in.instanceRandom = bitcast<f32>(_fx_meta.x);
  _fx_in.instanceColor = select(vec3<f32>(1.0), _fx_obj.params0.rgb, _fx_obj.params0.w > 0.0);
  _fx_in.instanceCustomDataOffset = _fx_meta.y;
  _fx_in.instanceCustomDataCount = _fx_meta.z;
  let _fx_surf = evaluate_surface(_fx_in);
  let alpha = clamp(_fx_surf.opacity, 0.0, 1.0);
  let alpha_cutoff = select(u_mat.pbr_params.z, _fx_surf.alphaClipThreshold, _fx_surf.alphaClipThreshold > 0.0);
