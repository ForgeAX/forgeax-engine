#define_import_path courtyard::lf_video_wall

#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{material, videoTex, videoTex_sampler}

// Colorful cinema projector light function for Zone A2 central red brick wall (L_A2).
// Samples live VideoAsset (`wall-projection.webm`) bound directly to `videoTex`.
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
    let uv = clamp(input.uv, vec2<f32>(0.0), vec2<f32>(1.0));
    let color = textureSample(videoTex, videoTex_sampler, uv).rgb;

    // Clean cinema projector border mask so uvMode='clamp' never streaks onto brick perimeter.
    let borderX = smoothstep(0.02, 0.055, uv.x) * (1.0 - smoothstep(0.945, 0.98, uv.x));
    let borderY = smoothstep(0.02, 0.055, uv.y) * (1.0 - smoothstep(0.945, 0.98, uv.y));
    let frameMask = borderX * borderY;

    return color * material.gain * frameMask;
}
