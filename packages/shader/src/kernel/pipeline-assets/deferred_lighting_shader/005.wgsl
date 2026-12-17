
fn deferred_direct_dfg(roughness: f32, ndotv: f32, use_lut: bool) -> vec2<f32> {
  if (use_lut) {
    return textureSampleLevel(t_direct_dfg_lut, s_deferred, vec2<f32>(clamp(ndotv, 0.0, 1.0), clamp(roughness, 0.0, 1.0)), 0.0).rg;
  }
  return env_approximate_dfg(roughness, ndotv);
}
