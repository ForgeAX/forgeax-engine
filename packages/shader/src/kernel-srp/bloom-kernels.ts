import { WGSL_KERNEL_BLOOM_PREFILTER } from '../kernel/index.js';

export { WGSL_KERNEL_BLOOM_PREFILTER };

// Precomputed zero-allocation UBO bank, quality-tier pyramid derivation, and Karis-weighted
// 13-tap prefilter kernel for #5410 coarse-to-fine Bloom accumulation.
// Uses normalized convex weights on `rg11b10ufloat` targets (`packed = true`) so every
// intermediate attachment stays within full packed float range without truncation bias.

import { BLOOM_PREFILTER_WGSL, buildBloomDownsampleWgsl } from '../embedded-wgsl.js';

export { BLOOM_PREFILTER_WGSL };

export const BLOOM_MIP_SCALES = [0.5, 0.25, 0.125, 0.0625, 0.03125] as const;
export const BLOOM_LEVEL_COUNT = BLOOM_MIP_SCALES.length;

export const BLOOM_QUALITY_LOW = 3 as const;
export const BLOOM_QUALITY_MEDIUM = 4 as const;
export const BLOOM_QUALITY_HIGH = 5 as const;

export type BloomQualityLevel =
  | typeof BLOOM_QUALITY_LOW
  | typeof BLOOM_QUALITY_MEDIUM
  | typeof BLOOM_QUALITY_HIGH;

export const BLOOM_PREFILTER_UBO_FLOATS = 8;
const BLOOM_STAGE_UBO_FLOATS = 4;
const BLOOM_FP16_MAX = 65504.0;

export interface BloomLevelDimension {
  readonly width: number;
  readonly height: number;
}

export interface BloomPrefilterInputExtent {
  readonly width: number;
  readonly height: number;
  readonly invWidth: number;
  readonly invHeight: number;
  readonly isHalfRes: boolean;
}

export interface BloomPrefilterPackOptions {
  readonly threshold: number;
  readonly smoothWidth?: number | undefined;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly hasPostSceneColorHalf: boolean;
  readonly packed: boolean;
  readonly quality?: number | undefined;
  /** Explicit Karis 13-tap override; defaults to enabled for quality >= medium (4) or full-res input. */
  readonly karisAverage?: boolean | undefined;
}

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

/** Clamp/map authored `Camera.bloomQuality` into the closed `[3, 4, 5]` mip-count contract. */
export function resolveBloomQualityLevel(quality: number | undefined): BloomQualityLevel {
  if (quality === undefined || !Number.isFinite(quality)) return BLOOM_QUALITY_HIGH;
  const rounded = Math.trunc(quality);
  if (rounded <= BLOOM_QUALITY_LOW) return BLOOM_QUALITY_LOW;
  if (rounded === BLOOM_QUALITY_MEDIUM) return BLOOM_QUALITY_MEDIUM;
  return BLOOM_QUALITY_HIGH;
}

/** Derive the bounded ceil-halving Bloom pyramid dimensions starting from half-res D0. */
export function deriveBloomLevelDimensions(
  outputWidth: number,
  outputHeight: number,
  quality?: number,
): readonly BloomLevelDimension[] {
  const levelCount = resolveBloomQualityLevel(quality);
  const levels: BloomLevelDimension[] = [];
  let width = Math.max(1, Math.ceil(Math.max(1, outputWidth) / 2));
  let height = Math.max(1, Math.ceil(Math.max(1, outputHeight) / 2));
  for (let level = 0; level < levelCount; level++) {
    levels.push({ width, height });
    width = Math.max(1, Math.ceil(width / 2));
    height = Math.max(1, Math.ceil(height / 2));
  }
  return levels;
}

/**
 * Compute input extent and texel size for `bloom-prefilter`.
 * When `post-scene-color-half` is already available, Bloom feeds directly from the shared
 * half-res pyramid (`ceil(outputW/2) x ceil(outputH/2)`), eliminating 1 full-res read pass.
 */
export function resolveBloomPrefilterInput(
  outputWidth: number,
  outputHeight: number,
  hasPostSceneColorHalf: boolean,
): BloomPrefilterInputExtent {
  const baseW = Math.max(1, Math.trunc(outputWidth));
  const baseH = Math.max(1, Math.trunc(outputHeight));
  const width = hasPostSceneColorHalf ? Math.max(1, Math.ceil(baseW / 2)) : baseW;
  const height = hasPostSceneColorHalf ? Math.max(1, Math.ceil(baseH / 2)) : baseH;
  return {
    width,
    height,
    invWidth: 1 / width,
    invHeight: 1 / height,
    isHalfRes: hasPostSceneColorHalf,
  };
}

/** Zero-allocation 32-byte uniform packer for `WGSL_KERNEL_BLOOM_PREFILTER`. */
export function packBloomPrefilterUniform(
  out: Float32Array,
  options: BloomPrefilterPackOptions,
): void {
  const input = resolveBloomPrefilterInput(
    options.outputWidth,
    options.outputHeight,
    options.hasPostSceneColorHalf,
  );
  const threshold = Number.isFinite(options.threshold) ? options.threshold : 0;
  const smoothWidth =
    options.smoothWidth !== undefined &&
    Number.isFinite(options.smoothWidth) &&
    options.smoothWidth >= 0
      ? options.smoothWidth
      : 0.01;
  // Match UE 5.9 PostProcessBloom.usf (BloomSetupCommon): when consuming the shared
  // half-res scene color (`post-scene-color-half`), sample 1:1 directly instead of
  // running a second 13-tap Karis box filter over half-res pixels (a ±2 half-res
  // Karis footprint = 9×9 full-res pixels and suppresses thin HDR emissives by 4-6×
  // before thresholding). Reserve default 13-tap Karis for full-res -> half-res input.
  const useKaris = options.karisAverage ?? !options.hasPostSceneColorHalf;

  // params0: threshold, smoothWidth, invInputWidth, invInputHeight
  out[0] = threshold;
  out[1] = smoothWidth;
  out[2] = input.invWidth;
  out[3] = input.invHeight;
  // params1: packedFlag, useKarisFlag, clampMax, halfResInputFlag
  out[4] = options.packed ? 1 : 0;
  out[5] = useKaris ? 1 : 0;
  out[6] = BLOOM_FP16_MAX;
  out[7] = input.isHalfRes ? 1 : 0;
}

/** Build the single-dispatch compute downsample shader matching the active `bloomQuality` tier. */
export function buildBloomDownsampleComputeShader(quality?: number): string {
  const levelCount = resolveBloomQualityLevel(quality);
  return buildBloomDownsampleWgsl(levelCount - 1);
}

/** Authoritative raster Bloom downsample pass name for level `1..levelCount-1`. */
export function bloomDownsamplePassName(level: number): string {
  return `bloom-downsample-${level}`;
}

/** Authoritative Bloom vertical blur/upsample pass name for level `levelCount-1..0`. */
export function bloomUpsamplePassName(level: number): string {
  return `bloom-vertical-${level}`;
}

/**
 * Authoritative Karis-weighted 13-tap Bloom prefilter with `bloomSmoothWidth` soft-knee
 * threshold and `rg11b10ufloat` round-to-nearest-even (`bloomAttachmentColor`).
 * Consumes either shared `post-scene-color-half` (half-res texel step) or full-res HDR.
 */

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
  quality?: number,
): void {
  const packedFlag = packed ? 1 : 0;
  const clampedRadius = Math.max(0, Math.min(1, Number.isFinite(radius) ? radius : 0.4));
  const activeLevelCount = resolveBloomQualityLevel(quality);
  for (let level = 0; level < BLOOM_LEVEL_COUNT; level++) {
    const h = bank.horizF32[level] as Float32Array;
    h[0] = level;
    h[1] = 0;
    h[2] = 0;
    h[3] = packedFlag;
    const v = bank.vertF32[level] as Float32Array;
    const effectiveLevel = Math.min(level, activeLevelCount - 1);
    const { weight, coarserWeight } = computeBloomStageWeights(
      effectiveLevel,
      activeLevelCount,
      clampedRadius,
      packed,
    );
    v[0] = level;
    v[1] = level < activeLevelCount ? weight : 0;
    v[2] = level < activeLevelCount ? coarserWeight : 0;
    v[3] = packedFlag;
  }
}
