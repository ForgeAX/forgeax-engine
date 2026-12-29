#define_import_path forgeax_material::procedural_v1

// Engine-owned procedural material & GPU texture generation math atoms.
// Pure, stage-agnostic WGSL (no screen-space derivatives) shared across:
//   1. Class 1 runtime noise/weathering surfaces (`surfaceWgsl` / `surfaceModule`)
//   2. Class 2 tileable GPU-baked PBR textures (`GpuTextureAsset` / `GpuTextures.bakePbr`)

// --- Deterministic Hashes ---

fn procHash11(n : f32) -> f32 {
  var p = fract(n * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}

fn procHash21(p_in : vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p_in.x, p_in.y, p_in.x) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

fn procHash22(p_in : vec2<f32>) -> vec2<f32> {
  var p3 = fract(vec3<f32>(p_in.x, p_in.y, p_in.x) * vec3<f32>(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

fn procHash23(p_in : vec2<f32>) -> vec3<f32> {
  var p3 = fract(vec3<f32>(p_in.x, p_in.y, p_in.x) * vec3<f32>(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yxz + 33.33);
  return fract((p3.xxy + p3.yzz) * p3.zyx);
}

fn procHash31(p_in : vec3<f32>) -> f32 {
  var p3 = fract(p_in * 0.1031);
  p3 += dot(p3, p3.zyx + 31.32);
  return fract((p3.x + p3.y) * p3.z);
}

fn procHash33(p_in : vec3<f32>) -> vec3<f32> {
  var p3 = fract(p_in * vec3<f32>(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yxz + 33.33);
  return fract((p3.xxy + p3.yxx) * p3.zyx);
}

fn procWrap2(cell : vec2<f32>, period : vec2<f32>) -> vec2<f32> {
  let per = max(floor(period + vec2<f32>(0.5)), vec2<f32>(1.0));
  return cell - floor(cell / per) * per;
}

fn procQuintic2(t : vec2<f32>) -> vec2<f32> {
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

fn procQuintic3(t : vec3<f32>) -> vec3<f32> {
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

// --- Seamless Periodic 2D Gradient Noise, FBM & Ridged Multifractal ---

fn procGrad2(cell : vec2<f32>, seed : f32) -> vec2<f32> {
  let a = procHash21(cell + vec2<f32>(seed * 17.31, seed * 43.17)) * 6.28318530718;
  return vec2<f32>(cos(a), sin(a));
}

fn procNoise2Tile(uv : vec2<f32>, period : vec2<f32>, seed : f32) -> f32 {
  let per = max(floor(period + vec2<f32>(0.5)), vec2<f32>(1.0));
  let p = uv * per;
  let i = floor(p);
  let f = fract(p);
  let u = procQuintic2(f);

  let i00 = procWrap2(i + vec2<f32>(0.0, 0.0), per);
  let i10 = procWrap2(i + vec2<f32>(1.0, 0.0), per);
  let i01 = procWrap2(i + vec2<f32>(0.0, 1.0), per);
  let i11 = procWrap2(i + vec2<f32>(1.0, 1.0), per);

  let d00 = dot(procGrad2(i00, seed), f - vec2<f32>(0.0, 0.0));
  let d10 = dot(procGrad2(i10, seed), f - vec2<f32>(1.0, 0.0));
  let d01 = dot(procGrad2(i01, seed), f - vec2<f32>(0.0, 1.0));
  let d11 = dot(procGrad2(i11, seed), f - vec2<f32>(1.0, 1.0));

  let n = mix(mix(d00, d10, u.x), mix(d01, d11, u.x), u.y);
  return clamp(n * 0.70710678 + 0.5, 0.0, 1.0);
}

fn procFbm2Tile(uv : vec2<f32>, basePeriod : vec2<f32>, octaves : u32, seed : f32) -> f32 {
  let count = min(max(octaves, 1u), 8u);
  var per = max(floor(basePeriod + vec2<f32>(0.5)), vec2<f32>(1.0));
  var sum = 0.0;
  var amp = 0.5;
  var norm = 0.0;
  for (var o = 0u; o < count; o = o + 1u) {
    sum += procNoise2Tile(uv, per, seed + f32(o) * 19.37) * amp;
    norm += amp;
    per *= 2.0;
    amp *= 0.5;
  }
  return sum / max(norm, 1e-5);
}

fn procRidged2Tile(uv : vec2<f32>, basePeriod : vec2<f32>, octaves : u32, seed : f32) -> f32 {
  let count = min(max(octaves, 1u), 8u);
  var per = max(floor(basePeriod + vec2<f32>(0.5)), vec2<f32>(1.0));
  var sum = 0.0;
  var amp = 0.5;
  var norm = 0.0;
  for (var o = 0u; o < count; o = o + 1u) {
    let n = procNoise2Tile(uv, per, seed + f32(o) * 23.71);
    let r = 1.0 - abs(n * 2.0 - 1.0);
    sum += r * r * amp;
    norm += amp;
    per *= 2.0;
    amp *= 0.5;
  }
  return sum / max(norm, 1e-5);
}

// --- 3D World-Space Continuous Noise, FBM & Ridged ---

fn procNoise3(p : vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = procQuintic3(f);

  let n000 = procHash31(i + vec3<f32>(0.0, 0.0, 0.0));
  let n100 = procHash31(i + vec3<f32>(1.0, 0.0, 0.0));
  let n010 = procHash31(i + vec3<f32>(0.0, 1.0, 0.0));
  let n110 = procHash31(i + vec3<f32>(1.0, 1.0, 0.0));
  let n001 = procHash31(i + vec3<f32>(0.0, 0.0, 1.0));
  let n101 = procHash31(i + vec3<f32>(1.0, 0.0, 1.0));
  let n011 = procHash31(i + vec3<f32>(0.0, 1.0, 1.0));
  let n111 = procHash31(i + vec3<f32>(1.0, 1.0, 1.0));

  let nx00 = mix(n000, n100, u.x);
  let nx10 = mix(n010, n110, u.x);
  let nx01 = mix(n001, n101, u.x);
  let nx11 = mix(n011, n111, u.x);
  return mix(mix(nx00, nx10, u.y), mix(nx01, nx11, u.y), u.z);
}

fn procFbm3(p_in : vec3<f32>, octaves : u32) -> f32 {
  let count = min(max(octaves, 1u), 8u);
  var p = p_in;
  var sum = 0.0;
  var amp = 0.5;
  var norm = 0.0;
  for (var o = 0u; o < count; o = o + 1u) {
    sum += procNoise3(p) * amp;
    norm += amp;
    p = p * 2.03 + vec3<f32>(13.7, 7.1, 19.3);
    amp *= 0.5;
  }
  return sum / max(norm, 1e-5);
}

fn procRidged3(p_in : vec3<f32>, octaves : u32) -> f32 {
  let count = min(max(octaves, 1u), 8u);
  var p = p_in;
  var sum = 0.0;
  var amp = 0.5;
  var norm = 0.0;
  for (var o = 0u; o < count; o = o + 1u) {
    let r = 1.0 - abs(procNoise3(p) * 2.0 - 1.0);
    sum += r * r * amp;
    norm += amp;
    p = p * 2.03 + vec3<f32>(17.3, 11.9, 5.7);
    amp *= 0.5;
  }
  return sum / max(norm, 1e-5);
}

// --- Seamless Periodic 2D & 3D Voronoi (Exact Euclidean Border Distance) ---

struct ProcVoronoi {
  f1 : f32,
  edge : f32,
  cellId : f32,
  cellUv : vec2<f32>,
};

fn procVoronoi2Tile(uv : vec2<f32>, period : vec2<f32>, jitter : f32, seed : f32) -> ProcVoronoi {
  let per = max(floor(period + vec2<f32>(0.5)), vec2<f32>(1.0));
  let jit = clamp(jitter, 0.0, 1.0);
  let p = uv * per;
  let n = floor(p);
  let f = fract(p);

  var minDist = 8.0;
  var bestOffset = vec2<f32>(0.0);
  var bestDiff = vec2<f32>(0.0);
  var bestCell = vec2<f32>(0.0);

  for (var y = -1; y <= 1; y = y + 1) {
    for (var x = -1; x <= 1; x = x + 1) {
      let g = vec2<f32>(f32(x), f32(y));
      let cell = procWrap2(n + g, per);
      let rnd = procHash22(cell + vec2<f32>(seed * 13.7, seed * 29.3));
      let o = vec2<f32>(0.5) + (rnd - vec2<f32>(0.5)) * jit;
      let r = g + o - f;
      let d = dot(r, r);
      if (d < minDist) {
        minDist = d;
        bestOffset = g;
        bestDiff = r;
        bestCell = cell;
      }
    }
  }

  var edgeDist = 8.0;
  for (var y = -1; y <= 1; y = y + 1) {
    for (var x = -1; x <= 1; x = x + 1) {
      let g = bestOffset + vec2<f32>(f32(x), f32(y));
      let cell = procWrap2(n + g, per);
      let rnd = procHash22(cell + vec2<f32>(seed * 13.7, seed * 29.3));
      let o = vec2<f32>(0.5) + (rnd - vec2<f32>(0.5)) * jit;
      let r = g + o - f;
      let delta = r - bestDiff;
      if (dot(delta, delta) > 1e-5) {
        edgeDist = min(edgeDist, dot(0.5 * (bestDiff + r), normalize(delta)));
      }
    }
  }

  let cellId = procHash21(bestCell + vec2<f32>(seed * 7.13, seed * 37.9));
  let cellUv = clamp(vec2<f32>(0.5) - bestDiff, vec2<f32>(0.0), vec2<f32>(1.0));
  return ProcVoronoi(sqrt(minDist), max(edgeDist, 0.0), cellId, cellUv);
}

fn procVoronoi3(p : vec3<f32>, jitter : f32) -> vec2<f32> {
  let jit = clamp(jitter, 0.0, 1.0);
  let n = floor(p);
  let f = fract(p);
  var d1 = 8.0;
  var d2 = 8.0;
  for (var z = -1; z <= 1; z = z + 1) {
    for (var y = -1; y <= 1; y = y + 1) {
      for (var x = -1; x <= 1; x = x + 1) {
        let g = vec3<f32>(f32(x), f32(y), f32(z));
        let rnd = procHash33(n + g);
        let o = vec3<f32>(0.5) + (rnd - vec3<f32>(0.5)) * jit;
        let r = g + o - f;
        let d = dot(r, r);
        if (d < d1) {
          d2 = d1;
          d1 = d;
        } else if (d < d2) {
          d2 = d;
        }
      }
    }
  }
  let s1 = sqrt(d1);
  let s2 = sqrt(d2);
  return vec2<f32>(s1, max(s2 - s1, 0.0));
}

// --- Tile Generator + Per-Tile Identity / Random Tilt Atoms ---

struct ProcTile {
  mask : f32,
  edge : f32,
  tileId : f32,
  localUv : vec2<f32>,
  random : vec3<f32>,
  tilt : f32,
};

// Staggered brick, plank, ashlar, or tile grid with exact periodic wrap, SDF bevel,
// per-tile random RGB triples, and per-tile random surface tilt height offset.
fn procTileGrid(
  uv : vec2<f32>,
  count : vec2<f32>,
  stagger : f32,
  gap : vec2<f32>,
  bevel : f32,
  seed : f32,
) -> ProcTile {
  let cnt = max(floor(count + vec2<f32>(0.5)), vec2<f32>(1.0));
  let rowRaw = floor(uv.y * cnt.y);
  let rowWrapped = rowRaw - floor(rowRaw / cnt.y) * cnt.y;
  let rowParity = rowWrapped - floor(rowWrapped * 0.5) * 2.0;
  let rowShift = rowParity * stagger;

  let sx = uv.x * cnt.x + rowShift;
  let sy = uv.y * cnt.y;
  let colWrapped = floor(sx) - floor(floor(sx) / cnt.x) * cnt.x;
  let cell = vec2<f32>(colWrapped, rowWrapped);
  let localUv = fract(vec2<f32>(sx, sy));

  let rnd = procHash23(cell + vec2<f32>(seed * 11.3, seed * 29.7));
  let tileId = procHash21(cell + vec2<f32>(seed * 5.71, seed * 41.9));

  let halfGap = clamp(gap * 0.5, vec2<f32>(0.0), vec2<f32>(0.45));
  let distToEdge = min(localUv, vec2<f32>(1.0) - localUv) - halfGap;
  let edge = min(distToEdge.x, distToEdge.y);
  let bev = max(bevel, 1e-4);
  let mask = smoothstep(0.0, bev, edge);

  let tiltAngle = rnd.z * 6.28318530718;
  let tiltDir = vec2<f32>(cos(tiltAngle), sin(tiltAngle));
  let tilt = dot(localUv - vec2<f32>(0.5), tiltDir) * (rnd.x * 2.0 - 1.0);

  return ProcTile(mask, max(edge, 0.0), tileId, localUv, rnd, tilt);
}

// Seamless 2:1 herringbone brick / parquet grid (cell count snapped to multiple of 4, >= 4).
fn procHerringboneGrid(
  uv : vec2<f32>,
  count : f32,
  gap : f32,
  bevel : f32,
  seed : f32,
) -> ProcTile {
  let c = max(floor(count * 0.25 + 0.5) * 4.0, 4.0);
  let p = uv * c;
  let i = floor(p);
  let f = fract(p);

  let diag = i.x + i.y;
  let s = diag - floor(diag * 0.25) * 4.0;

  var anchor = i;
  var localUv = f;
  if (s < 0.5) {
    anchor = i;
    localUv = vec2<f32>(f.x * 0.5, f.y);
  } else if (s < 1.5) {
    anchor = vec2<f32>(i.x - 1.0, i.y);
    localUv = vec2<f32>(f.x * 0.5 + 0.5, f.y);
  } else if (s < 2.5) {
    anchor = i;
    localUv = vec2<f32>(f.y * 0.5, f.x);
  } else {
    anchor = vec2<f32>(i.x, i.y - 1.0);
    localUv = vec2<f32>(f.y * 0.5 + 0.5, f.x);
  }

  let cell = procWrap2(anchor, vec2<f32>(c, c));
  let rnd = procHash23(cell + vec2<f32>(seed * 13.1, seed * 31.7));
  let tileId = procHash21(cell + vec2<f32>(seed * 7.3, seed * 53.1));

  let halfGap = clamp(gap * 0.5, 0.0, 0.22);
  let dx = min(localUv.x, 1.0 - localUv.x) * 2.0 - halfGap;
  let dy = min(localUv.y, 1.0 - localUv.y) - halfGap;
  let edge = min(dx, dy);
  let mask = smoothstep(0.0, max(bevel, 1e-4), edge);
  let tilt = (localUv.x - 0.5) * (rnd.x - 0.5) + (localUv.y - 0.5) * (rnd.y - 0.5);

  return ProcTile(mask, max(edge, 0.0), tileId, localUv, rnd, tilt);
}

// Seamless hexagonal mosaic / basalt column / scale grid.
fn procHexGrid(
  uv : vec2<f32>,
  count : vec2<f32>,
  gap : f32,
  bevel : f32,
  seed : f32,
) -> ProcTile {
  let cnt = max(floor(count + vec2<f32>(0.5)), vec2<f32>(2.0));
  let s = vec2<f32>(1.0, 1.7320508);
  let h = s * 0.5;
  let p = uv * vec2<f32>(cnt.x, cnt.y * 1.7320508);

  let a = p - floor(p / s) * s - h;
  let pb = p - h;
  let b = pb - floor(pb / s) * s - h;
  let useA = dot(a, a) < dot(b, b);
  let gv = select(b, a, useA);

  let center = p - gv;
  let idRaw = floor(center / h + vec2<f32>(0.5));
  let cell = procWrap2(idRaw, cnt * 2.0);
  let rnd = procHash23(cell + vec2<f32>(seed * 17.3, seed * 41.1));
  let tileId = procHash21(cell + vec2<f32>(seed * 9.7, seed * 61.3));

  let ag = abs(gv);
  let hexDist = max(dot(ag, normalize(s)), ag.x);
  let edge = (0.5 - clamp(gap * 0.5, 0.0, 0.25)) - hexDist;
  let mask = smoothstep(0.0, max(bevel, 1e-4), edge);
  let localUv = clamp(gv + vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let tilt = dot(gv, vec2<f32>(rnd.x - 0.5, rnd.y - 0.5));

  return ProcTile(mask, max(edge, 0.0), tileId, localUv, rnd, tilt);
}

// Seamless concentric wood grain + fine fiber streaks along UV.x (rings across UV.y).
fn procWoodGrain(uv : vec2<f32>, rings : f32, warp : f32, seed : f32) -> f32 {
  let w = procFbm2Tile(uv, vec2<f32>(2.0, 6.0), 4u, seed) * 2.0 - 1.0;
  let fine = procFbm2Tile(uv, vec2<f32>(4.0, 32.0), 3u, seed + 17.0);
  let coord = uv.y * max(rings, 1.0) + w * warp;
  let ring = 0.5 + 0.5 * sin(coord * 6.28318530718);
  let sharp = pow(ring, 0.65);
  return clamp(sharp * 0.78 + fine * 0.22, 0.0, 1.0);
}

// Seamless over/under warp-and-weft fabric / basket weave.
// Returns vec2(height [0..1], strandSelector [0=weft, 1=warp]).
fn procWeave(uv : vec2<f32>, count : vec2<f32>, tightness : f32) -> vec2<f32> {
  let cnt = max(floor(count + vec2<f32>(0.5)), vec2<f32>(2.0));
  let p = uv * cnt;
  let cell = floor(p);
  let f = fract(p);
  let checker = (cell.x + cell.y) - floor((cell.x + cell.y) * 0.5) * 2.0;
  let isWarp = checker < 0.5;

  let tight = clamp(tightness, 0.2, 0.98);
  let wx = smoothstep(0.0, 0.5 * (1.0 - tight), min(f.x, 1.0 - f.x));
  let wy = smoothstep(0.0, 0.5 * (1.0 - tight), min(f.y, 1.0 - f.y));
  let archX = sin(f.x * 3.14159265);
  let archY = sin(f.y * 3.14159265);

  let warpH = wx * (0.45 + 0.55 * archY);
  let weftH = wy * (0.45 + 0.55 * archX);
  let h = select(max(weftH, warpH * 0.45), max(warpH, weftH * 0.45), isWarp);
  return vec2<f32>(clamp(h, 0.0, 1.0), select(0.0, 1.0, isWarp));
}

// --- Domain Warp, Levels, Height Blend & Multi-Stop Linear Palettes ---

fn procWarpUv2(uv : vec2<f32>, period : vec2<f32>, strength : f32, seed : f32) -> vec2<f32> {
  let dx = procFbm2Tile(uv, period, 3u, seed) * 2.0 - 1.0;
  let dy = procFbm2Tile(uv + vec2<f32>(0.37, 0.61), period, 3u, seed + 41.0) * 2.0 - 1.0;
  return fract(uv + vec2<f32>(dx, dy) * strength);
}

fn procLevels(v : f32, inMin : f32, inMax : f32, gamma : f32) -> f32 {
  let t = clamp((v - inMin) / max(inMax - inMin, 1e-5), 0.0, 1.0);
  return pow(t, max(gamma, 1e-3));
}

// Physical height-based layer mask (returns blend factor [0..1] for layer B over layer A).
fn procHeightBlend(hA : f32, hB : f32, maskB : f32, contrast : f32) -> f32 {
  let depth = clamp(contrast, 0.01, 1.0);
  let a = hA + (1.0 - clamp(maskB, 0.0, 1.0));
  let b = hB + clamp(maskB, 0.0, 1.0);
  let ma = max(a, b) - depth;
  let wa = max(a - ma, 0.0);
  let wb = max(b - ma, 0.0);
  return wb / max(wa + wb, 1e-5);
}

fn procGradient3(t : f32, c0 : vec3<f32>, c1 : vec3<f32>, c2 : vec3<f32>, mid : f32) -> vec3<f32> {
  let m = clamp(mid, 0.05, 0.95);
  let x = clamp(t, 0.0, 1.0);
  let lo = mix(c0, c1, clamp(x / m, 0.0, 1.0));
  let hi = mix(c1, c2, clamp((x - m) / (1.0 - m), 0.0, 1.0));
  return select(hi, lo, x < m);
}

fn procGradient4(
  t : f32,
  c0 : vec3<f32>,
  c1 : vec3<f32>,
  c2 : vec3<f32>,
  c3 : vec3<f32>,
  t1 : f32,
  t2 : f32,
) -> vec3<f32> {
  let p1 = clamp(t1, 0.05, 0.9);
  let p2 = clamp(t2, p1 + 0.02, 0.96);
  let x = clamp(t, 0.0, 1.0);
  if (x < p1) {
    return mix(c0, c1, x / p1);
  }
  if (x < p2) {
    return mix(c1, c2, (x - p1) / (p2 - p1));
  }
  return mix(c2, c3, (x - p2) / (1.0 - p2));
}

// --- Class 1 World-Space Surface Modulators (`surfaceWgsl`) ---

// Large-scale world-space albedo multiplier (.x) and roughness delta (.y) to break tiling.
fn procMacroVariation(worldPos : vec3<f32>, scale : f32, strength : f32) -> vec2<f32> {
  let s = max(scale, 1e-4);
  let n1 = procFbm3(worldPos * s, 3u);
  let n2 = procNoise3(worldPos * (s * 0.37) + vec3<f32>(31.4, 17.2, 9.8));
  let v = (n1 * 0.65 + n2 * 0.35) * 2.0 - 1.0;
  let st = clamp(strength, 0.0, 1.0);
  return vec2<f32>(1.0 + v * 0.24 * st, -v * 0.16 * st);
}

// Porous waterline wetness: returns vec4(darkenedAlbedo.rgb, adjustedRoughness).
fn procWorldWetness(
  worldPos : vec3<f32>,
  waterY : f32,
  bandHeight : f32,
  baseColor : vec3<f32>,
  roughness : f32,
) -> vec4<f32> {
  let band = max(bandHeight, 0.02);
  let splash = (procFbm3(worldPos * 2.1, 3u) - 0.5) * band * 0.55;
  let wet = clamp(1.0 - (worldPos.y - waterY + splash) / band, 0.0, 1.0);
  let wetCurve = wet * wet * (3.0 - 2.0 * wet);
  let porousDark = pow(max(baseColor, vec3<f32>(1e-4)), vec3<f32>(1.65)) * 0.72;
  let outColor = mix(baseColor, porousDark, wetCurve * 0.85);
  let outRough = mix(roughness, min(roughness, 0.12), wetCurve);
  return vec4<f32>(outColor, outRough);
}

// Upward-facing world-space layer mask (moss, dust, snow) modulated by 3D noise.
fn procUpwardLayerMask(
  worldPos : vec3<f32>,
  normalWS : vec3<f32>,
  threshold : f32,
  sharpness : f32,
  noiseScale : f32,
) -> f32 {
  let n = procFbm3(worldPos * max(noiseScale, 0.05), 3u);
  let up = dot(normalize(normalWS), vec3<f32>(0.0, 1.0, 0.0));
  let span = max(0.02, 0.5 / max(sharpness, 0.5));
  return smoothstep(threshold - span, threshold + span, up + (n - 0.5) * 0.38);
}

