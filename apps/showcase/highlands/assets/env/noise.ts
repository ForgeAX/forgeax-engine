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
export function gradient2(x: number, y: number, seed = 0, period = 0): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const wrap = (i: number) => (period > 0 ? ((i % period) + period) % period : i);
  const corner = (cx: number, cy: number) => {
    const a = hash2(wrap(ix + cx), wrap(iy + cy), seed) * Math.PI * 2;
    return Math.cos(a) * (fx - cx) + Math.sin(a) * (fy - cy);
  };
  const u = fade(fx);
  const v = fade(fy);
  const a = corner(0, 0) + (corner(1, 0) - corner(0, 0)) * u;
  const b = corner(0, 1) + (corner(1, 1) - corner(0, 1)) * u;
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

// ---- fast variants ------------------------------------------------------------------------
// The same lattice gradient noise without the period, with gradients from a table of 4096
// directions and no closures: about five times faster, for large grids such as the far range.
// Values differ from `gradient2` by under 0.2%; callers that must match terrain facts keep
// the exact functions.
const GRAD_STEPS = 4096;
const GRAD_X = Float64Array.from({ length: GRAD_STEPS }, (_, i) => Math.cos((i / GRAD_STEPS) * Math.PI * 2));
const GRAD_Y = Float64Array.from({ length: GRAD_STEPS }, (_, i) => Math.sin((i / GRAD_STEPS) * Math.PI * 2));

function gradIndex(x: number, y: number, seed: number): number {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(seed | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 20) & (GRAD_STEPS - 1);
}

/** `gradient2` without a period, table gradients. */
export function gradient2f(x: number, y: number, seed = 0): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const g00 = gradIndex(ix, iy, seed);
  const g10 = gradIndex(ix + 1, iy, seed);
  const g01 = gradIndex(ix, iy + 1, seed);
  const g11 = gradIndex(ix + 1, iy + 1, seed);
  const c00 = (GRAD_X[g00] as number) * fx + (GRAD_Y[g00] as number) * fy;
  const c10 = (GRAD_X[g10] as number) * (fx - 1) + (GRAD_Y[g10] as number) * fy;
  const c01 = (GRAD_X[g01] as number) * fx + (GRAD_Y[g01] as number) * (fy - 1);
  const c11 = (GRAD_X[g11] as number) * (fx - 1) + (GRAD_Y[g11] as number) * (fy - 1);
  const u = fade(fx);
  const v = fade(fy);
  const a = c00 + (c10 - c00) * u;
  const b = c01 + (c11 - c01) * u;
  return (a + (b - a) * v) * 1.4142;
}

/** `fbm2` without a period, on `gradient2f`. */
export function fbm2f(x: number, y: number, octaves: number, seed = 0, gain = 0.5): number {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let f = 1;
  for (let o = 0; o < octaves; o++) {
    sum += amp * gradient2f(x * f, y * f, seed + o * 131);
    norm += amp;
    amp *= gain;
    f *= 2;
  }
  return sum / norm;
}

/** `ridged2` without a period, on `gradient2f`. */
export function ridged2f(x: number, y: number, octaves: number, seed = 0): number {
  let sum = 0;
  let amp = 0.5;
  let f = 1;
  let prev = 1;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    let n = 1 - Math.abs(gradient2f(x * f, y * f, seed + o * 177));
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
