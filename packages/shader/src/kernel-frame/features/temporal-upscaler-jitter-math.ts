// Zero-WGSL pure-math Halton jitter and automatic view material mip-bias helpers
// shared by the core renderer and the optional `temporalUpscalerPlugin`.

import type { KernelStandardCameraInput } from '../types.js';

const FIRST_PRIMES = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61] as const;

/**
 * Automatic view material texture mip bias (Offset=-0.3, Min=-2, Quantization=1024):
 * `-0.296875` at 100%, `-1.296875` at 50% DRS.
 */
export function temporalMaterialTextureMipBias(renderScale: number): number {
  const resolutionFraction = Math.max(1e-4, renderScale);
  const bias = -Math.max(-Math.log2(resolutionFraction), 0) - 0.3;
  const clamped = Math.min(Math.max(Math.max(bias, -2), -4), 4);
  const step = 8 / 1024;
  return Math.ceil(clamped / step) * step;
}

export function temporalUpscalerHalton(index: number, base: number): number {
  let result = 0;
  let f = 1 / base;
  let i = Math.max(1, index | 0);
  while (i > 0) {
    result += f * (i % base);
    i = Math.floor(i / base);
    f /= base;
  }
  return result;
}

/** Matches `packages/render/src/temporal/view.ts::temporalJitterSampleCount('temporal-upscaler', scale)`. */
export function temporalUpscalerJitterSampleCount(renderScale: number): number {
  const frac = Math.max(0.5, Math.min(1.0, renderScale));
  const target = Math.round(8 * Math.max(1, 1 / (frac * frac)));
  for (const p of FIRST_PRIMES) {
    if (p >= target) return p;
  }
  return 61;
}

/** Computes Halton(2, 3) subpixel jitter in input pixels `[-0.5, +0.5]` and NDC `[-1/W, +1/W]`. */
export function computeTemporalUpscalerJitter(
  frameIndex: number,
  renderWidth: number,
  renderHeight: number,
  renderScale: number,
  outNdc: [number, number],
  outPixels?: [number, number],
  usePrimePeriod = true,
): void {
  const frac = Math.max(0.5, Math.min(1.0, renderScale));
  const period = usePrimePeriod
    ? temporalUpscalerJitterSampleCount(frac)
    : Math.round(8 * Math.max(1, 1 / (frac * frac)));
  const sampleIdx = (frameIndex % period) + 1;
  const jxPx = temporalUpscalerHalton(sampleIdx, 2) - 0.5;
  const jyPx = temporalUpscalerHalton(sampleIdx, 3) - 0.5;
  if (outPixels !== undefined) {
    outPixels[0] = jxPx;
    outPixels[1] = jyPx;
  }
  // WebGPU NDC: +X right, +Y up (inverse of pixel +Y down)
  outNdc[0] = (jxPx * 2) / Math.max(1, renderWidth);
  outNdc[1] = (-jyPx * 2) / Math.max(1, renderHeight);
}

/** Reusable zero-allocation scratch state for `applyTemporalUpscalerJitterToCamera`. */
export interface TemporalUpscalerCameraJitterScratch {
  readonly unjitteredViewProj: Float32Array;
  readonly jitteredViewProj: Float32Array;
  readonly jitteredProj: Float32Array;
  readonly jitterNdc: [number, number];
  readonly cameraOut: Record<string, unknown>;
}

export function createTemporalUpscalerCameraJitterScratch(): TemporalUpscalerCameraJitterScratch {
  return {
    unjitteredViewProj: new Float32Array(16),
    jitteredViewProj: new Float32Array(16),
    jitteredProj: new Float32Array(16),
    jitterNdc: [0, 0],
    cameraOut: {},
  };
}

const defaultTemporalUpscalerCameraJitterScratch = createTemporalUpscalerCameraJitterScratch();

function applyJitterToClipMat4(
  src: ArrayLike<number>,
  dst: Float32Array,
  jx: number,
  jy: number,
): void {
  dst.set(src, 0);
  for (let col = 0; col < 4; col++) {
    const base = col * 4;
    const wRow = dst[base + 3] ?? 0;
    dst[base] = (dst[base] ?? 0) + jx * wRow;
    dst[base + 1] = (dst[base + 1] ?? 0) + jy * wRow;
  }
}

/**
 * Applies subpixel Halton(2,3) jitter to a camera's projection & viewProj matrices
 * (preserving `unjitteredViewProj` and `jitterNdc` for TAA, TemporalUpscaler & DynamicGi HWRT reprojection).
 * Zero per-frame heap allocations: reuses `out` or the module scratch buffer and result record.
 */
export function applyTemporalUpscalerJitterToCamera(
  camera: KernelStandardCameraInput,
  frameIndex: number,
  renderWidth: number,
  renderHeight: number,
  renderScale: number,
  usePrimePeriod = true,
  out?: TemporalUpscalerCameraJitterScratch,
): KernelStandardCameraInput {
  const scratch = out ?? defaultTemporalUpscalerCameraJitterScratch;
  const ndc = scratch.jitterNdc;
  computeTemporalUpscalerJitter(
    frameIndex,
    renderWidth,
    renderHeight,
    renderScale,
    ndc,
    undefined,
    usePrimePeriod,
  );
  const jx = ndc[0];
  const jy = ndc[1];
  scratch.unjitteredViewProj.set(camera.viewProj, 0);
  applyJitterToClipMat4(camera.viewProj, scratch.jitteredViewProj, jx, jy);

  const hasProj = camera.proj !== undefined && camera.proj.length >= 16;
  if (hasProj && camera.proj !== undefined) {
    applyJitterToClipMat4(camera.proj, scratch.jitteredProj, jx, jy);
  }

  const target = scratch.cameraOut;
  for (const key in target) {
    if (Object.hasOwn(target, key) && !Object.hasOwn(camera, key)) {
      delete target[key];
    }
  }
  const srcRecord = camera as unknown as Record<string, unknown>;
  for (const key in srcRecord) {
    if (Object.hasOwn(srcRecord, key)) {
      target[key] = srcRecord[key];
    }
  }
  target.viewProj = scratch.jitteredViewProj;
  target.unjitteredViewProj = scratch.unjitteredViewProj;
  target.jitterNdc = ndc;
  if (hasProj) {
    target.proj = scratch.jitteredProj;
  } else if (camera.proj === undefined) {
    delete target.proj;
  }
  return target as unknown as KernelStandardCameraInput;
}
