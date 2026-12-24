
fn applyLodCoverage(position: vec2<f32>, fade: f32) {
  if (fade != 0.0 && abs(fade) < 1.0) {
    let lod_noise = fract(52.9829189 * fract(dot(floor(position), vec2<f32>(0.06711056, 0.00583715))));
    if (fade > 0.0 && lod_noise < fade) { discard; }
    if (fade < 0.0 && lod_noise >= -fade) { discard; }
  }
}
