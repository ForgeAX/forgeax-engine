// Exact SMAA v2.8 / UE 5.9 precomputed lookup textures:
//   - AreaTex (160 x 560 RG8, rg8unorm):
//       Left  half x in [0..79]:   5x5 orthogonal crossing patterns x 16x16 sqrt-compressed distances x 7 subpixel offset rows
//       Right half x in [80..159]: 4x4 diagonal crossing patterns x 20x20 linear distances x 7 diagonal subpixel offset rows
//   - SearchTex (64 x 16 R8, r8unorm):
//       Packed vertically-flipped 66x33 pseudo-Gather4 search-length table (0 / 127 / 254 -> 0 / 1 / 2 via 255/127 scale).
// Adapted from SMAA v2.8 (MIT license; see packages/shader/NOTICE).

export { SMAA_BLEND_PASS_WGSL, SMAA_EDGES_WGSL, SMAA_WEIGHTS_WGSL } from '@forgeax/engine-shader';

export const SMAA_AREA_WIDTH = 160;
export const SMAA_AREA_HEIGHT = 560;
export const SMAA_AREATEX_MAX_DISTANCE = 16;
export const SMAA_AREATEX_MAX_DISTANCE_DIAG = 20;
export const SMAA_AREATEX_SUBTEX_HEIGHT = 80;
export const SMAA_SUBSAMPLE_COUNT = 7;

export const SMAA_SEARCH_WIDTH = 64;
export const SMAA_SEARCH_HEIGHT = 16;

const SUBSAMPLE_OFFSETS_ORTHO: readonly number[] = [0.0, -0.25, 0.25, -0.125, 0.125, -0.375, 0.375];

const SUBSAMPLE_OFFSETS_DIAG: readonly (readonly [number, number])[] = [
  [0.0, 0.0],
  [-0.25, 0.25],
  [0.25, -0.25],
  [0.125, -0.125],
  [-0.125, 0.125],
  [0.0, 0.0],
  [0.0, 0.0],
];

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

/**
 * Integrates the signed trapezoid between segment `p1 -> p2` and `y = 0` over pixel `[x, x + 1]`.
 * Returns `[negativeArea, positiveArea]` mapping directly to AreaTex `[R (bottom), G (top)]`.
 */
function areaOrthoSegment(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x: number,
): readonly [number, number] {
  const xa = Math.max(x, x1);
  const xb = Math.min(x + 1.0, x2);
  if (xb <= xa || x2 <= x1) return [0, 0];
  const slope = (y2 - y1) / (x2 - x1);
  const ya = y1 + slope * (xa - x1);
  const yb = y1 + slope * (xb - x1);
  const dx = xb - xa;
  if ((ya < 0 && yb > 0) || (ya > 0 && yb < 0)) {
    const t = -ya / (yb - ya);
    const a1 = 0.5 * (dx * t) * ya;
    const a2 = 0.5 * (dx * (1 - t)) * yb;
    return [(a1 < 0 ? -a1 : 0) + (a2 < 0 ? -a2 : 0), (a1 > 0 ? a1 : 0) + (a2 > 0 ? a2 : 0)];
  }
  const a = 0.5 * dx * (ya + yb);
  return a < 0 ? [-a, 0] : [0, a];
}

function computeSmaaOrthoAreaUpper(
  p2: number,
  d: number,
  left: number,
  offset: number,
  o1: number,
  o2: number,
): readonly [number, number] {
  if (p2 === 0) return areaOrthoSegment(0, o1, d * 0.5, offset, left);
  if (p2 === 1) {
    const a = areaOrthoSegment(0, o1, d * 0.5, offset, left);
    const b = areaOrthoSegment(d * 0.5, offset, d, o1, left);
    return [a[0] + b[0], a[1] + b[1]];
  }
  if (p2 === 3 || p2 === 4) return areaOrthoSegment(0, o1, d, o2, left);
  return [0, 0];
}

function computeSmaaOrthoAreaLower(
  p2: number,
  d: number,
  left: number,
  offset: number,
  o1: number,
  o2: number,
): readonly [number, number] {
  if (p2 === 0) return areaOrthoSegment(0, o2, d * 0.5, offset, left);
  if (p2 === 1 || p2 === 4) return areaOrthoSegment(0, o2, d, o1, left);
  if (p2 === 3) {
    const a = areaOrthoSegment(0, o2, d * 0.5, offset, left);
    const b = areaOrthoSegment(d * 0.5, offset, d, o2, left);
    return [a[0] + b[0], a[1] + b[1]];
  }
  return [0, 0];
}

/**
 * Exact SMAA v2.8 orthogonal crossing-pattern area for pattern `(p1, p2) in {0,1,3,4}^2`,
 * distances `(left, right)`, and subpixel offset.
 */
export function computeSmaaOrthoArea(
  p1: number,
  p2: number,
  left: number,
  right: number,
  offset = 0,
): readonly [number, number] {
  const d = left + right + 1;
  const o1 = 0.5 + offset;
  const o2 = -0.5 + offset;

  if (p1 === 0) {
    if (p2 === 1) return areaOrthoSegment(d * 0.5, offset, d, o1, left);
    if (p2 === 3) return areaOrthoSegment(d * 0.5, offset, d, o2, left);
    return [0, 0];
  }
  if (p1 === 1) return computeSmaaOrthoAreaUpper(p2, d, left, offset, o1, o2);
  if (p1 === 3) return computeSmaaOrthoAreaLower(p2, d, left, offset, o1, o2);
  if (p1 === 4) {
    if (p2 === 1) return areaOrthoSegment(0, o2, d, o1, left);
    if (p2 === 3) return areaOrthoSegment(0, o1, d, o2, left);
  }
  return [0, 0];
}

/**
 * Exact closed-form integral `∫_0^1 clamp(a + (b - a) t, 0, 1) dt`:
 * area of unit square `[0, 1]^2` strictly below the line segment from `(0, a)` to `(1, b)`.
 */
function unitSquareAreaBelowLine(a: number, b: number): number {
  const diff = b - a;
  if (Math.abs(diff) < 1e-12) return clamp01(a);
  const lo = a < b ? a : b;
  const hi = a < b ? b : a;
  if (hi <= 0) return 0;
  if (lo >= 1) return 1;
  const span = hi - lo;
  const t0 = lo < 0 ? -lo / span : 0;
  const t1 = hi > 1 ? (1 - lo) / span : 1;
  const y0 = lo < 0 ? 0 : lo;
  const y1 = hi > 1 ? 1 : hi;
  return 0.5 * (y0 + y1) * (t1 - t0) + (1 - t1);
}

/**
 * Exact SMAA v2.8 diagonal crossing-pattern area for pattern `(e1, e2) in {0,1,2,3}^2`,
 * linear distances `(left, right) in [0..19]^2`, and diagonal subpixel offset `(ox, oy)`.
 *
 * In rotated diagonal coordinates `(u, v)`:
 *   - Pixel `Bot_k = [k, k+1] x [k-1, k]` gets `R` (area ABOVE the reconstructed diagonal line)
 *   - Pixel `Top_k = [k, k+1] x [k, k+1]` gets `G` (area BELOW the reconstructed diagonal line)
 */
export function computeSmaaDiagArea(
  e1: number,
  e2: number,
  left: number,
  right: number,
  offsetX = 0,
  offsetY = 0,
): readonly [number, number] {
  const d = left + right + 1;
  const yStart = e1 === 1 ? -1.0 : e1 === 2 ? 0.0 : -0.5;
  const yEnd = e2 === 1 ? 0.0 : e2 === 2 ? -1.0 : -0.5;

  // Line passes through (0 + offsetX, yStart + offsetY) and (d + offsetX, d + yEnd + offsetY):
  //   v(u) = (yStart + offsetY) + slope * (u - offsetX)
  const slope = (d + yEnd - yStart) / d;
  const vAtLeft = yStart + offsetY + slope * (left - offsetX);
  const vAtRight = vAtLeft + slope;

  // Bot_k covers v in [left - 1, left]: R = area above line inside Bot_k = 1 - areaBelow
  const botBelow = unitSquareAreaBelowLine(vAtLeft - (left - 1), vAtRight - (left - 1));
  const areaR = clamp01(1.0 - botBelow);

  // Top_k covers v in [left, left + 1]: G = area below line inside Top_k
  const areaG = clamp01(unitSquareAreaBelowLine(vAtLeft - left, vAtRight - left));

  return [areaR, areaG];
}

function buildSmaaAreaTex(): Uint8Array {
  const data = new Uint8Array(SMAA_AREA_WIDTH * SMAA_AREA_HEIGHT * 2);

  for (let sub = 0; sub < SMAA_SUBSAMPLE_COUNT; sub++) {
    const rowBaseY = sub * SMAA_AREATEX_SUBTEX_HEIGHT;
    const orthoOffset = SUBSAMPLE_OFFSETS_ORTHO[sub] ?? 0;

    // Left half (x in [0..79]): 5x5 orthogonal patterns x 16x16 quadratic distances
    for (let p2 = 0; p2 < 5; p2++) {
      for (let p1 = 0; p1 < 5; p1++) {
        for (let iy = 0; iy < SMAA_AREATEX_MAX_DISTANCE; iy++) {
          const right = iy * iy;
          for (let ix = 0; ix < SMAA_AREATEX_MAX_DISTANCE; ix++) {
            const left = ix * ix;
            const [r, g] = computeSmaaOrthoArea(p1, p2, left, right, orthoOffset);
            const tx = p1 * SMAA_AREATEX_MAX_DISTANCE + ix;
            const ty = rowBaseY + p2 * SMAA_AREATEX_MAX_DISTANCE + iy;
            const idx = (ty * SMAA_AREA_WIDTH + tx) * 2;
            data[idx] = Math.floor(clamp01(r) * 255);
            data[idx + 1] = Math.floor(clamp01(g) * 255);
          }
        }
      }
    }

    // Right half (x in [80..159]): 4x4 diagonal patterns x 20x20 linear distances
    const diagOffset = SUBSAMPLE_OFFSETS_DIAG[sub] ?? [0, 0];
    for (let e2 = 0; e2 < 4; e2++) {
      for (let e1 = 0; e1 < 4; e1++) {
        for (let right = 0; right < SMAA_AREATEX_MAX_DISTANCE_DIAG; right++) {
          for (let left = 0; left < SMAA_AREATEX_MAX_DISTANCE_DIAG; left++) {
            const [r, g] = computeSmaaDiagArea(e1, e2, left, right, diagOffset[0], diagOffset[1]);
            const tx = 80 + e1 * SMAA_AREATEX_MAX_DISTANCE_DIAG + left;
            const ty = rowBaseY + e2 * SMAA_AREATEX_MAX_DISTANCE_DIAG + right;
            const idx = (ty * SMAA_AREA_WIDTH + tx) * 2;
            data[idx] = Math.floor(clamp01(r) * 255);
            data[idx + 1] = Math.floor(clamp01(g) * 255);
          }
        }
      }
    }
  }

  return data;
}

/**
 * Builds the exact packed SMAA v2.8 / UE 5.9 SearchTex (64x16 R8, r8unorm).
 * Encodes 0/1/2 step adjustments as 0/127/254 so `SMAASearchLength * (255 / 127)`
 * recovers exact `{0.0, 1.0, 2.0}` values.
 */
function buildSmaaSearchTex(): Uint8Array {
  const data = new Uint8Array(SMAA_SEARCH_WIDTH * SMAA_SEARCH_HEIGHT);

  for (let rb = 0; rb < 16; rb++) {
    const ra = (rb >> 0) & 1;
    const rB = (rb >> 1) & 1;
    const rc = (rb >> 2) & 1;
    const rd = (rb >> 3) & 1;
    const rx = ra * 1 + rB * 3 + rc * 7 + rd * 21;

    for (let gb = 0; gb < 16; gb++) {
      const ga = (gb >> 0) & 1;
      const gB = (gb >> 1) & 1;
      const gc = (gb >> 2) & 1;
      const gd = (gb >> 3) & 1;
      const gy = ga * 1 + gB * 3 + gc * 7 + gd * 21;
      const ty = 32 - gy;
      if (ty < 0 || ty >= SMAA_SEARCH_HEIGHT) continue;

      // Left / Up half (offset = 0.0, tx in [0..32])
      let deltaLeft = 0;
      if (gd === 1) {
        deltaLeft = gc === 1 && rd === 0 && rB === 0 ? 2 : 1;
      }
      if (rx < SMAA_SEARCH_WIDTH) {
        data[ty * SMAA_SEARCH_WIDTH + rx] = deltaLeft * 127;
      }

      // Right / Down half (offset = 0.5, tx in [33..63])
      let deltaRight = 0;
      if (gd === 1 && rd === 0 && rB === 0) {
        deltaRight = gc === 1 && rc === 0 && ra === 0 ? 2 : 1;
      }
      const txRight = 33 + rx;
      if (txRight < SMAA_SEARCH_WIDTH) {
        data[ty * SMAA_SEARCH_WIDTH + txRight] = deltaRight * 127;
      }
    }
  }

  return data;
}

let cachedLut: { readonly area: Uint8Array; readonly search: Uint8Array } | undefined;

export function buildSmaaLookupData(): { readonly area: Uint8Array; readonly search: Uint8Array } {
  cachedLut ??= {
    area: buildSmaaAreaTex(),
    search: buildSmaaSearchTex(),
  };
  return cachedLut;
}
