import { ok, type Result, type TerrainError } from '@forgeax/engine-types';
import { terrainFailure } from './validation.js';

/**
 * Elevation and surface-slope rule for one Terrain splat layer.
 *
 * Slope is measured as `1 - normal.y` in `[0, 1]`, where `0` is perfectly flat
 * horizontal ground and `1` is a vertical cliff face.
 */
export interface TerrainSlopeHeightRule {
  /** Minimum world height (m) where this layer reaches full elevation weight. Default `-Infinity`. */
  readonly minHeight?: number;
  /** Maximum world height (m) where this layer retains full elevation weight. Default `Infinity`. */
  readonly maxHeight?: number;
  /** Soft transition band (m) below `minHeight` and above `maxHeight`. Default `0` (hard step). */
  readonly heightBlend?: number;
  /** Minimum slope (`1 - normal.y` in `[0, 1]`) for full slope weight. Default `0`. */
  readonly minSlope?: number;
  /** Maximum slope (`1 - normal.y` in `[0, 1]`) for full slope weight. Default `1`. */
  readonly maxSlope?: number;
  /** Soft transition band in slope space `[0, 1]`. Default `0` (hard step). */
  readonly slopeBlend?: number;
  /** Relative priority multiplier in `[0, Infinity)`. Default `1`. */
  readonly weight?: number;
}

export interface TerrainSlopeHeightWeightsInput {
  readonly columns: number;
  readonly rows: number;
  readonly spacing: number;
  readonly heights: Float32Array;
  readonly rules: readonly TerrainSlopeHeightRule[];
  /**
   * Optional per-sample base layer index used whenever every rule evaluates to zero
   * (default `0`, guaranteeing every sample sums to `1` for `validateTerrain`).
   */
  readonly fallbackLayer?: number;
}

function smoothstep01(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function bandWeight(value: number, low: number, high: number, blend: number): number {
  const inWeight = Number.isFinite(low) ? smoothstep01(low - blend, low + blend, value) : 1;
  const outWeight = Number.isFinite(high) ? 1 - smoothstep01(high - blend, high + blend, value) : 1;
  return inWeight * outWeight;
}

function finiteNormalY(
  heights: Float32Array,
  columns: number,
  rows: number,
  spacing: number,
  x: number,
  z: number,
): number {
  const xL = Math.max(0, x - 1);
  const xR = Math.min(columns - 1, x + 1);
  const zT = Math.max(0, z - 1);
  const zB = Math.min(rows - 1, z + 1);
  const hL = heights[z * columns + xL] ?? 0;
  const hR = heights[z * columns + xR] ?? 0;
  const hT = heights[zT * columns + x] ?? 0;
  const hB = heights[zB * columns + x] ?? 0;
  const dx = (hR - hL) / ((xR - xL) * spacing);
  const dz = (hB - hT) / ((zB - zT) * spacing);
  return 1 / Math.sqrt(dx * dx + 1 + dz * dz);
}

function validateSlopeHeightRules(
  rules: readonly TerrainSlopeHeightRule[],
  fallbackLayer: number | undefined,
): Result<{ readonly fallback: number }, TerrainError> {
  if (!Array.isArray(rules) || rules.length < 1 || rules.length > 32) {
    return terrainFailure('terrain-layer-invalid', 'rules', '1..32 elevation/slope layer rules');
  }
  const fallback = fallbackLayer ?? 0;
  if (!Number.isInteger(fallback) || fallback < 0 || fallback >= rules.length) {
    return terrainFailure(
      'terrain-layer-invalid',
      'fallbackLayer',
      `integer layer index in 0..${rules.length - 1}`,
    );
  }
  for (const rule of rules) {
    const gain = rule.weight ?? 1;
    if (!Number.isFinite(gain) || gain < 0) {
      return terrainFailure('terrain-layer-invalid', 'weight', 'finite non-negative rule weight');
    }
  }
  return ok({ fallback });
}

function validateSlopeHeightInput(
  input: TerrainSlopeHeightWeightsInput,
): Result<{ readonly fallback: number }, TerrainError> {
  const dimsValid =
    Boolean(input) &&
    Number.isSafeInteger(input.columns) &&
    Number.isSafeInteger(input.rows) &&
    input.columns >= 2 &&
    input.rows >= 2 &&
    Number.isFinite(input.spacing) &&
    input.spacing > 0;
  if (!dimsValid) {
    return terrainFailure(
      'terrain-input-invalid',
      'dimensions',
      'valid Terrain columns, rows (>= 2) and positive finite spacing',
    );
  }
  const samples = input.columns * input.rows;
  if (
    !(input.heights instanceof Float32Array) ||
    input.heights.length !== samples ||
    input.heights.some((h) => !Number.isFinite(h))
  ) {
    return terrainFailure('terrain-input-invalid', 'heights', 'one finite f32 height per sample');
  }
  return validateSlopeHeightRules(input.rules, input.fallbackLayer);
}

function writeSampleWeights(
  rules: readonly TerrainSlopeHeightRule[],
  raw: Float64Array,
  weights: Float32Array,
  base: number,
  height: number,
  slope: number,
  fallback: number,
): void {
  const layerCount = rules.length;
  let sum = 0;
  for (let l = 0; l < layerCount; l++) {
    const rule = rules[l];
    if (rule === undefined) continue;
    const hW = bandWeight(
      height,
      rule.minHeight ?? -Infinity,
      rule.maxHeight ?? Infinity,
      Math.max(0, rule.heightBlend ?? 0),
    );
    const sW = bandWeight(
      slope,
      rule.minSlope ?? 0,
      rule.maxSlope ?? 1,
      Math.max(0, rule.slopeBlend ?? 0),
    );
    const v = (rule.weight ?? 1) * hW * sW;
    raw[l] = v;
    sum += v;
  }
  if (sum > 1e-12) {
    for (let l = 0; l < layerCount; l++) weights[base + l] = (raw[l] ?? 0) / sum;
  } else {
    weights[base + fallback] = 1;
  }
}

/**
 * Generates sample-major normalized `Float32Array` layer weights (`columns * rows * rules.length`)
 * from a Terrain heightfield and elevation/slope rules. Every sample sums to `1.0` within f32
 * precision and satisfies `validateTerrain`.
 */
export function terrainWeightsFromSlopeHeight(
  input: TerrainSlopeHeightWeightsInput,
): Result<Float32Array, TerrainError> {
  const checked = validateSlopeHeightInput(input);
  if (!checked.ok) return checked;
  const layerCount = input.rules.length;
  const weights = new Float32Array(input.columns * input.rows * layerCount);
  const raw = new Float64Array(layerCount);
  for (let z = 0; z < input.rows; z++) {
    for (let x = 0; x < input.columns; x++) {
      const sample = z * input.columns + x;
      const height = input.heights[sample] ?? 0;
      const slope =
        1 - finiteNormalY(input.heights, input.columns, input.rows, input.spacing, x, z);
      writeSampleWeights(
        input.rules,
        raw,
        weights,
        sample * layerCount,
        height,
        slope,
        checked.value.fallback,
      );
    }
  }
  return ok(weights);
}
