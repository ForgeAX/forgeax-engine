#define_import_path courtyard::lf_radial_fan

#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{material, fanTex, fanTex_sampler}

// Rotating dual-ring radial fan gobo for Zone A1 pool spotlight (L_A1).
// Projects crisp counter-rotating optical blades onto water surface & submerged mosaic tiles.
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
    let centered = input.uv - vec2<f32>(0.5, 0.5);
    let radius = length(centered);

    let angleOuter = input.frameTime * material.spinSpeed;
    let cO = cos(angleOuter);
    let sO = sin(angleOuter);
    let uvOuter = vec2<f32>(
        centered.x * cO - centered.y * sO,
        centered.x * sO + centered.y * cO,
    ) + vec2<f32>(0.5, 0.5);

    let angleInner = -input.frameTime * material.spinSpeed * 0.65;
    let cI = cos(angleInner);
    let sI = sin(angleInner);
    let uvInner = vec2<f32>(
        centered.x * cI - centered.y * sI,
        centered.x * sI + centered.y * cI,
    ) + vec2<f32>(0.5, 0.5);

    let sampleOuter = textureSample(fanTex, fanTex_sampler, clamp(uvOuter, vec2<f32>(0.0), vec2<f32>(1.0))).rgb;
    let sampleInner = textureSample(fanTex, fanTex_sampler, clamp(uvInner, vec2<f32>(0.0), vec2<f32>(1.0))).rgb;

    // Blend outer blades with subtle inner counter-rotating caustic ring and pure-black circular clamp edge.
    let innerMask = 1.0 - smoothstep(0.16, 0.28, radius);
    let edgeMask = 1.0 - smoothstep(0.42, 0.485, radius);
    let pattern = mix(sampleOuter, max(sampleOuter, sampleInner * 0.92), innerMask);

    return pattern * material.tint * edgeMask;
}
