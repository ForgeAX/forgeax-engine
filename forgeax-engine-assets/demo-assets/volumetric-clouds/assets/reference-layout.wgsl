// Independent procedural material for the seeded generator in reference-textures.ts.
// Its profile stores signed height distances centered on 0.5.
fn peak(values: vec3f) -> f32 {
    return max(max(values.r, values.g), values.b);
}

fn layoutPosition(ctx: VolumeContext, p: VolumeParameters) -> vec3f {
    let point = ctx.positionMeters - (p.originMeters + p.wind * ctx.timeSeconds);
    return vec3f(-point.z, point.x, point.y) / p.layoutScaleMeters + vec3f(0.5, 0.5, 0.0);
}

fn evaluateVolumePhase(ctx: VolumeContext, p: VolumeParameters) -> vec3f {
    return p.phase;
}

fn evaluateVolumeScattering(ctx: VolumeContext, p: VolumeParameters) -> vec3f {
    return p.scattering;
}

fn evaluateConservativeDensity(ctx: VolumeContext, p: VolumeParameters) -> vec4f {
    let coord = layoutPosition(ctx, p);
    let h = ctx.heightFraction;
    let pattern = textureSampleLevel(layoutPattern, volumeSampler, coord.xy - vec2f(0.5), 0.0).rgb;
    let bands = mix(vec3f(0.58), pattern, p.layoutWeight);
    let profiles = vec3f(
        textureSampleLevel(heightProfile, volumeSampler, vec2f(h, bands.r), 0.0).r,
        textureSampleLevel(heightProfile, volumeSampler, vec2f(h, bands.g), 0.0).g,
        textureSampleLevel(heightProfile, volumeSampler, vec2f(h, bands.b), 0.0).b,
    );
    let vertical = mix(0.8, peak(profiles), p.profileWeight) - 0.5;
    let mask = textureSampleLevel(layoutMask, volumeSampler, coord.xy, 0.0).rgb;
    let maskDensity = 0.01 * p.maskWeight * smoothstep(0.0, 0.01, vertical)
        * dot(mask, vec3f(0.40, 0.35, 0.25));
    let carrier = peak(bands);
    return vec4f(select(1.0, carrier + maskDensity, p.skipEmpty > 0.0), carrier, vertical, maskDensity);
}

fn evaluateVolume(ctx: VolumeContext, p: VolumeParameters, density: vec4f) -> VolumeSample {
    let coord = layoutPosition(ctx, p);
    let warp = textureSampleLevel(bodyNoise, volumeSampler, coord * vec3f(60.0, 60.0, 75.0), 0.0).r;
    let distortion = (warp - 0.8) * 0.08 * p.erosionWeight;
    let h = 0.05 + ctx.heightFraction * 0.95;
    let edge = 2.0 * abs(h - 0.5);
    let sampleUv = coord * vec3f(4.167, 4.444, 9.091) + vec3f(h, h, edge * edge) * distortion;
    let body = textureSampleLevel(bodyNoise, volumeSampler, sampleUv, 0.0).g;
    var detail = 0.8 * ((body - 0.5) * p.bodyWeight + p.coverageBias);
#if useDetail
    let erosion = textureSampleLevel(bodyNoise, volumeSampler, coord * vec3f(30.0, 40.0, 25.0), 0.0).b;
    let fine = detail * (0.4 * erosion) + 0.03 * (p.coverageBias + erosion - 0.5);
    detail = mix(detail, fine, p.erosionWeight);
#endif
    let densityValue = max(0.0, density.w + density.y * (density.z + detail));
    let fade = saturate(length(ctx.cameraRelativeMeters) * 0.002);
    let inLayer = abs(ctx.heightFraction - 0.5) <= 0.48;
    let extinction = select(0.0, saturate(densityValue * p.extinctionPerMeter * fade), inLayer);
    return VolumeSample(vec3f(extinction), p.albedo.rgb, vec3f(0.0), p.albedo.a);
}
