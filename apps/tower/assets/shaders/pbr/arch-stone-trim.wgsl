#define_import_path clocktower::arch_stone_trim

// 1024x1024 Gothic architectural carved stone trim sheet PBR generator.
// Reference: 14_architectural_stone.png (pointed blind-arch arcade, quatrefoil panels,
// stepped cornice & stringcourse moldings, pilasters, water streaks, weathered ashlar plinth).
// Strictly non-metallic cold dark-grey stone (metallic = 0, roughness in [0.68, 0.92]).

struct ArchTrimParams {
    _textureSize: vec2<f32>,
    normalStrength: f32,
    streakAmount: f32,
};

@group(0) @binding(0) var<uniform> params: ArchTrimParams;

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

// Signed distance to a carved quatrefoil (4-lobed clover medallion).
fn sd_quatrefoil(p: vec2<f32>, lobeOffset: f32, lobeRadius: f32) -> f32 {
    let dX = length(vec2<f32>(abs(p.x) - lobeOffset, p.y)) - lobeRadius;
    let dY = length(vec2<f32>(p.x, abs(p.y) - lobeOffset)) - lobeRadius;
    return min(dX, dY);
}

// Gothic pointed blind-arcade band (4 repeating ogive arches with trefoil cusps & colonnettes).
fn eval_pointed_arcade(u: f32, vLocal: f32) -> vec2<f32> {
    let bays = 4.0;
    let cu = fract(u * bays) - 0.5;
    let ax = abs(cu);

    // Pointed ogive arch curve: apex at vLocal = 0.08, springline at vLocal = 0.46.
    let archCurve = 0.08 + 0.38 * pow(clamp(ax * 2.15, 0.0, 1.0), 1.55);
    let dOuterArch = abs(vLocal - archCurve);
    let dInnerArch = abs(vLocal - (archCurve + 0.085));
    let outerMold = (1.0 - smoothstep(0.020, 0.052, dOuterArch)) * step(vLocal, 0.52);
    let innerMold = (1.0 - smoothstep(0.014, 0.036, dInnerArch)) * step(vLocal, 0.52);

    // Trefoil cusp lobes tucked inside the pointed arch head.
    let cuspCenter = vec2<f32>(ax - 0.16, vLocal - 0.35);
    let cuspDist = abs(length(cuspCenter) - 0.12);
    let insideArch = smoothstep(archCurve + 0.03, archCurve + 0.09, vLocal) * (1.0 - smoothstep(0.37, 0.43, ax));
    let cuspRib = (1.0 - smoothstep(0.012, 0.030, cuspDist)) * insideArch * step(vLocal, 0.46);

    // Slender colonnette shafts between arches, with carved capital and stepped base.
    let colDist = 0.5 - ax;
    let colShaft = (1.0 - smoothstep(0.030, 0.068, colDist)) * smoothstep(0.42, 0.48, vLocal) * (1.0 - smoothstep(0.88, 0.94, vLocal));
    let colCap = (1.0 - smoothstep(0.022, 0.050, abs(vLocal - 0.45))) * (1.0 - smoothstep(0.055, 0.105, colDist));
    let colBase = (1.0 - smoothstep(0.028, 0.058, abs(vLocal - 0.90))) * (1.0 - smoothstep(0.055, 0.110, colDist));

    // Recessed niche depth inside each arch bay.
    let nicheMask = smoothstep(archCurve + 0.05, archCurve + 0.11, vLocal) * smoothstep(0.065, 0.105, colDist) * (1.0 - smoothstep(0.92, 0.97, vLocal));

    let relief = max(
        max(outerMold * 0.92, innerMold * 0.72),
        max(max(cuspRib * 0.68, colShaft * 0.84), max(colCap * 0.94, colBase * 0.90))
    );
    let h = relief - nicheMask * 0.34;
    let edgeWear = clamp(max(outerMold, max(colCap, colBase)), 0.0, 1.0);
    return vec2<f32>(h, edgeWear);
}

// Recessed gothic quatrefoil panel band (matching middle section of 14_architectural_stone.png).
fn eval_quatrefoil_band(u: f32, vLocal: f32) -> vec2<f32> {
    let panels = 3.0;
    let cu = fract(u * panels) - 0.5;
    let cv = vLocal - 0.5;
    let ax = abs(cu);
    let av = abs(cv);

    // Flanking vertical pilaster piers between panels.
    let pier = 1.0 - smoothstep(0.055, 0.095, 0.5 - ax);
    let pierCap = (1.0 - smoothstep(0.04, 0.09, abs(vLocal - 0.08))) * (1.0 - smoothstep(0.075, 0.12, 0.5 - ax));
    let pierBase = (1.0 - smoothstep(0.04, 0.09, abs(vLocal - 0.91))) * (1.0 - smoothstep(0.075, 0.12, 0.5 - ax));

    // Chamfered square inner frame inside each panel.
    let frameD = max(ax / 0.36, av / 0.38);
    let outerFrame = (1.0 - smoothstep(0.035, 0.085, abs(frameD - 0.96))) * step(ax, 0.41);
    let innerFrame = (1.0 - smoothstep(0.025, 0.065, abs(frameD - 0.85))) * step(ax, 0.41);
    let panelRecess = (1.0 - smoothstep(0.82, 0.92, frameD)) * step(ax, 0.40);

    // Central carved quatrefoil medallion with raised molded rim.
    let qP = vec2<f32>(cu * 1.15, cv);
    let qd = sd_quatrefoil(qP, 0.115, 0.135);
    let qRimOuter = 1.0 - smoothstep(0.010, 0.032, abs(qd));
    let qRimInner = 1.0 - smoothstep(0.008, 0.022, abs(qd + 0.026));
    let qHollow = 1.0 - smoothstep(-0.02, 0.01, qd);

    let relief = max(
        max(pier * 0.88, max(pierCap * 0.96, pierBase * 0.94)),
        max(max(outerFrame * 0.78, innerFrame * 0.64), max(qRimOuter * 0.88, qRimInner * 0.68))
    );
    let h = relief - panelRecess * 0.24 - qHollow * 0.16;
    let edgeWear = clamp(max(max(outerFrame, qRimOuter), max(pierCap, pierBase)), 0.0, 1.0);
    return vec2<f32>(h, edgeWear);
}

struct TrimSample {
    height: f32,
    edgeWear: f32,
    mortarMask: f32,
    crackMask: f32,
    macroVar: f32,
    grain: f32,
    darkStreak: f32,
    mineralStreak: f32,
    ao: f32,
};

fn eval_arch_trim(uv: vec2<f32>) -> TrimSample {
    let wUv = fract(uv);
    let macroVar = periodic_fbm(wUv, vec2<i32>(6, 6), 4u, 37u);
    let medGrain = periodic_fbm(wUv, vec2<i32>(28, 28), 3u, 89u);
    let microGrain = periodic_fbm(wUv, vec2<i32>(76, 76), 2u, 163u);
    let grain = medGrain * 0.56 + microGrain * 0.44;
    let pits = smoothstep(0.71, 0.88, periodic_fbm(wUv, vec2<i32>(48, 48), 2u, 229u));

    // Underlying block masonry joints visible across bands & lower plinth.
    let wobble = (periodic_fbm(wUv, vec2<i32>(12, 12), 2u, 311u) - 0.5) * 0.012;
    let chip = (medGrain - 0.45) * 0.012;
    let rowI = i32(floor(wUv.y * 8.0));
    let stg = select(0.0, 0.5, (((rowI % 2) + 2) % 2) == 1);
    let mx = min(fract(wUv.x * 4.0 + stg + wobble), 1.0 - fract(wUv.x * 4.0 + stg + wobble));
    let my = min(fract(wUv.y * 8.0 + wobble), 1.0 - fract(wUv.y * 8.0 + wobble));
    let mortarMask = max(
        1.0 - smoothstep(0.004, 0.018, mx - chip),
        1.0 - smoothstep(0.004, 0.022, my - chip)
    );

    // Voronoi fracture cracks.
    let cWarp = vec2<f32>(
        (periodic_fbm(wUv, vec2<i32>(8, 8), 2u, 401u) - 0.5) * 0.032,
        (periodic_fbm(wUv, vec2<i32>(8, 8), 2u, 457u) - 0.5) * 0.032
    );
    let vEdge = periodic_voronoi_edge(fract(wUv + cWarp), vec2<i32>(6, 6), 523u);
    let crackMask = (1.0 - smoothstep(0.0025, 0.014, vEdge)) * smoothstep(0.42, 0.76, periodic_fbm(wUv, vec2<i32>(5, 5), 2u, 607u));

    // Horizontal trim bands matching 14_architectural_stone.png.
    // ForgeAX planar/box UV maps +Y (up) -> +V (v = 1 top, v = 0 bottom), so index bands top-down via (1 - wUv.y).
    let yTop = 1.0 - wUv.y;
    var reliefH = 0.0;
    var edgeWear = 0.0;

    if (yTop < 0.085) {
        // Stepped top cornice & capstone molding (v in [0.915, 1.0]).
        let t = yTop / 0.085;
        let stepA = smoothstep(0.05, 0.18, t) * (1.0 - smoothstep(0.42, 0.54, t));
        let stepB = smoothstep(0.54, 0.66, t) * (1.0 - smoothstep(0.84, 0.94, t));
        reliefH = 0.35 + stepA * 0.42 + stepB * 0.28;
        edgeWear = max(stepA, stepB) * 0.75;
    } else if (yTop < 0.405) {
        let arc = eval_pointed_arcade(wUv.x, (yTop - 0.085) / 0.320);
        reliefH = arc.x;
        edgeWear = arc.y;
    } else if (yTop < 0.465) {
        // Horizontal carved stringcourse ledge.
        let t = (yTop - 0.405) / 0.060;
        let rib = 1.0 - smoothstep(0.18, 0.46, abs(t - 0.5));
        reliefH = 0.30 + rib * 0.58;
        edgeWear = rib * 0.85;
    } else if (yTop < 0.765) {
        let qf = eval_quatrefoil_band(wUv.x, (yTop - 0.465) / 0.300);
        reliefH = qf.x;
        edgeWear = qf.y;
    } else {
        // Lower stepped plinth ledge + heavy ashlar stone base courses (v in [0.0, 0.235]).
        let ledge = 1.0 - smoothstep(0.008, 0.026, abs(yTop - 0.778));
        reliefH = 0.12 + ledge * 0.62;
        edgeWear = ledge * 0.70;
    }

    // Vertical water streaks & calcium mineral runoff.
    let sA = periodic_fbm(wUv, vec2<i32>(22, 3), 3u, 709u);
    let sB = periodic_fbm(wUv, vec2<i32>(44, 4), 2u, 821u);
    let darkStreak = smoothstep(0.50, 0.82, sA) * params.streakAmount;
    let mineralStreak = smoothstep(0.70, 0.89, sB) * smoothstep(0.52, 0.78, sA) * params.streakAmount;

    var h = 0.38 + reliefH * 0.46
        + (macroVar - 0.5) * 0.075
        + (medGrain - 0.5) * 0.075
        + (microGrain - 0.5) * 0.045
        - pits * 0.085;
    h -= mortarMask * 0.15 + crackMask * 0.22;
    h = clamp(h, 0.02, 1.0);

    let ao = clamp(
        (0.52 + 0.48 * clamp(reliefH + 0.30, 0.0, 1.0))
            * (1.0 - mortarMask * 0.36)
            * (1.0 - crackMask * 0.50)
            * (1.0 - pits * 0.14),
        0.22,
        1.0
    );

    return TrimSample(h, edgeWear, mortarMask, crackMask, macroVar, grain, darkStreak, mineralStreak, ao);
}

@fragment
fn archStoneTrimSurface(@builtin(position) position: vec4<f32>) -> PbrOutputs {
    let uv = position.xy / params._textureSize;
    let eps = 1.0 / params._textureSize;

    let c = eval_arch_trim(uv);
    let hL = eval_arch_trim(uv - vec2<f32>(eps.x, 0.0)).height;
    let hR = eval_arch_trim(uv + vec2<f32>(eps.x, 0.0)).height;
    let hU = eval_arch_trim(uv - vec2<f32>(0.0, eps.y)).height;
    let hD = eval_arch_trim(uv + vec2<f32>(0.0, eps.y)).height;

    let dhdx = (hR - hL) * 0.5 * params.normalStrength;
    let dhdy = (hD - hU) * 0.5 * params.normalStrength;
    let n = normalize(vec3<f32>(-dhdx, -dhdy, 1.0));

    // Cold gothic carved stone (0.27..0.40 sRGB) with subtle dusty relief chamfers so arches & quatrefoils read cleanly.
    let baseStone = mix(vec3<f32>(0.27, 0.28, 0.305), vec3<f32>(0.36, 0.37, 0.395), c.macroVar);
    var stoneSrgb = baseStone * (0.85 + c.grain * 0.28);

    // Subtle dusty worn stone highlights along carved relief ridges (still strictly matte stone).
    let carvedEdgeSrgb = vec3<f32>(0.42, 0.405, 0.385) * (0.88 + c.grain * 0.22);
    stoneSrgb = mix(stoneSrgb, carvedEdgeSrgb, c.edgeWear * 0.46);

    // Water grime & faint pale mineral streaks.
    stoneSrgb *= 1.0 - c.darkStreak * 0.22;
    stoneSrgb = mix(stoneSrgb, vec3<f32>(0.46, 0.47, 0.48), c.mineralStreak * 0.40);

    stoneSrgb = mix(stoneSrgb, vec3<f32>(0.175, 0.185, 0.20), c.mortarMask * 0.66);
    stoneSrgb = mix(stoneSrgb, vec3<f32>(0.115, 0.122, 0.135), c.crackMask * 0.78);

    // Strictly metallic = 0, roughness in [0.65, 0.88].
    let roughness = clamp(
        0.73 + (1.0 - c.grain) * 0.08 + c.mortarMask * 0.06 + c.crackMask * 0.05 - c.edgeWear * 0.07,
        0.65,
        0.88
    );

    return PbrOutputs(
        vec4<f32>(srgb_to_linear(stoneSrgb), 1.0),
        vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0),
        vec4<f32>(c.ao, roughness, 0.0, 1.0),
        vec4<f32>(c.ao, c.ao, c.ao, 1.0),
    );
}
