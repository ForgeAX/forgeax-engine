#define_import_path courtyard::lf_orthogonal_grid

#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{material, gridTex, gridTex_sampler}

// Slowly rotating geometric architectural lattice for Zone E orthogonal pedestal (L_E7).
// Composes orthogonally with SpotLight.iesProfile x SpotLight.cookie x Shadow.
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
    let centered = input.uv - vec2<f32>(0.5, 0.5);
    let angle = input.frameTime * material.spinSpeed;
    let c = cos(angle);
    let s = sin(angle);
    let rotUv = vec2<f32>(
        centered.x * c - centered.y * s,
        centered.x * s + centered.y * c,
    ) + vec2<f32>(0.5, 0.5);

    let r = length(centered);
    let edgeMask = 1.0 - smoothstep(0.42, 0.49, r);
    let lattice = textureSample(gridTex, gridTex_sampler, clamp(rotUv, vec2<f32>(0.0), vec2<f32>(1.0))).rgb;
    return lattice * material.tint * edgeMask;
}
