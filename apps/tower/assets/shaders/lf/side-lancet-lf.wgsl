#define_import_path clocktower::side_lancet_lf

#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::parameters::{material}

// All three east windows use this same static, meter-space pattern.
const HALF_WIDTH: f32 = 1.05;
const SILL_Y: f32 = 2.60;
const SPRING_Y: f32 = 9.85;
const APEX_Y: f32 = 12.10;
const RISE: f32 = APEX_Y - SPRING_Y;
// The two circle centers and radius used by gothicArchPointsXY in the wall mesh.
const ARCH_CENTER_X: f32 = (RISE * RISE - HALF_WIDTH * HALF_WIDTH) / (2.0 * HALF_WIDTH);
const ARCH_RADIUS: f32 = ARCH_CENTER_X + HALF_WIDTH;
const OCULUS_Y: f32 = 10.90;
const OCULUS_RADIUS: f32 = 0.42;

const MOON_COBALT: vec3<f32> = vec3<f32>(0.15, 0.32, 0.62);
const SILVER_BLUE: vec3<f32> = vec3<f32>(0.38, 0.56, 0.80);
const PALE_ICE: vec3<f32> = vec3<f32>(0.54, 0.70, 0.90);

// The wall's box UVs repeat every 2.4 m. Match the solder and cell seeds of
// clocktower::stained_glass so the thin quarry lines meet at the same corners.
fn lancetHash(p: vec2<i32>, seed: u32) -> f32 {
  var n = u32(p.x) * 374761393u + u32(p.y) * 668265263u + seed * 1442695041u;
  n = (n ^ (n >> 13u)) * 1274126177u;
  return f32((n ^ (n >> 16u)) & 0x00ffffffu) / 16777216.0;
}

fn lancetSolder(uv: vec2<f32>) -> f32 {
  let period = vec2<i32>(18, 13);
  let q = uv * vec2<f32>(period);
  let i = vec2<i32>(floor(q));
  let f = fract(q);
  let t = f * f * (3.0 - 2.0 * f);
  let a = lancetHash(i % period, 29u);
  let b = lancetHash((i + vec2<i32>(1, 0)) % period, 29u);
  let c = lancetHash((i + vec2<i32>(0, 1)) % period, 29u);
  let d = lancetHash((i + vec2<i32>(1, 1)) % period, 29u);
  return (mix(mix(a, b, t.x), mix(c, d, t.x), t.y) - 0.5) * 0.006;
}

// Integrate a subpixel strip across the texel instead of widening it to a dark grid.
fn lancetLeadOpen(dist: f32, halfWidth: f32, aa: f32) -> f32 {
  let overlap = min(dist + aa, halfWidth) - max(dist - aa, -halfWidth);
  return 1.0 - clamp(overlap / (2.0 * aa), 0.0, 1.0);
}

fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
  let x = (input.uv.x - 0.5) * 2.20;
  let y = APEX_Y - input.uv.y * (APEX_Y - SILL_Y);
  // A square atlas texel covers different distances in X and Y on the tall window.
  let halfPixel = max(vec2<f32>(0.0001), 0.5 * input.texelSize * vec2<f32>(2.20, APEX_Y - SILL_Y));
  let arc = vec2<f32>(ARCH_CENTER_X + abs(x), max(0.0, y - SPRING_Y));
  let jambDist = ARCH_RADIUS - length(arc);
  let jambAA = dot(normalize(arc), halfPixel);
  let aperture = smoothstep(-jambAA, jambAA, jambDist)
    * smoothstep(-halfPixel.y, halfPixel.y, y - SILL_Y);

  // One mullion ends at the foot of the oculus. The ring stays circular in meters.
  let mullion = (1.0 - smoothstep(-halfPixel.x, halfPixel.x, abs(x) - 0.055))
    * (1.0 - smoothstep(-halfPixel.y, halfPixel.y, y - (OCULUS_Y - OCULUS_RADIUS)));
  let delta = vec2<f32>(x, y - OCULUS_Y);
  let radius = length(delta);
  let ringAA = max(0.0001, dot(abs(delta), halfPixel) / max(radius, 0.0001));
  let ringOpen = smoothstep(-ringAA, ringAA, abs(radius - OCULUS_RADIUS) - 0.055);

  let transomDist = min(min(abs(y - 8.9), abs(y - 7.3)), min(abs(y - 5.7), abs(y - 4.1)));
  let ironOpen = smoothstep(-halfPixel.y, halfPixel.y, transomDist - 0.025);
  let opening = aperture * (1.0 - mullion) * ringOpen * ironOpen;
  if (opening <= 0.0) { return vec3<f32>(0.0); }

  // Both families of diagonal cames use the same edges as the diamond glass cells.
  let uv = fract(vec2<f32>(x, y) / 2.4);
  let frequency = vec2<f32>(9.0, 5.0) / 2.4;
  let q = uv * vec2<f32>(9.0, 5.0);
  let solder = lancetSolder(uv);
  let lattice = vec2<f32>(q.x + q.y + solder, q.x - q.y - solder);
  let edges = vec2<f32>(0.5) - abs(fract(lattice) - vec2<f32>(0.5));
  let lineDist = edges / length(frequency);
  let lineAA = dot(normalize(frequency), halfPixel);
  let leadOpen = lancetLeadOpen(lineDist.x, 0.006, lineAA) * lancetLeadOpen(lineDist.y, 0.006, lineAA);

  let cell = vec2<i32>(floor(lattice));
  let period = vec2<i32>(18, 10);
  let id = vec2<i32>(cell.x + cell.y, cell.x - cell.y);
  let tint = lancetHash(((id % period) + period) % period, 113u);
  let centerLight = 1.0 - smoothstep(0.0, 1.15, length(vec2<f32>(x / 1.22, (y - 7.8) / 7.8)));
  let oculus = 1.0 - smoothstep(0.34, 0.42, radius);
  let glass = mix(mix(MOON_COBALT, SILVER_BLUE, 0.40 + 0.60 * tint),
    PALE_ICE, 0.10 + 0.42 * centerLight + 0.34 * oculus);
  let luma = dot(glass, vec3<f32>(0.2126, 0.7152, 0.0722));
  let tinted = max(vec3<f32>(0.0), mix(vec3<f32>(luma), glass, max(0.0, material.uSaturation)));
  let mottle = 0.98 + 0.025 * sin(x * 19.0 + y * 5.7) * cos(x * 11.0 - y * 8.2);
  let falloff = (0.84 + 0.16 * centerLight) * (0.82 + 0.18 * smoothstep(0.0, 0.13, jambDist));
  return tinted * mottle * falloff * leadOpen * opening * max(0.0, material.uGain);
}
