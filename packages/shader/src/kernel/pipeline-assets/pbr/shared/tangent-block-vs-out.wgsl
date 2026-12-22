struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) world_n: vec3<f32>,
__FX_UV_OUT__
__FX_TAN_OUT__
  @location(4) @interpolate(flat) tint: vec4<f32>,__FX_TPL_0__
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
__FX_UV_IN__
__FX_TAN_IN____FX_TPL_1____FX_TPL_2__
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];__FX_TPL_3__
  let wp = __FX_TPL_4__ * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_pos = wp.xyz;
  let c0 = (__FX_TPL_5__)[0].xyz;
  let c1 = (__FX_TPL_6__)[1].xyz;
  let c2 = (__FX_TPL_7__)[2].xyz;
  // Keep the inverse-transpose direction via cofactor(M) * sign(det(M)),
  // preserving outward normals and tangent handedness on negative-determinant mirrored instances.
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * normal.x + cross(c2, c0) * normal.y + cross(c0, c1) * normal.z) * det_sign;
  let n_len = length(wn);
  // Cofactor length scales quadratically with mesh units. Only a collapsed
  // normal should reach the fragment fallback, even on small instances.
  out.world_n = wn / select(1.0, n_len, n_len > 0.0);
__FX_TPL_8__
__FX_UV_ASSIGN__
  let has_tint = obj.params0.w > 0.0;
  out.tint = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), obj.params0, has_tint);
  return out;
}