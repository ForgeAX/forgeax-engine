#define_import_path courtyard::lf_rt2d_ripple

#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{material, rippleTex, rippleTex_sampler}

// Dynamic offscreen RenderTarget (GpuTextureAsset RT2D) projection for Zone C curved wall (L_C2).
// Reads input.frameTime slightly for subtle harmonic shimmer so isDynamic always re-bakes live RT updates.
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
    let uv = clamp(input.uv, vec2<f32>(0.0), vec2<f32>(1.0));
    let centered = uv - vec2<f32>(0.5, 0.5);
    let r = length(centered);
    let vignette = 1.0 - smoothstep(0.40, 0.49, r);

    let rtColor = textureSample(rippleTex, rippleTex_sampler, uv).rgb;
    let shimmer = 0.96 + 0.04 * sin(input.frameTime * 3.0);
    return rtColor * material.gain * shimmer * vignette;
}
