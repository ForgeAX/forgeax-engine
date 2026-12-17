#define_import_path courtyard::metal_and_props_texture

#import courtyard::noise_common::{srgb_to_linear, periodic_fbm, periodic_voronoi}

struct PropTexParams {
    _textureSize: vec2<f32>,
    normalStrength: f32,
    detailScale: f32,
};

@group(0) @binding(0) var<uniform> params: PropTexParams;

struct PropTargets {
    @location(0) albedo: vec4<f32>,
    @location(1) orm: vec4<f32>,
    @location(2) height: f32,
};

// 1) Fine directional brushed metal (neutral white albedo so material baseColor tints
//    it cleanly into brushed gold, dark chrome, brass, bronze, copper, or titanium!).
@fragment
fn brushedMetal(@builtin(position) position: vec4<f32>) -> PropTargets {
    let uv = position.xy / params._textureSize;

    // Fine directional horizontal brush streaks (low freq along U, very high freq along V).
    let streak1 = periodic_fbm(uv, vec2<i32>(6, 128), 3u, 113u);
    let streak2 = periodic_fbm(uv, vec2<i32>(16, 256), 2u, 229u);
    let sheenBand = periodic_fbm(uv, vec2<i32>(4, 24), 3u, 347u);

    let brush = streak1 * 0.58 + streak2 * 0.42;
    let tint = 0.92 + brush * 0.14;

    // ORM: R=AO (high), G=roughness multiplier (subtle directional brushed variation around 0.25..0.42),
    // B=metallic (1.0). Material roughness scalar multiplies G!
    let ao = 0.94 + brush * 0.06;
    let rough = clamp(0.76 + (1.0 - brush) * 0.24 + (sheenBand - 0.5) * 0.12, 0.65, 1.0);
    let height = clamp(0.5 + (brush - 0.5) * 0.45 + (sheenBand - 0.5) * 0.12, 0.0, 1.0);

    return PropTargets(
        vec4<f32>(srgb_to_linear(vec3<f32>(tint)), 1.0),
        vec4<f32>(ao, rough, 1.0, 1.0),
        height,
    );
}

// 2) Wheel-thrown matte terracotta ceramic (Zone A hero vase).
@fragment
fn terracottaCeramic(@builtin(position) position: vec4<f32>) -> PropTargets {
    let uv = position.xy / params._textureSize;

    // Subtle wheel-thrown lathe grooves along V + porous clay mineral specks.
    let tau = 6.28318530718;
    let latheWave = 0.5 + 0.5 * sin(uv.y * 28.0 * tau + periodic_fbm(uv, vec2<i32>(4, 8), 2u, 419u) * 2.2);
    let clayBody = periodic_fbm(uv, vec2<i32>(12, 12), 4u, 523u);
    let finePores = periodic_fbm(uv, vec2<i32>(72, 72), 3u, 641u);

    let clayWarm = vec3<f32>(0.68, 0.36, 0.22);
    let clayDeep = vec3<f32>(0.50, 0.24, 0.15);
    var ceramicSrgb = mix(clayDeep, clayWarm, clayBody * 0.72 + latheWave * 0.18);
    ceramicSrgb = ceramicSrgb * (0.92 + finePores * 0.14);

    let height = clamp(0.55 + (latheWave - 0.5) * 0.22 + (clayBody - 0.5) * 0.12 + (finePores - 0.5) * 0.10, 0.0, 1.0);
    let ao = clamp(0.92 + latheWave * 0.08, 0.85, 1.0);
    let rough = clamp(0.70 + (1.0 - clayBody) * 0.12 + (1.0 - finePores) * 0.06, 0.64, 0.88);

    return PropTargets(
        vec4<f32>(srgb_to_linear(ceramicSrgb), 1.0),
        vec4<f32>(ao, rough, 0.0, 1.0),
        height,
    );
}

// 3) Acid-etched frosted glass micro-grain height (Pass 2 turns this into normal map).
@fragment
fn frostedGlassHeight(@builtin(position) position: vec4<f32>) -> @location(0) f32 {
    let uv = position.xy / params._textureSize;
    let frostMacro = periodic_fbm(uv, vec2<i32>(16, 16), 3u, 751u);
    let frostMicro = periodic_fbm(uv, vec2<i32>(96, 96), 3u, 863u);
    return clamp(0.5 + (frostMacro - 0.5) * 0.25 + (frostMicro - 0.5) * 0.65, 0.0, 1.0);
}

// 4) Imperial jade / emerald internal structure texture (used by jadeMedium transmission material)
//    Outputs: albedo (imperial emerald nephrite veining, sRGB-target linear) + height for polish normal.
struct JadeTargets {
    @location(0) albedo: vec4<f32>,
    @location(1) height: f32,
};

@fragment
fn jadeVeins(@builtin(position) position: vec4<f32>) -> JadeTargets {
    let uv = position.xy / params._textureSize;
    let warpA = periodic_fbm(uv, vec2<i32>(4, 4), 4u, 911u);
    let warpB = periodic_fbm(uv + vec2<f32>(0.41, 0.27), vec2<i32>(6, 6), 4u, 997u);
    let wUv = uv + vec2<f32>(warpA - 0.5, warpB - 0.5) * 0.24;

    let cloud = periodic_fbm(wUv, vec2<i32>(6, 6), 4u, 1061u);
    let vor = periodic_voronoi(wUv, vec2<i32>(5, 5), 1153u);
    let vein = 1.0 - smoothstep(0.02, 0.22, vor.y);
    let fibers = periodic_fbm(wUv, vec2<i32>(16, 32), 3u, 1237u);

    let jadeDeep = vec3<f32>(0.18, 0.56, 0.36);
    let jadeBright = vec3<f32>(0.46, 0.88, 0.62);
    let jadeVein = vec3<f32>(0.76, 0.94, 0.82);

    var jadeSrgb = mix(jadeDeep, jadeBright, cloud * 0.72 + fibers * 0.28);
    jadeSrgb = mix(jadeSrgb, jadeVein, vein * 0.45);

    let height = clamp(0.6 + (cloud - 0.5) * 0.18 + (fibers - 0.5) * 0.10 - vein * 0.08, 0.0, 1.0);
    return JadeTargets(
        vec4<f32>(srgb_to_linear(jadeSrgb), 1.0),
        height,
    );
}
