export const tau = 2 * Math.PI;
export const clamp = (x: number) => Math.max(0, Math.min(1, x));
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
export const fract = (x: number) => x - Math.floor(x);
const fade = (x: number) => x * x * (3 - 2 * x);
export const smooth = (a: number, b: number, x: number) => fade(clamp((x - a) / (b - a)));
export const encodeSrgb = (x: number) =>
  x <= 0.0031308 ? 12.92 * clamp(x) : 1.055 * clamp(x) ** (1 / 2.4) - 0.055;

export function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hash(x: number, y: number, z = 0) {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

// Optional periods are in lattice cells. Opposite edges share gradients and values.
function plane(x: number, y: number, k: number, dz: number, gradient: boolean, px = 0, py = 0) {
  const i = Math.floor(x),
    j = Math.floor(y),
    u = x - i,
    v = y - j;
  function corner(a: number, b: number) {
    const h = hash(px ? (((i + a) % px) + px) % px : i + a, py ? (((j + b) % py) + py) % py : j + b, k);
    if (!gradient) return h;
    const g = (h * 12) | 0;
    const s = g & 1 ? -1 : 1,
      t = g & 2 ? -1 : 1;
    return g < 4 ? s * (u - a) + t * (v - b) : (g < 8 ? s * (u - a) : s * (v - b)) + t * dz;
  }
  return mix(
    mix(corner(0, 0), corner(1, 0), fade(u)),
    mix(corner(0, 1), corner(1, 1), fade(u)),
    fade(v),
  );
}
export const value2 = (x: number, y: number, px = 0, py = 0) => plane(x, y, 0, 0, false, px, py);
export const gradient2 = (x: number, y: number) => plane(x, y, 0, 0, true);
function volume(x: number, y: number, z: number, gradient: boolean) {
  const k = Math.floor(z),
    w = z - k;
  return mix(plane(x, y, k, w, gradient), plane(x, y, k + 1, w - 1, gradient), fade(w));
}
export const value3 = (x: number, y: number, z: number) => volume(x, y, z, false);
export const gradient3 = (x: number, y: number, z: number) => volume(x, y, z, true);

function fractal(x: number, y: number, z: number | undefined, n: number, ridge: boolean) {
  let sum = 0,
    weight = 1,
    amp = 1,
    total = 0;
  for (let i = 0; i < n; i++) {
    const g = z === undefined ? gradient2(x, y) : gradient3(x, y, z);
    const signal = ridge ? (1 - Math.abs(g)) ** 2 * weight : g;
    sum += amp * signal;
    weight = clamp(signal * 1.85);
    total += amp;
    amp *= 0.51;
    x = x * 2.03 + 33.7;
    y = y * 2.03 - 9.6;
    if (z !== undefined) z = 2.03 * z + 19.2;
  }
  return sum / total;
}
export const fbm2 = (x: number, y: number, n = 5) => fractal(x, y, undefined, n, false);
export const fbm3 = (x: number, y: number, z: number, n = 5) => fractal(x, y, z, n, false);
export const ridged2 = (x: number, y: number, n = 5) => fractal(x, y, undefined, n, true);
export const ridged3 = (x: number, y: number, z: number, n = 5) => fractal(x, y, z, n, true);

export function buildNormalMap(height: Float32Array, size: number, strength: number) {
  const data = new Float32Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const dx =
        (height[y * size + ((x + size - 1) % size)] - height[y * size + ((x + 1) % size)]) * strength;
      const dy =
        (height[((y + size - 1) % size) * size + x] - height[((y + 1) % size) * size + x]) * strength;
      const k = 0.5 / Math.sqrt(1 + dx * dx + dy * dy);
      data[4 * i] = 0.5 + k * dx;
      data[4 * i + 1] = 0.5 + k * dy;
      data[4 * i + 2] = 0.5 + k;
      data[4 * i + 3] = 1;
    }
  return data;
}
