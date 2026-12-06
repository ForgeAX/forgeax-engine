#define_import_path courtyard::brick_wall_texture

#import courtyard::noise_common::{srgb_to_linear, periodic_hash21, periodic_fbm, periodic_voronoi}

struct BrickParams {
    _textureSize: vec2<f32>,
    mortarWidth: f32,
    brickCols: f32,
    brickRows: f32,
    normalStrength: f32,
};

@group(0) @binding(0) var<uniform> params: BrickParams;

struct BrickTargets {
    @location(0) albedo: vec4<f32>,
    @location(1) orm: vec4<f32>,
    @location(2) height: f32,
};

@fragment
fn brickSurface(@builtin(position) position: vec4<f32>) -> BrickTargets {
    let uv = position.xy / params._textureSize;
    let cols = max(i32(round(params.brickCols)), 2);
    let rows = max(i32(round(params.brickRows)), 2);

    // Slight organic mortar-line wobble so bricks feel hand-laid, not sterile vector rectangles.
    let wobbleX = (periodic_fbm(uv, vec2<i32>(16, 16), 3u, 11u) - 0.5) * 0.018;
    let wobbleY = (periodic_fbm(uv, vec2<i32>(16, 16), 3u, 29u) - 0.5) * 0.022;

    let rowFloat = uv.y * f32(rows) + wobbleY;
    let rowIdx = i32(floor(rowFloat));
    let stagger = f32(((rowIdx % 2) + 2) % 2) * 0.5;
    let colFloat = uv.x * f32(cols) + stagger + wobbleX;
    let colIdx = i32(floor(colFloat));

    let local = vec2<f32>(fract(colFloat), fract(rowFloat));
    let brickCell = vec2<i32>(colIdx, rowIdx);
    let period = vec2<i32>(cols, rows);

    // Per-brick deterministic properties.
    let hTone = periodic_hash21(brickCell, period, 101u);
    let hWarm = periodic_hash21(brickCell, period, 211u);
    let hTiltX = (periodic_hash21(brickCell, period, 307u) - 0.5) * 0.08;
    let hTiltY = (periodic_hash21(brickCell, period, 409u) - 0.5) * 0.08;
    let hDepth = 0.86 + periodic_hash21(brickCell, period, 521u) * 0.14;

    // Mortar gap widths adjusted for brick aspect ratio (2:1 wide bricks).
    let mx = params.mortarWidth * 0.52;
    let my = params.mortarWidth;
    let edgeX = min(local.x, 1.0 - local.x);
    let edgeY = min(local.y, 1.0 - local.y);

    // Chipped/weathered brick edge noise.
    let chip = periodic_fbm(uv, vec2<i32>(48, 48), 3u, 613u) * 0.016;
    let bevelX = smoothstep(mx, mx + 0.042, edgeX - chip * 0.5);
    let bevelY = smoothstep(my, my + 0.068, edgeY - chip);
    let brickMask = bevelX * bevelY;

    // Fine terracotta clay pores, pitting, and kiln-fired spotting.
    let macroClay = periodic_fbm(uv, vec2<i32>(12, 12), 4u, 719u);
    let microGrain = periodic_fbm(uv, vec2<i32>(64, 64), 3u, 823u);
    let pits = smoothstep(0.68, 0.88, periodic_voronoi(uv, vec2<i32>(36, 36), 941u).x);

    // Kiln-fired terracotta palette (sRGB authored, converted to linear before output).
    let terracottaBase = vec3<f32>(0.54, 0.21, 0.13);
    let warmOchre = vec3<f32>(0.64, 0.29, 0.16);
    let kilnDark = vec3<f32>(0.34, 0.13, 0.09);
    var brickSrgb = mix(terracottaBase, warmOchre, hWarm * 0.65);
    brickSrgb = mix(brickSrgb, kilnDark, smoothstep(0.55, 0.95, hTone) * 0.62);
    // Subtle kiln soot & mineral wash variation across brick face.
    brickSrgb = brickSrgb * (0.86 + macroClay * 0.28) * (0.92 + microGrain * 0.14);
    // Lightly dusted pale clay edges near mortar.
    let edgeDust = (1.0 - smoothstep(0.3, 0.95, brickMask)) * 0.18;
    let mortarSrgb = vec3<f32>(0.31, 0.29, 0.27) * (0.85 + microGrain * 0.28);
    brickSrgb = mix(brickSrgb, mortarSrgb * 1.15, edgeDust);
    brickSrgb = brickSrgb * (1.0 - pits * 0.22);

    let finalSrgb = mix(mortarSrgb, brickSrgb, brickMask);

    // Height field: deeply recessed mortar (0.10), domed/tilted rough brick face (0.72..1.0).
    let mortarHeight = 0.08 + microGrain * 0.07;
    let brickFace = hDepth
        + (local.x - 0.5) * hTiltX
        + (local.y - 0.5) * hTiltY
        + (macroClay - 0.5) * 0.08
        + (microGrain - 0.5) * 0.05
        - pits * 0.12;
    let height = mix(mortarHeight, clamp(brickFace, 0.25, 1.0), brickMask);

    // ORM: R = ambient occlusion, G = roughness, B = metallic.
    let ao = mix(0.42, 0.94 + 0.06 * macroClay, smoothstep(0.0, 0.85, brickMask)) * (1.0 - pits * 0.15);
    let brickRoughness = clamp(0.68 + (1.0 - macroClay) * 0.14 + hTone * 0.06 - microGrain * 0.04, 0.58, 0.90);
    let mortarRoughness = 0.94;
    let roughness = mix(mortarRoughness, brickRoughness, brickMask);

    return BrickTargets(
        vec4<f32>(srgb_to_linear(finalSrgb), 1.0),
        vec4<f32>(ao, roughness, 0.0, 1.0),
        height,
    );
}
