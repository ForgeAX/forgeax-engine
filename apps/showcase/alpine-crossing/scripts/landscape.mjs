// Metres, Y up, the track runs along the X axis. The lake is at zero.
export const { abs, sqrt, sin, cos, PI, max, min, pow, exp, floor, hypot } = Math;
export const clamp = (x, a = 0, b = 1) => min(b, max(a, x));
export const mix = (a, b, t) => a + (b - a) * t;
export const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
export function randomSeries(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}
function hash(x, z) {
  let k = Math.imul(x, 0x3bdf1877) ^ Math.imul(z, 0x6e919d57);
  k = Math.imul(k ^ (k >>> 16), 0x7feb352d);
  k = Math.imul(k ^ (k >>> 15), 0x846ca68b);
  return ((k ^ (k >>> 16)) >>> 0) / 2147483648 - 1;
}
export function noise(x, z) {
  const i = floor(x),
    j = floor(z);
  const a = smooth(0, 1, x - i),
    b = smooth(0, 1, z - j);
  return mix(mix(hash(i, j), hash(i + 1, j), a), mix(hash(i, j + 1), hash(i + 1, j + 1), a), b);
}
export function fb(x, z, n = 6) {
  let t = 0,
    scale = 0.56;
  for (let i = 0; i < n; i++) {
    t += noise(x, z) * scale;
    const a = x * 1.616 + z * 1.219;
    z = z * 1.616 - x * 1.219 + 11.2;
    x = a + 5.62;
    scale *= 0.52;
  }
  return t;
}
const bump = (x, z) => exp(-(x * x + z * z));
export const railZ = (x) => 7 - 0.0013 * x * x;
export const railY = 47;
export function land(x, z) {
  const far = smooth(320, 980, hypot(x, z));
  const shoreX = abs(x + 22 * sin(z * 0.013) + 35 * sin(z * 0.004)) - (112 + 40 * sin(-z * 0.009));
  const ridge = fb(x * 0.007, z * 0.006, 5);
  const ridge2 = fb(x * 0.031 + 22, z * 0.028, 5);
  const cove = bump((x - 108) / 108, (z + 180) / 114);
  const head = bump((x + 146) / 76, (z - 82) / 66);
  const prom = bump((x - 160) / 87, (z - 127) / 80);
  const hill = bump((x - 226) / 100, (z + 43) / 91) + bump((x + 210) / 95, (z + 21) / 96);
  const inlet = shoreX + ridge * 32 + ridge2 * 13;
  let h = -21 + max(-5, 0.39 * inlet + 11) * smooth(-50, 120, inlet);
  h += ridge * 43 * smooth(-26, 78, shoreX) + ridge2 * 13 + hill * 70 + head * 48 + prom * 51;
  h += smooth(-85, 155, -z) * cove * 34;
  const village = 12.4 + 0.18 * (x - 106) - 0.041 * (z + 185) + ridge2 * 2 + ridge * 4;
  h = mix(h, village, smooth(0.18, 0.68, cove) * 0.97);
  h = max(h, -14 + 20 * bump((x + 52) / 73, (z + 278) / 64) + 4 * ridge2);
  const line = smooth(118, 189, abs(x));
  h += smooth(85, 0, abs(z - railZ(x))) * line * max(0, 46 - h);
  h = mix(h, 46.6, line * smooth(17, 4, abs(z - railZ(x))) * smooth(275, 204, abs(x)));
  h = mix(
    h,
    min(h, -4 + max(0, abs(x) - 113) * 0.97),
    smooth(34, 5, abs(z - railZ(x))) * smooth(151, 120, abs(x)),
  );
  // At the edge of the nonuniform grid a cell spans 32 m in one axis
  // and only 1.6 m in the other. Filter both axes at the coarser spacing.
  const dx = x + 105 * fb(x / 700, z / 700, 3);
  const dz = z + 84 * fb(z / 700, dx / 700, 3);
  const m = (cx, cz, top, rx, rz) => top * (1 - hypot((dx - cx) / rx, (dz - cz) / rz));
  const mounts = max(
    m(-1580, -1200, 1090, 1640, 1340),
    m(-310, -1600, 675, 895, 1060),
    m(710, -1870, 895, 1460, 1200),
    m(1060, -2020, 765, 1100, 1050),
    m(1470, -1300, 584, 880, 800),
    m(1830, -430, 766, 1380, 1000),
    m(-1100, 1050, 624, 1130, 1110),
    m(1310, 1370, 727, 1780, 1570),
    235 + 142 * fb(dx / 550, dz / 490, 4),
  );
  const spacing = max(0, (max(abs(x), abs(z)) - 192) / 304) ** (2 / 3) * 7.6 + 1.6;
  // A few coherent spurs define the silhouette. Fine breakup belongs to
  // the rock and snow atlas, not to narrow columns of displaced vertices.
  let u = (dx + dz * 0.36) / 335;
  let v = (dz - dx * 0.24) / 400;
  let e = 0;
  for (let octave = 0; octave < 5; octave++) {
    const weight = 1 - smooth(0.14, 0.5, (spacing * 2 ** octave) / 335);
    if (weight <= 0) break;
    const fold = noise(u, v);
    e += 125 * 0.43 ** octave * weight * (0.31 - sqrt(fold * fold + 0.005));
    const next = u * 1.66 + v * 1.115;
    v = v * 1.66 - u * 1.115 + 4.51;
    u = next + 9.74;
  }
  const foothill = 70 * fb(x / 215, z / 228, 3);
  const border = smooth(330, 1150, hypot(x, z + 35));
  const mountain = max(mounts, smooth(0, 2000, abs(x)) * 410) + e + foothill;
  return mix(h, mountain, border) + far * (1 - border) * ridge2 * 6;
}
export function grid(w, h, sample) {
  const n = (w + 1) * (h + 1),
    positions = new Float32Array(n * 3),
    uvs = new Float32Array(n * 2);
  const normals = new Float32Array(n * 3),
    indices = new Uint32Array(w * h * 6);
  let count = 0;
  function tri(a, b, c) {
    indices[count++] = a;
    indices[count++] = b;
    indices[count++] = c;
    const A = a * 3,
      B = b * 3,
      C = c * 3;
    const x = positions[B] - positions[A],
      y = positions[B + 1] - positions[A + 1],
      z = positions[B + 2] - positions[A + 2];
    const u = positions[C] - positions[A],
      v = positions[C + 1] - positions[A + 1],
      s = positions[C + 2] - positions[A + 2];
    for (const k of [A, B, C]) {
      normals[k] += y * s - z * v;
      normals[k + 1] += z * u - x * s;
      normals[k + 2] += x * v - y * u;
    }
  }
  for (let j = 0; j <= h; j++)
    for (let i = 0; i <= w; i++) {
      const id = i + j * (w + 1),
        u = i / w,
        v = j / h;
      const p = sample(u, v);
      positions.set(p.slice(0, 3), id * 3);
      uvs[id * 2] = p[3] ?? u;
      uvs[id * 2 + 1] = p[4] ?? v;
      if (i * j) {
        const a = id - w - 2,
          b = id - w - 1,
          c = id - 1,
          d = id;
        if ((i ^ j) & 1) {
          tri(a, c, d);
          tri(a, d, b);
        } else {
          tri(a, c, b);
          tri(b, c, d);
        }
      }
    }
  for (let i = 0; i < n * 3; i += 3) {
    const l = 1 / max(1e-12, hypot(normals[i], normals[i + 1], normals[i + 2]));
    normals[i] *= l;
    normals[i + 1] *= l;
    normals[i + 2] *= l;
  }
  return { positions, normals, uvs, indices };
}
const expand = (t) => Math.sign(t) * (abs(t) * 192 + max(0, abs(t) - 1) ** 3 * 304);
// Project each trunk onto the actual triangle of the authored ground.
// The coarse far grid can differ by metres from the continuous height field.
const coords = Array.from({ length: 721 }, (_, i) => expand((i - 360) / 120));
function cell(x) {
  let left = 0,
    right = coords.length - 1;
  while (right - left > 1) {
    const mid = (left + right) >> 1;
    if (coords[mid] <= x) left = mid;
    else right = mid;
  }
  return [left, (x - coords[left]) / (coords[right] - coords[left])];
}
export function triangleHeight(x, z) {
  const [i, u] = cell(x),
    [j, v] = cell(z);
  const a = land(coords[i], coords[j]),
    b = land(coords[i + 1], coords[j]),
    c = land(coords[i], coords[j + 1]),
    d = land(coords[i + 1], coords[j + 1]);
  if ((i ^ j) & 1)
    return v >= u ? a * (1 - v) + c * (v - u) + d * u : a * (1 - u) + b * (u - v) + d * v;
  return u + v <= 1 ? a * (1 - u - v) + b * u + c * v : b * (1 - v) + c * (1 - u) + d * (u + v - 1);
}
export function ground(i, j) {
  const x0 = expand(i),
    z0 = expand(j);
  const dx = expand(i + 1) - x0,
    dz = expand(j + 1) - z0;
  const g = grid(120, 120, (u, v) => {
    const x = expand(i + u),
      z = expand(j + v);
    return [x, land(x, z), z, (x - x0) / dx, (z - z0) / dz];
  });
  return g;
}
export function crag(seed) {
  const cube = (v, q) => Math.sign(v) * pow(abs(v), q);
  const k = 19 + seed * 5.8;
  const w = [1.06, 1.61, 0.85, 1.2][seed];
  const h = [1.46, 0.84, 2.17, 1.05][seed];
  // Orient dv x du away from the rock and keep seam vertices bit-identical.
  return grid(232, 132, (u, v) => {
    const angle = (u === 1 ? 0 : u) * 2 * PI;
    const lat = (v - 0.5) * PI * 0.998;
    const c = cube(cos(lat), 0.58),
      y = cube(sin(lat), 0.66);
    const x = c * cube(cos(angle), 0.59),
      z = c * cube(sin(angle), 0.59);
    const warp = fb(x * 1.3 - y * 0.26 + k, z * 1.21 + y * 0.84, 5);
    const ridge = fb((x + z * 1.2) * 2.48 + y * 0.13 + k, y * 0.69 + x * 0.27, 7);
    const rift = abs(noise((x - z * 0.8) * 3 + k + y * 0.4, y * 0.5 + z * 0.5));
    const bed = sin(y * 29 + x * 5 - z * 2 + warp * 3);
    const scl =
      1 +
      warp * 0.22 +
      ridge * 0.18 -
      0.073 * exp(-rift * 19) +
      bed * 0.014 +
      0.012 * noise(23 * x + 7 * y, 27 * z - 13 * y);
    if (seed > 0) {
      const r = 1 + 0.62 * (scl - 1);
      return [r * (w * x + 0.23 * y), r * h * y, r * (z + 0.1 * y), u, v];
    }
    return [
      w * x * scl + 0.21 * y + 0.12 * warp,
      h * (y + warp * 0.11 + ridge * 0.066),
      z * scl + 0.11 * y,
      u,
      v,
    ];
  });
}
export function arch() {
  const t = grid(234, 104, (u, v) => {
    const a = PI * u,
      x = 12.65 * cos(a),
      y = 12.65 * sin(a);
    const z = 7.35 * (v - 0.5);
    const r =
      0.063 * fb(x * 2.3 + z, y * 1.7 + z * 1.5, 4) +
      0.041 * sin(floor(u * 35) * 8.724) +
      0.024 * sin(floor(v * 10) * 2);
    return [x + r * cos(a), y + r * sin(a), z, u * 8, v * 1.52];
  });
  return t;
}
export const roster = [
  ...Array.from({ length: 24 }, (_, n) => `land_${(n % 6) - 3}_${floor(n / 6) - 3}`),
  'land_-3_1',
  'land_-2_1',
  'land_-1_1',
  'land_0_1',
  'land_1_1',
  'land_2_1',
  'land_-3_2',
  'land_-2_2',
  'land_-1_2',
  'land_0_2',
  'land_1_2',
  'land_2_2',
  'rock_0',
  'rock_1',
  'rock_2',
  'rock_3',
  'arch',
];
export function shape(key) {
  const [kind, i, j] = key.split('_');
  if (kind === 'rock') return crag(+i);
  if (kind === 'land') return ground(+i, +j);
  return arch();
}
