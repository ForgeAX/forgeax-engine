#define_import_path courtyard::water_ripple_texture

#import courtyard::noise_common::{periodic_fbm}

struct WaterRippleParams {
    _textureSize: vec2<f32>,
    normalStrength: f32,
};

@group(0) @binding(0) var<uniform> params: WaterRippleParams;

// Seamless periodic harmonic wave + warped capillary ripple height field
// for the nighttime courtyard pool surface.
@fragment
fn waterRippleHeight(@builtin(position) position: vec4<f32>) -> @location(0) f32 {
    let uv = position.xy / params._textureSize;
    let tau = 6.28318530718;

    // Gentle periodic domain warp so capillary waves curve organically.
    let wx = (periodic_fbm(uv, vec2<i32>(4, 4), 3u, 41u) - 0.5) * 0.08;
    let wy = (periodic_fbm(uv, vec2<i32>(4, 4), 3u, 83u) - 0.5) * 0.08;
    let p = uv + vec2<f32>(wx, wy);

    // Superposition of exact integer-frequency harmonic wave trains (100% seamless).
    let w1 = sin((p.x * 2.0 + p.y * 1.0) * tau + 0.4) * 0.24;
    let w2 = sin((-p.x * 1.0 + p.y * 3.0) * tau + 1.9) * 0.19;
    let w3 = sin((p.x * 3.0 - p.y * 2.0) * tau + 3.2) * 0.14;
    let w4 = sin((p.x * 4.0 + p.y * 3.0) * tau + 5.1) * 0.10;
    let w5 = sin((-p.x * 5.0 + p.y * 4.0) * tau + 2.3) * 0.07;

    // Fine periodic FBM micro-capillaries.
    let micro1 = (periodic_fbm(p, vec2<i32>(8, 8), 3u, 193u) - 0.5) * 0.34;
    let micro2 = (periodic_fbm(uv, vec2<i32>(16, 16), 2u, 331u) - 0.5) * 0.14;

    return clamp(0.5 + (w1 + w2 + w3 + w4 + w5) * 0.42 + micro1 + micro2, 0.0, 1.0);
}
