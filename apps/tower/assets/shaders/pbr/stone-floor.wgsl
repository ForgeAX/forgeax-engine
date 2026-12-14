#define_import_path clocktower::stone_floor

// 2048x2048 seamlessly tileable irregular dark slate/ashlar cathedral flagstones PBR generator.
// Reference: 13_stone_floor.png & 01_master_scene.png (strictly unlit cold dark-grey albedo).
// Packs dual roughness channels into metallicRoughness:
//   R = occlusion, G = matte weathered nave stone roughness (0.60..0.88), B = dry altar roughness (0.72..0.88).
// Both stone-floor and stone-floor-dry set metallic = 0.
// Keeping the base nave stone rough ensures diffuse RGB LightFunction projections read unmistakably
// as illumination on stone, cleanly separated from mirror PlanarReflection inside shallow puddles.

struct StoneFloorParams {
    _textureSize: vec2<f32>,
    normalStrength: f32,
    dampAmount: f32,
};

@group(0) @binding(0) var<uniform> params: StoneFloorParams;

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
        sum += amp * periodic_noise(uv, per, seed + i * 137u);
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

struct TileEval {
    local: vec2<f32>,
    size: vec2<f32>,
    id: vec2<i32>,
};

// Deterministic irregular ashlar flagstone subdivision (large, medium, and small rectangular tiles).
fn eval_ashlar_tile(wUv: vec2<f32>) -> TileEval {
    let macroGrid = vec2<i32>(4, 4);
    let rowF = wUv.y * f32(macroGrid.y);
    let rowI = i32(floor(rowF));
    let stagger = select(0.0, 0.35, (((rowI % 2) + 2) % 2) == 1);
    let colF = wUv.x * f32(macroGrid.x) + stagger;
    let colI = i32(floor(colF));

    let macroCell = wrap_i2(vec2<i32>(colI, rowI), macroGrid);
    var lp = vec2<f32>(fract(colF), fract(rowF));
    var tileSize = vec2<f32>(1.0, 1.0);
    var tileId = macroCell * 7;

    let mode = hash_i2(macroCell, 31u);
    let splitX = 0.36 + hash_i2(macroCell, 67u) * 0.28;
    let splitY = 0.34 + hash_i2(macroCell, 103u) * 0.32;

    if (mode < 0.22) {
        // Keep large square cathedral flagstone intact.
        tileId += vec2<i32>(0, 0);
    } else if (mode < 0.48) {
        // Horizontal split into two unequal slabs; optionally split one half vertically.
        if (lp.y < splitY) {
            lp.y = lp.y / splitY;
            tileSize.y *= splitY;
            tileId += vec2<i32>(1, 0);
            if (hash_i2(macroCell, 149u) > 0.45) {
                if (lp.x < splitX) {
                    lp.x = lp.x / splitX;
                    tileSize.x *= splitX;
                    tileId += vec2<i32>(0, 1);
                } else {
                    lp.x = (lp.x - splitX) / (1.0 - splitX);
                    tileSize.x *= (1.0 - splitX);
                    tileId += vec2<i32>(0, 2);
                }
            }
        } else {
            lp.y = (lp.y - splitY) / (1.0 - splitY);
            tileSize.y *= (1.0 - splitY);
            tileId += vec2<i32>(2, 0);
        }
    } else if (mode < 0.76) {
        // Vertical split into two unequal slabs; optionally split one side horizontally.
        if (lp.x < splitX) {
            lp.x = lp.x / splitX;
            tileSize.x *= splitX;
            tileId += vec2<i32>(3, 0);
        } else {
            lp.x = (lp.x - splitX) / (1.0 - splitX);
            tileSize.x *= (1.0 - splitX);
            tileId += vec2<i32>(4, 0);
            if (hash_i2(macroCell, 197u) > 0.38) {
                if (lp.y < splitY) {
                    lp.y = lp.y / splitY;
                    tileSize.y *= splitY;
                    tileId += vec2<i32>(0, 3);
                } else {
                    lp.y = (lp.y - splitY) / (1.0 - splitY);
                    tileSize.y *= (1.0 - splitY);
                    tileId += vec2<i32>(0, 4);
                }
            }
        }
    } else {
        // 2x2 irregular quad subdivision for smaller ashlar infill blocks.
        if (lp.x < splitX) {
            lp.x = lp.x / splitX;
            tileSize.x *= splitX;
            tileId.x += 5;
        } else {
            lp.x = (lp.x - splitX) / (1.0 - splitX);
            tileSize.x *= (1.0 - splitX);
            tileId.x += 6;
        }
        if (lp.y < splitY) {
            lp.y = lp.y / splitY;
            tileSize.y *= splitY;
            tileId.y += 5;
        } else {
            lp.y = (lp.y - splitY) / (1.0 - splitY);
            tileSize.y *= (1.0 - splitY);
            tileId.y += 6;
        }
    }

    return TileEval(lp, tileSize, tileId);
}

struct FloorSample {
    height: f32,
    mortarMask: f32,
    crackMask: f32,
    tileTone: f32,
    tileCool: f32,
    macroVar: f32,
    grain: f32,
    dampMask: f32,
    chipMask: f32,
    ao: f32,
};

fn eval_floor(uv: vec2<f32>) -> FloorSample {
    let wUv = fract(uv);
    let warpX = (periodic_fbm(wUv, vec2<i32>(10, 10), 3u, 17u) - 0.5) * 0.0085;
    let warpY = (periodic_fbm(wUv, vec2<i32>(10, 10), 3u, 43u) - 0.5) * 0.0085;
    let warpedUv = fract(wUv + vec2<f32>(warpX, warpY));

    let tile = eval_ashlar_tile(warpedUv);
    let tileTone = hash_i2(tile.id, 241u);
    let tileCool = hash_i2(tile.id, 313u);
    let tiltX = (hash_i2(tile.id, 401u) - 0.5) * 0.055;
    let tiltY = (hash_i2(tile.id, 467u) - 0.5) * 0.055;
    let slabDepth = 0.86 + hash_i2(tile.id, 541u) * 0.14;

    // Physical-width mortar joints (independent of sub-tile aspect ratio) + chipped edges.
    let distX = min(tile.local.x, 1.0 - tile.local.x) * tile.size.x;
    let distY = min(tile.local.y, 1.0 - tile.local.y) * tile.size.y;
    let edgeDist = min(distX, distY);

    let chipNoise = periodic_fbm(wUv, vec2<i32>(36, 36), 3u, 619u);
    let chipAmt = max(0.0, chipNoise - 0.42) * 0.036;
    let mortarJoint = 1.0 - smoothstep(0.008, 0.022, edgeDist - chipAmt * 0.65);
    let bevel = smoothstep(0.012, 0.052, edgeDist - chipAmt);
    let chipMask = clamp((1.0 - bevel) * (1.0 - mortarJoint) * smoothstep(0.45, 0.78, chipNoise), 0.0, 1.0);

    // Multi-scale slate cleavage & fine stone grain.
    let macroVar = periodic_fbm(wUv, vec2<i32>(6, 6), 4u, 733u);
    let slateStrata = periodic_fbm(wUv * vec2<f32>(1.0, 1.0) + vec2<f32>(macroVar * 0.08, -macroVar * 0.06), vec2<i32>(16, 16), 4u, 829u);
    let medGrain = periodic_fbm(wUv, vec2<i32>(32, 32), 3u, 947u);
    let microGrain = periodic_fbm(wUv, vec2<i32>(96, 96), 2u, 1087u);
    let grain = slateStrata * 0.40 + medGrain * 0.36 + microGrain * 0.24;

    // Crisp branching cracks across flagstones (dual-frequency Voronoi edges).
    let cWarp = vec2<f32>(
        (periodic_fbm(wUv, vec2<i32>(12, 12), 2u, 1213u) - 0.5) * 0.032,
        (periodic_fbm(wUv, vec2<i32>(12, 12), 2u, 1307u) - 0.5) * 0.032
    );
    let crackUv = fract(wUv + cWarp);
    let cEdge1 = periodic_voronoi_edge(crackUv, vec2<i32>(5, 5), 1451u);
    let cEdge2 = periodic_voronoi_edge(crackUv, vec2<i32>(11, 11), 1597u);
    let cGate1 = smoothstep(0.46, 0.76, periodic_fbm(wUv, vec2<i32>(4, 4), 2u, 1721u));
    let cGate2 = smoothstep(0.54, 0.84, periodic_fbm(wUv, vec2<i32>(8, 8), 2u, 1877u));
    let cMask1 = (1.0 - smoothstep(0.0025, 0.013, cEdge1)) * cGate1;
    let cMask2 = (1.0 - smoothstep(0.002, 0.009, cEdge2)) * cGate2 * 0.65;
    let crackMask = clamp((cMask1 + cMask2) * (1.0 - mortarJoint * 0.5), 0.0, 1.0);

    // Pitted weathering pockets.
    let pits = smoothstep(0.72, 0.89, periodic_fbm(wUv, vec2<i32>(56, 56), 2u, 2011u));

    let mortarH = 0.08 + microGrain * 0.07;
    let slabH = slabDepth
        + (tile.local.x - 0.5) * tiltX
        + (tile.local.y - 0.5) * tiltY
        + (slateStrata - 0.5) * 0.11
        + (medGrain - 0.5) * 0.085
        + (microGrain - 0.5) * 0.050
        - chipMask * 0.14
        - pits * 0.10;
    let height = clamp(mix(mortarH, slabH, bevel) - crackMask * 0.24, 0.02, 1.0);

    // Subtle puddle / dampness retention mask (stronger in mortar seams, cracks & low hollows).
    let dampBase = periodic_fbm(wUv, vec2<i32>(5, 5), 3u, 2237u);
    let lowHollow = smoothstep(0.88, 0.62, height);
    let dampMask = clamp(
        (dampBase * 0.52 + lowHollow * 0.34 + mortarJoint * 0.55 + crackMask * 0.35) * params.dampAmount,
        0.0,
        1.0
    );

    let ao = clamp(
        mix(0.30, 0.94 + 0.06 * macroVar, smoothstep(0.0, 0.85, bevel))
            * (1.0 - crackMask * 0.56)
            * (1.0 - chipMask * 0.18)
            * (1.0 - pits * 0.14),
        0.20,
        1.0
    );

    return FloorSample(height, mortarJoint, crackMask, tileTone, tileCool, macroVar, grain, dampMask, chipMask, ao);
}

@fragment
fn stoneFloorSurface(@builtin(position) position: vec4<f32>) -> PbrOutputs {
    let uv = position.xy / params._textureSize;
    let eps = 1.0 / params._textureSize;

    let c = eval_floor(uv);
    let hL = eval_floor(uv - vec2<f32>(eps.x, 0.0)).height;
    let hR = eval_floor(uv + vec2<f32>(eps.x, 0.0)).height;
    let hU = eval_floor(uv - vec2<f32>(0.0, eps.y)).height;
    let hD = eval_floor(uv + vec2<f32>(0.0, eps.y)).height;

    let dhdx = (hR - hL) * 0.5 * params.normalStrength;
    let dhdy = (hD - hU) * 0.5 * params.normalStrength;
    let n = normalize(vec3<f32>(-dhdx, -dhdy, 1.0));

    // Strictly unlit dark charcoal-slate palette (0.12..0.21 sRGB; zero baked light or reflections)
    // with enough diffuse reflectance so colored LightFunction projections pop clearly on rough stone.
    let coldCharcoal = vec3<f32>(0.125, 0.134, 0.150);
    let darkSlate = vec3<f32>(0.168, 0.176, 0.194);
    let weatheredAsh = vec3<f32>(0.205, 0.208, 0.214);
    var stoneSrgb = mix(coldCharcoal, darkSlate, c.tileTone * 0.78);
    stoneSrgb = mix(stoneSrgb, weatheredAsh, smoothstep(0.55, 0.92, c.tileCool) * 0.42);
    stoneSrgb *= (0.86 + c.macroVar * 0.24) * (0.85 + c.grain * 0.28);
    // Slightly paler fractured mineral edge along chipped bevels.
    stoneSrgb = mix(stoneSrgb, stoneSrgb * 1.16 + vec3<f32>(0.015, 0.016, 0.018), c.chipMask * 0.45);

    let mortarSrgb = vec3<f32>(0.072, 0.078, 0.088) * (0.86 + c.grain * 0.24);
    let crackSrgb = vec3<f32>(0.048, 0.052, 0.060);
    var finalSrgb = mix(stoneSrgb, mortarSrgb, c.mortarMask * 0.82);
    finalSrgb = mix(finalSrgb, crackSrgb, c.crackMask * 0.84);

    // Matte weathered nave floor roughness (G channel):
    // - Exposed rough flagstone faces: 0.74..0.88 (catches crisp diffuse LightFunction without mirror glare)
    // - Slightly damper recessed mortar seams & cracks: 0.60..0.72
    let faceStoneRough = clamp(0.82 - c.dampMask * 0.06 + (1.0 - c.grain) * 0.08 - c.chipMask * 0.03, 0.74, 0.88);
    let seamDampRough = clamp(0.64 + (1.0 - c.dampMask) * 0.06 + c.grain * 0.03, 0.60, 0.72);
    let naveRough = clamp(mix(faceStoneRough, seamDampRough, clamp(c.mortarMask + c.crackMask * 0.5, 0.0, 1.0)), 0.60, 0.88);

    // Dry altar stone roughness (B channel, read by stone-floor-dry via roughnessChannel = 2):
    // Dry slab faces 0.72..0.82, matte dry mortar & cracks 0.82..0.88.
    let dryRough = clamp(
        0.74 + (1.0 - c.grain) * 0.07 + c.mortarMask * 0.08 + c.crackMask * 0.05,
        0.72,
        0.88
    );

    return PbrOutputs(
        vec4<f32>(srgb_to_linear(finalSrgb), 1.0),
        vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0),
        vec4<f32>(c.ao, naveRough, dryRough, 1.0),
        vec4<f32>(c.ao, c.ao, c.ao, 1.0),
    );
}
