#define_import_path volumetric_clouds::height_profile

fn smooth_deck(
  h: f32,
  p: f32,
  h_lo: f32,
  h_hi: f32,
  peak_base: f32,
  peak_gain: f32,
  base_sharp: f32,
  top_round: f32,
) -> f32 {
  let v_ramp = smoothstep(0.015, 0.18, p) * (1.0 - smoothstep(0.96, 0.995, p));
  let span = max(h_hi - h_lo, 0.04);
  let center = 0.5 * (h_lo + h_hi);
  let half_w = 0.5 * span;
  let d = h - center;
  let norm_d = select(d / max(half_w * top_round, 0.02), -d / max(half_w * base_sharp, 0.02), d < 0.0);
  let r = 0.30;
  let dist = sqrt(norm_d * norm_d + r * r) - r;
  let target_peak = peak_base + peak_gain * sqrt(clamp(p, 0.0, 1.0));
  let raw = target_peak - 0.26 * dist;
  return clamp(mix(0.14, raw, v_ramp), 0.0, 1.0);
}

@fragment
fn fs_height_profile(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let h = pos.x / 256.0;
  let p = pos.y / 256.0;

  let r_top = mix(0.28, 0.78, smoothstep(0.05, 0.92, p));
  let r_prof = smooth_deck(h, p, 0.06, r_top, 0.50, 0.155, 0.62, 1.08);

  let g_top = mix(0.50, 0.66, p);
  let g_prof = smooth_deck(h, p, 0.38, g_top, 0.49, 0.135, 0.78, 1.05);

  let b_prof = smooth_deck(h, p, 0.74, 0.90, 0.485, 0.092, 0.95, 1.10);

  let a_top = mix(0.45, 0.91, sqrt(p));
  let a_prof = smooth_deck(h, p, 0.06, a_top, 0.52, 0.165, 0.55, 1.02);

  return vec4<f32>(r_prof, g_prof, b_prof, a_prof);
}
