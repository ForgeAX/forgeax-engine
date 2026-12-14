#define_import_path clocktower::arch_stone

// 1024x1024 seamlessly tileable weathered cold-grey gothic architectural stone masonry PBR generator.
// Reference: 14_architectural_stone.png (masonry courses) & 01_master_scene.png.
// Features staggered ashlar stone blocks, recessed mortar joints, vertical rain/calcium water streaks,
// fine cracks, pitted limestone grain, and strictly non-metallic cold dark-grey albedo (metallic = 0).

struct ArchStoneParams {
    _textureSize: vec2<f32>,
    normalStrength: f32,
    streakAmount: f32,
};

@group(0) @binding(0) var<uniform> params: ArchStoneParams;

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
        sum += amp * periodic_noise(uv, per, seed + i * 131u);
        norm += amp;
        per = per * 2;
        amp *= 0.5;
    }
    return sum / max(norm, 1e-5);
}

fn periodic_voronoi_edge(uv: vec2<f32>, period: vec2<i32>, seed: u32) -> f32 {
    let p = uv * vec2<f32>(period);
    let n = vec2<i32>(floor(p));
    let f = fract(p);
    var md = 8.0;
    var mr = vec2<f32>(0.0);
    var mg = vec2<i32>(0, 0);
    for (var j = -1; j <= 1; j = j + 1) {
        for (var i = -1; i <= 1; i = i + 1) {
            let g = vec2<i32>(i, j);
            let o = hash_i2_vec2(wrap_i2(n + g, period), seed);
            let r = vec2<f32>(g) + o - f;
            let d = dot(r, r);
            if (d < md) {
                md = d;
                mr = r;
                mg = g;
            }
        }
    }
    var edgeD = 8.0;
    for (var j = -1; j <= 1; j = j + 1) {
        for (var i = -1; i <= 1; i = i + 1) {
            let g = mg + vec2<i32>(i, j);
            let o = hash_i2_vec2(wrap_i2(n + g, period), seed);
            let r = vec2<f32>(g) + o - f;
            if (dot(mr - r, mr - r) > 0.00001) {
                edgeD = min(edgeD, dot(0.5 * (mr + r), normalize(r - mr)));
            }
        }
    }
    return edgeD;
}

struct MasonrySample {
    height: f32,
    mortarMask: f32,
    crackMask: f32,
    blockTone: f32,
    blockWarm: f32,
    macroVar: f32,
    grain: f32,
    pits: f32,
    darkStreak: f32,
    mineralStreak: f32,
    ao: f32,
};

fn eval_arch_stone(uv: vec2<f32>) -> MasonrySample {
    let wUv = fract(uv);
    let warpX = (periodic_fbm(wUv, vec2<i32>(8, 8), 3u, 19u) - 0.5) * 0.014;
    let warpY = (periodic_fbm(wUv, vec2<i32>(8, 8), 3u, 47u) - 0.5) * 0.012;

    // 6 ashlar courses vertically, 3 staggered blocks horizontally.
    let rows = 6;
    let cols = 3;
    let rowF = wUv.y * f32(rows) + warpY;
    let rowIdx = i32(floor(rowF));
    let stagger = select(0.0, 0.5, (((rowIdx % 2) + 2) % 2) == 1);
    let colF = wUv.x * f32(cols) + stagger + warpX;
    let colIdx = i32(floor(colF));

    let local = vec2<f32>(fract(colF), fract(rowF));
    let cell = wrap_i2(vec2<i32>(colIdx, rowIdx), vec2<i32>(cols, rows));

    let blockTone = hash_i2(cell, 101u);
    let blockWarm = hash_i2(cell, 211u);
    let tiltX = (hash_i2(cell, 307u) - 0.5) * 0.065;
    let tiltY = (hash_i2(cell, 409u) - 0.5) * 0.065;
    let depthVar = 0.86 + hash_i2(cell, 521u) * 0.14;

    // Chipped edges and recessed mortar seams.
    let chipNoise = periodic_fbm(wUv, vec2<i32>(28, 28), 3u, 613u);
    let edgeX = min(local.x, 1.0 - local.x);
    let edgeY = min(local.y, 1.0 - local.y);
    let chipAmt = (chipNoise - 0.44) * 0.044;
    let bevelX = smoothstep(0.010, 0.048, edgeX - chipAmt * 0.65);
    let bevelY = smoothstep(0.018, 0.072, edgeY - chipAmt);
    let blockMask = bevelX * bevelY;
    let mortarMask = 1.0 - blockMask;

    // Multi-scale weathered stone grain.
    let macroVar = periodic_fbm(wUv, vec2<i32>(6, 6), 4u, 719u);
    let medGrain = periodic_fbm(wUv, vec2<i32>(28, 28), 3u, 823u);
    let microGrain = periodic_fbm(wUv, vec2<i32>(80, 80), 2u, 941u);
    let grain = medGrain * 0.56 + microGrain * 0.44;

    // Fine fracture cracks.
    let crackUv = fract(wUv + vec2<f32>(warpX, warpY) * 1.5);
    let cEdge1 = periodic_voronoi_edge(crackUv, vec2<i32>(6, 6), 1103u);
    let cEdge2 = periodic_voronoi_edge(crackUv, vec2<i32>(12, 12), 1301u);
    let cMask1 = (1.0 - smoothstep(0.003, 0.016, cEdge1)) * smoothstep(0.42, 0.74, periodic_fbm(wUv, vec2<i32>(5, 5), 2u, 1511u));
    let cMask2 = (1.0 - smoothstep(0.0025, 0.011, cEdge2)) * smoothstep(0.54, 0.84, periodic_fbm(wUv, vec2<i32>(9, 9), 2u, 1709u)) * 0.55;
    let crackMask = clamp(cMask1 + cMask2, 0.0, 1.0);

    let pits = smoothstep(0.71, 0.88, periodic_fbm(wUv, vec2<i32>(48, 48), 2u, 1907u));

    // Vertical rain / dampness streaks & pale calcium runoff trails (stretched vertically).
    let streakFieldA = periodic_fbm(wUv, vec2<i32>(20, 3), 3u, 2111u);
    let streakFieldB = periodic_fbm(wUv, vec2<i32>(40, 4), 2u, 2347u);
    let belowSeam = 1.0 - smoothstep(0.0, 0.55, local.y);
    let darkStreak = smoothstep(0.50, 0.82, streakFieldA) * (0.45 + 0.55 * belowSeam) * params.streakAmount;
    let mineralStreak = smoothstep(0.68, 0.88, streakFieldB) * smoothstep(0.52, 0.78, streakFieldA) * params.streakAmount;

    let mortarH = 0.12 + microGrain * 0.08;
    let faceH = depthVar
        + (local.x - 0.5) * tiltX
        + (local.y - 0.5) * tiltY
        + (macroVar - 0.5) * 0.11
        + (medGrain - 0.5) * 0.095
        + (microGrain - 0.5) * 0.060
        - pits * 0.12;
    let height = clamp(mix(mortarH, faceH, blockMask) - crackMask * 0.25, 0.02, 1.0);

    let ao = clamp(
        mix(0.36, 0.94 + 0.06 * macroVar, smoothstep(0.0, 0.86, blockMask))
            * (1.0 - crackMask * 0.54)
            * (1.0 - pits * 0.15),
        0.22,
        1.0
    );

    return MasonrySample(height, mortarMask, crackMask, blockTone, blockWarm, macroVar, grain, pits, darkStreak, mineralStreak, ao);
}

@fragment
fn archStoneSurface(@builtin(position) position: vec4<f32>) -> PbrOutputs {
    let uv = position.xy / params._textureSize;
    let eps = 1.0 / params._textureSize;

    let c = eval_arch_stone(uv);
    let hL = eval_arch_stone(uv - vec2<f32>(eps.x, 0.0)).height;
    let hR = eval_arch_stone(uv + vec2<f32>(eps.x, 0.0)).height;
    let hU = eval_arch_stone(uv - vec2<f32>(0.0, eps.y)).height;
    let hD = eval_arch_stone(uv + vec2<f32>(0.0, eps.y)).height;

    let dhdx = (hR - hL) * 0.5 * params.normalStrength;
    let dhdy = (hD - hU) * 0.5 * params.normalStrength;
    let n = normalize(vec3<f32>(-dhdx, -dhdy, 1.0));

    // Cold weathered gothic charcoal-slate limestone (0.27..0.40 sRGB; readable without crushing to black).
    let deepAsh = vec3<f32>(0.27, 0.285, 0.31);
    let coldSlate = vec3<f32>(0.34, 0.355, 0.38);
    let weatheredTaupe = vec3<f32>(0.40, 0.39, 0.375);
    var stoneSrgb = mix(deepAsh, coldSlate, c.blockTone * 0.82);
    stoneSrgb = mix(stoneSrgb, weatheredTaupe, smoothstep(0.55, 0.92, c.blockWarm) * 0.40);
    stoneSrgb *= (0.86 + c.macroVar * 0.24) * (0.87 + c.grain * 0.24);
    stoneSrgb *= 1.0 - c.pits * 0.18;

    // Subtle dark water-grime runs and faint pale mineral-efflorescence streaks.
    stoneSrgb *= 1.0 - c.darkStreak * 0.22;
    let mineralSrgb = vec3<f32>(0.47, 0.48, 0.49) * (0.88 + c.grain * 0.22);
    stoneSrgb = mix(stoneSrgb, mineralSrgb, c.mineralStreak * 0.42);

    let mortarSrgb = vec3<f32>(0.18, 0.19, 0.205) * (0.86 + c.grain * 0.24);
    let crackSrgb = vec3<f32>(0.115, 0.122, 0.135);
    var finalSrgb = mix(stoneSrgb, mortarSrgb, c.mortarMask * 0.74);
    finalSrgb = mix(finalSrgb, crackSrgb, c.crackMask * 0.80);

    // Roughness strictly in [0.65, 0.88], metallic = 0.
    let roughness = clamp(
        0.71 + (1.0 - c.macroVar) * 0.08 + (1.0 - c.grain) * 0.06 + c.mortarMask * 0.07 + c.crackMask * 0.05 - c.darkStreak * 0.05,
        0.65,
        0.88
    );

    return PbrOutputs(
        vec4<f32>(srgb_to_linear(finalSrgb), 1.0),
        vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0),
        vec4<f32>(c.ao, roughness, 0.0, 1.0),
        vec4<f32>(c.ao, c.ao, c.ao, 1.0),
    );
}
