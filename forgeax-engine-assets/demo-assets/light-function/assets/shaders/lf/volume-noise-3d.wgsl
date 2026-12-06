#define_import_path courtyard::lf_volume_noise_3d

#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{material, noise3dTex, noise3dTex_sampler}

// 3D volumetric FBM + Worley caustic aurora for Zone C alcove crystal PointLight (L_C3).
// Deliberately emits linear peaks > 1.0 (up to ~2.8) so switching Atlas to rgba16float
// unlocks HDR burst contrast compared to rgba8unorm clamped at 1.0.
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
    let d = normalize(input.lightVector);
    let t = input.frameTime * material.flowSpeed;

    // Sample seamless 32^3 3D periodic FBM + Worley caustic ridges in direction space.
    // Pass continuous coordinates to repeat sampler to avoid fract() derivative seams.
    let pA = d * 0.55 + vec3<f32>(t * 0.07, t * 0.11, -t * 0.05);
    let pB = d * 1.10 + vec3<f32>(-t * 0.09, t * 0.06, t * 0.08);

    let nA = textureSample(noise3dTex, noise3dTex_sampler, pA);
    let nB = textureSample(noise3dTex, noise3dTex_sampler, pB);

    // Combine crisp cellular caustic ridges (R/B) with FBM aurora ribbons (G).
    let filaments = pow(clamp(nA.r * 0.65 + nB.b * 0.55, 0.0, 1.0), 3.0);
    let aurora = smoothstep(0.36, 0.88, nA.g * 0.6 + nB.g * 0.4);

    let coolBase = vec3<f32>(0.09, 0.52, 0.78) * aurora;
    let hotCore = vec3<f32>(0.58, 1.0, 0.86) * filaments * material.hdrBoost;
    let violetRibbon = vec3<f32>(0.42, 0.24, 0.92) * smoothstep(0.58, 0.92, nB.g) * 0.58;

    return (coolBase + hotCore + violetRibbon);
}
