#define_import_path clocktower::rose_kaleidoscope

// 2048x2048 rose glass, seen from inside the hall looking toward -Z.
// gpuTextureOutputs writes position.xy / params._textureSize straight to (u,v).
// The mesh uses u = 0.5 + x/(2*R), v = 0.5 + y/(2*R), as in the planar/box UV
// convention: +X East is u=1, +Y top is v=1, bottom is v=0. Do not flip V.
// atan2(ny,nx) runs counterclockwise: East 0, top 90, West 180, bottom 270 deg.
// The projection palette is already linear RGB. Albedo and emissive are
// rgba8unorm-srgb attachments; WebGPU encodes both exactly once on write.

struct RoseKaleidoscopeParams {
    _textureSize: vec2<f32>,
    normalStrength: f32,
    moonGlowBoost: f32,
    saturation: f32,
};

@group(0) @binding(0) var<uniform> params: RoseKaleidoscopeParams;

struct PbrOutputs {
    @location(0) albedo: vec4<f32>,
    @location(1) normal: vec4<f32>,
    @location(2) metallicRoughness: vec4<f32>,
    @location(3) occlusion: vec4<f32>,
};

const TAU: f32 = 6.28318530718;
const DEG: f32 = 0.017453292519943295;
const HALF_PETAL: f32 = 15.0 * DEG;
const HUB: f32 = 0.145;
const RING_HALF_W: f32 = 0.0085;
const SPOKE_HALF_W: f32 = 0.008;
const REBATE: f32 = 0.93;
const LEAD_HALF: f32 = 0.0032;

const ICE_BLUE = vec3<f32>(0.46, 0.70, 0.96);
const COBALT = vec3<f32>(0.08, 0.20, 0.62);
const INDIGO_VIOLET = vec3<f32>(0.22, 0.13, 0.52);
const SMOKED_TEAL = vec3<f32>(0.10, 0.34, 0.32);
const CRIMSON = vec3<f32>(0.50, 0.055, 0.09);
const ANTIQUE_GOLD = vec3<f32>(0.76, 0.48, 0.16);
const SHATTERED_MOONLIGHT = vec3<f32>(0.44, 0.54, 0.68);

struct RosePolar {
    xy: vec2<f32>,
    r: f32,
    angleRad: f32,
    angleDeg: f32,
    petalIndex: u32,
    fold: f32,
};

fn rosePolar(uv: vec2<f32>) -> RosePolar {
    let nx = (uv.x - 0.5) * 2.0;
    let ny = (uv.y - 0.5) * 2.0;
    let xy = vec2<f32>(nx, ny);
    let r = length(xy);
    var angleRad = 0.0;
    if (r > 0.0) { angleRad = atan2(ny, nx); }
    if (angleRad < 0.0) { angleRad += TAU; }
    let angleDeg = angleRad / DEG;
    let petal = floor(angleDeg / 30.0);
    let localDeg = angleDeg - petal * 30.0;
    let fold = abs(localDeg - 15.0) / 15.0;
    return RosePolar(xy, r, angleRad, angleDeg, u32(petal), fold);
}

// The design below is in units of window radius and independent of lighting,
// uniforms and texture resolution. The projection can sample this same cut list.
struct Pane {
    tint: vec3<f32>,
    cameDistance: f32,
};

fn uncut(tint: vec3<f32>) -> Pane {
    return Pane(tint, 1.0);
}

// Insert a piece of glass. Its outline replaces any older seams under it.
fn inlay(ground: Pane, d: f32, cut: Pane) -> Pane {
    if (d < 0.0) { return Pane(cut.tint, min(-d, cut.cameDistance)); }
    return Pane(ground.tint, min(d, ground.cameDistance));
}

// Pointed leaf made from two compass arcs through heel and tip. Distances
// stay in radius units even for a long, narrow or tilted piece of glass.
fn leaf(p: vec2<f32>, heel: vec2<f32>, tip: vec2<f32>, halfWidth: f32) -> f32 {
    let axis = tip - heel;
    let dir = normalize(axis);
    let rel = p - (heel + tip) * 0.5;
    let side = abs(dot(rel, vec2<f32>(dir.y, -dir.x)));
    let offset = (dot(axis, axis) * 0.25 - halfWidth * halfWidth) / (2.0 * halfWidth);
    return length(vec2<f32>(side + offset, dot(rel, dir))) - (offset + halfWidth);
}

fn lozenge(p: vec2<f32>, center: vec2<f32>, halfSize: vec2<f32>) -> f32 {
    let inv = 1.0 / halfSize;
    return (dot(abs(p - center), inv) - 1.0) / length(inv);
}

fn fleur(p: vec2<f32>) -> f32 {
    // Local height is one; two swept side leaves meet a spear above a gold collar.
    let q = vec2<f32>(abs(p.x), p.y);
    let spear = leaf(q, vec2<f32>(0.0, 0.07), vec2<f32>(0.0, 1.0), 0.16);
    let hooked = vec2<f32>(q.x, q.y + 0.85 * q.x * q.x);
    let wing = leaf(hooked, vec2<f32>(0.02, 0.13), vec2<f32>(0.52, 0.84), 0.16);
    let collar = lozenge(q, vec2<f32>(0.0, 0.13), vec2<f32>(0.24, 0.13));
    return min(spear, min(wing, collar));
}

fn hubPane(p: RosePolar) -> Pane {
    // Eight amber rays behind a four-lobed gold medallion. The small wine-red
    // stones sit between the rays, leaving the quatrefoil bright at its center.
    let a = abs(fract(p.angleRad / TAU * 8.0 + 0.5) - 0.5) * (TAU / 8.0);
    let q = vec2<f32>(sin(a), cos(a)) * p.r;
    var pane = Pane(mix(ANTIQUE_GOLD, CRIMSON, 0.40), abs(p.r - 0.123));
    let ray = leaf(q, vec2<f32>(0.0, 0.041), vec2<f32>(0.0, 0.137), 0.021);
    pane = inlay(pane, ray, uncut(ANTIQUE_GOLD * 0.96));
    let gem = lozenge(q, vec2<f32>(0.030, 0.099), vec2<f32>(0.010, 0.017));
    pane = inlay(pane, gem, uncut(mix(CRIMSON, ANTIQUE_GOLD, 0.10)));
    let b = abs(p.xy);
    let clover = min(length(b - vec2<f32>(0.030, 0.0)), length(b - vec2<f32>(0.0, 0.030))) - 0.039;
    pane = inlay(pane, clover, Pane(ANTIQUE_GOLD, abs(p.r - 0.022)));
    return Pane(pane.tint, min(pane.cameDistance, HUB - p.r));
}

fn mosaic(p: RosePolar) -> Pane {
    // Two bowed sets of cuts form mirrored kites and chevrons. Scale the
    // angular gradient by radius so a seam stays just as thin near the hub.
    let u = p.fold;
    let bow = 0.85 * u + 0.24 * u * u;
    let row = (p.r - 0.165) / 0.196;
    let facets = vec2<f32>(row + bow, row - bow);
    let f = fract(facets);
    let seams = min(f, 1.0 - f);
    let grad = vec2<f32>(1.0 / 0.196, (0.85 + 0.48 * u) / (HALF_PETAL * p.r));
    let distance = min(seams.x, seams.y) / length(grad);
    let cell = vec2<i32>(floor(facets));
    let id = ((cell.x + 3 * cell.y) % 7 + 7) % 7;
    var tint = ICE_BLUE;
    if (id == 1 || id == 5) { tint = COBALT; }
    if (id == 2 || id == 4) { tint = SMOKED_TEAL; }
    if (id == 3) { tint = INDIGO_VIOLET; }
    if (id == 6) { tint = ANTIQUE_GOLD; }
    let thickness = fract(f32(cell.x * 13 + cell.y * 7) * 0.173 + 0.41);
    return Pane(tint * (0.89 + 0.11 * thickness), distance);
}

fn rosePane(p: RosePolar) -> Pane {
    if (p.r < HUB) { return hubPane(p); }
    let a = p.fold * HALF_PETAL;
    let q = vec2<f32>(sin(a), cos(a)) * p.r;
    var pane = mosaic(p);

    // Inner corona: pointed ice and cobalt lancets, a gold arch border and
    // paired crimson cusps at the base of each petal.
    if (p.r < 0.46) {
        let arch = leaf(q, vec2<f32>(0.0, 0.126), vec2<f32>(0.0, 0.432), 0.063);
        let cut = q.y - 0.267 - 0.90 * q.x;
        pane = inlay(pane, arch, uncut(ANTIQUE_GOLD));
        pane = inlay(pane, arch + 0.013, Pane(select(COBALT, ICE_BLUE, cut > 0.0), abs(cut) / 1.345));
        let ruby = lozenge(q, vec2<f32>(0.042, 0.231), vec2<f32>(0.023, 0.046));
        pane = inlay(pane, ruby, uncut(CRIMSON));
    }

    // Mid mosaic: an axial kite, ruby-edged leaves and a cut garnet between
    // the chevrons. The tips interlock across 0.38 and 0.78 without circular cuts.
    if (p.r > 0.275 && p.r < 0.83) {
        let blade = leaf(q, vec2<f32>(0.0, 0.351), vec2<f32>(0.0, 0.795), 0.092);
        let cuts = vec3<f32>(q.y - 0.472 - q.x, q.y - 0.599 + 0.85 * q.x, q.y - 0.701 - 0.67 * q.x);
        var tint = ICE_BLUE;
        if (cuts.x > 0.0) { tint = COBALT; }
        if (cuts.y > 0.0) { tint = mix(ICE_BLUE, SMOKED_TEAL, 0.31); }
        if (cuts.z > 0.0) { tint = INDIGO_VIOLET; }
        let cut = min(abs(cuts.x) * 0.7071, min(abs(cuts.y) * 0.7619, abs(cuts.z) * 0.8308));
        pane = inlay(pane, blade, Pane(tint, cut));

        let wing = leaf(q, vec2<f32>(0.014, 0.306), vec2<f32>(0.116, 0.577), 0.046);
        pane = inlay(pane, wing, uncut(CRIMSON));
        let vein = q.y - 0.455 + q.x * 0.66;
        pane = inlay(pane, wing + 0.014, Pane(select(SMOKED_TEAL, INDIGO_VIOLET, vein > 0.0), abs(vein) * 0.835));
        let ruby = lozenge(q, vec2<f32>(0.077, 0.566), vec2<f32>(0.047, 0.071));
        pane = inlay(pane, ruby, uncut(CRIMSON));
        let inset = lozenge(q, vec2<f32>(0.077, 0.566), vec2<f32>(0.023, 0.044));
        pane = inlay(pane, inset, uncut(mix(COBALT, ICE_BLUE, 0.45)));

        let sprig = fleur(vec2<f32>(q.x - 0.104, q.y - 0.641) / 0.080) * 0.080;
        pane = inlay(pane, sprig, uncut(ANTIQUE_GOLD));
    }

    // Outer head: three pointed lobes cradling a gold fleur-de-lis. Another
    // trefoil, made of three icy oculus gems, fills the spandrel between heads.
    if (p.r > 0.655) {
        let head = leaf(q, vec2<f32>(0.0, 0.677), vec2<f32>(0.0, 0.927), 0.083);
        let side = leaf(q, vec2<f32>(0.029, 0.706), vec2<f32>(0.145, 0.853), 0.047);
        pane = inlay(pane, side, uncut(SMOKED_TEAL));
        pane = inlay(pane, head, uncut(INDIGO_VIOLET));
        let lily = fleur(vec2<f32>(q.x, q.y - 0.752) / 0.147) * 0.147;
        pane = inlay(pane, lily, uncut(ANTIQUE_GOLD));

        let b = HALF_PETAL - a;
        let eye = vec2<f32>(sin(b), cos(b)) * p.r - vec2<f32>(0.0, 0.868);
        pane = inlay(pane, length(eye) - 0.055, uncut(mix(INDIGO_VIOLET, COBALT, 0.45)));
        let topGem = length(eye - vec2<f32>(0.0, 0.026)) - 0.022;
        let sideGem = length(eye - vec2<f32>(0.023, -0.012)) - 0.022;
        pane = inlay(pane, topGem, uncut(ICE_BLUE));
        pane = inlay(pane, sideGem, uncut(mix(COBALT, ICE_BLUE, 0.46)));
    }

    // There is a structural stone spoke in front of each sector edge, but no
    // baked stone band between tiers and no baked clock hands or gears.
    let spoke = p.r * sin(HALF_PETAL - a);
    let edge = min(abs(p.r - HUB), min(spoke, abs(REBATE - p.r)));
    let parity = f32(p.petalIndex % 2u);
    return Pane(pane.tint * (0.965 + 0.035 * parity), min(pane.cameDistance, edge));
}

// Keep the angular and radial cut tests in the same order as the projector.
fn roseGapEdge(p: RosePolar, start: f32, end: f32, lo: f32, hi: f32, amp: f32, freq: f32) -> f32 {
    let span = end - start + select(0.0, 360.0, end < start);
    let rel = p.angleDeg - (start + 0.5 * span);
    let angular = abs(rel - 360.0 * floor(rel / 360.0 + 0.5)) - 0.5 * span;
    let jag = sin(p.angleRad * freq) * amp;
    return max(p.r * angular * DEG, max(lo + jag - p.r, p.r - (hi - 0.5 * jag)));
}

fn roseGapDistance(p: RosePolar) -> f32 {
    return min(roseGapEdge(p, 320.0, 15.0, 0.34, 0.92, 0.045, 7.0),
               roseGapEdge(p, 230.0, 255.0, 0.46, 0.88, 0.035, 9.0));
}

fn roseTrefoilDistance(r: f32, u: f32) -> f32 {
    var crown: f32;
    var slope: f32;
    if (u <= 0.46) {
        let t = u / 0.46;
        crown = 0.929 - 0.086 * t * (0.55 + 0.45 * t);
        slope = -0.086 * (0.55 + 0.90 * t) / 0.46;
    } else {
        let t = (u - 0.46) / 0.54;
        crown = mix(0.843, 0.800, t) + 0.052 * sin(3.14159265 * t);
        slope = (-0.043 + 0.052 * 3.14159265 * cos(3.14159265 * t)) / 0.54;
    }
    let arc = max(0.001, r * 15.0 * DEG);
    return (r - crown) * arc / length(vec2<f32>(arc, slope));
}

struct Glazing {
    pane: Pane,
    stoneDist: f32,
};

// The metal seat behind the stone stops transmitting at the same edge as the LF.
fn fittedGlazing(p: RosePolar) -> Glazing {
    let r = p.r;
    let localDeg = p.angleDeg - f32(p.petalIndex) * 30.0;
    var stoneDist = abs(r - HUB) - RING_HALF_W;
    if (r > HUB - RING_HALF_W) {
        let spoke = r * min(localDeg, 30.0 - localDeg) * DEG;
        stoneDist = min(stoneDist, spoke - SPOKE_HALF_W);
    }
    if (r < HUB) {
        let foil = 0.080 + 0.024 * cos(4.0 * p.angleRad);
        let foilSlope = 0.096 * sin(4.0 * p.angleRad);
        let normalDist = (r - foil) * foil / length(vec2<f32>(foil, foilSlope));
        stoneDist = min(stoneDist, abs(normalDist) - 0.005);
    }
    var pane = rosePane(p);
    if (r < 0.022) { pane.tint = ICE_BLUE; }
    if (r > 0.79) {
        let folded = abs(localDeg - 15.0) * DEG;
        let q = r * vec2<f32>(sin(folded), cos(folded));
        let oculus = length(q - vec2<f32>(0.0, 0.875));
        if (oculus < 0.042) { pane = uncut(ICE_BLUE); }
        stoneDist = min(stoneDist, abs(roseTrefoilDistance(r, p.fold)) - 0.0075);
        stoneDist = min(stoneDist, abs(oculus - 0.042) - 0.007);
    }
    return Glazing(pane, stoneDist);
}

fn hashCell(p: vec2<i32>) -> f32 {
    var n = u32(p.x) * 374761393u + u32(p.y) * 668265263u + 1442695041u;
    n = (n ^ (n >> 13u)) * 1274126177u;
    return f32((n ^ (n >> 16u)) & 0x00ffffffu) / 16777216.0;
}

fn noise(p: vec2<f32>) -> f32 {
    let i = vec2<i32>(floor(p));
    let f = fract(p);
    let s = f * f * (3.0 - 2.0 * f);
    return mix(mix(hashCell(i), hashCell(i + vec2<i32>(1, 0)), s.x),
               mix(hashCell(i + vec2<i32>(0, 1)), hashCell(i + vec2<i32>(1, 1)), s.x), s.y);
}

struct RoseGlass {
    tint: vec3<f32>,
    height: f32,
    lead: f32,
    crown: f32,
    opening: f32,
    thickness: f32,
    patina: f32,
    crack: f32,
};

fn sampleRose(p: RosePolar) -> RoseGlass {
    let fit = fittedGlazing(p);
    let pane = fit.pane;
    let aa = 1.0 / min(params._textureSize.x, params._textureSize.y);
    let opening = smoothstep(-aa, aa, fit.stoneDist) * smoothstep(0.0, 2.0 * aa, REBATE - p.r);
    let lead = 1.0 - opening * smoothstep(-aa, aa, pane.cameDistance - LEAD_HALF);
    let distance = min(pane.cameDistance, fit.stoneDist + LEAD_HALF);
    let crown = 1.0 - smoothstep(0.0, LEAD_HALF + aa, distance);

    // Broad hammer bowls, smaller ripples and drawn cords belong to one sheet.
    let flow = noise(p.xy * vec2<f32>(11.0, 17.0));
    let draw = noise(p.xy.yx * vec2<f32>(14.0, 9.0) + 13.1);
    let warp = vec2<f32>(flow, draw) - 0.5;
    let bowl = noise(p.xy * vec2<f32>(28.0, 35.0) + warp * 1.8);
    let dimple = smoothstep(0.12, 0.85, noise(p.xy * vec2<f32>(68.0, 57.0) + warp * 2.4 + bowl));
    let cord = noise(p.xy * vec2<f32>(112.0, 19.0) + vec2<f32>(draw * 5.0 + bowl, flow));
    let pits = p.xy * vec2<f32>(102.0, 85.0);
    let seed = hashCell(vec2<i32>(floor(pits)));
    let center = 0.27 + 0.46 * fract(seed * vec2<f32>(19.0, 47.0));
    let bubble = (1.0 - smoothstep(0.06, 0.25, length(fract(pits) - center))) * smoothstep(0.76, 0.92, seed);
    let fault = abs(noise(p.xy * vec2<f32>(16.0, 27.0) + warp + 11.3) - 0.47);
    let crack = (1.0 - smoothstep(0.003, 0.018, fault)) * smoothstep(0.60, 0.80, draw);
    let relief = 0.21 * (bowl - 0.5) + 0.18 * (dimple - 0.5) + 0.075 * (cord - 0.5)
        - 0.055 * bubble - 0.044 * crack;
    // Thicker folds and deposits at the came absorb more light on the same contours as the normal.
    let thickness = clamp(0.50 + 2.25 * relief + 0.30 * (flow - 0.5), 0.0, 1.0);
    let patina = (1.0 - smoothstep(LEAD_HALF, 0.018, distance)) * (0.60 + 0.40 * cord);
    let height = mix(0.39 + relief + 0.022 * patina, 0.50 + 0.14 * crown, lead);
    return RoseGlass(pane.tint, height, lead, crown, opening, thickness, patina, crack);
}

fn roseTransmission(c: RoseGlass, p: RosePolar) -> vec3<f32> {
    let luma = dot(c.tint, vec3<f32>(0.2126, 0.7152, 0.0722));
    let dye = max(vec3<f32>(0.0), mix(vec3<f32>(luma), c.tint, max(0.0, params.saturation)));
    let warm = smoothstep(0.02, 0.25, c.tint.r - c.tint.b);
    let mottle = 0.975 + 0.040 * sin(p.xy.x * 43.0 + p.xy.y * 17.0) * cos(p.xy.y * 37.0 - p.xy.x * 12.0)
        + 0.018 * sin(p.r * 73.0 + 2.1 * cos(12.0 * p.angleRad));
    let path = 1.0 + 0.34 * c.thickness + 0.32 * c.patina;
    return pow(dye, vec3<f32>(path)) * ((1.0 - 0.37 * warm) * mottle)
        * exp(-0.38 * c.thickness - 0.56 * c.patina - 0.46 * c.crack);
}

@fragment
fn roseKaleidoscopeSurface(@builtin(position) position: vec4<f32>) -> PbrOutputs {
    let uv = position.xy / params._textureSize;
    let p = rosePolar(uv);
    if (p.r >= REBATE) {
        let patina = vec3<f32>(0.026, 0.029, 0.032) * (0.76 + 0.24 * noise(p.xy * 77.0));
        return PbrOutputs(vec4<f32>(patina, 1.0), vec4<f32>(0.5, 0.5, 1.0, 1.0),
                          vec4<f32>(0.82, 0.78, 0.0, 1.0), vec4<f32>(0.82, 0.82, 0.82, 1.0));
    }
    let c = sampleRose(p);
    let eps = 1.0 / params._textureSize;
    let dx = vec2<f32>(eps.x, 0.0);
    let dy = vec2<f32>(0.0, eps.y);
    let dhdx = (sampleRose(rosePolar(uv + dx)).height - sampleRose(rosePolar(uv - dx)).height) * 0.5 * params.normalStrength;
    let dhdy = (sampleRose(rosePolar(uv + dy)).height - sampleRose(rosePolar(uv - dy)).height) * 0.5 * params.normalStrength;
    let n = normalize(vec3<f32>(-dhdx, -dhdy, 1.0));
    let pane = 0.62 * roseTransmission(c, p);
    // Linear reflectance for the dark, slightly burnished bronze-lead alloy.
    let bronze = mix(vec3<f32>(0.026, 0.029, 0.024), vec3<f32>(0.080, 0.058, 0.031), c.crown)
        * (1.0 - 0.18 * c.patina);
    let ao = mix(1.0 - 0.20 * c.patina - 0.10 * c.crack, 0.79 + 0.14 * c.crown, c.lead);
    let rough = clamp(0.14 + 0.065 * c.thickness + 0.06 * c.patina + 0.04 * c.crack, 0.14, 0.26);
    return PbrOutputs(
        vec4<f32>(mix(pane, bronze, c.lead), 1.0), vec4<f32>(n * 0.5 + 0.5, 1.0),
        vec4<f32>(ao, mix(rough, 0.45, c.lead), 0.65 * c.lead, 1.0), vec4<f32>(vec3<f32>(ao), 1.0),
    );
}

@fragment
fn roseKaleidoscopeEmissive(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let uv = position.xy / params._textureSize;
    let p = rosePolar(uv);
    let gap = roseGapDistance(p);
    // Keep a ~25-texel silver fracture-lip skirt inside the 3D cutout so bilinear/mip taps never bleed black.
    if (p.r >= REBATE || gap < -0.025) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
    let c = sampleRose(p);
    // A broad wash centered at 18 deg is separate from the narrow fracture lip.
    let towardsMoon = smoothstep(0.79, 1.0, cos(p.angleRad - 18.0 * DEG));
    let radial = 1.0 - smoothstep(0.08, 0.49, abs(p.r - 0.65));
    let gain = 1.0 + params.moonGlowBoost * 0.50 * towardsMoon * radial;
    let glow = roseTransmission(c, p) * (0.88 * gain);
    let lip = 1.0 - smoothstep(0.0015, 0.009 - 0.003 * c.thickness, gap);
    let shard = SHATTERED_MOONLIGHT * mix(0.78, 0.68, c.thickness);
    let intact = mix(glow, shard, lip) * (1.0 - c.lead);
    // A fine came ends at the break; it must not leave a black stripe in the padding.
    let aa = 1.0 / min(params._textureSize.x, params._textureSize.y);
    return vec4<f32>(mix(shard * c.opening, intact, smoothstep(0.0, aa, gap)), 1.0);
}
