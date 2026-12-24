__FX_TPL_0__

@vertex
fn __FX_TPL_1__(
  @location(0) pos: vec3<f32>,
__FX_TPL_2____FX_TPL_3____FX_TPL_4__
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj_idx = s_instance_rows[inst];
  let obj = s_objects[s_instance_rows[inst]];__FX_TPL_5__
  var local_pos = pos;
  let frame_time_vs = __FX_TPL_6__;__FX_TPL_7____FX_TPL_8____FX_TPL_9__
  let model_mat = __FX_TPL_10__;
  let wp = model_mat * vec4<f32>(local_pos, 1.0);
__FX_TPL_11__
  var out: VsOut;
  out.pos = __FX_TPL_12__;
  out.world_pos = wp.xyz;
  out.local_pos = local_pos;
  let c0 = model_mat[0].xyz;
  let c1 = model_mat[1].xyz;
  let c2 = model_mat[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * local_n.x + cross(c2, c0) * local_n.y + cross(c0, c1) * local_n.z) * det_sign;
  let n_len = length(wn);
  out.world_n = select(vec3<f32>(0.0), wn / n_len, n_len > 1e-6);
  out.uv_pair0 = vec4<f32>(uv_arr[0], uv_arr[1]);__FX_TPL_13__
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
