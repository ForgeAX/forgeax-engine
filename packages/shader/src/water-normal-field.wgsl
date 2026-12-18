// SPDX-License-Identifier: Apache-2.0
#define_import_path forgeax::water_normal_field

const CAPILLARY_MODES: array<vec4<f32>, 20> = array<vec4<f32>, 20>(
  vec4<f32>(3.0, 2.0, 0.41, 1.0),
  vec4<f32>(-2.0, 4.0, 1.73, 0.95),
  vec4<f32>(5.0, -3.0, 2.89, 1.0),
  vec4<f32>(-4.0, -5.0, 0.94, 0.92),
  vec4<f32>(7.0, 4.0, 4.12, 0.96),
  vec4<f32>(-3.0, 8.0, 5.37, 0.94),
  vec4<f32>(9.0, -5.0, 1.28, 0.9),
  vec4<f32>(-8.0, -7.0, 3.65, 0.92),
  vec4<f32>(11.0, 6.0, 2.17, 0.88),
  vec4<f32>(-6.0, 12.0, 4.83, 0.88),
  vec4<f32>(13.0, -8.0, 0.63, 0.86),
  vec4<f32>(-12.0, -10.0, 5.91, 0.85),
  vec4<f32>(16.0, 9.0, 3.04, 0.82),
  vec4<f32>(-9.0, 17.0, 1.86, 0.82),
  vec4<f32>(19.0, -11.0, 4.47, 0.8),
  vec4<f32>(-15.0, -16.0, 2.52, 0.78),
  vec4<f32>(22.0, 13.0, 5.14, 0.76),
  vec4<f32>(-13.0, 23.0, 0.79, 0.75),
  vec4<f32>(25.0, -16.0, 3.88, 0.72),
  vec4<f32>(-21.0, 19.0, 1.49, 0.72),
);

@fragment
fn normalField(@builtin(position) position: vec4<f32>) -> @location(0) f32 {
  let uv = floor(position.xy) / 1024.0;
  let tau = 6.283185307179586;
  var height = 0.5;
  var phaseWarp = vec2<f32>(
    sin(tau * (uv.x * 2.0 - uv.y * 3.0) + 0.8),
    cos(tau * (uv.x * 3.0 + uv.y * 2.0) - 0.5),
  ) * 0.012;
  let p = uv + phaseWarp;
  for (var i = 0u; i < 20u; i += 1u) {
    let m = CAPILLARY_MODES[i];
    let kLen = length(m.xy);
    let amp = (0.095 * m.w) / pow(kLen, 1.58);
    let phase = tau * dot(m.xy, p) + m.z;
    // Slight trochoidal sharpening on capillary crests without lattice edges:
    height += amp * (sin(phase) + 0.18 * sin(2.0 * phase + 0.6));
  }
  return clamp(height, 0.0, 1.0);
}
