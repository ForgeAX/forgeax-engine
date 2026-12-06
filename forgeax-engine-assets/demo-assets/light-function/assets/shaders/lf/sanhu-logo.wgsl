#define_import_path courtyard::lf_sanhu_logo

#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{material, logoTex, logoTex_sampler}

// Crisp brand logo projection for Zone A3 raised wood deck (L_A3).
// Deliberately static (does not read input.frameTime) so the Atlas caches its slot with zero per-frame re-bake.
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
    let uv = clamp(input.uv, vec2<f32>(0.0), vec2<f32>(1.0));
    let sampleColor = textureSample(logoTex, logoTex_sampler, uv).rgb;
    return sampleColor * material.gain;
}
