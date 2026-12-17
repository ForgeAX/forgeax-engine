#define_import_path courtyard::lf_cube_lantern

#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{material, lanternCube, lanternCube_sampler}

// 360-degree ornate stained-glass lantern for Zone B PointLight (L_B1).
// Samples native TextureCube along the spherical lightVector reconstructed by the Atlas bake pass.
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
    let d = normalize(input.lightVector);
    let angle = input.frameTime * material.spinSpeed;
    let c = cos(angle);
    let s = sin(angle);

    // Rotate lantern lattice smoothly around vertical Y axis.
    let dir = vec3<f32>(
        d.x * c - d.z * s,
        d.y,
        d.x * s + d.z * c,
    );

    let stained = textureSample(lanternCube, lanternCube_sampler, dir).rgb;
    return stained * material.gain;
}
