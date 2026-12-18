
fn oit_emit_straight(lit_color: vec3<f32>, alpha: f32, frag_depth: f32, proj_meta: vec4<f32>) -> OitOutput {
  if (proj_meta.x > 0.0) {
    return oitAccumulateProjected(lit_color * min(alpha, 1.0), alpha, frag_depth, proj_meta);
  }
  return oitAccumulate(lit_color, alpha, frag_depth);
}

fn oit_emit_premultiplied(premul_color: vec3<f32>, alpha: f32, frag_depth: f32, proj_meta: vec4<f32>) -> OitOutput {
  if (proj_meta.x > 0.0) {
    return oitAccumulateProjected(premul_color, alpha, frag_depth, proj_meta);
  }
  let z = clamp(frag_depth, 0.0, 1.0);
  let rev_depth = (1.0 - z) / max(z, 1e-4);
  return oitAccumulateViewDepth(premul_color, alpha, rev_depth);
}
