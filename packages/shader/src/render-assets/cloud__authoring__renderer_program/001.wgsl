struct CloudMediumContext { positionMeters: vec3f, heightFraction: f32, sampleDxMeters: vec3f, sampleDyMeters: vec3f, cameraRelativeMeters: vec3f, windOffsetMeters: vec3f, }
struct CloudMediumSample { extinctionPerMeter: f32, albedo: vec3f, emissivePerMeter: vec3f, materialAO: f32, }
struct CloudParameters { __FX_RTPL_0__ }
__FX_RTPL_1__
__FX_RTPL_2__
fn cloud_program_parameters(data: array<vec4f, __FX_RTPL_3__>) -> CloudParameters {
  return CloudParameters(__FX_RTPL_4__);
}
