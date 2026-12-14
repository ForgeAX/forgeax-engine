#define_import_path souls_player::knight_armor

// 512x512 seamlessly tileable procedural PBR generators for the Ashen Knight armor,
// aged bronze trim/crossguard, wrapped dark leather, and weathered practice-dummy oak.
// All albedo outputs are strictly unlit physical reflectance (sRGB converted to linear).

struct KnightArmorParams {
    _textureSize: vec2<f32>,
    normalStrength: f32,
    wearAmount: f32,
};

@group(0) @binding(0) var<uniform> params: KnightArmorParams;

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

struct ArmorSample {
    height: f32,
    burnish: f32,
    oxide: f32,
    scratches: f32,
    pits: f32,
    ao: f32,
};

fn eval_forged_iron(uv: vec2<f32>) -> ArmorSample {
    let wUv = fract(uv);

    let hammerA = periodic_voronoi_dist(wUv, vec2<i32>(12, 12), 41u);
    let hammerB = periodic_voronoi_dist(wUv, vec2<i32>(24, 24), 109u);
    let hammered = smoothstep(0.0, 0.72, hammerA) * 0.62 + smoothstep(0.0, 0.76, hammerB) * 0.38;

    let macroWeath = periodic_fbm(wUv, vec2<i32>(6, 6), 4u, 17u);
    let microGrain = periodic_fbm(wUv, vec2<i32>(48, 48), 3u, 193u);

    // Battle-worn directional armor scratches.
    let diagUv = fract(vec2<f32>(wUv.x + wUv.y * 0.5, wUv.y - wUv.x * 0.5));
    let scratchA = smoothstep(0.76, 0.90, periodic_fbm(wUv, vec2<i32>(14, 72), 2u, 251u));
    let scratchB = smoothstep(0.79, 0.92, periodic_fbm(diagUv, vec2<i32>(64, 12), 2u, 317u));
    let scratches = max(scratchA, scratchB * 0.85) * params.wearAmount;

    let pits = smoothstep(0.74, 0.90, periodic_fbm(wUv, vec2<i32>(36, 36), 2u, 409u)) * params.wearAmount;

    let height = clamp(
        0.48
            + (hammered - 0.5) * 0.24
            + (macroWeath - 0.5) * 0.14
            + (microGrain - 0.5) * 0.08
            - pits * 0.22
            - scratches * 0.08,
        0.04,
        1.0
    );

    let recess = 1.0 - smoothstep(0.32, 0.64, height);
    let oxide = clamp((recess * 0.68 + (1.0 - macroWeath) * 0.42 + pits * 0.50) * params.wearAmount, 0.0, 1.0);
    let burnish = clamp(smoothstep(0.50, 0.78, height) * (1.0 - oxide * 0.60) + scratches * 0.45, 0.0, 1.0);
    let ao = clamp(0.68 + 0.32 * smoothstep(0.20, 0.72, height) - pits * 0.20, 0.40, 1.0);

    return ArmorSample(height, burnish, oxide, scratches, pits, ao);
}

@fragment
fn knightArmorSurface(@builtin(position) position: vec4<f32>) -> PbrOutputs {
    let uv = position.xy / params._textureSize;
    let eps = 1.0 / params._textureSize;

    let c = eval_forged_iron(uv);
    let hL = eval_forged_iron(uv - vec2<f32>(eps.x, 0.0)).height;
    let hR = eval_forged_iron(uv + vec2<f32>(eps.x, 0.0)).height;
    let hU = eval_forged_iron(uv - vec2<f32>(0.0, eps.y)).height;
    let hD = eval_forged_iron(uv + vec2<f32>(0.0, eps.y)).height;

    let dhdx = (hR - hL) * 0.5 * params.normalStrength;
    let dhdy = (hD - hU) * 0.5 * params.normalStrength;
    let n = normalize(vec3<f32>(-dhdx, -dhdy, 1.0));

    // Weathered forged steel plate (balanced sRGB reflectance so silhouette & moonlight specular
    // stay legible under low-key night skylight as well as bright outdoor environments).
    let ironBase = vec3<f32>(0.42, 0.45, 0.50);
    let ironBurnish = vec3<f32>(0.66, 0.70, 0.76);
    let ironOxide = vec3<f32>(0.24, 0.26, 0.30);

    var col = mix(ironBase, ironBurnish, c.burnish * 0.75);
    col = mix(col, ironOxide, c.oxide * 0.68);
    col *= 1.0 - c.pits * 0.25;

    // Normalized modulation factors around 1.0 so MaterialRootAsset metallic/roughness remain authoritative.
    let roughMod = clamp(0.95 - c.burnish * 0.18 + c.oxide * 0.14 + c.pits * 0.08, 0.74, 1.0);
    let metalMod = clamp(0.98 - c.oxide * 0.10 - c.pits * 0.06 + c.burnish * 0.03, 0.84, 1.0);

    return PbrOutputs(
        vec4<f32>(srgb_to_linear(col), 1.0),
        vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0),
        vec4<f32>(c.ao, roughMod, metalMod, 1.0),
        vec4<f32>(c.ao, c.ao, c.ao, 1.0),
    );
}

@fragment
fn knightTrimSurface(@builtin(position) position: vec4<f32>) -> PbrOutputs {
    let uv = position.xy / params._textureSize;
    let eps = 1.0 / params._textureSize;

    let c = eval_forged_iron(uv);
    let hL = eval_forged_iron(uv - vec2<f32>(eps.x, 0.0)).height;
    let hR = eval_forged_iron(uv + vec2<f32>(eps.x, 0.0)).height;
    let hU = eval_forged_iron(uv - vec2<f32>(0.0, eps.y)).height;
    let hD = eval_forged_iron(uv + vec2<f32>(0.0, eps.y)).height;

    let dhdx = (hR - hL) * 0.5 * params.normalStrength;
    let dhdy = (hD - hU) * 0.5 * params.normalStrength;
    let n = normalize(vec3<f32>(-dhdx, -dhdy, 1.0));

    // Aged antique gothic bronze trim & crossguard.
    let bronzeBase = vec3<f32>(0.58, 0.46, 0.28);
    let bronzeBright = vec3<f32>(0.76, 0.62, 0.38);
    let bronzeDark = vec3<f32>(0.28, 0.22, 0.14);

    var col = mix(bronzeBase, bronzeBright, c.burnish * 0.72);
    col = mix(col, bronzeDark, c.oxide * 0.72);

    let roughMod = clamp(0.94 - c.burnish * 0.16 + c.oxide * 0.15, 0.74, 1.0);
    let metalMod = clamp(0.98 - c.oxide * 0.12 + c.burnish * 0.02, 0.82, 1.0);

    return PbrOutputs(
        vec4<f32>(srgb_to_linear(col), 1.0),
        vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0),
        vec4<f32>(c.ao, roughMod, metalMod, 1.0),
        vec4<f32>(c.ao, c.ao, c.ao, 1.0),
    );
}

fn eval_leather_height(uv: vec2<f32>) -> vec3<f32> {
    let wUv = fract(uv);
    // Pebbled leather grain + diagonal strap wrapping ridges.
    let grain = periodic_voronoi_dist(wUv, vec2<i32>(32, 32), 613u);
    let wrapCoord = fract(wUv.y * 8.0 + wUv.x * 2.0);
    let strapSeam = smoothstep(0.0, 0.14, wrapCoord) * smoothstep(0.0, 0.14, 1.0 - wrapCoord);
    let wear = periodic_fbm(wUv, vec2<i32>(10, 10), 3u, 733u);

    let h = clamp(0.42 + (1.0 - grain) * 0.18 + strapSeam * 0.24 + (wear - 0.5) * 0.14, 0.05, 1.0);
    let ao = clamp(0.62 + strapSeam * 0.28 + (1.0 - grain) * 0.10, 0.38, 1.0);
    return vec3<f32>(h, wear, ao);
}

@fragment
fn knightLeatherSurface(@builtin(position) position: vec4<f32>) -> PbrOutputs {
    let uv = position.xy / params._textureSize;
    let eps = 1.0 / params._textureSize;

    let c = eval_leather_height(uv);
    let hL = eval_leather_height(uv - vec2<f32>(eps.x, 0.0)).x;
    let hR = eval_leather_height(uv + vec2<f32>(eps.x, 0.0)).x;
    let hU = eval_leather_height(uv - vec2<f32>(0.0, eps.y)).x;
    let hD = eval_leather_height(uv + vec2<f32>(0.0, eps.y)).x;

    let dhdx = (hR - hL) * 0.5 * params.normalStrength;
    let dhdy = (hD - hU) * 0.5 * params.normalStrength;
    let n = normalize(vec3<f32>(-dhdx, -dhdy, 1.0));

    let leatherDark = vec3<f32>(0.22, 0.17, 0.14);
    let leatherWorn = vec3<f32>(0.36, 0.28, 0.22);
    let col = mix(leatherDark, leatherWorn, clamp(c.y * 0.65 + (c.x - 0.4) * 0.45, 0.0, 1.0));

    let roughMod = clamp(0.96 - c.y * 0.10 + (1.0 - c.z) * 0.08, 0.80, 1.0);
    return PbrOutputs(
        vec4<f32>(srgb_to_linear(col), 1.0),
        vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0),
        vec4<f32>(c.z, roughMod, 1.0, 1.0),
        vec4<f32>(c.z, c.z, c.z, 1.0),
    );
}

fn eval_wood_height(uv: vec2<f32>) -> vec3<f32> {
    let wUv = fract(uv);
    let warp = periodic_fbm(wUv, vec2<i32>(6, 12), 3u, 821u);
    let rings = sin((wUv.x * 16.0 + warp * 2.4) * 6.2831853) * 0.5 + 0.5;
    let fibers = periodic_fbm(wUv, vec2<i32>(48, 8), 3u, 911u);
    // Horizontal sword-practice slash notches across the wooden post.
    let slash = smoothstep(0.80, 0.94, periodic_fbm(wUv, vec2<i32>(4, 36), 2u, 997u)) * params.wearAmount;

    let h = clamp(0.50 + (rings - 0.5) * 0.16 + (fibers - 0.5) * 0.14 - slash * 0.30, 0.05, 1.0);
    let ao = clamp(0.68 + 0.24 * rings - slash * 0.26, 0.35, 1.0);
    return vec3<f32>(h, rings * 0.55 + fibers * 0.45, ao);
}

@fragment
fn dummyWoodSurface(@builtin(position) position: vec4<f32>) -> PbrOutputs {
    let uv = position.xy / params._textureSize;
    let eps = 1.0 / params._textureSize;

    let c = eval_wood_height(uv);
    let hL = eval_wood_height(uv - vec2<f32>(eps.x, 0.0)).x;
    let hR = eval_wood_height(uv + vec2<f32>(eps.x, 0.0)).x;
    let hU = eval_wood_height(uv - vec2<f32>(0.0, eps.y)).x;
    let hD = eval_wood_height(uv + vec2<f32>(0.0, eps.y)).x;

    let dhdx = (hR - hL) * 0.5 * params.normalStrength;
    let dhdy = (hD - hU) * 0.5 * params.normalStrength;
    let n = normalize(vec3<f32>(-dhdx, -dhdy, 1.0));

    let oakDark = vec3<f32>(0.28, 0.21, 0.15);
    let oakLight = vec3<f32>(0.46, 0.35, 0.24);
    let col = mix(oakDark, oakLight, clamp(c.y, 0.0, 1.0));

    let roughMod = clamp(0.95 - (c.y - 0.5) * 0.08 + (1.0 - c.z) * 0.10, 0.80, 1.0);
    return PbrOutputs(
        vec4<f32>(srgb_to_linear(col), 1.0),
        vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0),
        vec4<f32>(c.z, roughMod, 1.0, 1.0),
        vec4<f32>(c.z, c.z, c.z, 1.0),
    );
}
