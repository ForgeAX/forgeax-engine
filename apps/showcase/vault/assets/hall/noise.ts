// Deterministic lattice noise. Pure functions of (position, seed): safe in Pack builds,
// Workers and gameplay, and identical in each so placement can re-derive terrain facts.

export function hash2(x: number, y: number, seed = 0): number {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(seed | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);

/** Gradient noise in about [-1, 1]; `period` > 0 makes it tile every `period` lattice cells. */
const TAU = Math.PI * 2;
const COS_LUT_SIZE = 4096;
const COS_LUT_MASK = COS_LUT_SIZE - 1;
const COS_LUT = new Float64Array(COS_LUT_SIZE);
const SIN_LUT = new Float64Array(COS_LUT_SIZE);
for (let i = 0; i < COS_LUT_SIZE; i++) {
  const angle = (i / COS_LUT_SIZE) * TAU;
  COS_LUT[i] = Math.cos(angle);
  SIN_LUT[i] = Math.sin(angle);
}

function hashIndex(x: number, y: number, seed: number): number {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(seed | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 20) & COS_LUT_MASK;
}

export function gradient2(x: number, y: number, seed = 0, period = 0): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const fx1 = fx - 1;
  const fy1 = fy - 1;
  let x0 = ix;
  let x1 = ix + 1;
  let y0 = iy;
  let y1 = iy + 1;
  if (period > 0) {
    x0 = ((x0 % period) + period) % period;
    x1 = ((x1 % period) + period) % period;
    y0 = ((y0 % period) + period) % period;
    y1 = ((y1 % period) + period) % period;
  }
  const h00 = hashIndex(x0, y0, seed);
  const h10 = hashIndex(x1, y0, seed);
  const h01 = hashIndex(x0, y1, seed);
  const h11 = hashIndex(x1, y1, seed);
  const c00 = (COS_LUT[h00] ?? 0) * fx + (SIN_LUT[h00] ?? 0) * fy;
  const c10 = (COS_LUT[h10] ?? 0) * fx1 + (SIN_LUT[h10] ?? 0) * fy;
  const c01 = (COS_LUT[h01] ?? 0) * fx + (SIN_LUT[h01] ?? 0) * fy1;
  const c11 = (COS_LUT[h11] ?? 0) * fx1 + (SIN_LUT[h11] ?? 0) * fy1;
  const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const a = c00 + (c10 - c00) * u;
  const b = c01 + (c11 - c01) * u;
  return (a + (b - a) * v) * 1.4142;
}

/** Fractal sum in about [-1, 1]. With `period`, octave k tiles every `period * 2^k` cells. */
export function fbm2(x: number, y: number, octaves: number, seed = 0, period = 0, gain = 0.5): number {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let f = 1;
  for (let o = 0; o < octaves; o++) {
    sum += amp * gradient2(x * f, y * f, seed + o * 131, period * f);
    norm += amp;
    amp *= gain;
    f *= 2;
  }
  return sum / norm;
}

/** Ridged multifractal in [0, 1]: sharp crests, broad valleys. */
export function ridged2(x: number, y: number, octaves: number, seed = 0, period = 0): number {
  let sum = 0;
  let amp = 0.5;
  let f = 1;
  let prev = 1;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    let n = 1 - Math.abs(gradient2(x * f, y * f, seed + o * 177, period * f));
    n *= n;
    sum += n * amp * prev;
    norm += amp;
    prev = n;
    amp *= 0.5;
    f *= 2;
  }
  return sum / norm;
}

/** Cellular (Worley) F1 distance in [0, ~1] and the id of the nearest cell. */
export function worley2(x: number, y: number, seed = 0, period = 0): { d: number; id: number; edge: number } {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const wrap = (i: number) => (period > 0 ? ((i % period) + period) % period : i);
  let d1 = 9;
  let d2 = 9;
  let id = 0;
  for (let j = -1; j <= 1; j++)
    for (let i = -1; i <= 1; i++) {
      const cx = ix + i;
      const cy = iy + j;
      const px = cx + hash2(wrap(cx), wrap(cy), seed);
      const py = cy + hash2(wrap(cx), wrap(cy), seed + 57);
      const d = Math.hypot(px - x, py - y);
      if (d < d1) {
        d2 = d1;
        d1 = d;
        id = hash2(wrap(cx), wrap(cy), seed + 911);
      } else if (d < d2) d2 = d;
    }
  return { d: d1, id, edge: d2 - d1 };
}

export const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
export const smoothstep = (a: number, b: number, v: number) => {
  const t = clamp01((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
