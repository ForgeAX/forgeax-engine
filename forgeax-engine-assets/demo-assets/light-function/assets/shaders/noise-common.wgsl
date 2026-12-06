#define_import_path courtyard::noise_common

// Shared periodic seamless procedural noise & color-space helpers for
// GPU TextureGeneratorAsset passes in the Nighttime Light Function Courtyard.

fn srgb_to_linear(color: vec3<f32>) -> vec3<f32> {
    let low = color / 12.92;
    let high = pow(max((color + vec3<f32>(0.055)) / 1.055, vec3<f32>(0.0)), vec3<f32>(2.4));
    return select(low, high, color > vec3<f32>(0.04045));
}

fn wrap_cell(cell: vec2<i32>, period: vec2<i32>) -> vec2<i32> {
    return ((cell % period) + period) % period;
}

fn hash_u32(x: u32) -> u32 {
    var v = x;
    v = (v ^ (v >> 16u)) * 0x7feb352du;
    v = (v ^ (v >> 15u)) * 0x846ca68bu;
    v = v ^ (v >> 16u);
    return v;
}

fn periodic_hash21(cell: vec2<i32>, period: vec2<i32>, seed: u32) -> f32 {
    let w = vec2<u32>(wrap_cell(cell, period));
    let h = hash_u32(w.x * 374761393u + w.y * 668265263u + seed * 1442695041u);
    return f32(h & 0x00ffffffu) / 16777216.0;
}

fn periodic_hash22(cell: vec2<i32>, period: vec2<i32>, seed: u32) -> vec2<f32> {
    let a = periodic_hash21(cell, period, seed);
    let b = periodic_hash21(cell, period, seed + 9176u);
    return vec2<f32>(a, b);
}

fn periodic_value_noise(uv: vec2<f32>, freq: vec2<i32>, seed: u32) -> f32 {
    let scaled = fract(uv) * vec2<f32>(freq);
    let base = vec2<i32>(floor(scaled));
    let f = fract(scaled);
    let u = f * f * (vec2<f32>(3.0) - 2.0 * f);

    let a = periodic_hash21(base, freq, seed);
    let b = periodic_hash21(base + vec2<i32>(1, 0), freq, seed);
    let c = periodic_hash21(base + vec2<i32>(0, 1), freq, seed);
    let d = periodic_hash21(base + vec2<i32>(1, 1), freq, seed);
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn periodic_fbm(uv: vec2<f32>, base_freq: vec2<i32>, octaves: u32, seed: u32) -> f32 {
    var sum = 0.0;
    var norm = 0.0;
    var amp = 0.5;
    var freq = base_freq;
    for (var i = 0u; i < octaves; i = i + 1u) {
        sum = sum + periodic_value_noise(uv, freq, seed + i * 1013u) * amp;
        norm = norm + amp;
        freq = freq * 2;
        amp = amp * 0.5;
    }
    return sum / max(norm, 1e-5);
}

// Returns vec2(f1, f2 - f1) for seamless periodic Voronoi cellular patterns.
fn periodic_voronoi(uv: vec2<f32>, freq: vec2<i32>, seed: u32) -> vec2<f32> {
    let scaled = fract(uv) * vec2<f32>(freq);
    let base = vec2<i32>(floor(scaled));
    let local = fract(scaled);
    var f1 = 8.0;
    var f2 = 8.0;
    for (var dy = -1; dy <= 1; dy = dy + 1) {
        for (var dx = -1; dx <= 1; dx = dx + 1) {
            let neighbor = vec2<i32>(dx, dy);
            let jitter = periodic_hash22(base + neighbor, freq, seed);
            let diff = vec2<f32>(neighbor) + jitter - local;
            let dist = length(diff);
            if (dist < f1) {
                f2 = f1;
                f1 = dist;
            } else if (dist < f2) {
                f2 = dist;
            }
        }
    }
    return vec2<f32>(f1, f2 - f1);
}
