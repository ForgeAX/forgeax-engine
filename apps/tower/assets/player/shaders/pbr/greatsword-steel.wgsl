#define_import_path souls_player::greatsword_steel

// 512x512 procedural forged high-carbon steel blade PBR texture generator.
// Designed for bright honed silver-grey steel (effective metalness ~0.94, roughness ~0.24)
// with longitudinal grindstone striations, subtle fuller shading, and micro battle nicks.

struct GreatswordSteelParams {
    _textureSize: vec2<f32>,
    normalStrength: f32,
    battleWear: f32,
};

@group(0) @binding(0) var<uniform> params: GreatswordSteelParams;

struct PbrOutputs {
    @location(0) albedo: vec4<f32>,
    @location(1) normal: vec4<f32>,
    @location(2) metallicRoughness: vec4<f32>,
    @location(3) occlusion: vec4<f32>,
};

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
        sum += amp * periodic_noise(uv, per, seed + i * 101u);
        norm += amp;
        per = per * 2;
        amp *= 0.5;
    }
    return sum / max(norm, 1e-5);
}

struct BladeSample {
    height: f32,
    grind: f32,
    scratches: f32,
    tarnish: f32,
    ao: f32,
};

fn eval_steel(uv: vec2<f32>) -> BladeSample {
    let wUv = fract(uv);

    // Fine longitudinal whetstone grind marks along the blade length (+Y / V axis).
    let grindFine = periodic_fbm(wUv, vec2<i32>(96, 10), 2u, 37u);
    let grindBroad = periodic_fbm(wUv, vec2<i32>(24, 6), 3u, 113u);
    let grind = grindFine * 0.65 + grindBroad * 0.35;

    // Cross-blade parry scratches & micro battle nicks.
    let crossScratch = smoothstep(0.77, 0.91, periodic_fbm(wUv, vec2<i32>(10, 80), 2u, 229u)) * params.battleWear;
    let tarnish = smoothstep(0.56, 0.86, periodic_fbm(wUv, vec2<i32>(8, 8), 3u, 347u)) * params.battleWear * 0.45;

    let height = clamp(
        0.52
            + (grind - 0.5) * 0.14
            - crossScratch * 0.14
            - tarnish * 0.06,
        0.10,
        1.0
    );
    let ao = clamp(0.86 + 0.14 * grind - crossScratch * 0.16 - tarnish * 0.10, 0.55, 1.0);
    return BladeSample(height, grind, crossScratch, tarnish, ao);
}

@fragment
fn greatswordSteelSurface(@builtin(position) position: vec4<f32>) -> PbrOutputs {
    let uv = position.xy / params._textureSize;
    let eps = 1.0 / params._textureSize;

    let c = eval_steel(uv);
    let hL = eval_steel(uv - vec2<f32>(eps.x, 0.0)).height;
    let hR = eval_steel(uv + vec2<f32>(eps.x, 0.0)).height;
    let hU = eval_steel(uv - vec2<f32>(0.0, eps.y)).height;
    let hD = eval_steel(uv + vec2<f32>(0.0, eps.y)).height;

    let dhdx = (hR - hL) * 0.5 * params.normalStrength;
    let dhdy = (hD - hU) * 0.5 * params.normalStrength;
    let n = normalize(vec3<f32>(-dhdx, -dhdy, 1.0));

    // Bright forged silver-grey high-carbon steel for crisp edge specular highlights.
    let steelBase = vec3<f32>(0.76, 0.78, 0.81);
    let steelHoned = vec3<f32>(0.88, 0.90, 0.93);
    let steelTarnish = vec3<f32>(0.54, 0.56, 0.60);

    var col = mix(steelBase, steelHoned, c.grind * 0.68);
    col = mix(col, steelTarnish, c.tarnish);
    col = mix(col, steelHoned, c.scratches * 0.45);

    // Normalized modulation factors so MaterialRootAsset (metallic: 0.94, roughness: 0.24) is authoritative.
    let roughMod = clamp(0.96 - c.grind * 0.08 + c.tarnish * 0.16 + c.scratches * 0.10, 0.82, 1.0);
    let metalMod = clamp(1.0 - c.tarnish * 0.06, 0.92, 1.0);

    return PbrOutputs(
        vec4<f32>(srgb_to_linear(col), 1.0),
        vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0),
        vec4<f32>(c.ao, roughMod, metalMod, 1.0),
        vec4<f32>(c.ao, c.ao, c.ao, 1.0),
    );
}
