
fn evaluate_reference_conservative(
  point: CloudDensityPoint, controls: CloudDensityControls, pattern: texture_2d<f32>,
  mask: texture_2d<f32>, profile: texture_2d<f32>, body: texture_2d<f32>,
  wrapSampler: sampler, useDetail: bool,
) -> vec4f {
  return evaluate_uniform_conservative(
    MediumSample(1.0, vec3f(1.0), vec3f(0.0), 1.0), point.heightFraction);
}

fn evaluate_reference_medium(
  point: CloudDensityPoint, controls: CloudDensityControls, conservative: vec4f,
) -> MediumSample {
  if conservative.x <= 0.0 { return MediumSample(0.0, vec3f(0.0), vec3f(0.0), 1.0); }
  let authored = evaluateCloudMedium(
    CloudMediumContext(point.positionMeters, point.heightFraction, vec3f(0.0), vec3f(0.0),
      point.cameraRelativeMeters, point.windOffsetMeters),
    cloud_program_parameters(cloud.material));
  var extinction = max(authored.extinctionPerMeter, 0.0);
  // A layer extinction replaces a positive authored one.
  if controls.extinctionPerMeter >= 0.0 && extinction > 0.0 {
    extinction = controls.extinctionPerMeter;
  }
  return MediumSample(extinction, clamp(authored.albedo, vec3f(0.0), vec3f(1.0)),
    max(authored.emissivePerMeter, vec3f(0.0)), clamp(authored.materialAO, 0.0, 1.0));
}
