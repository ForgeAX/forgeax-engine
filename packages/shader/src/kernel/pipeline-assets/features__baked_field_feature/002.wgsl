
struct IrradianceField {
  originSpacing: vec4<f32>,
  dimensionsCount: vec4<u32>,
  bias: vec4<f32>,
  levels: vec4<u32>,
  window: array<vec4<i32>, 4>,
  validMin: array<vec4<i32>, 4>,
  validMax: array<vec4<i32>, 4>,
};

const IRRADIANCE_FIELD_PROBE_STRIDE = 144u;
const IRRADIANCE_FIELD_PROBE_ACTIVE = 1u;
const IRRADIANCE_FIELD_PROBE_INSIDE = 2u;
const IRRADIANCE_FIELD_PROBE_RELOCATED = 3u;
const IRRADIANCE_FIELD_CORNERS = 16u;

@group(0) @binding(0) var<uniform> u_baked: BakedViewUniform;
@group(0) @binding(1) var<uniform> irradianceField: IrradianceField;
@group(0) @binding(2) var<storage, read> irradianceFieldProbes: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> irradianceFieldMoments: array<vec2<f32>>;
@group(0) @binding(4) var<storage, read> irradianceFieldMeta: array<vec4<u32>>;
@group(0) @binding(5) var gbufferDepth: texture_depth_2d;

fn fieldLinearId(gid: vec3<u32>, groups: vec3<u32>) -> u32 {
  return gid.x + gid.y * groups.x * 64u;
}

fn irradianceFieldLevelScale(level: u32) -> f32 {
  return f32(1u << level);
}

fn irradianceFieldProbeIndex(level: u32, cell: vec3<i32>) -> u32 {
  let d = vec3<i32>(irradianceField.dimensionsCount.xyz);
  let c = vec3<u32>(((cell % d) + d) % d);
  let dims = irradianceField.dimensionsCount.xyz;
  return level * irradianceField.levels.y + (c.z * dims.y + c.y) * dims.x + c.x;
}

fn irradianceFieldOctEncode(direction: vec3<f32>) -> vec2<f32> {
  let n = direction / (abs(direction.x) + abs(direction.y) + abs(direction.z));
  if (n.z >= 0.0) { return n.xy; }
  return (vec2<f32>(1.0) - abs(n.yx)) * select(vec2<f32>(-1.0), vec2<f32>(1.0), n.xy >= vec2<f32>(0.0));
}

struct IrradianceFieldTaps {
  index: vec4<u32>,
  weight: vec4<f32>,
};

fn irradianceFieldOctWrap(coordinate: vec2<i32>, size: i32) -> vec2<u32> {
  var c = coordinate;
  if (c.x < 0) { c = vec2<i32>(-c.x - 1, size - 1 - c.y); }
  else if (c.x >= size) { c = vec2<i32>(2 * size - c.x - 1, size - 1 - c.y); }
  if (c.y < 0) { c = vec2<i32>(size - 1 - c.x, -c.y - 1); }
  else if (c.y >= size) { c = vec2<i32>(size - 1 - c.x, 2 * size - c.y - 1); }
  return vec2<u32>(c);
}

fn irradianceFieldOctTaps(direction: vec3<f32>, size: u32) -> IrradianceFieldTaps {
  let xy = (irradianceFieldOctEncode(direction) * 0.5 + vec2<f32>(0.5)) * f32(size) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(xy));
  let f = xy - vec2<f32>(base);
  var taps: IrradianceFieldTaps;
  for (var tap = 0u; tap < 4u; tap++) {
    let offset = vec2<i32>(i32(tap & 1u), i32(tap >> 1u));
    let axis = select(vec2<f32>(1.0) - f, f, offset > vec2<i32>(0));
    let c = irradianceFieldOctWrap(base + offset, i32(size));
    taps.index[tap] = c.y * size + c.x;
    taps.weight[tap] = axis.x * axis.y;
  }
  return taps;
}

fn irradianceFieldDiffuseOct(probe: u32, direction: vec3<f32>) -> vec4<f32> {
  let taps = irradianceFieldOctTaps(direction, 8u);
  let base = probe * IRRADIANCE_FIELD_PROBE_STRIDE;
  var value = vec3<f32>(0.0);
  var weight = 0.0;
  for (var tap = 0u; tap < 4u; tap++) {
    let stored = irradianceFieldProbes[base + taps.index[tap]];
    if (!(taps.weight[tap] > 0.0) || !(stored.w > 0.0)) { continue; }
    value += stored.xyz * taps.weight[tap];
    weight += taps.weight[tap];
  }
  if (!(weight > 0.0)) { return vec4<f32>(0.0); }
  return vec4<f32>(value / weight, 1.0);
}

fn irradianceFieldDepth(probe: u32, direction: vec3<f32>) -> vec2<f32> {
  let taps = irradianceFieldOctTaps(direction, 8u);
  var moments = vec2<f32>(0.0);
  for (var tap = 0u; tap < 4u; tap++) {
    moments += irradianceFieldMoments[probe * 64u + taps.index[tap]] * taps.weight[tap];
  }
  return moments;
}

fn irradianceFieldProbeOffset(state: vec4<u32>, spacing: f32) -> vec3<f32> {
  return vec3<f32>(unpack2x16float(state.z), unpack2x16float(state.w).x) * spacing;
}

struct IrradianceFieldCorners {
  values: array<vec3<f32>, 16>,
  weights: array<f32, 16>,
  valid: bool,
};

struct IrradianceFieldSupport {
  unavailable: bool,
  pendingRelocation: bool,
};

fn irradianceFieldLevelCorners(
  corners: ptr<function, IrradianceFieldCorners>,
  first: u32,
  level: u32,
  position: vec3<f32>,
  normal: vec3<f32>,
  viewDir: vec3<f32>,
  normalClearance: bool,
  support: ptr<function, IrradianceFieldSupport>,
) -> f32 {
  let scale = irradianceFieldLevelScale(level);
  let spacing = irradianceField.originSpacing.w * scale;
  let lo = irradianceField.validMin[level].xyz;
  let hi = irradianceField.validMax[level].xyz - vec3<i32>(1);
  if (any(hi < lo)) { return 0.0; }
  let biased = position + (normal * irradianceField.bias.x + viewDir * irradianceField.bias.y) * scale;
  let lightingPosition = position + normal * irradianceField.bias.x * scale * select(0.0, 1.0, normalClearance);
  let q = clamp((lightingPosition - irradianceField.originSpacing.xyz) / spacing, vec3<f32>(lo), vec3<f32>(hi));
  let base = vec3<i32>(min(floor(q), vec3<f32>(max(hi - vec3<i32>(1), lo))));
  let f = q - vec3<f32>(base);
  var total = 0.0;
  for (var corner = 0u; corner < 8u; corner++) {
    let offset = vec3<u32>(corner & 1u, (corner >> 1u) & 1u, corner >> 2u);
    let cell = base + vec3<i32>(offset);
    if (any(cell > hi)) { continue; }
    let probe = irradianceFieldProbeIndex(level, cell);
    let state = irradianceFieldMeta[probe];
    let probePosition = irradianceField.originSpacing.xyz + vec3<f32>(cell) * spacing
      + irradianceFieldProbeOffset(state, spacing);
    let toProbe = probePosition - position;
    if (dot(toProbe, normal) <= 0.0) { continue; }
    let axis = select(vec3<f32>(1.0) - f, f, offset > vec3<u32>(0u));
    let trilinear = axis.x * axis.y * axis.z;
    if (!(trilinear > 0.0)) { continue; }
    if (state.y != IRRADIANCE_FIELD_PROBE_ACTIVE) {
      if (state.y == IRRADIANCE_FIELD_PROBE_RELOCATED && state.x == 0u) {
        (*support).pendingRelocation = true;
      } else if (state.y != IRRADIANCE_FIELD_PROBE_INSIDE) {
        (*support).unavailable = true;
      }
      continue;
    }
    let value = irradianceFieldDiffuseOct(probe, normal);
    if (!(value.w > 0.0)) { (*support).unavailable = true; continue; }
    let fromProbe = biased - probePosition;
    let dist = length(fromProbe);
    let momentDirection = select(normal, fromProbe / dist, dist > 1e-6);
    let moments = irradianceFieldDepth(probe, momentDirection);
    let mean = moments.x;
    let variance = abs(mean * mean - moments.y);
    var visibility = 1.0;
    if (dist > mean) {
      let delta = dist - mean;
      let chebyshev = variance / (variance + delta * delta);
      visibility = chebyshev * chebyshev * chebyshev;
    }
    let weight = trilinear * visibility;
    if (!(weight > 0.0)) { continue; }
    (*corners).values[first + corner] = value.xyz;
    (*corners).weights[first + corner] = weight;
    total += weight;
  }
  return total;
}

fn irradianceFieldSupportedCorners(
  corners: ptr<function, IrradianceFieldCorners>,
  first: u32,
  level: u32,
  position: vec3<f32>,
  normal: vec3<f32>,
  viewDir: vec3<f32>,
) -> f32 {
  var support: IrradianceFieldSupport;
  var normalClearance = false;
  for (var stage = 0u; stage < 2u; stage++) {
    let total = irradianceFieldLevelCorners(corners, first, level, position, normal, viewDir, normalClearance, &support);
    if (stage != 0u) { return total; }
    if (total > 0.0 || support.unavailable) { return total; }
    if (support.pendingRelocation) { return 0.0; }
    normalClearance = true;
  }
  return 0.0;
}

fn sampleIrradianceField(position: vec3<f32>, normal: vec3<f32>, viewDir: vec3<f32>) -> vec4<f32> {
  if (irradianceField.levels.z != 0u) { return vec4<f32>(0.0); }
  var corners: IrradianceFieldCorners;
  for (var c = 0u; c < IRRADIANCE_FIELD_CORNERS; c++) {
    corners.values[c] = vec3<f32>(0.0);
    corners.weights[c] = 0.0;
  }
  let count = max(irradianceField.levels.x, 1u);
  var level = count - 1u;
  var alpha = 1.0;
  for (var l = 0u; l + 1u < count; l++) {
    let q = (position - irradianceField.originSpacing.xyz) / (irradianceField.originSpacing.w * irradianceFieldLevelScale(l));
    let lo = vec3<f32>(irradianceField.validMin[l].xyz);
    let hi = vec3<f32>(irradianceField.validMax[l].xyz - vec3<i32>(1));
    let edge = min(q - lo, hi - q);
    let t = min(edge.x, min(edge.y, edge.z));
    if (!(t > 0.0)) { continue; }
    level = l;
    alpha = select(1.0, clamp(t / irradianceField.bias.w, 0.0, 1.0), irradianceField.bias.w > 0.0);
    break;
  }
  let fine = irradianceFieldSupportedCorners(&corners, 0u, level, position, normal, viewDir);
  var coarse = 0.0;
  if (level + 1u < count && (alpha < 1.0 || !(fine > 0.0))) {
    coarse = irradianceFieldSupportedCorners(&corners, 8u, level + 1u, position, normal, viewDir);
  }
  let wFine = select(0.0, alpha, fine > 0.0);
  let wCoarse = select(0.0, select(1.0 - alpha, 1.0, !(fine > 0.0)), coarse > 0.0);
  let total = wFine + wCoarse;
  if (!(total > 0.0)) { return vec4<f32>(0.0); }
  let sFine = select(0.0, wFine / (fine * total), fine > 0.0);
  let sCoarse = select(0.0, wCoarse / (coarse * total), coarse > 0.0);
  var sum = vec3<f32>(0.0);
  var weightSum = 0.0;
  for (var c = 0u; c < 8u; c++) {
    let w = corners.weights[c] * sFine;
    if (w > 0.0) { sum += corners.values[c] * w; weightSum += w; }
  }
  for (var c = 8u; c < 16u; c++) {
    let w = corners.weights[c] * sCoarse;
    if (w > 0.0) { sum += corners.values[c] * w; weightSum += w; }
  }
  if (!(weightSum > 0.0)) { return vec4<f32>(0.0); }
  return vec4<f32>(max(sum / weightSum, vec3<f32>(0.0)), 1.0);
}
