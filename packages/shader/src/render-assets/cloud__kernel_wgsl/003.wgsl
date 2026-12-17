
fn evaluate_reference_conservative(
  point: CloudDensityPoint, controls: CloudDensityControls, pattern: texture_2d<f32>,
  mask: texture_2d<f32>, profile: texture_2d<f32>, body: texture_2d<f32>,
  wrapSampler: sampler, useDetail: bool,
) -> vec4f {
  return evaluate_uniform_conservative(
    MediumSample(controls.extinctionPerMeter, controls.albedo.rgb, cloud.emissive.rgb,
      controls.albedo.a),
    point.heightFraction,
  );
}

fn evaluate_reference_medium(
  point: CloudDensityPoint, controls: CloudDensityControls, conservative: vec4f,
) -> MediumSample {
  return evaluate_uniform_medium(
    MediumSample(controls.extinctionPerMeter, controls.albedo.rgb, cloud.emissive.rgb,
      controls.albedo.a),
    point.heightFraction,
  );
}
