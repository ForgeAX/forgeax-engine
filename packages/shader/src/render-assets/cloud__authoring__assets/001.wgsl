
#import forgeax_cloud::medium::{CloudDensityPoint, CloudDensityControls, evaluate_reference_conservative, evaluate_reference_medium}
fn evaluateCloudMedium(context: CloudMediumContext, params: CloudParameters) -> CloudMediumSample {
  let point = CloudDensityPoint(context.positionMeters, context.cameraRelativeMeters,
    context.heightFraction, context.windOffsetMeters);
  let controls = CloudDensityControls(params.layoutScaleMeters, params.coverageBias,
    params.extinctionPerMeter, params.albedo, params.layoutWeight, params.maskWeight,
    params.profileWeight, params.bodyWeight, params.erosionWeight);
  let conservative = evaluate_reference_conservative(point, controls, layoutPattern, layoutMask,
    heightProfile, bodyNoise, cloudWrapSampler, useDetail);
  let result = evaluate_reference_medium(point, controls, conservative);
  return CloudMediumSample(result.extinctionPerMeter, result.albedo, result.emissivePerMeter,
    result.materialAO);
}