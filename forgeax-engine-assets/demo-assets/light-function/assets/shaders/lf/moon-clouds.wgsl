#define_import_path courtyard::lf_moon_clouds

#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{material, cloudTex, cloudTex_sampler}

// Dual-layer drifting moonlight cloud & canopy shadow light function (L_D1).
// Samples seamless periodic 2D FBM density channels at two orthogonal velocities.
fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
    let t = input.frameTime * material.driftSpeed;
    // Pass continuous unwrapped UVs with integer scales (1x, 2x) to the repeat sampler so
    // the baked [0, 1] LightFunctionAtlas tile stays strictly periodic (f(0) == f(1)) with
    // zero tile-boundary seams (matching UE5 LightFunctionAtlas.cpp SvPositionToUVScaleBias).
    let uvA = input.uv + vec2<f32>(t * 0.018, t * 0.011);
    let uvB = input.uv * 2.0 + vec2<f32>(0.37 - t * 0.013, 0.61 + t * 0.022);

    let layerA = textureSample(cloudTex, cloudTex_sampler, uvA).r;
    let layerB = textureSample(cloudTex, cloudTex_sampler, uvB).g;
    let combined = layerA * 0.62 + layerB * 0.38;

    // Sculpt dramatic nighttime moonlight clearings with soft penumbra edges.
    let clearing = smoothstep(0.26, 0.74, combined);
    let brightness = mix(material.minBrightness, 1.0, clearing);

    // Subtle cool lunar tint shift in cloud shadows vs silver-blue clearings.
    let shadowTint = vec3<f32>(0.72, 0.84, 1.0);
    let clearingTint = vec3<f32>(0.96, 0.99, 1.0);
    return mix(shadowTint, clearingTint, clearing) * brightness;
}
