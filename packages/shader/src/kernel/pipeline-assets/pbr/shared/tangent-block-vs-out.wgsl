struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) world_n: vec3<f32>,
#ifdef KERNEL_VS_HAS_UV
  @location(2) uv: vec2<f32>,
#endif
#ifdef KERNEL_VS_HAS_TANGENT
  @location(3) world_t: vec4<f32>,
#endif
  @location(4) @interpolate(flat) tint: vec4<f32>,
#ifdef KERNEL_VS_HAS_TANGENT
#ifdef KERNEL_VS_HAS_VCOLOR_OUT
  @location(5) v_color: vec3<f32>,
  @location(6) world_b: vec3<f32>,
#else
  @location(5) world_b: vec3<f32>,
#endif
#endif
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
#ifdef KERNEL_VS_HAS_UV
  @location(2) uv: vec2<f32>,
#endif
#ifdef KERNEL_VS_HAS_TANGENT
  @location(3) tangent: vec4<f32>,
#endif
#ifdef KERNEL_VS_SKINNED
  @location(4) joints: vec4<f32>,
  @location(5) weights: vec4<f32>,
#endif
#ifdef KERNEL_VS_WITH_VERTEX_INDEX
  @builtin(vertex_index) vertex_idx: u32,
#endif
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];
#ifdef KERNEL_VS_SKINNED
KERNEL_SKIN_MATRIX_STMT
#endif
  let wp = KERNEL_VS_MODEL_MAT * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_pos = wp.xyz;
  let c0 = (KERNEL_VS_MODEL_MAT)[0].xyz;
  let c1 = (KERNEL_VS_MODEL_MAT)[1].xyz;
  let c2 = (KERNEL_VS_MODEL_MAT)[2].xyz;
  // Keep the inverse-transpose direction via cofactor(M) * sign(det(M)),
  // preserving outward normals and tangent handedness on negative-determinant mirrored instances.
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * normal.x + cross(c2, c0) * normal.y + cross(c0, c1) * normal.z) * det_sign;
  let n_len = length(wn);
  // Cofactor length scales quadratically with mesh units. Only a collapsed
  // normal should reach the fragment fallback, even on small instances.
  out.world_n = wn / select(1.0, n_len, n_len > 0.0);
#ifdef KERNEL_VS_HAS_TANGENT
#ifdef KERNEL_VS_WITH_VERTEX_COLOR
  let has_vcolor = tangent.w > 1.5;
#ifdef KERNEL_VS_HAS_VCOLOR_OUT
  out.v_color = select(vec3<f32>(1.0, 1.0, 1.0), tangent.xyz, has_vcolor);
#endif
  let has_tangent = !has_vcolor && abs(tangent.w) > 0.5;
  if (has_tangent) {
    let wt = (KERNEL_VS_MODEL_MAT * vec4<f32>(tangent.xyz, 0.0)).xyz;
    let t_len = length(wt);
    let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
    out.world_t = vec4<f32>(t_norm, tangent.w * det_sign);
    out.world_b = cross(out.world_n, t_norm) * (tangent.w * det_sign);
  } else {
    out.world_t = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    out.world_b = vec3<f32>(0.0, 0.0, 0.0);
  }
#else
  let wt = (KERNEL_VS_MODEL_MAT * vec4<f32>(tangent.xyz, 0.0)).xyz;
  let t_len = length(wt);
  let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
  let t_w = select(1.0, tangent.w, abs(tangent.w) > 0.5) * det_sign;
  out.world_t = vec4<f32>(t_norm, t_w);
  out.world_b = cross(out.world_n, t_norm) * t_w;
#endif
#endif
#ifdef KERNEL_VS_HAS_UV
  out.uv = uv;
#endif
  let has_tint = obj.params0.w > 0.0;
  out.tint = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), obj.params0, has_tint);
  return out;
}