#define_import_path courtyard::stone_surfaces_texture

#import courtyard::noise_common::{srgb_to_linear, periodic_hash21, periodic_fbm, periodic_voronoi}

struct StoneParams {
    _textureSize: vec2<f32>,
    normalStrength: f32,
    detailScale: f32,
};

@group(0) @binding(0) var<uniform> params: StoneParams;

struct SurfaceTargets {
    @location(0) albedo: vec4<f32>,
    @location(1) orm: vec4<f32>,
    @location(2) height: f32,
};

// 1) Courtyard dark slate / basalt flagstone paving (Albedo + ORM + Height).
@fragment
fn slatePaving(@builtin(position) position: vec4<f32>) -> SurfaceTargets {
    let uv = position.xy / params._textureSize;
    let rows = 4;
    let cols = 4;

    let wobbleX = (periodic_fbm(uv, vec2<i32>(12, 12), 3u, 23u) - 0.5) * 0.012;
    let wobbleY = (periodic_fbm(uv, vec2<i32>(12, 12), 3u, 47u) - 0.5) * 0.012;

    let rowF = uv.y * f32(rows) + wobbleY;
    let rowIdx = i32(floor(rowF));
    let stagger = f32(((rowIdx % 2) + 2) % 2) * 0.5;
    let colF = uv.x * f32(cols) + stagger + wobbleX;
    let colIdx = i32(floor(colF));

    let local = vec2<f32>(fract(colF), fract(rowF));
    let cell = vec2<i32>(colIdx, rowIdx);
    let period = vec2<i32>(cols, rows);

    let slabTone = periodic_hash21(cell, period, 109u);
    let slabCool = periodic_hash21(cell, period, 223u);
    let slabDamp = periodic_hash21(cell, period, 337u);

    let edge = min(local, vec2<f32>(1.0) - local);
    let bevel = smoothstep(0.016, 0.048, min(edge.x, edge.y));

    // Slate cleavage layers & micro-mineral speckle.
    let cleavage = periodic_fbm(uv, vec2<i32>(8, 16), 4u, 449u);
    let micro = periodic_fbm(uv, vec2<i32>(48, 48), 3u, 563u);
    let vor = periodic_voronoi(uv, vec2<i32>(10, 10), 677u);
    let dampPatch = smoothstep(0.38, 0.68, periodic_fbm(uv, vec2<i32>(4, 4), 3u, 787u));

    let basaltDark = vec3<f32>(0.11, 0.125, 0.145);
    let slateMid = vec3<f32>(0.17, 0.185, 0.21);
    let slateWarm = vec3<f32>(0.16, 0.165, 0.175);

    var slabSrgb = mix(basaltDark, slateMid, slabTone * 0.7 + cleavage * 0.3);
    slabSrgb = mix(slabSrgb, slateWarm, slabCool * 0.28);
    slabSrgb = slabSrgb * (0.88 + micro * 0.22) * (0.94 + vor.y * 0.08);
    // Subtle nighttime dew darkening on damp patches.
    slabSrgb = slabSrgb * mix(1.0, 0.80, dampPatch * 0.45);

    let jointSrgb = vec3<f32>(0.055, 0.06, 0.068);
    let finalSrgb = mix(jointSrgb, slabSrgb, bevel);

    let slabHeight = 0.80 + (cleavage - 0.5) * 0.14 + (micro - 0.5) * 0.05 + (slabTone - 0.5) * 0.06;
    let height = mix(0.10 + micro * 0.05, clamp(slabHeight, 0.25, 1.0), bevel);

    let ao = mix(0.45, 0.96, smoothstep(0.0, 0.8, bevel));
    let baseRough = 0.62 + (1.0 - cleavage) * 0.14 + (slabDamp - 0.5) * 0.08;
    let dampRough = mix(baseRough, 0.34, dampPatch * 0.55);
    let roughness = mix(0.92, clamp(dampRough, 0.30, 0.82), bevel);

    return SurfaceTargets(
        vec4<f32>(srgb_to_linear(finalSrgb), 1.0),
        vec4<f32>(ao, roughness, 0.0, 1.0),
        height,
    );
}

// 2) Matte architectural limestone / honed light granite (pavilion, pillars, coping, wall frames).
@fragment
fn limestoneGranite(@builtin(position) position: vec4<f32>) -> SurfaceTargets {
    let uv = position.xy / params._textureSize;

    // Subtle ashlar stone block joints (2x4 subtle architectural seams).
    let rows = 4;
    let cols = 2;
    let rowF = uv.y * f32(rows);
    let rowIdx = i32(floor(rowF));
    let stagger = f32(((rowIdx % 2) + 2) % 2) * 0.5;
    let colF = uv.x * f32(cols) + stagger;
    let colIdx = i32(floor(colF));
    let local = vec2<f32>(fract(colF), fract(rowF));
    let cell = vec2<i32>(colIdx, rowIdx);
    let period = vec2<i32>(cols, rows);

    let blockTone = periodic_hash21(cell, period, 139u);
    let edgeX = min(local.x, 1.0 - local.x);
    let edgeY = min(local.y, 1.0 - local.y);
    let joint = smoothstep(0.008, 0.022, edgeX * 1.4) * smoothstep(0.010, 0.026, edgeY);

    let broad = periodic_fbm(uv, vec2<i32>(6, 6), 4u, 251u);
    let mineral = periodic_fbm(uv, vec2<i32>(32, 32), 3u, 367u);
    let speckle = periodic_fbm(uv, vec2<i32>(96, 96), 2u, 479u);
    let micaDark = smoothstep(0.72, 0.92, speckle);
    let quartzLight = smoothstep(0.74, 0.94, periodic_fbm(uv, vec2<i32>(80, 80), 2u, 593u));

    let stoneLight = vec3<f32>(0.62, 0.60, 0.57);
    let stoneMid = vec3<f32>(0.50, 0.49, 0.47);
    var stoneSrgb = mix(stoneMid, stoneLight, broad * 0.65 + blockTone * 0.35);
    stoneSrgb = stoneSrgb * (0.92 + mineral * 0.14);
    stoneSrgb = mix(stoneSrgb, vec3<f32>(0.24, 0.25, 0.27), micaDark * 0.34);
    stoneSrgb = mix(stoneSrgb, vec3<f32>(0.76, 0.75, 0.72), quartzLight * 0.24);

    let seamSrgb = stoneMid * 0.55;
    let finalSrgb = mix(seamSrgb, stoneSrgb, joint);

    let height = mix(0.28, 0.78 + (broad - 0.5) * 0.10 + (mineral - 0.5) * 0.07 - micaDark * 0.05, joint);
    let ao = mix(0.60, 0.97, joint);
    let roughness = mix(0.88, clamp(0.64 + (1.0 - mineral) * 0.14 - quartzLight * 0.10, 0.52, 0.84), joint);

    return SurfaceTargets(
        vec4<f32>(srgb_to_linear(finalSrgb), 1.0),
        vec4<f32>(ao, roughness, 0.0, 1.0),
        height,
    );
}

// 3) Veined honed marble (Zone B arch & Zone E hyperbolic pillar).
@fragment
fn veinedMarble(@builtin(position) position: vec4<f32>) -> SurfaceTargets {
    let uv = position.xy / params._textureSize;

    // Periodic domain-warped flowing mineral veins.
    let warp1 = periodic_fbm(uv, vec2<i32>(4, 4), 4u, 157u);
    let warp2 = periodic_fbm(uv + vec2<f32>(0.37, 0.61), vec2<i32>(6, 6), 4u, 271u);
    let warpedUv = uv + vec2<f32>(warp1 - 0.5, warp2 - 0.5) * 0.28;

    let tau = 6.28318530718;
    let bandPrimary = abs(sin((warpedUv.x * 2.0 + warpedUv.y * 1.0 + warp1 * 1.4) * tau));
    let primaryVein = 1.0 - smoothstep(0.0, 0.20, bandPrimary);

    let bandSecondary = abs(sin((warpedUv.x * 3.0 - warpedUv.y * 2.0 + warp2 * 1.8) * tau));
    let secondaryVein = 1.0 - smoothstep(0.0, 0.14, bandSecondary);

    let fineCrack = 1.0 - smoothstep(0.0, 0.08, periodic_voronoi(warpedUv, vec2<i32>(6, 6), 389u).y);
    let cloud = periodic_fbm(uv, vec2<i32>(8, 8), 4u, 503u);

    let alabaster = vec3<f32>(0.84, 0.83, 0.80);
    let coolCream = vec3<f32>(0.73, 0.74, 0.75);
    let slateVein = vec3<f32>(0.34, 0.37, 0.41);
    let warmGoldVein = vec3<f32>(0.58, 0.50, 0.39);

    var marbleSrgb = mix(coolCream, alabaster, cloud * 0.8 + 0.1);
    marbleSrgb = mix(marbleSrgb, slateVein, primaryVein * 0.62);
    marbleSrgb = mix(marbleSrgb, warmGoldVein, secondaryVein * 0.32);
    marbleSrgb = mix(marbleSrgb, slateVein * 0.75, fineCrack * 0.28);

    // Subtle micro-recess along mineral veins; honed smooth stone face.
    let height = clamp(0.84 + (cloud - 0.5) * 0.06 - primaryVein * 0.08 - fineCrack * 0.06, 0.4, 1.0);
    let ao = clamp(0.98 - fineCrack * 0.10, 0.82, 1.0);
    let roughness = clamp(0.28 + (1.0 - cloud) * 0.08 + primaryVein * 0.10 + fineCrack * 0.14, 0.22, 0.52);

    return SurfaceTargets(
        vec4<f32>(srgb_to_linear(marbleSrgb), 1.0),
        vec4<f32>(ao, roughness, 0.0, 1.0),
        height,
    );
}

// 4) Warm-white museum gallery Venetian plaster (Zone C curved wall & dome).
@fragment
fn galleryPlaster(@builtin(position) position: vec4<f32>) -> SurfaceTargets {
    let uv = position.xy / params._textureSize;

    // Gentle overlapping trowel sweeps + fine mineral lime aggregate.
    let sweep = periodic_fbm(uv, vec2<i32>(4, 4), 4u, 617u);
    let trowel = periodic_fbm(uv + vec2<f32>(sweep * 0.12, -sweep * 0.09), vec2<i32>(8, 6), 3u, 733u);
    let sand = periodic_fbm(uv, vec2<i32>(64, 64), 3u, 853u);

    let warmWhite = vec3<f32>(0.84, 0.82, 0.78);
    let softIvory = vec3<f32>(0.76, 0.74, 0.70);
    var plasterSrgb = mix(softIvory, warmWhite, trowel * 0.75 + 0.15);
    plasterSrgb = plasterSrgb * (0.96 + (sand - 0.5) * 0.06);

    let height = clamp(0.55 + (trowel - 0.5) * 0.24 + (sand - 0.5) * 0.14, 0.1, 1.0);
    let ao = clamp(0.95 + (trowel - 0.5) * 0.08, 0.86, 1.0);
    let roughness = clamp(0.80 + (1.0 - trowel) * 0.08 + (sand - 0.5) * 0.06, 0.74, 0.92);

    return SurfaceTargets(
        vec4<f32>(srgb_to_linear(plasterSrgb), 1.0),
        vec4<f32>(ao, roughness, 0.0, 1.0),
        height,
    );
}

// 5) Weathered garden boulder / volcanic basalt rock with subtle moss patina (Zone B rocks).
@fragment
fn gardenRock(@builtin(position) position: vec4<f32>) -> SurfaceTargets {
    let uv = position.xy / params._textureSize;

    let strata = periodic_fbm(uv, vec2<i32>(6, 10), 4u, 907u);
    let crag = periodic_voronoi(uv, vec2<i32>(8, 8), 1021u);
    let grit = periodic_fbm(uv, vec2<i32>(48, 48), 3u, 1129u);
    let mossMask = smoothstep(0.58, 0.80, periodic_fbm(uv, vec2<i32>(5, 5), 3u, 1249u) * 0.7 + (1.0 - crag.y) * 0.35);

    let rockDark = vec3<f32>(0.14, 0.145, 0.155);
    let rockMid = vec3<f32>(0.26, 0.255, 0.245);
    let mossSrgb = vec3<f32>(0.14, 0.22, 0.12);

    var rockSrgb = mix(rockDark, rockMid, strata * 0.7 + crag.x * 0.3);
    rockSrgb = rockSrgb * (0.86 + grit * 0.24);
    let finalSrgb = mix(rockSrgb, mossSrgb, mossMask * 0.52);

    let height = clamp(0.50 + (strata - 0.5) * 0.36 + (crag.y - 0.3) * 0.30 + (grit - 0.5) * 0.12, 0.05, 1.0);
    let ao = clamp(0.62 + crag.y * 0.45, 0.55, 1.0);
    let roughness = clamp(0.76 + (1.0 - strata) * 0.14 + mossMask * 0.08, 0.72, 0.96);

    return SurfaceTargets(
        vec4<f32>(srgb_to_linear(finalSrgb), 1.0),
        vec4<f32>(ao, roughness, 0.0, 1.0),
        height,
    );
}
