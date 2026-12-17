#define_import_path clocktower::carved_wood

// 1024x1024 seamlessly tileable dark walnut/ebony gothic carved wood PBR generator.
// Reference: 08_boss_chair.png & 11_entrance_door.png.
// Features aged vertical timber planks, cathedral growth-ring grain, drying cracks/checks,
// subtle knots, and deep weathered patina (metallic = 0, roughness in [0.58, 0.82]).

struct CarvedWoodParams {
    _textureSize: vec2<f32>,
    normalStrength: f32,
    crackAmount: f32,
};

@group(0) @binding(0) var<uniform> params: CarvedWoodParams;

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
        sum += amp * periodic_noise(uv, per, seed + i * 107u);
        norm += amp;
        per = per * 2;
        amp *= 0.5;
    }
    return sum / max(norm, 1e-5);
}

struct WoodSample {
    height: f32,
    rings: f32,
    fibers: f32,
    plankSeam: f32,
    crackMask: f32,
    plankTone: f32,
    wearMask: f32,
    ao: f32,
};

fn eval_wood(uv: vec2<f32>) -> WoodSample {
    let wUv = fract(uv);

    // 4 vertical aged gothic timber planks across U.
    let plankCount = 4;
    let pX = wUv.x * f32(plankCount);
    let pIdx = wrap_i2(vec2<i32>(i32(floor(pX)), 0), vec2<i32>(plankCount, 1));
    let localX = fract(pX);

    let plankTone = hash_i2(pIdx, 41u);
    let plankOffsetV = hash_i2(pIdx, 97u);
    let plankDepth = 0.88 + hash_i2(pIdx, 163u) * 0.12;

    // Subtle beveled vertical plank joint with slight age chatter.
    let edgeNoise = (periodic_fbm(wUv, vec2<i32>(32, 12), 2u, 227u) - 0.5) * 0.022;
    let seamDist = min(localX, 1.0 - localX);
    let plankSeam = 1.0 - smoothstep(0.012, 0.048, seamDist - edgeNoise);

    // Domain-warped cathedral wood growth rings stretched vertically along V.
    let grainUv = vec2<f32>(wUv.x, fract(wUv.y + plankOffsetV));
    let warpLow = (periodic_fbm(grainUv, vec2<i32>(6, 2), 3u, 313u) - 0.5) * 2.4;
    let warpMed = (periodic_fbm(grainUv, vec2<i32>(16, 4), 3u, 409u) - 0.5) * 0.65;
    let ringPhase = (localX - 0.5) * 14.0 + warpLow + warpMed;
    let ringWave = 0.5 + 0.5 * sin(ringPhase * TAU * 0.5);
    let rings = pow(ringWave, 1.6);

    // Fine vertical wood pores & fibrous striation.
    let fibers = periodic_fbm(grainUv, vec2<i32>(64, 8), 3u, 521u);
    let finePores = smoothstep(0.68, 0.88, periodic_fbm(grainUv, vec2<i32>(96, 14), 2u, 643u));

    // Longitudinal age drying splits / checks.
    let splitNoise = periodic_fbm(grainUv, vec2<i32>(28, 3), 3u, 757u);
    let splitGate = smoothstep(0.54, 0.82, periodic_fbm(grainUv, vec2<i32>(8, 4), 2u, 881u));
    let crackMask = smoothstep(0.76, 0.89, splitNoise) * splitGate * params.crackAmount * (1.0 - plankSeam);

    // Subtle edge rub / hand-worn patina.
    let wearMask = periodic_fbm(wUv, vec2<i32>(8, 8), 3u, 997u);

    let height = clamp(
        plankDepth
            - plankSeam * 0.34
            + (rings - 0.5) * 0.14
            + (fibers - 0.5) * 0.10
            - finePores * 0.09
            - crackMask * 0.28,
        0.04,
        1.0
    );

    let ao = clamp(
        (0.92 + 0.08 * rings) * (1.0 - plankSeam * 0.52) * (1.0 - crackMask * 0.58) * (1.0 - finePores * 0.14),
        0.24,
        1.0
    );

    return WoodSample(height, rings, fibers, plankSeam, crackMask, plankTone, wearMask, ao);
}

@fragment
fn carvedWoodSurface(@builtin(position) position: vec4<f32>) -> PbrOutputs {
    let uv = position.xy / params._textureSize;
    let eps = 1.0 / params._textureSize;

    let c = eval_wood(uv);
    let hL = eval_wood(uv - vec2<f32>(eps.x, 0.0)).height;
    let hR = eval_wood(uv + vec2<f32>(eps.x, 0.0)).height;
    let hU = eval_wood(uv - vec2<f32>(0.0, eps.y)).height;
    let hD = eval_wood(uv + vec2<f32>(0.0, eps.y)).height;

    let dhdx = (hR - hL) * 0.5 * params.normalStrength;
    let dhdy = (hD - hU) * 0.5 * params.normalStrength;
    let n = normalize(vec3<f32>(-dhdx, -dhdy, 1.0));

    // Deep gothic dark walnut / aged ebony timber palette (unlit, muted dark brown-charcoal).
    let ebonyDark = vec3<f32>(0.11, 0.085, 0.075);
    let walnutMid = vec3<f32>(0.19, 0.135, 0.105);
    let wornWalnut = vec3<f32>(0.24, 0.175, 0.135);

    var woodSrgb = mix(ebonyDark, walnutMid, c.rings * 0.72 + c.plankTone * 0.24);
    woodSrgb = mix(woodSrgb, wornWalnut, smoothstep(0.52, 0.86, c.wearMask) * c.rings * 0.42);
    woodSrgb *= 0.84 + c.fibers * 0.30;

    let creviceSrgb = vec3<f32>(0.055, 0.042, 0.038);
    woodSrgb = mix(woodSrgb, creviceSrgb, c.plankSeam * 0.78);
    woodSrgb = mix(woodSrgb, creviceSrgb * 0.85, c.crackMask * 0.86);

    // Strictly metallic = 0, roughness in [0.58, 0.82].
    let roughness = clamp(
        0.68 - c.rings * 0.07 + (1.0 - c.fibers) * 0.08 + c.plankSeam * 0.09 + c.crackMask * 0.10 - c.wearMask * 0.04,
        0.58,
        0.82
    );

    return PbrOutputs(
        vec4<f32>(srgb_to_linear(woodSrgb), 1.0),
        vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0),
        vec4<f32>(c.ao, roughness, 0.0, 1.0),
        vec4<f32>(c.ao, c.ao, c.ao, 1.0),
    );
}
