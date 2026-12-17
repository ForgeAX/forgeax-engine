#define_import_path clocktower::rose_window_lf

#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{material}

// Window coordinates and linear transmittance mirror rose-window-pattern.ts.
// Only stationary glass, lead and stone belong in this atlas slot.
const DEG: f32 = 0.017453292519943295;
const HUB: f32 = 0.145;
const RING_HALF_W: f32 = 0.0085;
const SPOKE_HALF_W: f32 = 0.008;
const LEAD_HALF_W: f32 = 0.0032;
const REBATE: f32 = 0.93;
const TAU: f32 = 6.28318530718;
const HALF_PETAL: f32 = 15.0 * DEG;

const ICE_BLUE: vec3<f32> = vec3<f32>(0.46, 0.70, 0.96);
const COBALT: vec3<f32> = vec3<f32>(0.08, 0.20, 0.62);
const INDIGO_VIOLET: vec3<f32> = vec3<f32>(0.22, 0.13, 0.52);
const SMOKED_TEAL: vec3<f32> = vec3<f32>(0.10, 0.34, 0.32);
const CRIMSON: vec3<f32> = vec3<f32>(0.50, 0.055, 0.09);
const ANTIQUE_GOLD: vec3<f32> = vec3<f32>(0.76, 0.48, 0.16);
const SHATTERED_MOONLIGHT: vec3<f32> = vec3<f32>(0.44, 0.54, 0.68);

struct RosePolar {
    xy: vec2<f32>,
    r: f32,
    angleRad: f32,
    angleDeg: f32,
    petalIndex: u32,
    fold: f32,
};

// Negative inside the missing pane. Measure the wrapped angular edge in window radii
// so the narrow antialias fringe on the intact side has the same width at both ends.
fn roseGapEdge(p: RosePolar, start: f32, end: f32, lo: f32, hi: f32, amp: f32, freq: f32) -> f32 {
  let span = end - start + select(0.0, 360.0, end < start);
  let rel = p.angleDeg - (start + 0.5 * span);
  let angular = abs(rel - 360.0 * floor(rel / 360.0 + 0.5)) - 0.5 * span;
  let jag = sin(p.angleRad * freq) * amp;
  return max(p.r * angular * DEG, max(lo + jag - p.r, p.r - (hi - 0.5 * jag)));
}

// Three joined lobes: a pointed central arch and a smaller leaf on each shoulder.
// Return the signed distance normal to the curve to keep its rib equally fine at the cusp.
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

// Mirror the pure pane cuts from clocktower::rose_kaleidoscope. The atlas compiler
// rejects imports containing fragment entry points or texture-generator bindings.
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

fn roseWindowTransmission(nx: f32, ny: f32, aa: f32, saturation: f32) -> vec3<f32> {
  let r = length(vec2<f32>(nx, ny));
  if (r >= REBATE) { return vec3<f32>(0.0); }
  var angleRad = 0.0;
  if (r > 0.0) { angleRad = atan2(ny, nx); }
  if (angleRad < 0.0) { angleRad += 6.28318530718; }
  let angleDeg = angleRad / DEG;
  let petal = floor(angleDeg / 30.0);
  let localDeg = angleDeg - petal * 30.0;
  let u = abs(localDeg - 15.0) / 15.0;
  // Exact Cartesian distances in a folded 30-degree petal, including the circular oculus.
  let folded = abs(localDeg - 15.0) * DEG;
  let p = r * vec2<f32>(sin(folded), cos(folded));
  let oculus = length(p - vec2<f32>(0.0, 0.875));

  var stoneDist = abs(r - HUB) - RING_HALF_W;
  if (r > HUB - RING_HALF_W) {
    let spoke = r * min(localDeg, 30.0 - localDeg) * DEG;
    stoneDist = min(stoneDist, spoke - SPOKE_HALF_W);
  }
  let foil = 0.080 + 0.024 * cos(4.0 * angleRad);
  if (r < HUB) {
    let foilSlope = 0.096 * sin(4.0 * angleRad);
    let normalDist = (r - foil) * foil / length(vec2<f32>(foil, foilSlope));
    stoneDist = min(stoneDist, abs(normalDist) - 0.005);
  }
  if (r > 0.79) {
    stoneDist = min(stoneDist, abs(roseTrefoilDistance(r, u)) - 0.0075);
    stoneDist = min(stoneDist, abs(oculus - 0.042) - 0.007);
  }
  let stoneOpen = smoothstep(-aa, aa, stoneDist);
  let outerCircleMask = smoothstep(0.0, 2.0 * aa, REBATE - r);
  let opening = stoneOpen * outerCircleMask;
  if (opening <= 0.0) { return vec3<f32>(0.0); }
  let polar = RosePolar(vec2<f32>(nx, ny), r, angleRad, angleDeg, u32(petal), u);
  let gap = min(roseGapEdge(polar, 320.0, 15.0, 0.34, 0.92, 0.045, 7.0),
                roseGapEdge(polar, 230.0, 255.0, 0.46, 0.88, 0.035, 9.0));
  if (gap <= 0.0) { return SHATTERED_MOONLIGHT * opening; }
  var pane = rosePane(polar);
  if (r < 0.022 || oculus < 0.042) { pane.tint = ICE_BLUE; }
  if (oculus < 0.042) { pane.cameDistance = 1.0; }
  let luma = dot(pane.tint, vec3<f32>(0.2126, 0.7152, 0.0722));
  let tinted = max(vec3<f32>(0.0), mix(vec3<f32>(luma), pane.tint, max(0.0, saturation)));
  // Red and gold glass absorb more of the incident silver-blue light. Keep the
  // pane hues and cuts, with about 30 percent of transmitted luminance in these accents.
  let warm = smoothstep(0.02, 0.25, pane.tint.r - pane.tint.b);
  let transmission = 1.0 - 0.37 * warm;
  let leadOpen = smoothstep(-aa, aa, pane.cameDistance - LEAD_HALF_W);
  let mottle = 0.975 + 0.040 * sin(nx * 43.0 + ny * 17.0) * cos(ny * 37.0 - nx * 12.0)
    + 0.018 * sin(r * 73.0 + 2.1 * cos(12.0 * angleRad));
  let glass = tinted * transmission * mottle * leadOpen;
  return mix(SHATTERED_MOONLIGHT, glass, smoothstep(0.0, aa, gap)) * opening;
}

fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
  // The projector's right axis points west. In the window frame +X is east, +Y is up.
  let nx = (0.5 - input.uv.x) * 2.0;
  let ny = (0.5 - input.uv.y) * 2.0;
  let aa = max(0.00001, max(input.texelSize.x, input.texelSize.y));
  return roseWindowTransmission(nx, ny, aa, material.uSaturation) * max(0.0, material.uGain);
}
