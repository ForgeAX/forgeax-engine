@vertex
fn STD_VS_ENTRY(
  @location(0) pos: vec3<f32>,
STD_VS_NORMAL_TANGENT_INPUTS
STD_VS_SKIN_INPUTS
STD_VS_EXTRA_UV_INPUTS
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj_idx = s_instance_rows[inst];
  let obj = s_objects[s_instance_rows[inst]];
STD_VS_SKIN_MATRIX_STMT
  var local_pos = pos;
#ifdef STD_FOR_SHADOW_CASTER
  let frame_time_vs = u_view.light_dir_pad.w;
#else
  let frame_time_vs = u_view.frame_time_viewport.x;
#endif
STD_VS_DECODE_FRAME_STMT
STD_VS_UV_INIT_STMT
STD_VS_DEFORM_STMT
#ifdef STD_SKINNED
  let model_mat = skin_mat;
#else
  let model_mat = obj.world;
#endif
  let wp = model_mat * vec4<f32>(local_pos, 1.0);
#ifdef STD_FOR_SHADOW_CASTER
#ifdef STD_TANGENT_FRAME32
  let shadow_n = shadow_transform_normal(model_mat, _tf.normal);
#else
  let shadow_n = shadow_transform_normal(model_mat, normal);
#endif
#endif
  var out: VsOut;
#ifdef STD_FOR_SHADOW_CASTER
  out.pos = project_shadow_clip(u_view.light_vp, u_view.caster_meta, u_view.light_dir_pad, wp, shadow_n);
#else
  out.pos = u_view.view_proj * wp;
#endif
  out.world_pos = wp.xyz;
  out.local_pos = local_pos;
  let c0 = model_mat[0].xyz;
  let c1 = model_mat[1].xyz;
  let c2 = model_mat[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * local_n.x + cross(c2, c0) * local_n.y + cross(c0, c1) * local_n.z) * det_sign;
  let n_len = length(wn);
  out.world_n = select(vec3<f32>(0.0), wn / n_len, n_len > 1e-6);
  out.uv_pair0 = vec4<f32>(uv_arr[0], uv_arr[1]);
#ifdef STD_UV_PAIRS_GE_2
  out.uv_pair1 = vec4<f32>(uv_arr[2], uv_arr[3]);
#endif
#ifdef STD_UV_PAIRS_GE_3
  out.uv_pair2 = vec4<f32>(uv_arr[4], uv_arr[5]);
#endif
#ifdef STD_UV_PAIRS_GE_4
  out.uv_pair3 = vec4<f32>(uv_arr[6], uv_arr[7]);
#endif
  out.tint = select(vec4<f32>(1.0), obj.params0, obj.params0.w > 0.0);
  out.v_color_rgba = v_rgba;
  out.obj_meta = vec4<u32>(
    select(0u, 1u, obj.params1.z > -0.5 && obj.params1.z < 1.5),
    ~bitcast<u32>(obj.params1.y),
    bitcast<u32>(obj.params1.x),
    obj_idx,
  );
  let has_tangent = !has_vcolor && abs(raw_tangent.w) > 0.5;
  if (has_tangent) {
    let wt = (model_mat * vec4<f32>(raw_tangent.xyz, 0.0)).xyz;
    let t_len = length(wt);
    let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
    out.world_t = vec4<f32>(t_norm, raw_tangent.w * det_sign);
  } else {
    out.world_t = vec4<f32>(0.0);
  }
  return out;
}
