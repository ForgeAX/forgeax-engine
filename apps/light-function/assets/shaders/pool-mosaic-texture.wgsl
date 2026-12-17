#define_import_path courtyard::pool_mosaic_texture

#import courtyard::noise_common::{srgb_to_linear, periodic_hash21, periodic_fbm}

struct MosaicParams {
    _textureSize: vec2<f32>,
    tileCount: f32,
    groutWidth: f32,
    normalStrength: f32,
};

@group(0) @binding(0) var<uniform> params: MosaicParams;

struct MosaicTargets {
    @location(0) albedo: vec4<f32>,
    @location(1) orm: vec4<f32>,
    @location(2) height: f32,
};

@fragment
fn poolMosaicSurface(@builtin(position) position: vec4<f32>) -> MosaicTargets {
    let uv = position.xy / params._textureSize;
    let n = max(i32(round(params.tileCount)), 4);
    let period = vec2<i32>(n, n);

    let grid = uv * f32(n);
    let cell = vec2<i32>(floor(grid));
    let local = fract(grid);

    let edge = min(local, vec2<f32>(1.0) - local);
    let maskX = smoothstep(params.groutWidth, params.groutWidth + 0.055, edge.x);
    let maskY = smoothstep(params.groutWidth, params.groutWidth + 0.055, edge.y);
    let tileMask = maskX * maskY;

    // Subtle glass-ceramic jewel variation per mosaic tile.
    let h1 = periodic_hash21(cell, period, 53u);
    let h2 = periodic_hash21(cell, period, 179u);
    let hAccent = periodic_hash21(cell, period, 313u);
    let glazeNoise = periodic_fbm(uv, vec2<i32>(32, 32), 3u, 457u);

    // Aquatic cyan-teal-cobalt ceramic mosaic palette (sRGB -> linear).
    let deepTeal = vec3<f32>(0.07, 0.34, 0.44);
    let aquaCyan = vec3<f32>(0.13, 0.56, 0.68);
    let cobaltBlue = vec3<f32>(0.09, 0.28, 0.52);
    let brightGlaze = vec3<f32>(0.24, 0.72, 0.80);

    var tileSrgb = mix(deepTeal, aquaCyan, h1);
    tileSrgb = mix(tileSrgb, cobaltBlue, smoothstep(0.62, 0.95, h2) * 0.65);
    if (hAccent > 0.88) {
        tileSrgb = mix(tileSrgb, brightGlaze, 0.55);
    }

    // Subtle glazed center-to-edge ceramic depth pooling.
    let centerDist = length(local - vec2<f32>(0.5)) * 1.4142135;
    tileSrgb = tileSrgb * (1.06 - centerDist * 0.16) * (0.94 + glazeNoise * 0.12);

    let groutSrgb = vec3<f32>(0.48, 0.56, 0.60) * (0.90 + glazeNoise * 0.18);
    let finalSrgb = mix(groutSrgb, tileSrgb, tileMask);

    // Slightly pillowed ceramic tile profile above recessed grout.
    let pillow = sqrt(max(0.0, 1.0 - centerDist * centerDist * 0.45));
    let tileHeight = 0.76 + pillow * 0.20 + (glazeNoise - 0.5) * 0.03;
    let height = mix(0.14 + glazeNoise * 0.04, tileHeight, tileMask);

    // Glossy ceramic glaze (0.14..0.22) vs matte waterproof grout (0.86).
    let ao = mix(0.58, 1.0, smoothstep(0.0, 0.8, tileMask));
    let roughness = mix(0.86, 0.14 + h2 * 0.08, tileMask);

    return MosaicTargets(
        vec4<f32>(srgb_to_linear(finalSrgb), 1.0),
        vec4<f32>(ao, roughness, 0.0, 1.0),
        height,
    );
}
