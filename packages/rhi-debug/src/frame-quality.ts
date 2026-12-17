/**
 * Generalized image-sequence temporal stability, convergence, and spatial
 * artifact (2x2 Nyquist checkerboard / Bayer stipple) analyzers for RGBA8
 * frame readbacks and replay outputs.
 */

export interface RgbaFrameView {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
}

export interface MacroBlockTemporalStats {
  readonly blockSize: number;
  readonly blockCount: number;
  readonly meanStd: number;
  readonly p95Std: number;
  readonly p99Std: number;
  readonly maxStd: number;
  readonly maxSpan: number;
  readonly maxSingleFrameJump: number;
  readonly worstBlockPx: readonly [number, number];
  readonly worstBlockSeries: readonly number[];
}

export interface TemporalStabilityReport {
  readonly frameCount: number;
  readonly avgMad: number;
  readonly maxMad: number;
  readonly maxPixelDiff: number;
  readonly pctGt5Max: number;
  readonly pctGt15Max: number;
  readonly meanLumaSpan: number;
  readonly macro8: MacroBlockTemporalStats;
  readonly macro16: MacroBlockTemporalStats;
}

export interface SpatialCheckerboardReport {
  readonly blockSize: number;
  readonly meanNyquistEnergy: number;
  readonly p99NyquistEnergy: number;
  readonly maxNyquistEnergy: number;
  readonly worstBlockPx: readonly [number, number];
  readonly flaggedBlockCount: number;
  readonly flaggedBlockPct: number;
}

export interface ConvergenceSample {
  readonly frameIndex: number;
  readonly madVsRef: number;
  readonly maxDiffVsRef: number;
  readonly pctGt15VsRef: number;
  readonly meanLuma: number;
}

export interface ConvergenceReport {
  readonly referenceFrameIndex: number;
  readonly referenceMeanLuma: number;
  readonly samples: readonly ConvergenceSample[];
}

export interface SparseRcFrameCounters {
  readonly frameIndex: number;
  readonly maxProbes: number;
  readonly activeProbes: number;
  readonly freeProbes: number;
  readonly allocatedThisFrame: number;
  readonly freedThisFrame: number;
  readonly tracedThisFrame: number;
  readonly overflowCount: number;
}

export interface SparseRcStatsReport {
  readonly frameCount: number;
  readonly maxProbes: number;
  readonly meanUtilization: number;
  readonly peakUtilization: number;
  readonly peakActiveProbes: number;
  readonly totalOverflows: number;
  readonly overflowFrameCount: number;
  readonly conservationViolations: number;
  readonly avgAllocatedPerFrame: number;
  readonly maxAllocatedPerFrame: number;
  readonly avgFreedPerFrame: number;
  readonly maxFreedPerFrame: number;
  readonly avgTracedPerFrame: number;
  readonly maxTracedPerFrame: number;
}

function pixelLuma(pixels: Uint8Array, offset: number): number {
  return (
    0.2126 * (pixels[offset] ?? 0) +
    0.7152 * (pixels[offset + 1] ?? 0) +
    0.0722 * (pixels[offset + 2] ?? 0)
  );
}

function frameMeanLuma(frame: RgbaFrameView): number {
  const { pixels } = frame;
  const count = pixels.length >>> 2;
  if (count === 0) return 0;
  let sum = 0;
  for (let i = 0; i < pixels.length; i += 4) sum += pixelLuma(pixels, i);
  return sum / count;
}

function pairDiffStats(a: Uint8Array, b: Uint8Array) {
  const count = Math.min(a.length, b.length) >>> 2;
  if (count === 0) return { mad: 0, maxDiff: 0, pctGt5: 0, pctGt15: 0 };
  let sum = 0;
  let maxDiff = 0;
  let gt5 = 0;
  let gt15 = 0;
  for (let i = 0; i < count * 4; i += 4) {
    const d =
      (Math.abs((a[i] ?? 0) - (b[i] ?? 0)) +
        Math.abs((a[i + 1] ?? 0) - (b[i + 1] ?? 0)) +
        Math.abs((a[i + 2] ?? 0) - (b[i + 2] ?? 0))) /
      3;
    sum += d;
    if (d > maxDiff) maxDiff = d;
    if (d > 5) gt5++;
    if (d > 15) gt15++;
  }
  return {
    mad: sum / count,
    maxDiff,
    pctGt5: (gt5 * 100) / count,
    pctGt15: (gt15 * 100) / count,
  };
}

function computeBlockLumaMeans(
  frames: readonly RgbaFrameView[],
  width: number,
  height: number,
  blockSize: number,
): { readonly bxCount: number; readonly byCount: number; readonly means: Float32Array } {
  const bxCount = Math.floor(width / blockSize);
  const byCount = Math.floor(height / blockSize);
  const numBlocks = bxCount * byCount;
  const means = new Float32Array(frames.length * numBlocks);
  const invArea = 1 / (blockSize * blockSize);
  for (let f = 0; f < frames.length; f++) {
    const p = frames[f]?.pixels;
    if (p === undefined) continue;
    const base = f * numBlocks;
    for (let by = 0; by < byCount; by++) {
      const y0 = by * blockSize;
      for (let bx = 0; bx < bxCount; bx++) {
        const x0 = bx * blockSize;
        let sum = 0;
        for (let dy = 0; dy < blockSize; dy++) {
          let idx = ((y0 + dy) * width + x0) * 4;
          for (let dx = 0; dx < blockSize; dx++) {
            sum += pixelLuma(p, idx);
            idx += 4;
          }
        }
        means[base + by * bxCount + bx] = sum * invArea;
      }
    }
  }
  return { bxCount, byCount, means };
}

function summarizeMacroBlocks(
  frames: readonly RgbaFrameView[],
  blockSize: number,
): MacroBlockTemporalStats {
  const first = frames[0];
  if (first === undefined || frames.length === 0) {
    return {
      blockSize,
      blockCount: 0,
      meanStd: 0,
      p95Std: 0,
      p99Std: 0,
      maxStd: 0,
      maxSpan: 0,
      maxSingleFrameJump: 0,
      worstBlockPx: [0, 0],
      worstBlockSeries: [],
    };
  }
  const { bxCount, byCount, means } = computeBlockLumaMeans(
    frames,
    first.width,
    first.height,
    blockSize,
  );
  const numBlocks = bxCount * byCount;
  if (numBlocks === 0) {
    return {
      blockSize,
      blockCount: 0,
      meanStd: 0,
      p95Std: 0,
      p99Std: 0,
      maxStd: 0,
      maxSpan: 0,
      maxSingleFrameJump: 0,
      worstBlockPx: [0, 0],
      worstBlockSeries: [],
    };
  }
  const stds = new Float32Array(numBlocks);
  let sumStd = 0;
  let maxStd = 0;
  let maxSpan = 0;
  let maxJump = 0;
  let worstIdx = 0;
  const fCount = frames.length;
  for (let b = 0; b < numBlocks; b++) {
    let mean = 0;
    let mn = Number.POSITIVE_INFINITY;
    let mx = Number.NEGATIVE_INFINITY;
    let prev = means[b] ?? 0;
    for (let f = 0; f < fCount; f++) {
      const v = means[f * numBlocks + b] ?? 0;
      mean += v;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
      if (f > 0) {
        const jump = Math.abs(v - prev);
        if (jump > maxJump) maxJump = jump;
      }
      prev = v;
    }
    mean /= fCount;
    let varSum = 0;
    for (let f = 0; f < fCount; f++) {
      const d = (means[f * numBlocks + b] ?? 0) - mean;
      varSum += d * d;
    }
    const sd = Math.sqrt(varSum / fCount);
    stds[b] = sd;
    sumStd += sd;
    if (sd > maxStd) {
      maxStd = sd;
      worstIdx = b;
    }
    if (mx - mn > maxSpan) maxSpan = mx - mn;
  }
  const sorted = Array.from(stds).sort((a, b) => a - b);
  const worstSeries: number[] = [];
  for (let f = 0; f < fCount; f++) {
    worstSeries.push(Number((means[f * numBlocks + worstIdx] ?? 0).toFixed(2)));
  }
  return {
    blockSize,
    blockCount: numBlocks,
    meanStd: Number((sumStd / numBlocks).toFixed(4)),
    p95Std: Number((sorted[Math.floor(sorted.length * 0.95)] ?? 0).toFixed(4)),
    p99Std: Number((sorted[Math.floor(sorted.length * 0.99)] ?? 0).toFixed(4)),
    maxStd: Number(maxStd.toFixed(4)),
    maxSpan: Number(maxSpan.toFixed(3)),
    maxSingleFrameJump: Number(maxJump.toFixed(3)),
    worstBlockPx: [(worstIdx % bxCount) * blockSize, Math.floor(worstIdx / bxCount) * blockSize],
    worstBlockSeries: worstSeries,
  };
}

/**
 * Analyze temporal stability across consecutive static-camera RGBA8 frames,
 * exposing both per-pixel diffs and 8x8/16x16 macro-block flicker spikes.
 */
export function analyzeTemporalStability(
  frames: readonly RgbaFrameView[],
): TemporalStabilityReport {
  const lumas = frames.map(frameMeanLuma);
  let madSum = 0;
  let maxMad = 0;
  let maxPixelDiff = 0;
  let pctGt5Max = 0;
  let pctGt15Max = 0;
  const pairs = Math.max(frames.length - 1, 0);
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1];
    const b = frames[i];
    if (a === undefined || b === undefined) continue;
    const d = pairDiffStats(a.pixels, b.pixels);
    madSum += d.mad;
    if (d.mad > maxMad) maxMad = d.mad;
    if (d.maxDiff > maxPixelDiff) maxPixelDiff = d.maxDiff;
    if (d.pctGt5 > pctGt5Max) pctGt5Max = d.pctGt5;
    if (d.pctGt15 > pctGt15Max) pctGt15Max = d.pctGt15;
  }
  const minL = lumas.length > 0 ? Math.min(...lumas) : 0;
  const maxL = lumas.length > 0 ? Math.max(...lumas) : 0;
  return {
    frameCount: frames.length,
    avgMad: Number((pairs > 0 ? madSum / pairs : 0).toFixed(4)),
    maxMad: Number(maxMad.toFixed(4)),
    maxPixelDiff: Number(maxPixelDiff.toFixed(2)),
    pctGt5Max: Number(pctGt5Max.toFixed(4)),
    pctGt15Max: Number(pctGt15Max.toFixed(4)),
    meanLumaSpan: Number((maxL - minL).toFixed(3)),
    macro8: summarizeMacroBlocks(frames, 8),
    macro16: summarizeMacroBlocks(frames, 16),
  };
}

/**
 * Detect coherent 2x2 Nyquist checkerboard / Bayer stipple artifacts via
 * per-block 2D alternating-sign DFT bin (pi, pi). Smooth gradients, real edges,
 * and uncorrelated noise cancel toward 0 while periodic checkerboard bands spike.
 */
export function detectSpatialCheckerboard(
  frame: RgbaFrameView,
  options?: { readonly blockSize?: number; readonly threshold?: number },
): SpatialCheckerboardReport {
  const blockSize = Math.max(4, options?.blockSize ?? 8);
  const threshold = options?.threshold ?? 2.0;
  const bxCount = Math.floor(frame.width / blockSize);
  const byCount = Math.floor(frame.height / blockSize);
  const numBlocks = bxCount * byCount;
  if (numBlocks === 0) {
    return {
      blockSize,
      meanNyquistEnergy: 0,
      p99NyquistEnergy: 0,
      maxNyquistEnergy: 0,
      worstBlockPx: [0, 0],
      flaggedBlockCount: 0,
      flaggedBlockPct: 0,
    };
  }
  const energies = new Float32Array(numBlocks);
  const invArea = 1 / (blockSize * blockSize);
  let sumE = 0;
  let maxE = 0;
  let worstIdx = 0;
  let flagged = 0;
  for (let by = 0; by < byCount; by++) {
    const y0 = by * blockSize;
    for (let bx = 0; bx < bxCount; bx++) {
      const x0 = bx * blockSize;
      let signedSum = 0;
      for (let dy = 0; dy < blockSize; dy++) {
        let idx = ((y0 + dy) * frame.width + x0) * 4;
        for (let dx = 0; dx < blockSize; dx++) {
          const sign = ((dx + dy) & 1) === 0 ? 1 : -1;
          signedSum += sign * pixelLuma(frame.pixels, idx);
          idx += 4;
        }
      }
      const energy = Math.abs(signedSum) * invArea;
      const bIdx = by * bxCount + bx;
      energies[bIdx] = energy;
      sumE += energy;
      if (energy >= threshold) flagged++;
      if (energy > maxE) {
        maxE = energy;
        worstIdx = bIdx;
      }
    }
  }
  const sorted = Array.from(energies).sort((a, b) => a - b);
  return {
    blockSize,
    meanNyquistEnergy: Number((sumE / numBlocks).toFixed(4)),
    p99NyquistEnergy: Number((sorted[Math.floor(sorted.length * 0.99)] ?? 0).toFixed(4)),
    maxNyquistEnergy: Number(maxE.toFixed(4)),
    worstBlockPx: [(worstIdx % bxCount) * blockSize, Math.floor(worstIdx / bxCount) * blockSize],
    flaggedBlockCount: flagged,
    flaggedBlockPct: Number(((flagged * 100) / numBlocks).toFixed(3)),
  };
}

/** Measure temporal convergence (anti-ghosting) of labeled frames against a settled reference. */
export function analyzeConvergence(
  entries: readonly { readonly frameIndex: number; readonly frame: RgbaFrameView }[],
  reference: { readonly frameIndex: number; readonly frame: RgbaFrameView },
): ConvergenceReport {
  return {
    referenceFrameIndex: reference.frameIndex,
    referenceMeanLuma: Number(frameMeanLuma(reference.frame).toFixed(2)),
    samples: entries.map(({ frameIndex, frame }) => {
      const d = pairDiffStats(frame.pixels, reference.frame.pixels);
      return {
        frameIndex,
        madVsRef: Number(d.mad.toFixed(4)),
        maxDiffVsRef: Number(d.maxDiff.toFixed(2)),
        pctGt15VsRef: Number(d.pctGt15.toFixed(4)),
        meanLuma: Number(frameMeanLuma(frame).toFixed(2)),
      };
    }),
  };
}

/**
 * Analyze Sparse Indirection Radiance Cache probe-pool counters across frames:
 * utilization, overflow count, free-list conservation (`active + free === maxProbes`),
 * allocation/free churn during camera motion, and trace-budget adherence.
 */
export function analyzeSparseRcStats(
  samples: readonly SparseRcFrameCounters[],
): SparseRcStatsReport {
  const count = samples.length;
  if (count === 0) {
    return {
      frameCount: 0,
      maxProbes: 0,
      meanUtilization: 0,
      peakUtilization: 0,
      peakActiveProbes: 0,
      totalOverflows: 0,
      overflowFrameCount: 0,
      conservationViolations: 0,
      avgAllocatedPerFrame: 0,
      maxAllocatedPerFrame: 0,
      avgFreedPerFrame: 0,
      maxFreedPerFrame: 0,
      avgTracedPerFrame: 0,
      maxTracedPerFrame: 0,
    };
  }
  let maxProbes = 0;
  let utilSum = 0;
  let peakUtil = 0;
  let peakActive = 0;
  let totalOverflows = 0;
  let overflowFrames = 0;
  let conservationViolations = 0;
  let allocSum = 0;
  let maxAlloc = 0;
  let freedSum = 0;
  let maxFreed = 0;
  let tracedSum = 0;
  let maxTraced = 0;
  for (const s of samples) {
    if (s.maxProbes > maxProbes) maxProbes = s.maxProbes;
    const util = s.maxProbes > 0 ? s.activeProbes / s.maxProbes : 0;
    utilSum += util;
    if (util > peakUtil) peakUtil = util;
    if (s.activeProbes > peakActive) peakActive = s.activeProbes;
    if (s.overflowCount > 0) {
      totalOverflows += s.overflowCount;
      overflowFrames += 1;
    }
    if (s.activeProbes + s.freeProbes !== s.maxProbes) {
      conservationViolations += 1;
    }
    allocSum += s.allocatedThisFrame;
    if (s.allocatedThisFrame > maxAlloc) maxAlloc = s.allocatedThisFrame;
    freedSum += s.freedThisFrame;
    if (s.freedThisFrame > maxFreed) maxFreed = s.freedThisFrame;
    tracedSum += s.tracedThisFrame;
    if (s.tracedThisFrame > maxTraced) maxTraced = s.tracedThisFrame;
  }
  return {
    frameCount: count,
    maxProbes,
    meanUtilization: Number((utilSum / count).toFixed(4)),
    peakUtilization: Number(peakUtil.toFixed(4)),
    peakActiveProbes: peakActive,
    totalOverflows,
    overflowFrameCount: overflowFrames,
    conservationViolations,
    avgAllocatedPerFrame: Number((allocSum / count).toFixed(2)),
    maxAllocatedPerFrame: maxAlloc,
    avgFreedPerFrame: Number((freedSum / count).toFixed(2)),
    maxFreedPerFrame: maxFreed,
    avgTracedPerFrame: Number((tracedSum / count).toFixed(2)),
    maxTracedPerFrame: maxTraced,
  };
}
