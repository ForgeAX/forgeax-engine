#define_import_path courtyard::lf_procedural_textures

#import courtyard::noise_common::{hash_u32, periodic_fbm}

// GPU TextureGeneratorAsset raster shaders for all 7 Light Function procedural textures:
//   - radialFan       (512x512 2D rgba8unorm-srgb, generated mips)
//   - clouds          (512x512 2D rgba8unorm linear, generated mips)
//   - blinds          (512x512 2D rgba8unorm-srgb, generated mips)
//   - orthogonalGrid  (512x512 2D rgba8unorm-srgb, generated mips)
//   - cubeLantern     (256x256x6 cube rgba8unorm-srgb, _textureLayer = face 0..5)
//   - curveLut        (256x4 2D rgba16float linear)
//   - noise3d         (32x32x32 3D rgba8unorm linear, _textureLayer = z slice 0..31)

const PI: f32 = 3.14159265359;
const TAU: f32 = 6.28318530718;

struct LfTexParams {
    _textureSize: vec2<f32>,
    _textureLayer: u32,
};

@group(0) @binding(0) var<uniform> params: LfTexParams;

// ---------------------------------------------------------------------------
// 1. 2D Light Function Patterns
// ---------------------------------------------------------------------------

// Dual-ring rotating architectural fan/gobo blades (512x512 sRGB) for Zone A1 pool spotlight.
// Pure black outer margin guarantees zero edge bleeding under uvMode='clamp'.
@fragment
fn radialFan(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let uv = position.xy / params._textureSize;
    let d = uv - vec2<f32>(0.5, 0.5);
    let r = length(d);
    let angle = atan2(d.y, d.x);

    // Gently curved 8-blade turbine fan in outer annulus.
    let swirl = angle + r * 2.35;
    let outerWave = cos(swirl * 8.0);
    let outerBlades = smoothstep(-0.08, 0.22, outerWave);
    let outerBand = smoothstep(0.14, 0.19, r) * (1.0 - smoothstep(0.41, 0.465, r));

    // Crisp inner 8-petal optical rosette ring.
    let innerWave = cos((angle - r * 1.4) * 8.0 + PI / 8.0);
    let innerPetals = smoothstep(0.05, 0.35, innerWave);
    let innerBand = smoothstep(0.045, 0.085, r) * (1.0 - smoothstep(0.16, 0.20, r));

    // Concentric glowing aperture rings + bright center lens dot.
    let dMid = (r - 0.185) / 0.014;
    let ringMid = exp(-(dMid * dMid)) * 0.72;
    let dOuter = (r - 0.425) / 0.012;
    let ringOuter = exp(-(dOuter * dOuter)) * 0.58;
    let hub = 1.0 - smoothstep(0.028, 0.048, r);

    let intensity = clamp(
        max(
            max(outerBlades * outerBand, innerPetals * innerBand * 0.92),
            max(max(ringMid, ringOuter), hub * 0.95),
        ),
        0.0,
        1.0,
    );
    let outerClamp = 1.0 - smoothstep(0.455, 0.485, r);
    let val = intensity * outerClamp;

    // Subtle cool aquatic cyan-white gradient across blade tips (linear output into sRGB target).
    let tipMix = smoothstep(0.15, 0.43, r);
    let rLin = val * mix(0.98, 0.76, tipMix);
    let gLin = val * mix(1.0, 0.96, tipMix);
    let bLin = val;
    return vec4<f32>(rLin, gLin, bLin, 1.0);
}

// Seamless dual-layer periodic FBM cloud & canopy density texture (512x512 linear) for L_D1 moonlight.
@fragment
fn clouds(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let uv = position.xy / params._textureSize;

    // Domain-warped seamless billows (R) + fine wisps (G) + blended density (B).
    let warpX = (periodic_fbm(uv, vec2<i32>(4, 4), 3u, 19u) - 0.5) * 0.14;
    let warpY = (periodic_fbm(uv, vec2<i32>(4, 4), 3u, 61u) - 0.5) * 0.14;
    let coarse = periodic_fbm(uv + vec2<f32>(warpX, warpY), vec2<i32>(4, 4), 4u, 101u);
    let fine = periodic_fbm(uv, vec2<i32>(8, 8), 4u, 223u);
    let combined = clamp(coarse * 0.65 + fine * 0.35, 0.0, 1.0);

    return vec4<f32>(coarse, fine, combined, 1.0);
}

// Stained architectural Venetian blinds & mullion window pattern (512x512 sRGB) for Zone C L_C1.
@fragment
fn blinds(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let uv = position.xy / params._textureSize;
    let u = uv.x;
    let v = uv.y;

    // Outer window bezel frame (pure black outside [0.06, 0.94]).
    let bezel = smoothstep(0.05, 0.075, u)
        * (1.0 - smoothstep(0.925, 0.95, u))
        * smoothstep(0.05, 0.075, v)
        * (1.0 - smoothstep(0.925, 0.95, v));

    // 9 crisp horizontal Venetian blind slats.
    let slatPos = fract(v * 9.0);
    let slatOpen = smoothstep(0.14, 0.22, slatPos) * (1.0 - smoothstep(0.76, 0.84, slatPos));

    // 3 architectural vertical mullions dividing the window into 4 stained bays.
    let mullionDist = min(abs(u - 0.28), min(abs(u - 0.5), abs(u - 0.72)));
    let mullionOpen = smoothstep(0.014, 0.026, mullionDist);

    let mask = bezel * slatOpen * mullionOpen;

    // Chromatic architectural glass bands: cool cyan top, jade-teal mid, warm amber-gold lower slats.
    var tint = vec3<f32>(0.72, 0.94, 1.0);
    if (v > 0.66) {
        tint = vec3<f32>(1.0, 0.78, 0.44);
    } else if (v > 0.34) {
        tint = vec3<f32>(0.48, 0.98, 0.86);
    }
    let bayAccent = select(0.88, 1.0, u > 0.5);

    return vec4<f32>(tint.x * mask * bayAccent, tint.y * mask, tint.z * mask, 1.0);
}

// Geometric diamond-lattice gobo (512x512 sRGB) for Zone E orthogonal pedestal L_E7.
@fragment
fn orthogonalGrid(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let uv = position.xy / params._textureSize;
    let d = uv - vec2<f32>(0.5, 0.5);
    let r = length(d);

    // 45-degree rotated diamond grid bars.
    let rx = (d.x + d.y) * 7.5;
    let ry = (d.x - d.y) * 7.5;
    let fx = abs(fract(rx) - 0.5);
    let fy = abs(fract(ry) - 0.5);
    let openCell = smoothstep(0.09, 0.14, fx) * smoothstep(0.09, 0.14, fy);

    // Inner bright star diamond accent.
    let centerDiamond = 1.0 - smoothstep(0.08, 0.11, abs(d.x) + abs(d.y));
    let outerFade = 1.0 - smoothstep(0.43, 0.485, r);
    let val = clamp(max(openCell * 0.92, centerDiamond), 0.0, 1.0) * outerFade;

    return vec4<f32>(val, val * 0.93, val * 0.78, 1.0);
}

// ---------------------------------------------------------------------------
// 2. Native 6-Face Cubemap (Zone B 360-deg Ornate Stained-Glass Lantern)
// ---------------------------------------------------------------------------

fn cube_face_direction(face: u32, u: f32, v: f32) -> vec3<f32> {
    let sc = u * 2.0 - 1.0;
    let tc = v * 2.0 - 1.0;
    var dir = vec3<f32>(0.0, 0.0, -1.0);
    switch (face) {
        case 0u: { // +X
            dir = vec3<f32>(1.0, -tc, -sc);
        }
        case 1u: { // -X
            dir = vec3<f32>(-1.0, -tc, sc);
        }
        case 2u: { // +Y
            dir = vec3<f32>(sc, 1.0, tc);
        }
        case 3u: { // -Y
            dir = vec3<f32>(sc, -1.0, -tc);
        }
        case 4u: { // +Z
            dir = vec3<f32>(sc, -tc, 1.0);
        }
        default: { // -Z
            dir = vec3<f32>(-sc, -tc, -1.0);
        }
    }
    return normalize(dir);
}

fn jewel_palette(index: u32) -> vec3<f32> {
    switch (index % 6u) {
        case 0u: { return vec3<f32>(1.0, 0.72, 0.22); }  // Amber gold
        case 1u: { return vec3<f32>(0.95, 0.24, 0.28); } // Ruby crimson
        case 2u: { return vec3<f32>(0.18, 0.88, 0.76); } // Turquoise jade
        case 3u: { return vec3<f32>(0.28, 0.56, 1.0); }  // Cobalt sapphire
        case 4u: { return vec3<f32>(0.98, 0.52, 0.16); } // Marigold orange
        default: { return vec3<f32>(0.58, 0.34, 0.98); } // Amethyst violet
    }
}

// True 6-face native TextureCube (256x256x6 sRGB) evaluated in 3D spherical direction space.
@fragment
fn cubeLantern(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let uv = position.xy / params._textureSize;
    let dir = cube_face_direction(params._textureLayer, uv.x, uv.y);

    let phi = atan2(dir.z, dir.x); // [-pi, pi]
    let theta = acos(clamp(dir.y, -1.0, 1.0)); // [0=zenith, pi=nadir]
    let phiNorm = (phi + PI) / TAU; // [0, 1]
    let latNorm = theta / PI; // [0, 1]

    // 12 vertical lantern iron ribs + 5 horizontal filigree bands.
    let ribDist = abs(fract(phiNorm * 12.0) - 0.5) * 2.0;
    let ringDist = abs(fract(latNorm * 5.0) - 0.5) * 2.0;

    // Diamond leaded-glass scrollwork inside each bay.
    let diagA = abs(fract(phiNorm * 12.0 + latNorm * 5.0) - 0.5) * 2.0;
    let diagB = abs(fract(phiNorm * 12.0 - latNorm * 5.0) - 0.5) * 2.0;

    // Thick structural iron ribs (dark bars) + thin leaded cames.
    let ribClear = smoothstep(0.10, 0.18, ribDist);
    let ringClear = smoothstep(0.11, 0.20, ringDist);
    let leadClear = smoothstep(0.055, 0.11, min(diagA, diagB));

    // Ornate zenith (+Y) and nadir (-Y) star rosette medallions.
    let poleSin = sin(theta);
    var glassMask = ribClear * ringClear * (0.28 + 0.72 * leadClear);
    if (poleSin < 0.34) {
        let star = 0.5 + 0.5 * cos(phi * 12.0);
        let spokeOpen = smoothstep(0.22, 0.55, star);
        let capRing = smoothstep(0.08, 0.14, poleSin);
        glassMask = mix(spokeOpen * capRing, glassMask, smoothstep(0.24, 0.34, poleSin));
    }

    // Deterministic jewel pane color per cell (seamless in phi & theta).
    let sector = u32(floor(phiNorm * 12.0)) % 12u;
    let tier = u32(floor(latNorm * 5.0)) % 5u;
    let paneColor = jewel_palette(sector + tier * 2u);

    // Brighter center glow inside each stained-glass pane.
    let paneCenter = smoothstep(0.05, 0.45, min(ribDist, ringDist));
    let glow = mix(0.65, 1.0, paneCenter) * glassMask;

    return vec4<f32>(paneColor * glow, 1.0);
}

// ---------------------------------------------------------------------------
// 3. 256x4 Linear Curve LUT (Zone E Shared MIC Corridor Flicker)
// ---------------------------------------------------------------------------

// 256x4 linear rgba16float Curve LUT (UE5 CurveLinearColorAtlas equivalent):
//   Row 0 (v=0.125): Warm candle flicker
//   Row 1 (v=0.375): Faulty fluorescent stutter & re-ignition flash
//   Row 2 (v=0.625): Neon chromatic shift (magenta -> cyan -> amber -> violet)
//   Row 3 (v=0.875): Architectural breathing pulse
@fragment
fn curveLut(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let x = floor(position.x);
    let row = u32(floor(position.y));
    let t = x / params._textureSize.x; // [0, 1) periodic loop phase
    let phase = t * TAU;

    if (row == 0u) {
        // Row 0: Warm organic candle flicker (seamless integer harmonics)
        let candleWave = 0.74
            + 0.16 * sin(phase * 3.0 + 0.4)
            + 0.11 * sin(phase * 7.0 + 1.8)
            + 0.08 * sin(phase * 13.0 + 3.1)
            + 0.05 * cos(phase * 23.0);
        let candle = clamp(candleWave, 0.38, 1.15);
        return vec4<f32>(candle, candle * 0.74, candle * 0.40, 1.0);
    }

    if (row == 1u) {
        // Row 1: Faulty fluorescent stutter (crisp bright base + 2 sharp voltage-drop bursts)
        var fluor = 0.96 + 0.04 * sin(phase * 19.0);
        if (abs(t - 0.24) < 0.045) {
            fluor = select(0.88, 0.14, sin(t * 260.0) > 0.2);
        } else if (abs(t - 0.68) < 0.07) {
            fluor = select(1.18, 0.10, sin(t * 340.0) > -0.1);
        }
        return vec4<f32>(fluor * 0.88, fluor * 0.96, fluor, 1.0);
    }

    if (row == 2u) {
        // Row 2: Vivid cyclical neon color shift
        let nr = 0.55 + 0.45 * cos(phase);
        let ng = 0.55 + 0.45 * cos(phase + 2.0944);
        let nb = 0.55 + 0.45 * cos(phase + 4.1888);
        return vec4<f32>(nr * 1.05, ng * 1.05, nb * 1.05, 1.0);
    }

    // Row 3: Smooth architectural beacon breathing pulse
    let wave = max(0.5 + 0.5 * sin(phase * 2.0 - PI * 0.5), 0.0);
    let pulse = 0.22 + 0.88 * pow(wave, 2.2);
    return vec4<f32>(pulse * 0.92, pulse * 0.98, pulse, 1.0);
}

// ---------------------------------------------------------------------------
// 4. 32^3 Seamless 3D Volumetric Noise (Zone C L_C3 Aurora / HDR Caustics)
// ---------------------------------------------------------------------------

fn hash3_periodic(cell: vec3<i32>, p: i32, seed: u32) -> f32 {
    let w = vec3<u32>(((cell % vec3<i32>(p)) + vec3<i32>(p)) % vec3<i32>(p));
    let h = hash_u32(w.x * 374761393u + w.y * 668265263u + w.z * 2147483647u + seed * 1442695041u);
    return f32(h & 0x00ffffffu) / 16777216.0;
}

fn periodic_value_noise_3d(pos: vec3<f32>, freq: i32, seed: u32) -> f32 {
    let s = pos * f32(freq);
    let base = vec3<i32>(floor(s));
    let f = s - vec3<f32>(base);
    let u = f * f * (vec3<f32>(3.0) - 2.0 * f);

    let c000 = hash3_periodic(base + vec3<i32>(0, 0, 0), freq, seed);
    let c100 = hash3_periodic(base + vec3<i32>(1, 0, 0), freq, seed);
    let c010 = hash3_periodic(base + vec3<i32>(0, 1, 0), freq, seed);
    let c110 = hash3_periodic(base + vec3<i32>(1, 1, 0), freq, seed);
    let c001 = hash3_periodic(base + vec3<i32>(0, 0, 1), freq, seed);
    let c101 = hash3_periodic(base + vec3<i32>(1, 0, 1), freq, seed);
    let c011 = hash3_periodic(base + vec3<i32>(0, 1, 1), freq, seed);
    let c111 = hash3_periodic(base + vec3<i32>(1, 1, 1), freq, seed);

    let x00 = mix(c000, c100, u.x);
    let x10 = mix(c010, c110, u.x);
    let x01 = mix(c001, c101, u.x);
    let x11 = mix(c011, c111, u.x);
    return mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z);
}

fn periodic_worley_ridge_3d(pos: vec3<f32>, freq: i32, seed: u32) -> f32 {
    let s = pos * f32(freq);
    let base = vec3<i32>(floor(s));

    var d1 = 10.0;
    var d2 = 10.0;
    for (var dz = -1; dz <= 1; dz = dz + 1) {
        for (var dy = -1; dy <= 1; dy = dy + 1) {
            for (var dx = -1; dx <= 1; dx = dx + 1) {
                let c = base + vec3<i32>(dx, dy, dz);
                let jitter = vec3<f32>(
                    hash3_periodic(c, freq, seed + 11u),
                    hash3_periodic(c, freq, seed + 37u),
                    hash3_periodic(c, freq, seed + 73u),
                );
                let dist = length(vec3<f32>(c) + jitter - s);
                if (dist < d1) {
                    d2 = d1;
                    d1 = dist;
                } else if (dist < d2) {
                    d2 = dist;
                }
            }
        }
    }

    // Sharp caustic ridge along Voronoi cell boundaries (where d2 - d1 -> 0).
    let edge = clamp(1.0 - (d2 - d1) * 2.6, 0.0, 1.0);
    return edge * edge;
}

// 32x32x32 seamless 3D periodic Worley + FBM volume texture (linear rgba8unorm).
//   R = coarse 3D Worley caustic ridge filaments
//   G = seamless 3D periodic FBM aurora ribbons
//   B = fine phase-shifted 3D Worley sparkle ridges
@fragment
fn noise3d(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let uv = position.xy / params._textureSize;
    let depth = params._textureSize.x; // Cubic 32x32x32 volume
    let fz = (f32(params._textureLayer) + 0.5) / depth;
    let p = vec3<f32>(uv.x, uv.y, fz);

    let worleyA = periodic_worley_ridge_3d(p, 4, 17u);
    let fbm = periodic_value_noise_3d(p, 4, 53u) * 0.58
        + periodic_value_noise_3d(p, 8, 131u) * 0.42;
    let worleyB = periodic_worley_ridge_3d(p, 6, 211u);

    return vec4<f32>(worleyA, fbm, worleyB, 1.0);
}
