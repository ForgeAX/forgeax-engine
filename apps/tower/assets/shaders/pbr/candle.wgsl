#define_import_path clocktower::candle

// 512x512 procedural melted beeswax & warm luminous candle-flame PBR + Emissive generator.
// Reference: 12_candelabra_kit.png & 01_master_scene.png.
// Uses two 4-or-fewer MRT passes:
//   - candleSurface  -> albedo (creamy ivory melted wax RGB + soft flame opacity A),
//                       normal (sculpted vertical wax drips), metallic-roughness, occlusion
//   - candleEmissive -> warm golden-amber luminous flame radiance (seamlessly tileable so it
//                       works cleanly on box-projected 3D sculpted crossed flame blades!)

struct CandleParams {
    _textureSize: vec2<f32>,
    normalStrength: f32,
    dripAmount: f32,
};

@group(0) @binding(0) var<uniform> params: CandleParams;

struct PbrOutputs {
    @location(0) albedo: vec4<f32>,
    @location(1) normal: vec4<f32>,
    @location(2) metallicRoughness: vec4<f32>,
    @location(3) occlusion: vec4<f32>,
};

const TAU: f32 = 6.28318530718;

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
        sum += amp * periodic_noise(uv, per, seed + i * 83u);
        norm += amp;
        per = per * 2;
        amp *= 0.5;
    }
    return sum / max(norm, 1e-5);
}

struct WaxSample {
    height: f32,
    dripMask: f32,
    waxVar: f32,
    fineGrain: f32,
    ao: f32,
};

fn eval_wax(uv: vec2<f32>) -> WaxSample {
    let wUv = fract(uv);

    // Sculpted vertical melted beeswax drip channels (seamlessly periodic in both U and V).
    let dripStreams = periodic_fbm(wUv, vec2<i32>(12, 3), 3u, 37u);
    let fineStreams = periodic_fbm(wUv, vec2<i32>(24, 5), 2u, 97u);
    let dripRidge = smoothstep(0.44, 0.78, dripStreams) * 0.70 + smoothstep(0.50, 0.82, fineStreams) * 0.30;

    // Subtle organic bulbous wax ripples and poured horizontal rings.
    let rings = 0.5 + 0.5 * sin(wUv.y * TAU * 8.0 + (dripStreams - 0.5) * 3.5);
    let waxVar = periodic_fbm(wUv, vec2<i32>(6, 6), 3u, 181u);
    let fineGrain = periodic_fbm(wUv, vec2<i32>(36, 36), 2u, 271u);

    let dripMask = clamp(dripRidge * params.dripAmount, 0.0, 1.0);
    let height = clamp(
        0.42
            + dripMask * 0.38
            + (rings - 0.5) * 0.07
            + (waxVar - 0.5) * 0.09
            + (fineGrain - 0.5) * 0.035,
        0.04,
        1.0
    );

    let ao = clamp(0.76 + 0.24 * smoothstep(0.28, 0.74, height), 0.55, 1.0);
    return WaxSample(height, dripMask, waxVar, fineGrain, ao);
}

@fragment
fn candleSurface(@builtin(position) position: vec4<f32>) -> PbrOutputs {
    let uv = position.xy / params._textureSize;
    let eps = 1.0 / params._textureSize;

    let c = eval_wax(uv);
    let hL = eval_wax(uv - vec2<f32>(eps.x, 0.0)).height;
    let hR = eval_wax(uv + vec2<f32>(eps.x, 0.0)).height;
    let hU = eval_wax(uv - vec2<f32>(0.0, eps.y)).height;
    let hD = eval_wax(uv + vec2<f32>(0.0, eps.y)).height;

    let dhdx = (hR - hL) * 0.5 * params.normalStrength;
    let dhdy = (hD - hU) * 0.5 * params.normalStrength;
    let n = normalize(vec3<f32>(-dhdx, -dhdy, 1.0));

    // Creamy ivory aged beeswax albedo (unlit physical parchment-ivory with warmer drip ridges).
    let ivoryBase = vec3<f32>(0.76, 0.71, 0.59);
    let warmBeeswax = vec3<f32>(0.65, 0.57, 0.44);
    let dripHighlight = vec3<f32>(0.83, 0.79, 0.68);

    var waxSrgb = mix(warmBeeswax, ivoryBase, clamp(0.35 + c.waxVar * 0.65, 0.0, 1.0));
    waxSrgb = mix(waxSrgb, dripHighlight, c.dripMask * 0.52);
    waxSrgb *= 0.94 + c.fineGrain * 0.10;

    // Soft waxy roughness around 0.42..0.54 (slightly smoother on glossy melted drips), metallic = 0.
    let roughness = clamp(0.49 - c.dripMask * 0.08 + (1.0 - c.fineGrain) * 0.05, 0.38, 0.56);

    // Smooth translucent flame alpha stored in albedo.a (ignored by opaque candle-wax;
    // drives soft translucent flame body on blended candle-flame).
    let flameAlpha = clamp(0.84 + c.waxVar * 0.14, 0.78, 0.96);

    return PbrOutputs(
        vec4<f32>(srgb_to_linear(waxSrgb), flameAlpha),
        vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0),
        vec4<f32>(c.ao, roughness, 0.0, 1.0),
        vec4<f32>(c.ao, c.ao, c.ao, 1.0),
    );
}

@fragment
fn candleEmissive(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let uv = position.xy / params._textureSize;
    let wUv = fract(uv);

    // Seamlessly tileable soft luminous warm candle-flame radiance (works on box-projected 3D
    // sculpted crossed flame blades across all candelabra, pedestals, and standalone flame quads).
    let swirl = periodic_fbm(wUv, vec2<i32>(4, 4), 3u, 409u);
    let coreGlow = clamp(0.58 + swirl * 0.42, 0.42, 1.0);

    // Warm orange-gold outer aura blending into bright creamy-gold candle core.
    let outerAmber = vec3<f32>(0.96, 0.56, 0.16);
    let innerGold = vec3<f32>(1.00, 0.84, 0.46);
    let hotCore = vec3<f32>(1.00, 0.96, 0.80);

    var flameSrgb = mix(outerAmber, innerGold, smoothstep(0.45, 0.78, coreGlow));
    flameSrgb = mix(flameSrgb, hotCore, smoothstep(0.76, 0.98, coreGlow) * 0.65);

    return vec4<f32>(srgb_to_linear(flameSrgb), 1.0);
}
