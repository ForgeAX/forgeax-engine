#define_import_path courtyard::lf_corridor_flicker

#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{material, curveLut, curveLut_sampler}

// 256x4 linear Curve LUT light function shared via one MaterialChildAsset across L_E1..L_E6.
// Demonstrates MaterialInstanceId deduplication: 6 corridor sconces -> 1 Atlas slot!
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
    let centered = input.uv - vec2<f32>(0.5, 0.5);
    let r = length(centered);
    let angle = atan2(centered.y, centered.x);

    // Sculpted architectural sconce aperture with soft fluted glass scallops.
    let flutes = 0.84 + 0.16 * cos(angle * 10.0);
    let beamMask = (1.0 - smoothstep(0.18, 0.47, r)) * flutes;

    // Sample 256x4 Curve LUT (Row 0 = warm candle, Row 1 = faulty fluorescent, Row 2 = neon, Row 3 = pulse).
    let u = fract(input.frameTime * material.curveSpeed);
    let lutColor = textureSample(curveLut, curveLut_sampler, vec2<f32>(u, material.curveRowV)).rgb;

    return lutColor * material.tint * beamMask;
}
