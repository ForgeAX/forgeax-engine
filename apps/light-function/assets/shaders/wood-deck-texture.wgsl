#define_import_path courtyard::wood_deck_texture

#import courtyard::noise_common::{srgb_to_linear, periodic_hash21, periodic_fbm}

struct WoodParams {
    _textureSize: vec2<f32>,
    plankCount: f32,
    seamWidth: f32,
    normalStrength: f32,
};

@group(0) @binding(0) var<uniform> params: WoodParams;

struct WoodTargets {
    @location(0) albedo: vec4<f32>,
    @location(1) orm: vec4<f32>,
    @location(2) height: f32,
};

@fragment
fn woodDeckSurface(@builtin(position) position: vec4<f32>) -> WoodTargets {
    let uv = position.xy / params._textureSize;
    let planks = max(i32(round(params.plankCount)), 2);

    // Planks run along V (Y), with plank index across U (X).
    let plankCoord = uv.x * f32(planks);
    let plankIdx = i32(floor(plankCoord));
    let localX = fract(plankCoord);

    // Staggered butt-joints along V (2 board lengths per tile).
    let buttRows = 2;
    let buttShift = periodic_hash21(vec2<i32>(plankIdx, 0), vec2<i32>(planks, 1), 17u);
    let vCoord = uv.y * f32(buttRows) + buttShift;
    let buttIdx = i32(floor(vCoord));
    let localY = fract(vCoord);

    let boardCell = vec2<i32>(plankIdx, buttIdx);
    let boardPeriod = vec2<i32>(planks, buttRows);

    let boardTone = periodic_hash21(boardCell, boardPeriod, 131u);
    let boardWarmth = periodic_hash21(boardCell, boardPeriod, 241u);
    let grainSeed = u32(floor(periodic_hash21(boardCell, boardPeriod, 353u) * 60.0)) + 11u;
    let grainOffset = periodic_hash21(boardCell, boardPeriod, 467u) * 4.0;

    // Beveled plank seams (longitudinal gap + tight butt joint).
    let edgeX = min(localX, 1.0 - localX);
    let edgeY = min(localY, 1.0 - localY);
    let longMask = smoothstep(params.seamWidth, params.seamWidth + 0.032, edgeX);
    let buttMask = smoothstep(params.seamWidth * 0.28, params.seamWidth * 0.28 + 0.012, edgeY);
    let plankMask = longMask * buttMask;

    // Elongated hardwood cathedral grain + fine brushed longitudinal fibers.
    let warp = periodic_fbm(vec2<f32>(uv.x, uv.y), vec2<i32>(6, 2), 4u, grainSeed * 19u);
    let ringPhase = (localX * 5.2 + warp * 2.4 + grainOffset) * 6.2831853;
    let ringWave = 0.5 + 0.5 * sin(ringPhase);
    let growthRings = pow(ringWave, 1.65);

    // Fine directional brushed timber streaks (high frequency across X, elongated along Y).
    let fineBrush = periodic_fbm(vec2<f32>(uv.x, uv.y), vec2<i32>(96, 8), 3u, 701u);
    let pores = smoothstep(0.68, 0.90, periodic_fbm(vec2<f32>(uv.x, uv.y), vec2<i32>(128, 16), 2u, 811u));

    // Rich oiled walnut / dark teak deck palette (sRGB -> linear).
    let teakLight = vec3<f32>(0.42, 0.26, 0.14);
    let teakMid = vec3<f32>(0.31, 0.18, 0.10);
    let walnutDark = vec3<f32>(0.18, 0.10, 0.055);

    var woodSrgb = mix(teakMid, teakLight, boardWarmth * 0.7);
    woodSrgb = mix(woodSrgb, walnutDark, (1.0 - growthRings) * 0.48 + boardTone * 0.22);
    woodSrgb = woodSrgb * (0.90 + fineBrush * 0.20) * (1.0 - pores * 0.18);

    let seamSrgb = vec3<f32>(0.055, 0.038, 0.028);
    let finalSrgb = mix(seamSrgb, woodSrgb, plankMask);

    // Height: deep gap between slats, subtle crown & brushed fiber micro-relief.
    let crown = sin(localX * 3.14159265) * 0.04;
    let boardHeight = 0.86 + crown + (growthRings - 0.5) * 0.045 + (fineBrush - 0.5) * 0.065 - pores * 0.08;
    let height = mix(0.05, clamp(boardHeight, 0.2, 1.0), plankMask);

    // ORM: oiled brushed wood has crisp glossy specular variation along grain (0.24..0.44),
    // while recessed gaps stay matte and occluded.
    let ao = mix(0.32, 0.96, smoothstep(0.0, 0.85, plankMask)) * (1.0 - pores * 0.12);
    let woodRoughness = clamp(
        0.25 + (1.0 - growthRings) * 0.11 + (1.0 - fineBrush) * 0.09 + pores * 0.14,
        0.20,
        0.54,
    );
    let roughness = mix(0.90, woodRoughness, plankMask);

    return WoodTargets(
        vec4<f32>(srgb_to_linear(finalSrgb), 1.0),
        vec4<f32>(ao, roughness, 0.0, 1.0),
        height,
    );
}
