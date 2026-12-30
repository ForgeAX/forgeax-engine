
  let _mc_vp = (u_view.view_mat * vec4<f32>(in.world_pos, 1.0)).xyz;
  let _mc_vd = normalize(-_mc_vp);
  let _mc_x = normalize(vec3<f32>(_mc_vd.z, 0.0, -_mc_vd.x));
  let _mc_y = cross(_mc_vd, _mc_x);
  let _vn = normalize((u_view.view_mat * vec4<f32>(n, 0.0)).xyz);
  let _mc_uv = vec2<f32>(dot(_mc_x, _vn), dot(_mc_y, _vn)) * 0.495 + vec2<f32>(0.5, 0.5);
  let _mc_hdr = (base * STD_MATCAP_SAMPLE_EXPR + emissive) * u_view.camera_pos_exposure.w;
  return finalize_forward_output(_mc_hdr, alpha, in.world_pos, in.pos.xy, mat_flags, true);
