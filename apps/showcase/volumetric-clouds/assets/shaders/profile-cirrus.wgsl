#define_import_path volumetric_clouds::profile_cirrus

fn thin_deck(h: f32, p: f32, center: f32, half_w: f32, peak_base: f32, peak_gain: f32) -> f32 {
  let v_ramp = smoothstep(0.02, 0.20, p) * (1.0 - smoothstep(0.95, 0.995, p));
  let d = (h - center) / max(half_w, 0.03);
  let r = 0.38;
  let dist = sqrt(d * d + r * r) - r;
  let raw = (peak_base + peak_gain * sqrt(clamp(p, 0.0, 1.0))) - 0.19 * dist;
  return clamp(mix(0.14, raw, v_ramp), 0.0, 1.0);
}

@fragment
fn fs_profile_cirrus(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let h = pos.x / 256.0;
  let p = pos.y / 256.0;
  let r_p = thin_deck(h, p, 0.30, 0.10, 0.49, 0.085);
  let g_p = thin_deck(h, p, 0.44, 0.11, 0.485, 0.082);
  let b_p = thin_deck(h, p, 0.58, 0.12, 0.48, 0.080);
  return vec4<f32>(r_p, g_p, b_p, 0.0);
}
