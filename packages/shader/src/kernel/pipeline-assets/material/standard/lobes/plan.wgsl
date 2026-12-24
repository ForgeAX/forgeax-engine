
fn eval_tier0_uv(uv: vec2<f32>, flip_y: bool) -> vec2<f32> {
  let m = vec2<f32>(
    u_mat.uv_xform0.x * uv.x + u_mat.uv_xform0.z * uv.y + u_mat.uv_xform1.x,
    u_mat.uv_xform0.y * uv.x + u_mat.uv_xform0.w * uv.y + u_mat.uv_xform1.y,
  );
  return select(m, vec2<f32>(m.x, 1.0 - m.y), flip_y);
}
