// Precomputed zero-allocation UBO bank for #5410 coarse-to-fine Bloom accumulation.
// Uses normalized convex weights on `rg11b10ufloat` targets (`packed = true`) so every
// intermediate attachment stays within full packed float range without truncation bias.

export const BLOOM_MIP_SCALES = [0.5, 0.25, 0.125, 0.0625, 0.03125] as const;
export const BLOOM_LEVEL_COUNT = BLOOM_MIP_SCALES.length;
const BLOOM_STAGE_UBO_FLOATS = 4;

export interface BloomBlurUboBank {
  /** Horizontal stage UBOs (`level 0..4`): `[level, 0, 0, packed]`. */
  readonly horizF32: readonly Float32Array[];
  readonly horizBytes: readonly Uint8Array[];
  /** Vertical + coarse-to-fine merge UBOs (`level 0..4`): `[level, weight, coarserWeight, packed]`. */
  readonly vertF32: readonly Float32Array[];
  readonly vertBytes: readonly Uint8Array[];
  /** Legacy interleaved view (`[h0, v0, h1, v1, ...]`) kept for frame payload compatibility. */
  readonly f32: readonly Float32Array[];
  readonly bytes: readonly Uint8Array[];
}

export function computeBloomStageWeights(
  level: number,
  levelCount: number,
  radius: number,
  packed: boolean,
): { readonly weight: number; readonly coarserWeight: number } {
  const factor = 1 - 0.2 * level;
  const scale = 1 - 2 * radius;
  const first = packed ? level : 0;
  const count = levelCount - first;
  const sum = count * (1 - 0.2 * first - 0.1 * (count - 1));
  const denom = sum * scale + 1.2 * count * radius;
  const weight = denom > 1e-6 ? (factor * scale + 1.2 * radius) / denom : 1 / Math.max(1, count);
  const hasCoarser = level + 1 < levelCount;
  const coarserWeight = hasCoarser ? (packed ? 1 - weight : 1) : 0;
  return { weight, coarserWeight };
}

export function createBloomBlurUboBank(): BloomBlurUboBank {
  const horizF32: Float32Array[] = [];
  const horizBytes: Uint8Array[] = [];
  const vertF32: Float32Array[] = [];
  const vertBytes: Uint8Array[] = [];
  const f32: Float32Array[] = [];
  const bytes: Uint8Array[] = [];
  for (let level = 0; level < BLOOM_LEVEL_COUNT; level++) {
    const h = new Float32Array(BLOOM_STAGE_UBO_FLOATS);
    const v = new Float32Array(BLOOM_STAGE_UBO_FLOATS);
    h[0] = level;
    v[0] = level;
    const hBytes = new Uint8Array(h.buffer, h.byteOffset, h.byteLength);
    const vBytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    horizF32.push(h);
    horizBytes.push(hBytes);
    vertF32.push(v);
    vertBytes.push(vBytes);
    f32.push(h, v);
    bytes.push(hBytes, vBytes);
  }
  updateBloomBlurParams({ horizF32, horizBytes, vertF32, vertBytes, f32, bytes }, 0.4, false);
  return { horizF32, horizBytes, vertF32, vertBytes, f32, bytes };
}

export function updateBloomBlurParams(
  bank: BloomBlurUboBank,
  radius: number,
  packed: boolean,
): void {
  const packedFlag = packed ? 1 : 0;
  const clampedRadius = Math.max(0, Math.min(1, Number.isFinite(radius) ? radius : 0.4));
  for (let level = 0; level < BLOOM_LEVEL_COUNT; level++) {
    const h = bank.horizF32[level] as Float32Array;
    h[0] = level;
    h[1] = 0;
    h[2] = 0;
    h[3] = packedFlag;
    const v = bank.vertF32[level] as Float32Array;
    const { weight, coarserWeight } = computeBloomStageWeights(
      level,
      BLOOM_LEVEL_COUNT,
      clampedRadius,
      packed,
    );
    v[0] = level;
    v[1] = weight;
    v[2] = coarserWeight;
    v[3] = packedFlag;
  }
}
