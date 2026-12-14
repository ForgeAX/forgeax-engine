#define_import_path clocktower::aged_metal

// 1024x1024 seamlessly tileable oxidized antique bronze & dark wrought iron base PBR generator.
// Reference: 05_clockwork.png, 08_boss_chair.png, 11_entrance_door.png, 12_candelabra_kit.png.
// Features hammered peen dimples, directional forged wear scratches, pitted oxidation,
// and tarnished crevices.
// Roughness G-channel sits in [0.40, 0.65] so:
//   - material/aged-bronze (roughness=0.82) -> effective roughness [0.33, 0.53]
//   - material/dark-iron   (roughness=1.00, cool charcoal baseColor tint) -> [0.40, 0.65]
// Metallic B-channel sits in [0.78, 0.92].

struct AgedMetalParams {
    _textureSize: vec2<f32>,
    normalStrength: f32,
    patinaAmount: f32,
};

@group(0) @binding(0) var<uniform> params: AgedMetalParams;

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

fn hash_i2_vec2(p: vec2<i32>, seed: u32) -> vec2<f32> {
    return vec2<f32>(hash_i2(p, seed), hash_i2(p, seed + 7919u));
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
        sum += amp * periodic_noise(uv, per, seed + i * 97u);
        norm += amp;
        per = per * 2;
        amp *= 0.5;
    }
    return sum / max(norm, 1e-5);
}

// Smooth periodic Voronoi cell distance for forged hammer-peen dimples.
fn periodic_voronoi_dist(uv: vec2<f32>, period: vec2<i32>, seed: u32) -> f32 {
    let p = uv * vec2<f32>(period);
    let n = vec2<i32>(floor(p));
    let f = fract(p);
    var md = 8.0;
    for (var j = -1; j <= 1; j = j + 1) {
        for (var i = -1; i <= 1; i = i + 1) {
            let g = vec2<i32>(i, j);
            let o = hash_i2_vec2(wrap_i2(n + g, period), seed);
            let r = vec2<f32>(g) + o - f;
            md = min(md, dot(r, r));
        }
    }
    return sqrt(md);
}

struct MetalSample {
    height: f32,
    burnish: f32,
    patinaMask: f32,
    verdigrisMask: f32,
    scratchMask: f32,
    pits: f32,
    ao: f32,
};

fn eval_aged_metal(uv: vec2<f32>) -> MetalSample {
    let wUv = fract(uv);

    let macroPatina = periodic_fbm(wUv, vec2<i32>(6, 6), 4u, 23u);
    let hammerA = periodic_voronoi_dist(wUv, vec2<i32>(14, 14), 71u);
    let hammerB = periodic_voronoi_dist(wUv, vec2<i32>(28, 28), 127u);
    // Raised rims between hammer dimples, gently concave bowl centers.
    let hammered = smoothstep(0.0, 0.72, hammerA) * 0.65 + smoothstep(0.0, 0.75, hammerB) * 0.35;

    // Fine directional forged brush & age micro-scratches.
    let brushH = periodic_fbm(wUv, vec2<i32>(16, 84), 2u, 211u);
    let brushV = periodic_fbm(wUv, vec2<i32>(84, 16), 2u, 281u);
    let scratchField = max(
        smoothstep(0.76, 0.90, brushH),
        smoothstep(0.78, 0.92, brushV) * 0.75
    );
    let microGrain = periodic_fbm(wUv, vec2<i32>(64, 64), 3u, 359u);

    // Pitted corrosion dimples in oxidized regions.
    let pits = smoothstep(0.72, 0.89, periodic_fbm(wUv, vec2<i32>(42, 42), 2u, 443u));

    let height = clamp(
        0.46
            + (hammered - 0.5) * 0.28
            + (macroPatina - 0.5) * 0.14
            + (microGrain - 0.5) * 0.08
            - pits * 0.22
            - scratchField * 0.06,
        0.04,
        1.0
    );

    // Oxidation settles into concave hammer bowls, corrosion pits & low macro pockets.
    let recess = clamp(1.0 - smoothstep(0.32, 0.66, height), 0.0, 1.0);
    let patinaMask = clamp((recess * 0.72 + (1.0 - macroPatina) * 0.42 + pits * 0.55) * params.patinaAmount, 0.0, 1.0);
    let verdigrisMask = smoothstep(0.62, 0.86, patinaMask) * smoothstep(0.52, 0.78, periodic_fbm(wUv, vec2<i32>(12, 12), 3u, 577u));

    // Burnished high-spot metal along hammered ridges and fine scratches.
    let burnish = clamp(smoothstep(0.50, 0.78, height) * (1.0 - patinaMask * 0.65) + scratchField * 0.35, 0.0, 1.0);

    let ao = clamp(0.64 + 0.36 * smoothstep(0.18, 0.72, height) - pits * 0.24, 0.36, 1.0);

    return MetalSample(height, burnish, patinaMask, verdigrisMask, scratchField, pits, ao);
}

@fragment
fn agedMetalSurface(@builtin(position) position: vec4<f32>) -> PbrOutputs {
    let uv = position.xy / params._textureSize;
    let eps = 1.0 / params._textureSize;

    let c = eval_aged_metal(uv);
    let hL = eval_aged_metal(uv - vec2<f32>(eps.x, 0.0)).height;
    let hR = eval_aged_metal(uv + vec2<f32>(eps.x, 0.0)).height;
    let hU = eval_aged_metal(uv - vec2<f32>(0.0, eps.y)).height;
    let hD = eval_aged_metal(uv + vec2<f32>(0.0, eps.y)).height;

    let dhdx = (hR - hL) * 0.5 * params.normalStrength;
    let dhdy = (hD - hU) * 0.5 * params.normalStrength;
    let n = normalize(vec3<f32>(-dhdx, -dhdy, 1.0));

    // Antique oxidized gothic bronze albedo (unlit physical reflectance).
    let bronzeMid = vec3<f32>(0.44, 0.35, 0.22);
    let bronzeBurnish = vec3<f32>(0.60, 0.49, 0.31);
    let oxideDark = vec3<f32>(0.18, 0.15, 0.12);
    let verdigris = vec3<f32>(0.17, 0.23, 0.19);

    var metalSrgb = mix(bronzeMid, bronzeBurnish, c.burnish * 0.78);
    metalSrgb = mix(metalSrgb, oxideDark, c.patinaMask * 0.76);
    metalSrgb = mix(metalSrgb, verdigris, c.verdigrisMask * 0.34);
    metalSrgb *= 1.0 - c.pits * 0.28;

    // G-channel roughness in [0.40, 0.65] (aged-bronze multiplies by 0.82 -> [0.33, 0.53]; dark-iron by 1.0 -> [0.40, 0.65]).
    let roughness = clamp(
        0.48 - c.burnish * 0.09 + c.patinaMask * 0.14 + c.pits * 0.08 - c.scratchMask * 0.04,
        0.40,
        0.65
    );
    // Metallic in [0.78, 0.92]: highest on burnished forged ridges, slightly reduced in oxidized pits.
    let metallic = clamp(
        0.90 - c.patinaMask * 0.10 - c.verdigrisMask * 0.05 - c.pits * 0.04 + c.burnish * 0.03,
        0.78,
        0.92
    );

    return PbrOutputs(
        vec4<f32>(srgb_to_linear(metalSrgb), 1.0),
        vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0),
        vec4<f32>(c.ao, roughness, metallic, 1.0),
        vec4<f32>(c.ao, c.ao, c.ao, 1.0),
    );
}
