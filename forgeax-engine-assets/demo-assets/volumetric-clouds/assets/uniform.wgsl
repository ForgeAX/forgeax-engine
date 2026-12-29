fn evaluateVolume(ctx: VolumeContext, p: VolumeParameters, density: vec4f) -> VolumeSample {
    return VolumeSample(vec3f(p.extinctionPerMeter), vec3f(0.95), vec3f(0.0), 1.0);
}
