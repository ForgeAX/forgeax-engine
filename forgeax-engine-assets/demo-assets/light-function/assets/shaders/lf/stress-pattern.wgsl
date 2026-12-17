#define_import_path courtyard::lf_stress_pattern

#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{material}

// Parameterized procedural gobo for the +10 unique-material over-slot eviction stress test.
// Each stress light gets a distinct MaterialChildAsset with unique (spokes, huePhase) -> unique Atlas slot.
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
    let p = input.uv - vec2<f32>(0.5, 0.5);
    let r = length(p);
    let a = atan2(p.y, p.x) + input.frameTime * 0.45;

    let spokeWave = 0.5 + 0.5 * cos(a * material.spokes);
    let ringWave = 0.5 + 0.5 * cos(r * 28.0 - input.frameTime * 2.2);
    let pattern = smoothstep(0.28, 0.72, spokeWave * 0.65 + ringWave * 0.35);
    let mask = 1.0 - smoothstep(0.38, 0.48, r);

    // Vivid distinct hue per unique child material so slots 11..15 are visually distinguishable in PiP.
    let h = material.huePhase;
    let rgb = 0.55 + 0.45 * cos(vec3<f32>(0.0, 2.094, 4.188) + vec3<f32>(h));
    return rgb * pattern * mask;
}
