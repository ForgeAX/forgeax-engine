// Isidoro receiver-plane gradient. The projection scales are constant across a cascade.
fn directionalReceiverGradient(
  r0: vec3<f32>, r1: vec3<f32>, n: vec3<f32>, nz: f32, scales: vec3<f32>,
) -> vec2<f32> {
  let sx = scales.x;
  let sy = scales.y;
  let sz = scales.z;
  if (!(sx > 1e-6 && sy > 1e-6 && sz > 1e-6)) {
    return vec2<f32>(0.0);
  }
  let num = vec2<f32>(
    -2.0 * dot(r0, n) * sz / (sx * sx),
    2.0 * dot(r1, n) * sz / (sy * sy),
  );
  let denom = max(abs(nz), length(vec3<f32>(num, nz)) * 0.0872665);
  if (!(denom > 1e-6)) {
    return vec2<f32>(0.0);
  }
  return num * select(-1.0, 1.0, nz >= 0.0) / denom;
}
