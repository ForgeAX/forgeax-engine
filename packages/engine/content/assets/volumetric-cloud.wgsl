// Built-in four-texture procedural Volume material for VolumetricCloudLayer.
// layoutPattern RGB encodes three vertical cloud decks; heightProfile encodes signed
// deck distance around 0.5; layoutMask applies a half-tile regional coverage modulator;
// bodyNoise 3D supplies Perlin-Worley billowing shape (G) and micro-erosion detail (B).
fn cloudPosition(ctx: VolumeContext, p: VolumeParameters) -> vec3f {
    return (ctx.positionMeters - ctx.timeSeconds * p.wind).xzy / p.layoutScaleMeters;
}

fn evaluateConservativeDensity(ctx: VolumeContext, p: VolumeParameters) -> vec4f {
    let uv = cloudPosition(ctx, p).xy;
    let decks = textureSampleLevel(layoutPattern, volumeSampler, uv, 0.0).rgb;
    let h = ctx.heightFraction;
    let profiles = vec3f(
        textureSampleLevel(heightProfile, volumeSampler, vec2f(h, decks.r), 0.0).r,
        textureSampleLevel(heightProfile, volumeSampler, vec2f(h, decks.g), 0.0).g,
        textureSampleLevel(heightProfile, volumeSampler, vec2f(h, decks.b), 0.0).b
    );
    let mask = textureSampleLevel(layoutMask, volumeSampler, uv + vec2f(0.5), 0.0).rgb;
    let weights = decks + mask * p.maskWeight;
    return vec4f(max(weights.r, max(weights.g, weights.b)), weights * (profiles - 0.5));
}

fn evaluateVolume(ctx: VolumeContext, p: VolumeParameters, density: vec4f) -> VolumeSample {
    let uvw = cloudPosition(ctx, p);
    let shape = textureSampleLevel(bodyNoise, volumeSampler, uvw * p.bodyFrequency, 0.0);
    let deck = max(density.y, max(density.z, density.w));
    var body = p.coverageBias + (shape.g - 0.5) * p.bodyWeight;
#if useDetail
    body -= (shape.b - 0.5) * p.erosionWeight;
#endif
    let extinction = max(0.0, deck + density.x * body) * p.extinctionPerMeter;
    return VolumeSample(vec3f(extinction), p.albedo.rgb, vec3f(0.0), p.albedo.a);
}

fn evaluateVolumePhase(ctx: VolumeContext, p: VolumeParameters) -> vec3f {
    return p.phase;
}

fn evaluateVolumeScattering(ctx: VolumeContext, p: VolumeParameters) -> vec3f {
    return p.scattering;
}
