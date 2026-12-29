// Spatially uniform extinction for the atmosphere fixture's transport control.
fn evaluateVolume(ctx: VolumeContext, p: VolumeParameters, density: vec4f) -> VolumeSample {
    return VolumeSample(vec3f(0.00012 * p.coverage), vec3f(1.0), vec3f(0.0), 1.0);
}
