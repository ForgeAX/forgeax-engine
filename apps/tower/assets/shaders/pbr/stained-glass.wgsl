#define_import_path clocktower::stained_glass

// A 1024x1024 repeating tile of mouth-blown glass for the aisle lancets.
// The mesh supplies the mullion, round window and transoms. Only the fine
// diamond cames belong in the glass. Both passes use the same coverage.
// Albedo and transmission are linear RGB; their sRGB targets encode on write.

struct StainedGlassParams {
    _textureSize: vec2<f32>,
    normalStrength: f32,
    grimeAmount: f32,
};

@group(0) @binding(0) var<uniform> params: StainedGlassParams;

struct PbrOutputs {
    @location(0) albedo: vec4<f32>,
    @location(1) normal: vec4<f32>,
    @location(2) metallicRoughness: vec4<f32>,
    @location(3) occlusion: vec4<f32>,
};

fn wrapCell(p: vec2<i32>, period: vec2<i32>) -> vec2<i32> {
    return ((p % period) + period) % period;
}

fn hashCell(p: vec2<i32>, seed: u32) -> f32 {
    var n = u32(p.x) * 374761393u + u32(p.y) * 668265263u + seed * 1442695041u;
    n = (n ^ (n >> 13u)) * 1274126177u;
    return f32((n ^ (n >> 16u)) & 0x00ffffffu) / 16777216.0;
}

fn noise(uv: vec2<f32>, period: vec2<i32>, seed: u32) -> f32 {
    let p = uv * vec2<f32>(period);
    let i = vec2<i32>(floor(p));
    let f = fract(p);
    let s = f * f * (3.0 - 2.0 * f);
    let a = hashCell(wrapCell(i, period), seed);
    let b = hashCell(wrapCell(i + vec2<i32>(1, 0), period), seed);
    let c = hashCell(wrapCell(i + vec2<i32>(0, 1), period), seed);
    let d = hashCell(wrapCell(i + vec2<i32>(1, 1), period), seed);
    return mix(mix(a, b, s.x), mix(c, d, s.x), s.y);
}

struct GlassSample {
    height: f32,
    lead: f32,
    crown: f32,
    crack: f32,
    patina: f32,
    thickness: f32,
    ao: f32,
};

fn sampleGlass(uv: vec2<f32>) -> GlassSample {
    let p = fract(uv);
    let flow = noise(p, vec2<i32>(9, 6), 7u);
    let grain = noise(p, vec2<i32>(76, 61), 19u);
    let solder = (noise(p, vec2<i32>(18, 13), 29u) - 0.5) * 0.006;
    let lattice = vec2<f32>(9.0 * p.x + 5.0 * p.y, 9.0 * p.x - 5.0 * p.y)
        + vec2<f32>(solder, -solder);
    let cell = vec2<i32>(floor(lattice));
    let f = fract(lattice);
    let sides = min(f, 1.0 - f);
    let edge = min(sides.x, sides.y);
    let coverage = 1.0 - smoothstep(0.006, 0.011, edge);
    let lead = select(coverage, 1.0, coverage >= 0.994);
    let crown = 1.0 - smoothstep(0.0, 0.011, edge);

    // Across U the two indices shift by (+9,+9); across V by (+5,-5).
    // These sum/difference periods keep both the pane tint and fractures tileable.
    let pane = wrapCell(vec2<i32>(cell.x + cell.y, cell.x - cell.y), vec2<i32>(18, 10));
    let paneSeed = hashCell(pane, 113u);
    let along = select(f.x, 1.0 - f.x, (pane.x & 2) == 0);
    let across = select(f.y, 1.0 - f.y, (pane.y & 4) == 0);
    let fissureY = 0.25 + 0.32 * paneSeed + along * 0.24
        - max(along - 0.18, 0.0) * 0.65 + (grain - 0.5) * 0.013;
    let crack = (1.0 - smoothstep(0.002, 0.012, abs(across - fissureY)))
        * (1.0 - smoothstep(0.29, 0.48, along)) * step(0.86, hashCell(pane, 251u)) * (1.0 - lead);

    // Warp the glass, never the cut. All fields repeat at the tile boundary,
    // including the height samples taken just beyond it for the normal map.
    let draw = noise(p, vec2<i32>(5, 11), 67u);
    let warp = vec2<f32>(flow, draw) - 0.5;
    let bowl = noise(p + 0.052 * warp, vec2<i32>(24, 31), 41u);
    let dimple = smoothstep(0.13, 0.86, noise(p + 0.035 * warp, vec2<i32>(59, 65), 83u));
    let cord = noise(p + vec2<f32>(0.043 * draw + 0.009 * bowl, 0.016 * flow), vec2<i32>(98, 17), 97u);
    let pits = p * vec2<f32>(91.0, 73.0);
    let seed = hashCell(vec2<i32>(floor(pits)), 137u);
    let center = 0.27 + 0.46 * fract(seed * vec2<f32>(19.0, 47.0));
    let bubble = (1.0 - smoothstep(0.06, 0.25, length(fract(pits) - center))) * smoothstep(0.76, 0.92, seed);
    let relief = 0.20 * (bowl - 0.5) + 0.17 * (dimple - 0.5) + 0.075 * (cord - 0.5)
        - 0.052 * bubble - 0.042 * crack;
    let thickness = clamp(0.5 + 2.1 * relief + 0.48 * (0.5 - paneSeed) + 0.22 * (flow - 0.5), 0.0, 1.0);
    // The glaze deepens beside the fine solder without widening the opaque strip.
    let rim = 1.0 - smoothstep(0.011, 0.115, edge);
    let patina = rim * (0.62 + 0.38 * grain) * clamp(params.grimeAmount, 0.0, 1.0);
    let height = mix(0.39 + relief + 0.020 * patina, 0.49 + crown * 0.105, lead);
    let ao = mix(1.0 - 0.18 * patina - 0.10 * crack, 0.84 + 0.10 * crown, lead);
    return GlassSample(height, lead, crown, crack, patina, thickness, ao);
}

fn quarryTransmission(c: GlassSample) -> vec3<f32> {
    // A longer path through blue glass removes more red than blue light.
    let path = 0.10 + 0.77 * c.thickness + 0.64 * c.patina;
    return exp(-vec3<f32>(1.13, 0.88, 0.66) * path) * (1.0 - 0.34 * c.crack);
}

@fragment
fn stainedGlassSurface(@builtin(position) position: vec4<f32>) -> PbrOutputs {
    let uv = position.xy / params._textureSize;
    let eps = 1.0 / params._textureSize;
    let c = sampleGlass(uv);
    let dx = vec2<f32>(eps.x, 0.0);
    let dy = vec2<f32>(0.0, eps.y);
    let dhdx = (sampleGlass(uv + dx).height - sampleGlass(uv - dx).height) * 0.5 * params.normalStrength;
    let dhdy = (sampleGlass(uv + dy).height - sampleGlass(uv - dy).height) * 0.5 * params.normalStrength;
    let n = normalize(vec3<f32>(-dhdx, -dhdy, 1.0));

    let glass = vec3<f32>(0.75, 0.81, 0.86) * quarryTransmission(c);
    let solder = vec3<f32>(0.048, 0.046, 0.041) * (0.76 + 0.32 * c.crown);
    let glassRough = clamp(0.14 + 0.075 * c.thickness + 0.08 * c.patina + 0.04 * c.crack, 0.14, 0.26);
    return PbrOutputs(
        vec4<f32>(mix(glass, solder, c.lead), 1.0),
        vec4<f32>(n * 0.5 + 0.5, 1.0),
        vec4<f32>(c.ao, mix(glassRough, 0.46, c.lead), 0.68 * c.lead, 1.0),
        vec4<f32>(vec3<f32>(c.ao), 1.0),
    );
}

@fragment
fn stainedGlassEmissive(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let c = sampleGlass(position.xy / params._textureSize);
    return vec4<f32>(quarryTransmission(c) * (1.0 - c.lead), 1.0);
}
