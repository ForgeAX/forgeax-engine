#define_import_path clocktower::crimson_fabric

// 1024x1024 worn dark blood-crimson velvet & tattered sanctuary banner PBR generator.
// Reference: 08_boss_chair.png (crimson velvet cushion/backrest with gold filigree) &
//            11_entrance_door.png (tattered dark crimson hanging banners with 8-pointed astral star).
// Continuous rich velvet surface covers all [0, 1]^2 (for opaque material/crimson-velvet),
// while albedo.a encodes the jagged torn lower hem & frayed wear notches (for alpha-masked material/crimson-banner).

struct CrimsonFabricParams {
    _textureSize: vec2<f32>,
    normalStrength: f32,
    embroideryAmount: f32,
};

@group(0) @binding(0) var<uniform> params: CrimsonFabricParams;

struct PbrOutputs {
    @location(0) albedo: vec4<f32>,
    @location(1) normal: vec4<f32>,
    @location(2) metallicRoughness: vec4<f32>,
    @location(3) occlusion: vec4<f32>,
};

const PI: f32 = 3.14159265359;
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
        sum += amp * periodic_noise(uv, per, seed + i * 89u);
        norm += amp;
        per = per * 2;
        amp *= 0.5;
    }
    return sum / max(norm, 1e-5);
}

// Centered 8-pointed gothic astral star + elongated vertical cross filigree damask.
fn eval_astral_damask(uv: vec2<f32>) -> f32 {
    let p = vec2<f32>((uv.x - 0.5) * 1.15, (uv.y - 0.42) * 1.0);
    let r = length(p);
    let ang = atan2(p.y, p.x);

    // 4 primary long rays (cardinal cross) + 4 diagonal secondary rays.
    let ray4 = pow(abs(cos(ang * 2.0)), 14.0);
    let ray8 = pow(abs(cos((ang + PI * 0.25) * 2.0)), 18.0);
    let primaryStar = smoothstep(0.28, 0.72, ray4) * (1.0 - smoothstep(0.08, 0.34, r));
    let diagStar = smoothstep(0.32, 0.74, ray8) * (1.0 - smoothstep(0.06, 0.22, r));

    // Delicate concentric astrolabe ring & inner diamond medallion.
    let ring = (1.0 - smoothstep(0.005, 0.014, abs(r - 0.105))) * 0.85;
    let outerRing = (1.0 - smoothstep(0.004, 0.011, abs(r - 0.185))) * 0.55;

    // Subtle gothic vertical border trim along left & right edges.
    let edgeDist = min(uv.x, 1.0 - uv.x);
    let sideTrim = (1.0 - smoothstep(0.005, 0.014, abs(edgeDist - 0.075))) * 0.65;
    let sideTicks = (1.0 - smoothstep(0.006, 0.016, abs(edgeDist - 0.052)))
        * smoothstep(0.35, 0.65, sin(uv.y * TAU * 18.0) * 0.5 + 0.5) * 0.55;

    // Subtle repeating background floral damask brocade.
    let bU = (fract(uv.x * 6.0) - 0.5) * 2.0;
    let bV = (fract(uv.y * 6.0) - 0.5) * 2.0;
    let brocade = (1.0 - smoothstep(0.18, 0.42, pow(abs(bU), 0.72) + pow(abs(bV), 0.72))) * 0.22;

    return clamp(max(max(primaryStar, diagStar * 0.85), max(max(ring, outerRing), max(sideTrim, max(sideTicks, brocade)))), 0.0, 1.0);
}

// Jagged torn lower banner hem and sparse lower-edge fray holes (written to albedo.a).
fn eval_tattered_alpha(uv: vec2<f32>) -> f32 {
    // Multi-frequency jagged vertical tear contour spanning v in [0.72, 0.96].
    let bigPeaks = sin(uv.x * TAU * 3.0 + 0.7) * 0.055 + cos(uv.x * TAU * 5.0 - 0.4) * 0.038;
    let medJags = (periodic_fbm(vec2<f32>(uv.x, 0.25), vec2<i32>(12, 2), 3u, 1103u) - 0.5) * 0.16;
    let fineFray = (periodic_fbm(vec2<f32>(uv.x, 0.5), vec2<i32>(48, 2), 2u, 1307u) - 0.5) * 0.055;
    // Slight swallowtail dip in the middle, longer side tatters.
    let centerArch = -0.05 * exp(-pow((uv.x - 0.5) * 3.2, 2.0));
    let hemV = clamp(0.84 + centerArch + bigPeaks + medJags + fineFray, 0.68, 0.97);

    let hemMask = 1.0 - smoothstep(hemV - 0.008, hemV + 0.008, uv.y);

    // Narrow vertical fabric slits & small battle fray holes near the lower third.
    let frayZone = smoothstep(0.58, 0.82, uv.y);
    let holeField = periodic_fbm(uv, vec2<i32>(18, 9), 3u, 1511u);
    let holes = 1.0 - smoothstep(0.73, 0.79, holeField) * frayZone;

    // Slight frayed notches along left & right outer edges.
    let edgeX = min(uv.x, 1.0 - uv.x);
    let sideNotch = (periodic_fbm(vec2<f32>(0.5, uv.y), vec2<i32>(2, 28), 2u, 1723u) - 0.5) * 0.035;
    let sideMask = smoothstep(0.008, 0.022, edgeX - max(0.0, sideNotch) * smoothstep(0.25, 0.85, uv.y));

    return clamp(hemMask * holes * sideMask, 0.0, 1.0);
}

struct FabricSample {
    height: f32,
    weave: f32,
    nap: f32,
    fold: f32,
    goldThread: f32,
    grime: f32,
    alpha: f32,
    ao: f32,
};

fn eval_fabric(uv: vec2<f32>) -> FabricSample {
    let wUv = fract(uv);

    // Fine cross-thread velvet / heavy linen twill weave.
    let warpThread = sin(wUv.x * TAU * 140.0) * 0.5 + 0.5;
    let weftThread = sin(wUv.y * TAU * 140.0 + wUv.x * TAU * 35.0) * 0.5 + 0.5;
    let weave = warpThread * 0.5 + weftThread * 0.5;

    // Soft velvet pile nap & age blotches.
    let nap = periodic_fbm(wUv, vec2<i32>(12, 12), 4u, 53u);
    let fineNap = periodic_fbm(wUv, vec2<i32>(48, 48), 2u, 139u);

    // Gentle vertical drapery ripples & subtle creases.
    let fold = sin(wUv.x * TAU * 3.0 + (nap - 0.5) * 1.8) * 0.5 + 0.5;
    let crease = periodic_fbm(wUv, vec2<i32>(8, 4), 3u, 271u);

    // ForgeAX planar/box UV maps +Y (top mounting rod) -> v = 1, bottom torn hem -> v = 0.
    let topDownUv = vec2<f32>(wUv.x, 1.0 - wUv.y);

    // Faded tarnished-gold astral damask & wear erosion.
    let damaskRaw = eval_astral_damask(topDownUv);
    let wearMask = smoothstep(0.32, 0.72, periodic_fbm(wUv, vec2<i32>(14, 14), 3u, 389u));
    let goldThread = clamp(damaskRaw * (0.42 + 0.58 * wearMask) * params.embroideryAmount, 0.0, 1.0);

    // Aged dust & darkening near lower hem and folds.
    let grime = clamp((1.0 - nap) * 0.45 + smoothstep(0.62, 0.96, topDownUv.y) * 0.42 + (1.0 - fold) * 0.22, 0.0, 1.0);
    let alpha = eval_tattered_alpha(topDownUv);

    let height = clamp(
        0.46
            + (fold - 0.5) * 0.18
            + (crease - 0.5) * 0.12
            + (nap - 0.5) * 0.08
            + (fineNap - 0.5) * 0.05
            + (weave - 0.5) * 0.06
            + goldThread * 0.14,
        0.04,
        1.0
    );

    let ao = clamp(0.62 + 0.24 * fold + 0.14 * nap - grime * 0.16, 0.36, 1.0);

    return FabricSample(height, weave, nap, fold, goldThread, grime, alpha, ao);
}

@fragment
fn crimsonFabricSurface(@builtin(position) position: vec4<f32>) -> PbrOutputs {
    let uv = position.xy / params._textureSize;
    let eps = 1.0 / params._textureSize;

    let c = eval_fabric(uv);
    let hL = eval_fabric(uv - vec2<f32>(eps.x, 0.0)).height;
    let hR = eval_fabric(uv + vec2<f32>(eps.x, 0.0)).height;
    let hU = eval_fabric(uv - vec2<f32>(0.0, eps.y)).height;
    let hD = eval_fabric(uv + vec2<f32>(0.0, eps.y)).height;

    let dhdx = (hR - hL) * 0.5 * params.normalStrength;
    let dhdy = (hD - hU) * 0.5 * params.normalStrength;
    let n = normalize(vec3<f32>(-dhdx, -dhdy, 1.0));

    // Rich dark blood-crimson / oxblood gothic velvet (readable in moody candlelight, never neon red).
    let deepOxblood = vec3<f32>(0.24, 0.045, 0.05);
    let wornCrimson = vec3<f32>(0.46, 0.095, 0.10);
    let dustyEdge = vec3<f32>(0.18, 0.045, 0.05);

    var velvetSrgb = mix(deepOxblood, wornCrimson, clamp(c.nap * 0.65 + c.fold * 0.35, 0.0, 1.0));
    velvetSrgb *= 0.88 + c.weave * 0.22;
    velvetSrgb = mix(velvetSrgb, dustyEdge, c.grime * 0.34);

    // Antique tarnished gold thread damask embroidery.
    let antiqueGold = vec3<f32>(0.64, 0.50, 0.28) * (0.86 + c.weave * 0.26);
    let finalSrgb = mix(velvetSrgb, antiqueGold, c.goldThread * 0.78);

    // Plush matte velvet roughness in [0.78, 0.95], slight metallic glint on faded gold thread.
    let velvetRough = clamp(0.84 + (1.0 - c.nap) * 0.08 + c.grime * 0.06 - c.weave * 0.04, 0.78, 0.95);
    let roughness = mix(velvetRough, 0.56, c.goldThread * 0.75);
    let metallic = clamp(c.goldThread * 0.38, 0.0, 0.42);

    return PbrOutputs(
        vec4<f32>(srgb_to_linear(finalSrgb), c.alpha),
        vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0),
        vec4<f32>(c.ao, roughness, metallic, 1.0),
        vec4<f32>(c.ao, c.ao, c.ao, 1.0),
    );
}
