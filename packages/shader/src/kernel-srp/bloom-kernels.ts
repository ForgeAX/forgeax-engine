import { WGSL_KERNEL_BLOOM_PREFILTER } from '../kernel/features-wgsl/bloom.js';

export { WGSL_KERNEL_BLOOM_PREFILTER };

// Precomputed zero-allocation UBO bank, quality-tier pyramid derivation, and Karis-weighted
// 13-tap prefilter kernel for #5410 coarse-to-fine Bloom accumulation.
// Uses normalized convex weights on `rg11b10ufloat` targets (`packed = true`) so every
// intermediate attachment stays within full packed float range without truncation bias.

import { BLOOM_PREFILTER_WGSL, buildBloomDownsampleWgsl } from '../embedded/bloom.js';
import {
  BLOOM_LEVEL_COUNT,
  BLOOM_MIP_SCALES,
  BLOOM_QUALITY_HIGH,
  BLOOM_QUALITY_LOW,
  BLOOM_QUALITY_MEDIUM,
  type BloomBlurUboBank,
  type BloomQualityLevel,
  computeBloomStageWeights,
  createBloomBlurUboBank,
  FAST_BLUR_THRESHOLD,
  gaussianBlurRadius,
  resolveBloomQualityLevel,
  updateBloomBlurParams,
} from './feature-keys.js';

export {
  BLOOM_LEVEL_COUNT,
  BLOOM_MIP_SCALES,
  BLOOM_PREFILTER_WGSL,
  BLOOM_QUALITY_HIGH,
  BLOOM_QUALITY_LOW,
  BLOOM_QUALITY_MEDIUM,
  type BloomBlurUboBank,
  type BloomQualityLevel,
  computeBloomStageWeights,
  createBloomBlurUboBank,
  resolveBloomQualityLevel,
  updateBloomBlurParams,
};

export const BLOOM_PREFILTER_UBO_FLOATS = 8;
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

/** Derive the bounded ceil-halving Bloom pyramid dimensions starting from half-res D0. */
export function deriveBloomLevelDimensions(
  outputWidth: number,
  outputHeight: number,
  quality?: number,
  gaussianTier?: GaussianTier,
): readonly BloomLevelDimension[] {
  const levelCount =
    gaussianTier === undefined
      ? resolveBloomQualityLevel(quality)
      : GAUSSIAN_BLOOM_SIZE_PERCENT.length;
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
// Scene.cpp:457-473 and BaseScalability.ini PostProcessQuality. Fine to coarse.
// Gaussian quality selects the coarsest five or all six levels of the same pyramid.
const GAUSSIAN_BLOOM_SIZE_PERCENT = [0.3, 1, 2, 10, 30, 64] as const;
const GAUSSIAN_BLOOM_TINT = [0.3465, 0.138, 0.1176, 0.066, 0.066, 0.061] as const;
const GAUSSIAN_FILTER_SCALE = [0.6, 0.7, 0.8, 1] as const;
const MAX_GAUSSIAN_TAPS = 32;
type GaussianTier = 0 | 1 | 2 | 3;

/** Build immutable sampling coefficients once when the graph changes dimensions or tier. */
export function gaussianBloomKernel(width: number, level: number, tier: GaussianTier) {
  const size = GAUSSIAN_BLOOM_SIZE_PERCENT[level];
  const tint = GAUSSIAN_BLOOM_TINT[level];
  if (size === undefined || tint === undefined)
    throw new RangeError('Invalid Gaussian bloom level');
  const radius = gaussianBlurRadius(width, size * 4);
  const sigma = Math.min(radius, MAX_GAUSSIAN_TAPS - 1);
  const limit = Math.min(
    Math.ceil(Math.fround(radius * Math.fround(GAUSSIAN_FILTER_SCALE[tier]))),
    MAX_GAUSSIAN_TAPS - 1,
  );
  const sampleCount = limit + 1;
  const samples = new Float32Array(4 + 2 * MAX_GAUSSIAN_TAPS);
  samples[0] = sampleCount;
  // PostProcessWeightedSampleSum.cpp::Compute1DGaussianFilterKernel. Each adjacent
  // pair is one bilinear sample. The final tap stays on its pixel center.
  let sum = 0;
  for (let i = -limit, j = 4; i <= limit; i += 2, j += 2) {
    const left = Math.exp(-16.7 * (i / sigma) ** 2);
    const right = i === limit ? 0 : Math.exp(-16.7 * ((i + 1) / sigma) ** 2);
    const weight = left + right;
    samples[j] = weight > 0 ? i + right / weight : i;
    samples[j + 1] = weight;
    sum += weight;
  }
  for (let j = 5; j < 4 + 2 * sampleCount; j += 2) samples[j] = (samples[j] ?? 0) / sum;
  const vertical = samples.slice();
  vertical[2] = Number(level < GAUSSIAN_BLOOM_SIZE_PERCENT.length - 1);
  return {
    horizontalWidth: radius >= FAST_BLUR_THRESHOLD[tier] ? Math.ceil(width / 2) : width,
    tint: tint / GAUSSIAN_BLOOM_SIZE_PERCENT.length,
    horizontal: new Uint8Array(samples.buffer),
    vertical: new Uint8Array(vertical.buffer),
    setIntensity(intensity: number) {
      vertical[1] = intensity * this.tint;
    },
  };
}
