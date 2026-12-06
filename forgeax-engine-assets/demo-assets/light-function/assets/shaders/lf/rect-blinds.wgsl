#define_import_path courtyard::lf_rect_blinds

#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{material, blindsTex, blindsTex_sampler}

// Animated architectural venetian blinds & color scanline shutter for Zone C RectAreaLight (L_C1).
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
    let uv = clamp(input.uv, vec2<f32>(0.0), vec2<f32>(1.0));
    let base = textureSample(blindsTex, blindsTex_sampler, uv).rgb;

    // Gentle vertical slat-tilt breathing + subtle luminous scanline sweep across the window.
    let slatWave = 0.78 + 0.22 * sin(uv.y * 50.265 + input.frameTime * material.scanSpeed);
    let sweepPos = fract(input.frameTime * 0.22);
    let sweepBand = exp(-pow((uv.y - sweepPos) * 9.0, 2.0));
    let sweepTint = vec3<f32>(0.55, 0.92, 1.0) * sweepBand * 0.35;

    // Clean window frame falloff at UV borders.
    let frameX = smoothstep(0.02, 0.06, uv.x) * (1.0 - smoothstep(0.94, 0.98, uv.x));
    let frameY = smoothstep(0.02, 0.06, uv.y) * (1.0 - smoothstep(0.94, 0.98, uv.y));
    return (base * slatWave + sweepTint * step(0.15, max(base.r, max(base.g, base.b)))) * frameX * frameY;
}
