// One linkable volume module for tracing, secondary rays, shadow maps and capture.
// The view constructs these from the sample, in world metres. See
// VolumetricCloudMaterialPixelCommon.ush, UpdateMaterialCloudParam.
struct VolumeContext {
    positionMeters: vec3f,
    cameraRelativeMeters: vec3f,
    cameraVector: vec3f,
    sampleDxMeters: vec3f,
    sampleDyMeters: vec3f,
    altitudeMeters: f32,
    heightMeters: f32,
    heightFraction: f32,
    shadowDistanceMeters: f32,
    emptyRadiusMeters: f32,
    timeSeconds: f32,
}

struct VolumeSample {
    extinctionPerMeter: vec3f,
    albedo: vec3f,
    emissivePerMeter: vec3f,
    materialAO: f32,
}

// VolumetricCloud.usf, SampleExtinctionCoefficients / SampleAlbedo / SampleEmissive.
fn volumeSample(ctx: VolumeContext, density: vec4f) -> VolumeSample {
    let sample = evaluateVolume(ctx, volumeParameters, density);
    return VolumeSample(
        clamp(sample.extinctionPerMeter, vec3f(0.0), vec3f(65000.0)),
        saturate(sample.albedo),
        clamp(sample.emissivePerMeter, vec3f(0.0), vec3f(65000.0)),
        saturate(sample.materialAO),
    );
}
