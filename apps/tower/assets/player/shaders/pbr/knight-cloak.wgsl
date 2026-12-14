#define_import_path souls_player::knight_cloak

// 512x512 procedural faded deep crimson coarse wool/linen cloak PBR texture generator.
// Unlit physical reflectance (~#4a1c20 faded oxblood crimson) with heavy twill weave,
// vertical drapery creases, hem grime, and subtle thread fray.

struct KnightCloakParams {
    _textureSize: vec2<f32>,
    normalStrength: f32,
    frayAmount: f32,
};

@group(0) @binding(0) var<uniform> params: KnightCloakParams;

struct PbrOutputs {
    @location(0) albedo: vec4<f32>,
    @location(1) normal: vec4<f32>,
    @location(2) metallicRoughness: vec4<f32>,
    @location(3) occlusion: vec4<f32>,
};

const TAU: f32 = 6.28318530718;

fn srgb_to_linear(c: vec3<f32>) -> vec3<f32> {
    return select(c / 12.92, pow((c + 0.055) / 1.055, vec3<f32>(2.4)), c > vec3<f32>(0.04045));
}

fn wrap_i2(p: vec2<i32>, period: vec2<i32>) -> vec2<i32> {
    return ((p % period) + period) % period;
}

fn hash_i2(p: vec2<i32>, seed: u32) -> f32 {
    var n = u32(p.x) * 374761393u + u32(p.y) * 668265263u + seed * 1442695041u;
    n = (n ^ (n >> 13u)) * 1274126177u;
    n = n ^ (n >> 16u);
    return f32(n & 0x00ffffffu) / 16777216.0;
}

fn periodic_noise(uv: vec2<f32>, period: vec2<i32>, seed: u32) -> f32 {
    let p = uv * vec2<f32>(period);
    let i = vec2<i32>(floor(p));
    let f = fract(p);
    let u = f * f * (3.0 - 2.0 * f);

    let a = hash_i2(wrap_i2(i + vec2<i32>(0, 0), period), seed);
    let b = hash_i2(wrap_i2(i + vec2<i32>(1, 0), period), seed);
    let c = hash_i2(wrap_i2(i + vec2<i32>(0, 1), period), seed);
    let d = hash_i2(wrap_i2(i + vec2<i32>(1, 1), period), seed);
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn periodic_fbm(uv: vec2<f32>, basePeriod: vec2<i32>, octaves: u32, seed: u32) -> f32 {
    var sum = 0.0;
    var amp = 0.5;
    var norm = 0.0;
    var per = basePeriod;
    for (var i = 0u; i < octaves; i = i + 1u) {
        sum += amp * periodic_noise(uv, per, seed + i * 89u);
        norm += amp;
        per = per * 2;
        amp *= 0.5;
    }
    return sum / max(norm, 1e-5);
}

struct CloakSample {
    height: f32,
    weave: f32,
    nap: f32,
    fold: f32,
    grime: f32,
    ao: f32,
};

fn eval_cloak(uv: vec2<f32>) -> CloakSample {
    let wUv = fract(uv);

    // Heavy coarse wool/linen cross-twill weave.
    let warp = sin(wUv.x * TAU * 112.0) * 0.5 + 0.5;
    let weft = sin(wUv.y * TAU * 112.0 + wUv.x * TAU * 28.0) * 0.5 + 0.5;
    let weave = warp * 0.5 + weft * 0.5;

    let nap = periodic_fbm(wUv, vec2<i32>(10, 10), 4u, 73u);
    let fineFray = periodic_fbm(wUv, vec2<i32>(40, 40), 2u, 157u);

    // Vertical hanging drapery ripples.
    let fold = sin(wUv.x * TAU * 4.0 + (nap - 0.5) * 1.4) * 0.5 + 0.5;
    let crease = periodic_fbm(wUv, vec2<i32>(8, 4), 3u, 263u);

    // Ash/dust grime accumulating toward lower tattered hem.
    let topDownY = 1.0 - wUv.y;
    let grime = clamp(
        ((1.0 - nap) * 0.42 + smoothstep(0.55, 0.96, topDownY) * 0.46 + (1.0 - fold) * 0.20) * params.frayAmount,
        0.0,
        1.0
    );

    let height = clamp(
        0.48
            + (fold - 0.5) * 0.20
            + (crease - 0.5) * 0.12
            + (nap - 0.5) * 0.08
            + (fineFray - 0.5) * 0.06
            + (weave - 0.5) * 0.07,
        0.04,
        1.0
    );

    let ao = clamp(0.64 + 0.24 * fold + 0.12 * nap - grime * 0.18, 0.38, 1.0);
    return CloakSample(height, weave, nap, fold, grime, ao);
}

@fragment
fn knightCloakSurface(@builtin(position) position: vec4<f32>) -> PbrOutputs {
    let uv = position.xy / params._textureSize;
    let eps = 1.0 / params._textureSize;

    let c = eval_cloak(uv);
    let hL = eval_cloak(uv - vec2<f32>(eps.x, 0.0)).height;
    let hR = eval_cloak(uv + vec2<f32>(eps.x, 0.0)).height;
    let hU = eval_cloak(uv - vec2<f32>(0.0, eps.y)).height;
    let hD = eval_cloak(uv + vec2<f32>(0.0, eps.y)).height;

    let dhdx = (hR - hL) * 0.5 * params.normalStrength;
    let dhdy = (hD - hU) * 0.5 * params.normalStrength;
    let n = normalize(vec3<f32>(-dhdx, -dhdy, 1.0));

    // Faded crimson / ash-dusted wool (lifted sRGB reflectance for crisp legibility in dim interiors).
    let deepCrimson = vec3<f32>(0.42, 0.11, 0.12);
    let fadedCrimson = vec3<f32>(0.58, 0.19, 0.20);
    let ashDust = vec3<f32>(0.24, 0.17, 0.18);

    var clothSrgb = mix(deepCrimson, fadedCrimson, clamp(c.nap * 0.62 + c.fold * 0.38, 0.0, 1.0));
    clothSrgb *= 0.86 + c.weave * 0.24;
    clothSrgb = mix(clothSrgb, ashDust, c.grime * 0.52);

    // Normalized matte cloth roughness modulation.
    let roughMod = clamp(0.95 + c.grime * 0.05 - c.weave * 0.04, 0.88, 1.0);

    return PbrOutputs(
        vec4<f32>(srgb_to_linear(clothSrgb), 1.0),
        vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0),
        vec4<f32>(c.ao, roughMod, 1.0, 1.0),
        vec4<f32>(c.ao, c.ao, c.ao, 1.0),
    );
}
