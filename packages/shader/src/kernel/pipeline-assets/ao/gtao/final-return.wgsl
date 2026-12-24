let blend = clamp(u_denoise.params.x, 0.0, 0.95);
  let store_z = u_denoise.params.z > 0.5;
  if (blend > 0.001) {
    let h_dims = vec2<i32>(textureDimensions(gtao_history, 0));
    let h_p = clamp(center, vec2<i32>(0), h_dims - vec2<i32>(1));
    let h_sample = textureLoad(gtao_history, h_p, 0);
    let var_ao = max(sum_sq / max(wsum, 1e-4) - filtered * filtered, 0.0);
    let sigma_ao = sqrt(var_ao);
    let clamp_lo = max(min_ao, filtered - 1.25 * sigma_ao);
    let clamp_hi = min(max_ao, filtered + 1.25 * sigma_ao);
    var eff_blend = blend;
    if (store_z) {
      let prev_z = max(h_sample.a, 0.01);
      let rel_dz = abs(prev_z - c_z) / max(c_z, 0.05);
      eff_blend = eff_blend * (1.0 - smoothstep(0.01, 0.04, rel_dz));
    }
    let prev = clamp(h_sample.r, clamp_lo, clamp_hi);
    filtered = mix(filtered, prev, eff_blend);
  }
  return vec4<f32>(filtered, filtered, filtered, select(1.0, c_z, store_z));
