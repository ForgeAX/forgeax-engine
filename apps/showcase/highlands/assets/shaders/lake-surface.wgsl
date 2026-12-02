#define_import_path highlands::lake_surface
#import forgeax_material::parameters::{material}
#import forgeax_material::single_layer_medium_surface_v1::{SingleLayerMediumSurfaceInput, SingleLayerMediumSurfaceData}

// Slope of one travelling sine wave; summing slopes keeps the normal analytic.
fn wave_slope(p: vec2<f32>, direction: vec2<f32>, wavelength: f32, speed: f32, time: f32) -> vec2<f32> {
    let k = 6.2831853 / wavelength;
    return direction * k * cos(dot(p, direction) * k + time * speed * k);
}

fn evaluate_surface(input: SingleLayerMediumSurfaceInput) -> SingleLayerMediumSurfaceData {
    let t = input.frameTime;
    // A slow two-wave warp bends every crest, so no wave train stays straight.
    let q = input.positionWS.xz;
    let p = q + 1.7 * vec2<f32>(sin(q.y * 0.071 + t * 0.11), sin(q.x * 0.063 - t * 0.09));
    // Wind chop: directions fan around the wind by the golden angle, wavelengths
    // shrink geometrically, and amplitude follows wavelength (constant steepness).
    var slope = vec2<f32>(0.0);
    var wavelength = 9.5;
    var angle = 0.35;
    for (var i = 0; i < 9; i++) {
        let spread = (fract(f32(i) * 0.618034) - 0.5) * 2.4;
        let direction = vec2<f32>(cos(angle + spread), sin(angle + spread));
        let speed = 1.25 * sqrt(wavelength);
        slope += wave_slope(p, direction, wavelength, speed * 0.45, t + f32(i) * 1.9) * (0.0052 * wavelength);
        wavelength *= 0.71;
    }
    // Distant crests are smaller than a pixel: fade them into roughness instead of noise.
    let footprint = length(fwidth(input.positionWS.xz));
    // Round 36: calmer far water. At 0.25 of the slope left past 2.5 m per pixel, the far
    // reach still threw the low sun back as an aliased line of sparkles (y 425 to 500 in
    // shot 1); the concept's far lake is a mirror of the shore.
    let resolved = 1.0 - smoothstep(0.15, 1.2, footprint);
    slope *= mix(0.06, 1.0, resolved);
    let normal = normalize(vec3<f32>(-slope.x, 1.0, -slope.y) * material.waveStrength + vec3<f32>(0.0, 1.0 - material.waveStrength, 0.0));
    return SingleLayerMediumSurfaceData(
        normal,
        material.roughness + (1.0 - resolved) * 0.025,
        1.0,
        0.0,
        material.absorption,
        material.scattering,
        1.333,
        0.35,
        material.maxDistanceMeters,
    );
}
