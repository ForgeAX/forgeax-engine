
fn cloud_hash31(p: vec3f) -> f32 {
  let q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  let r = q + dot(q, q.yzx + 33.33);
  return fract((r.x + r.y) * r.z);
}

fn cloud_value_noise3(p: vec3f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let x00 = mix(cloud_hash31(i), cloud_hash31(i + vec3f(1.0, 0.0, 0.0)), u.x);
  let x10 = mix(cloud_hash31(i + vec3f(0.0, 1.0, 0.0)), cloud_hash31(i + vec3f(1.0, 1.0, 0.0)), u.x);
  let x01 = mix(cloud_hash31(i + vec3f(0.0, 0.0, 1.0)), cloud_hash31(i + vec3f(1.0, 0.0, 1.0)), u.x);
  let x11 = mix(cloud_hash31(i + vec3f(0.0, 1.0, 1.0)), cloud_hash31(i + vec3f(1.0, 1.0, 1.0)), u.x);
  return mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z);
}

fn evaluate_reference_conservative(
  point: CloudDensityPoint, controls: CloudDensityControls, pattern: texture_2d<f32>,
  mask: texture_2d<f32>, profile: texture_2d<f32>, body: texture_2d<f32>,
  wrapSampler: sampler, useDetail: bool,
) -> vec4f {
  let h = point.heightFraction;
  if !(h > 0.0 && h < 1.0) { return vec4f(0.0); }
  let thickness = max(cloud.layer.y, 1.0);
  let gradient = smoothstep(0.0, 0.2, h) * (1.0 - smoothstep(0.65, 1.0, h));
  var p = (point.positionMeters + point.windOffsetMeters) / max(thickness * 0.45, 50.0);
  var sum = 0.0;
  var amplitude = 0.52;
  for (var octave = 0u; octave < 4u; octave += 1u) {
    sum += cloud_value_noise3(p) * amplitude;
    p *= 2.04;
    amplitude *= 0.48;
  }
  let threshold = clamp(0.46 - controls.coverageBias * 0.35, 0.05, 0.85);
  let density = smoothstep(threshold, min(threshold + 0.32, 0.99), sum) * gradient;
  return vec4f(density, density, 0.0, 0.0);
}

fn evaluate_reference_medium(
  point: CloudDensityPoint, controls: CloudDensityControls, conservative: vec4f,
) -> MediumSample {
  return MediumSample(conservative.x * controls.extinctionPerMeter, controls.albedo.rgb,
    vec3f(0.0), controls.albedo.a);
}
