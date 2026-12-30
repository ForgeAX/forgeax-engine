// @forgeax/engine-rhi-debug/src/temporal-upscaler-motion-metrics.ts
//
// Deterministic multi-frame motion quality metrics, fault-injection degradation
// classification, and CI execution ledger verification for Temporal Upscaler.

export type TemporalUpscalerTrajectoryPhase =
  | 'warmup'
  | 'accelerate'
  | 'constant-velocity'
  | 'disocclusion'
  | 'decelerate'
  | 'motion-stop'
  | 'camera-cut'
  | 'resolution-jump';

export type TemporalUpscalerReportedAntialiasMode =
  | 'temporal-upscaler'
  | 'taa'
  | 'taau'
  | 'fxaa'
  | 'msaa'
  | 'none'
  | 'fallback';

export type TemporalUpscalerConvergenceTrigger = 'motion-stop' | 'camera-cut' | 'resolution-jump';

export type TemporalUpscalerDegradationKind =
  | 'healthy'
  | 'wrong-velocity'
  | 'stale-history'
  | 'rejected-all-history'
  | 'extra-blur'
  | 'overshoot-sharpening'
  | 'incomplete-or-mode-mismatch';

/** One tracked persistent surface sample across frames (follows reprojected coordinates). */
export interface TemporalUpscalerTrackedSurfaceSample {
  readonly surfaceId: number;
  readonly x: number;
  readonly y: number;
  readonly visible: boolean;
}

/** Deterministic per-frame ground truth and observed linear HDR/LDR RGB buffers (3 or 4 channels). */
export interface TemporalUpscalerTrajectoryFrameInput {
  readonly submittedFrame: number;
  readonly deltaSeconds: number;
  readonly phase: TemporalUpscalerTrajectoryPhase;
  readonly antialiasMode: TemporalUpscalerReportedAntialiasMode;
  readonly renderScale: number;
  readonly inputWidth: number;
  readonly inputHeight: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly jitterPixels: readonly [number, number];
  readonly seed: number;
  /** Observed TemporalUpscaler linear RGB(A) output at `(outputWidth, outputHeight)`, stride `channels`. */
  readonly outputLinear: Float32Array | readonly number[];
  /** Same-pose spatial supersampled linear RGB(A) reference at `(outputWidth, outputHeight)`. */
  readonly referenceLinear: Float32Array | readonly number[];
  readonly channels?: 3 | 4;
  /** Newly exposed background mask (`length === outputWidth * outputHeight`, non-zero = disoccluded). */
  readonly disoccludedMask?: Uint8Array | readonly boolean[];
  /** Old foreground linear RGB (`length === outputWidth * outputHeight * 3`) that previously covered the pixel. */
  readonly oldForegroundRgb?: Float32Array | readonly number[];
  /** Motion-aligned foreground/window-frame ROI mask (`length === outputWidth * outputHeight`). */
  readonly movingRoiMask?: Uint8Array | readonly boolean[];
  /** Thin-line foreground pixels inside the moving ROI (`length === outputWidth * outputHeight`). */
  readonly thinLineMask?: Uint8Array | readonly boolean[];
  /** Continuously visible surface samples updated with true surface reprojection each frame. */
  readonly trackedSurfaces?: readonly TemporalUpscalerTrackedSurfaceSample[];
  /** Optional convergence trigger starting on this frame (`restIndex = 0`). */
  readonly convergenceTrigger?: TemporalUpscalerConvergenceTrigger;
  /** Optional `.rhitape` digest recorded on this frame. */
  readonly tapeDigest?: string;
  /** Optional `.rhitape` path recorded on this frame. */
  readonly tapePath?: string;
}

export interface TemporalUpscalerGhostingThresholds {
  /** Minimum L2 RGB distance between old foreground and new background to normalize residual. Default `0.05`. */
  readonly minColorDelta?: number;
  /** Normalized residual threshold above which old-color ghosting is counted. Default `0.10`. */
  readonly residualTolerance?: number;
}

export interface TemporalUpscalerGhostingMetrics {
  readonly status: 'clean' | 'recovered' | 'unrecovered';
  readonly recovered: boolean;
  readonly evaluatedPixelFrames: number;
  readonly lowContrastExcludedCount: number;
  readonly peakResidual: number;
  readonly peakFrame: number | null;
  readonly peakPixel: readonly [number, number] | null;
  readonly exceedPixelFrames: number;
  readonly peakExceedAreaRatio: number;
  readonly firstExceedFrame: number | null;
  readonly lastExceedFrame: number | null;
  readonly maxConsecutiveFrames: number;
  readonly recoveryFrames: number | null;
  readonly recoveryMs: number | null;
}

export interface TemporalUpscalerSharpnessMetrics {
  readonly evaluatedFrames: number;
  readonly edgeContrastRatio: number;
  readonly minFrameEdgeContrastRatio: number;
  readonly thinLineBreakRate: number;
  readonly maxFrameThinLineBreakRate: number;
  readonly referenceMae: number;
  readonly referenceP95: number;
  readonly overshootPeak: number;
  readonly overshootRatio: number;
  readonly worstFrame: number | null;
  readonly worstPixel: readonly [number, number] | null;
}

export interface TemporalUpscalerFlickerMetrics {
  readonly trackedPairs: number;
  readonly meanErrorDelta: number;
  readonly p95ErrorDelta: number;
  readonly worstTileMeanDelta: number;
  readonly worstTileOrigin: readonly [number, number] | null;
  readonly alternatingRatio: number;
  readonly peakErrorDelta: number;
  readonly worstFrame: number | null;
  readonly worstPixel: readonly [number, number] | null;
}

export interface TemporalUpscalerConvergenceEventMetrics {
  readonly trigger: TemporalUpscalerConvergenceTrigger;
  readonly startFrame: number;
  readonly observedFrames: number;
  readonly converged: boolean;
  readonly firstConvergedOffset: number | null;
  readonly firstConvergedFrame: number | null;
  readonly convergenceMs: number | null;
  readonly secondaryRegression: boolean;
  readonly initialMeanMae: number;
  readonly settledMeanMae: number;
  readonly settledP95Error: number;
  readonly settledP99Error: number;
  readonly settledWorstTileMae: number;
  readonly settledWorstTileOrigin: readonly [number, number];
}

export interface TemporalUpscalerWorstRegionSummary {
  readonly tileOrigin: readonly [number, number];
  readonly tileSize: readonly [number, number];
  readonly peakPixel: readonly [number, number];
  readonly peakFrame: number;
  readonly firstFrame: number;
  readonly lastFrame: number;
  readonly recoveryFrame: number | null;
  readonly peakScore: number;
  readonly metric: 'ghosting' | 'sharpness' | 'flicker' | 'convergence';
}

export interface TemporalUpscalerTrajectoryValidation {
  readonly valid: boolean;
  readonly expectedFrames: number;
  readonly observedFrames: number;
  readonly failureReasons: readonly string[];
}

export interface TemporalUpscalerTrajectoryEvaluationOptions
  extends TemporalUpscalerGhostingThresholds {
  readonly expectedFrames?: number;
  readonly requireTemporalUpscalerMode?: boolean;
  readonly convergenceMeanTolerance?: number;
  readonly convergenceP95Tolerance?: number;
  readonly convergenceWorstTileTolerance?: number;
  readonly convergenceHoldFrames?: number;
  readonly overshootEpsilon?: number;
  readonly maxWorstRegions?: number;
}

export interface TemporalUpscalerTrajectoryReport {
  readonly validation: TemporalUpscalerTrajectoryValidation;
  readonly ghosting: TemporalUpscalerGhostingMetrics;
  readonly sharpness: TemporalUpscalerSharpnessMetrics;
  readonly flicker: TemporalUpscalerFlickerMetrics;
  readonly convergence: readonly TemporalUpscalerConvergenceEventMetrics[];
  readonly worstRegions: readonly TemporalUpscalerWorstRegionSummary[];
  readonly degradation: {
    readonly kind: TemporalUpscalerDegradationKind;
    readonly firstAnomalyFrame: number | null;
    readonly peakFrame: number | null;
    readonly recoveryFrame: number | null;
    readonly summary: string;
  };
}

export interface TemporalUpscalerCiLaneRecord {
  readonly id: string;
  readonly execution: 'compute' | 'raster' | 'host';
  readonly executionChannel?: 'compute' | 'raster' | 'host';
  readonly required: boolean;
  readonly status: 'executed' | 'skipped' | 'fallback';
  readonly antialiasMode: TemporalUpscalerReportedAntialiasMode;
  readonly expectedFrames: number;
  readonly completedFrames: number;
  readonly reason?: string;
  readonly jobName?: string;
  readonly commitSha?: string;
  readonly deviceBackend?: string;
  readonly gpuBackend?: string;
  readonly expectedEntryPoints?: readonly string[];
  readonly shaderEntryPoints?: readonly string[];
  readonly bindingSummary?: string;
  readonly gpuSubmissions?: number;
  readonly expectedDrawSubmissions?: number;
  readonly drawSubmissions?: number;
  readonly readbackSubmissions?: number;
  readonly expectedReadbacks?: number;
  readonly completedReadbacks?: number;
  readonly requireStructuredMetadata?: boolean;
}

export interface TemporalUpscalerCiExecutionLedgerReport {
  readonly passed: boolean;
  readonly executedCount: number;
  readonly skippedCount: number;
  readonly fallbackCount: number;
  readonly failures: readonly string[];
  readonly lanes: readonly TemporalUpscalerCiLaneRecord[];
}

const TILE_SIZE = 8;

function readRgb(
  buf: Float32Array | readonly number[],
  pixelIndex: number,
  channels: 3 | 4,
): readonly [number, number, number] {
  const base = pixelIndex * channels;
  return [buf[base] ?? 0, buf[base + 1] ?? 0, buf[base + 2] ?? 0];
}

function luma(rgb: readonly [number, number, number]): number {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function maskAt(mask: Uint8Array | readonly boolean[] | undefined, index: number): boolean {
  if (mask === undefined) return false;
  return Boolean(mask[index]);
}

function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
  return sorted[pos] ?? 0;
}

export function validateTemporalUpscalerTrajectoryCompleteness(
  frames: readonly TemporalUpscalerTrajectoryFrameInput[],
  expectedFrames = frames.length,
  requireTemporalUpscalerMode = true,
): TemporalUpscalerTrajectoryValidation {
  const reasons: string[] = [];
  if (frames.length === 0) reasons.push('empty-trajectory');
  if (frames.length !== expectedFrames) {
    reasons.push(`frame-count-mismatch:expected=${expectedFrames},actual=${frames.length}`);
  }
  const first = frames[0];
  const baseFrame = first?.submittedFrame ?? 0;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (f === undefined) continue;
    if (f.submittedFrame !== baseFrame + i) {
      reasons.push(
        `non-contiguous-frame:index=${i},expected=${baseFrame + i},submitted=${f.submittedFrame}`,
      );
    }
    if (requireTemporalUpscalerMode && f.antialiasMode !== 'temporal-upscaler') {
      reasons.push(`antialias-mode-mismatch:frame=${f.submittedFrame},mode=${f.antialiasMode}`);
    }
    if (
      first !== undefined &&
      f.phase !== 'resolution-jump' &&
      (f.outputWidth !== first.outputWidth || f.outputHeight !== first.outputHeight)
    ) {
      reasons.push(`unexpected-output-resize:frame=${f.submittedFrame}`);
    }
    const ch = f.channels ?? 4;
    const expectedLen = f.outputWidth * f.outputHeight * ch;
    if (f.outputLinear.length < expectedLen || f.referenceLinear.length < expectedLen) {
      reasons.push(`buffer-length-mismatch:frame=${f.submittedFrame}`);
    }
  }
  return {
    valid: reasons.length === 0,
    expectedFrames,
    observedFrames: frames.length,
    failureReasons: reasons,
  };
}

function computeGhostingPixelResidual(
  out: readonly [number, number, number],
  bg: readonly [number, number, number],
  fg: readonly [number, number, number],
  minDeltaSq: number,
): { readonly lowContrast: boolean; readonly residual: number } {
  const dx = fg[0] - bg[0];
  const dy = fg[1] - bg[1];
  const dz = fg[2] - bg[2];
  const lenSq = dx * dx + dy * dy + dz * dz;
  if (lenSq < minDeltaSq) return { lowContrast: true, residual: 0 };
  const ox = out[0] - bg[0];
  const oy = out[1] - bg[1];
  const oz = out[2] - bg[2];
  const proj = (ox * dx + oy * dy + oz * dz) / lenSq;
  return { lowContrast: false, residual: Math.max(0, proj) };
}

interface ActiveDisocclusionSite {
  readonly revealFrame: number;
  readonly fg: readonly [number, number, number];
}

function seedFrameDisocclusionSites(
  frame: TemporalUpscalerTrajectoryFrameInput,
  totalPixels: number,
  activeSites: Map<number, ActiveDisocclusionSite>,
): void {
  if (frame.disoccludedMask === undefined || frame.oldForegroundRgb === undefined) return;
  for (let p = 0; p < totalPixels; p++) {
    if (maskAt(frame.disoccludedMask, p)) {
      activeSites.set(p, {
        revealFrame: frame.submittedFrame,
        fg: readRgb(frame.oldForegroundRgb, p, 3),
      });
    }
  }
}

interface GhostAccumulator {
  evaluatedPixelFrames: number;
  lowContrastExcludedCount: number;
  peakResidual: number;
  peakFrame: number | null;
  peakPixel: readonly [number, number] | null;
  exceedPixelFrames: number;
  firstExceedFrame: number | null;
  lastExceedFrame: number | null;
  firstRevealWithExceed: number | null;
}

function stepFrameDisocclusionSites(
  frame: TemporalUpscalerTrajectoryFrameInput,
  activeSites: Map<number, ActiveDisocclusionSite>,
  minDeltaSq: number,
  tol: number,
  acc: GhostAccumulator,
  regionHits: Map<string, TemporalUpscalerWorstRegionSummary> | undefined,
): number {
  const ch = frame.channels ?? 4;
  const totalPixels = frame.outputWidth * frame.outputHeight;
  let frameExceedCount = 0;
  for (const [p, site] of activeSites) {
    if (p >= totalPixels) continue;
    const res = computeGhostingPixelResidual(
      readRgb(frame.outputLinear, p, ch),
      readRgb(frame.referenceLinear, p, ch),
      site.fg,
      minDeltaSq,
    );
    if (res.lowContrast) {
      if (frame.submittedFrame === site.revealFrame) acc.lowContrastExcludedCount += 1;
      activeSites.delete(p);
      continue;
    }
    acc.evaluatedPixelFrames += 1;
    const x = p % frame.outputWidth;
    const y = Math.floor(p / frame.outputWidth);
    if (res.residual > acc.peakResidual) {
      acc.peakResidual = res.residual;
      acc.peakFrame = frame.submittedFrame;
      acc.peakPixel = [x, y];
    }
    if (res.residual > tol) {
      frameExceedCount += 1;
      acc.exceedPixelFrames += 1;
      acc.firstExceedFrame ??= frame.submittedFrame;
      acc.lastExceedFrame = frame.submittedFrame;
      acc.firstRevealWithExceed ??= site.revealFrame;
      recordRegionHit(regionHits, frame, x, y, res.residual, 'ghosting');
    } else if (frame.submittedFrame > site.revealFrame) {
      activeSites.delete(p);
    }
  }
  return frameExceedCount;
}

export function evaluateTemporalUpscalerGhosting(
  frames: readonly TemporalUpscalerTrajectoryFrameInput[],
  options: TemporalUpscalerGhostingThresholds = {},
  regionHits?: Map<string, TemporalUpscalerWorstRegionSummary>,
): TemporalUpscalerGhostingMetrics {
  const minDelta = options.minColorDelta ?? 0.05;
  const minDeltaSq = minDelta * minDelta;
  const tol = options.residualTolerance ?? 0.1;
  const activeSites = new Map<number, ActiveDisocclusionSite>();
  const acc: GhostAccumulator = {
    evaluatedPixelFrames: 0,
    lowContrastExcludedCount: 0,
    peakResidual: 0,
    peakFrame: null,
    peakPixel: null,
    exceedPixelFrames: 0,
    firstExceedFrame: null,
    lastExceedFrame: null,
    firstRevealWithExceed: null,
  };
  let peakExceedAreaRatio = 0;
  let consecutive = 0;
  let maxConsecutiveFrames = 0;
  let lastFrameHasExceed = false;

  for (const frame of frames) {
    const totalPixels = frame.outputWidth * frame.outputHeight;
    seedFrameDisocclusionSites(frame, totalPixels, activeSites);
    const frameExceedCount = stepFrameDisocclusionSites(
      frame,
      activeSites,
      minDeltaSq,
      tol,
      acc,
      regionHits,
    );
    const areaRatio = totalPixels > 0 ? frameExceedCount / totalPixels : 0;
    if (areaRatio > peakExceedAreaRatio) peakExceedAreaRatio = areaRatio;
    consecutive = frameExceedCount > 0 ? consecutive + 1 : 0;
    if (consecutive > maxConsecutiveFrames) maxConsecutiveFrames = consecutive;
    lastFrameHasExceed = frameExceedCount > 0;
  }

  const dt = frames[0]?.deltaSeconds ?? 1 / 60;
  if (acc.firstExceedFrame === null) {
    return {
      status: 'clean',
      recovered: true,
      evaluatedPixelFrames: acc.evaluatedPixelFrames,
      lowContrastExcludedCount: acc.lowContrastExcludedCount,
      peakResidual: acc.peakResidual,
      peakFrame: acc.peakFrame,
      peakPixel: acc.peakPixel,
      exceedPixelFrames: 0,
      peakExceedAreaRatio: 0,
      firstExceedFrame: null,
      lastExceedFrame: null,
      maxConsecutiveFrames: 0,
      recoveryFrames: 0,
      recoveryMs: 0,
    };
  }
  const lastSubmittedFrame = frames[frames.length - 1]?.submittedFrame ?? frames.length - 1;
  const recovered =
    !lastFrameHasExceed && acc.lastExceedFrame !== null && acc.lastExceedFrame < lastSubmittedFrame;
  const startRef = acc.firstRevealWithExceed ?? acc.firstExceedFrame;
  const recoveryFrames =
    recovered && acc.lastExceedFrame !== null ? acc.lastExceedFrame - startRef + 1 : null;
  return {
    status: recovered ? 'recovered' : 'unrecovered',
    recovered,
    evaluatedPixelFrames: acc.evaluatedPixelFrames,
    lowContrastExcludedCount: acc.lowContrastExcludedCount,
    peakResidual: acc.peakResidual,
    peakFrame: acc.peakFrame,
    peakPixel: acc.peakPixel,
    exceedPixelFrames: acc.exceedPixelFrames,
    peakExceedAreaRatio,
    firstExceedFrame: acc.firstExceedFrame,
    lastExceedFrame: acc.lastExceedFrame,
    maxConsecutiveFrames,
    recoveryFrames,
    recoveryMs: recoveryFrames === null ? null : Number((recoveryFrames * dt * 1000).toFixed(2)),
  };
}

function localMinMaxLuma(
  buf: Float32Array | readonly number[],
  w: number,
  h: number,
  ch: 3 | 4,
  cx: number,
  cy: number,
): readonly [number, number] {
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (let dy = -1; dy <= 1; dy++) {
    const y = Math.min(h - 1, Math.max(0, cy + dy));
    for (let dx = -1; dx <= 1; dx++) {
      const x = Math.min(w - 1, Math.max(0, cx + dx));
      const v = luma(readRgb(buf, y * w + x, ch));
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  return [lo, hi];
}

interface SharpnessFrameScan {
  readonly roiCount: number;
  readonly edgeRatio: number;
  readonly linePixels: number;
  readonly brokenPixels: number;
}

function scanSharpnessFrame(
  frame: TemporalUpscalerTrajectoryFrameInput,
  overshootEpsilon: number,
  errors: number[],
  state: {
    overshootPeak: number;
    overshootCount: number;
    worstErr: number;
    worstFrame: number | null;
    worstPixel: readonly [number, number] | null;
  },
  regionHits: Map<string, TemporalUpscalerWorstRegionSummary> | undefined,
): SharpnessFrameScan {
  const w = frame.outputWidth;
  const h = frame.outputHeight;
  const ch = frame.channels ?? 4;
  let refEdgeSum = 0;
  let outEdgeSum = 0;
  let linePixels = 0;
  let brokenPixels = 0;
  let roiCount = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (!maskAt(frame.movingRoiMask, idx)) continue;
      roiCount += 1;
      const outL = luma(readRgb(frame.outputLinear, idx, ch));
      const refL = luma(readRgb(frame.referenceLinear, idx, ch));
      const err = Math.abs(outL - refL);
      errors.push(err);
      if (err > state.worstErr) {
        state.worstErr = err;
        state.worstFrame = frame.submittedFrame;
        state.worstPixel = [x, y];
      }
      if (err > 0.08) recordRegionHit(regionHits, frame, x, y, err, 'sharpness');
      const [refLo, refHi] = localMinMaxLuma(frame.referenceLinear, w, h, ch, x, y);
      const refSpan = refHi - refLo;
      if (refSpan > 0.05) {
        const [outLo, outHi] = localMinMaxLuma(frame.outputLinear, w, h, ch, x, y);
        refEdgeSum += refSpan;
        outEdgeSum += outHi - outLo;
      }
      const over = Math.max(0, outL - (refHi + overshootEpsilon), refLo - overshootEpsilon - outL);
      if (over > 0) {
        state.overshootCount += 1;
        if (over > state.overshootPeak) state.overshootPeak = over;
      }
      if (maskAt(frame.thinLineMask, idx) && refSpan > 0.05) {
        linePixels += 1;
        if (Math.abs(outL - refLo) < 0.45 * Math.abs(refL - refLo)) brokenPixels += 1;
      }
    }
  }
  return {
    roiCount,
    edgeRatio: refEdgeSum > 1e-6 ? outEdgeSum / refEdgeSum : 1,
    linePixels,
    brokenPixels,
  };
}

export function evaluateTemporalUpscalerSharpness(
  frames: readonly TemporalUpscalerTrajectoryFrameInput[],
  overshootEpsilon = 0.015,
  regionHits?: Map<string, TemporalUpscalerWorstRegionSummary>,
): TemporalUpscalerSharpnessMetrics {
  let evaluatedFrames = 0;
  let contrastRatioSum = 0;
  let minFrameEdgeContrastRatio = 1;
  let brokenTotal = 0;
  let lineTotal = 0;
  let maxFrameThinLineBreakRate = 0;
  let roiPixelTotal = 0;
  const errors: number[] = [];
  const state = {
    overshootPeak: 0,
    overshootCount: 0,
    worstErr: 0,
    worstFrame: null as number | null,
    worstPixel: null as readonly [number, number] | null,
  };

  for (const frame of frames) {
    if (frame.movingRoiMask === undefined) continue;
    const scan = scanSharpnessFrame(frame, overshootEpsilon, errors, state, regionHits);
    if (scan.roiCount === 0) continue;
    roiPixelTotal += scan.roiCount;
    brokenTotal += scan.brokenPixels;
    lineTotal += scan.linePixels;
    evaluatedFrames += 1;
    contrastRatioSum += scan.edgeRatio;
    if (scan.edgeRatio < minFrameEdgeContrastRatio) minFrameEdgeContrastRatio = scan.edgeRatio;
    if (scan.linePixels > 0) {
      const br = scan.brokenPixels / scan.linePixels;
      if (br > maxFrameThinLineBreakRate) maxFrameThinLineBreakRate = br;
    }
  }

  const mae = errors.length > 0 ? errors.reduce((s, v) => s + v, 0) / errors.length : 0;
  return {
    evaluatedFrames,
    edgeContrastRatio: evaluatedFrames > 0 ? contrastRatioSum / evaluatedFrames : 1,
    minFrameEdgeContrastRatio: evaluatedFrames > 0 ? minFrameEdgeContrastRatio : 1,
    thinLineBreakRate: lineTotal > 0 ? brokenTotal / lineTotal : 0,
    maxFrameThinLineBreakRate,
    referenceMae: mae,
    referenceP95: quantile(errors, 0.95),
    overshootPeak: state.overshootPeak,
    overshootRatio: roiPixelTotal > 0 ? state.overshootCount / roiPixelTotal : 0,
    worstFrame: state.worstFrame,
    worstPixel: state.worstPixel,
  };
}

interface PrevSurfaceState {
  readonly frame: number;
  readonly signedError: number;
  readonly prevDelta: number | null;
}

function recordFlickerSample(
  frame: TemporalUpscalerTrajectoryFrameInput,
  sample: TemporalUpscalerTrackedSurfaceSample,
  history: Map<number | string, PrevSurfaceState>,
  deltas: number[],
  tileSums: Map<string, { sum: number; count: number; ox: number; oy: number }>,
  counters: {
    alternating: number;
    alternatingEligible: number;
    peakErrorDelta: number;
    worstFrame: number | null;
    worstPixel: readonly [number, number] | null;
  },
  regionHits: Map<string, TemporalUpscalerWorstRegionSummary> | undefined,
): void {
  const ch = frame.channels ?? 4;
  const w = frame.outputWidth;
  const h = frame.outputHeight;
  const sx = Math.round(sample.x);
  const sy = Math.round(sample.y);
  if (!sample.visible || sx < 0 || sx >= w || sy < 0 || sy >= h) {
    history.delete(sample.surfaceId);
    return;
  }
  const p = sy * w + sx;
  if (maskAt(frame.disoccludedMask, p)) {
    history.delete(sample.surfaceId);
    return;
  }
  const signedError =
    luma(readRgb(frame.outputLinear, p, ch)) - luma(readRgb(frame.referenceLinear, p, ch));
  const prev = history.get(sample.surfaceId);
  let signedDelta: number | null = null;
  if (prev !== undefined && prev.frame === frame.submittedFrame - 1) {
    signedDelta = signedError - prev.signedError;
    const absDelta = Math.abs(signedDelta);
    deltas.push(absDelta);
    const ox = Math.floor(sx / TILE_SIZE) * TILE_SIZE;
    const oy = Math.floor(sy / TILE_SIZE) * TILE_SIZE;
    const key = `${ox},${oy}`;
    const slot = tileSums.get(key) ?? { sum: 0, count: 0, ox, oy };
    slot.sum += absDelta;
    slot.count += 1;
    tileSums.set(key, slot);
    if (prev.prevDelta !== null && Math.abs(prev.prevDelta) > 1e-4 && absDelta > 1e-4) {
      counters.alternatingEligible += 1;
      if (signedDelta * prev.prevDelta < 0) counters.alternating += 1;
    }
    if (absDelta > counters.peakErrorDelta) {
      counters.peakErrorDelta = absDelta;
      counters.worstFrame = frame.submittedFrame;
      counters.worstPixel = [sx, sy];
    }
    if (absDelta > 0.08) recordRegionHit(regionHits, frame, sx, sy, absDelta, 'flicker');
  }
  history.set(sample.surfaceId, {
    frame: frame.submittedFrame,
    signedError,
    prevDelta: signedDelta,
  });
}

export function evaluateTemporalUpscalerFlicker(
  frames: readonly TemporalUpscalerTrajectoryFrameInput[],
  regionHits?: Map<string, TemporalUpscalerWorstRegionSummary>,
): TemporalUpscalerFlickerMetrics {
  const history = new Map<number | string, PrevSurfaceState>();
  const deltas: number[] = [];
  const tileSums = new Map<string, { sum: number; count: number; ox: number; oy: number }>();
  const counters = {
    alternating: 0,
    alternatingEligible: 0,
    peakErrorDelta: 0,
    worstFrame: null as number | null,
    worstPixel: null as readonly [number, number] | null,
  };

  for (const frame of frames) {
    if (frame.trackedSurfaces === undefined) continue;
    for (const sample of frame.trackedSurfaces) {
      recordFlickerSample(frame, sample, history, deltas, tileSums, counters, regionHits);
    }
  }

  let worstTileMeanDelta = 0;
  let worstTileOrigin: readonly [number, number] | null = null;
  for (const slot of tileSums.values()) {
    const mean = slot.sum / slot.count;
    if (mean > worstTileMeanDelta) {
      worstTileMeanDelta = mean;
      worstTileOrigin = [slot.ox, slot.oy];
    }
  }
  const meanErrorDelta = deltas.length > 0 ? deltas.reduce((s, v) => s + v, 0) / deltas.length : 0;
  return {
    trackedPairs: deltas.length,
    meanErrorDelta,
    p95ErrorDelta: quantile(deltas, 0.95),
    worstTileMeanDelta,
    worstTileOrigin,
    alternatingRatio:
      counters.alternatingEligible > 0 ? counters.alternating / counters.alternatingEligible : 0,
    peakErrorDelta: counters.peakErrorDelta,
    worstFrame: counters.worstFrame,
    worstPixel: counters.worstPixel,
  };
}

function frameConvergenceStats(frame: TemporalUpscalerTrajectoryFrameInput): {
  readonly meanMae: number;
  readonly p95Error: number;
  readonly p99Error: number;
  readonly worstTileMae: number;
  readonly worstTileOrigin: readonly [number, number];
} {
  const w = frame.outputWidth;
  const h = frame.outputHeight;
  const ch = frame.channels ?? 4;
  const errors = new Array<number>(w * h);
  let sum = 0;
  for (let i = 0; i < w * h; i++) {
    const out = readRgb(frame.outputLinear, i, ch);
    const ref = readRgb(frame.referenceLinear, i, ch);
    const e =
      (Math.abs(out[0] - ref[0]) + Math.abs(out[1] - ref[1]) + Math.abs(out[2] - ref[2])) / 3;
    errors[i] = e;
    sum += e;
  }
  let worstTileMae = 0;
  let worstTileOrigin: readonly [number, number] = [0, 0];
  for (let ty = 0; ty < h; ty += TILE_SIZE) {
    for (let tx = 0; tx < w; tx += TILE_SIZE) {
      let tileSum = 0;
      let tileCount = 0;
      const yEnd = Math.min(h, ty + TILE_SIZE);
      const xEnd = Math.min(w, tx + TILE_SIZE);
      for (let y = ty; y < yEnd; y++) {
        for (let x = tx; x < xEnd; x++) {
          tileSum += errors[y * w + x] ?? 0;
          tileCount += 1;
        }
      }
      const tileMean = tileCount > 0 ? tileSum / tileCount : 0;
      if (tileMean > worstTileMae) {
        worstTileMae = tileMean;
        worstTileOrigin = [tx, ty];
      }
    }
  }
  return {
    meanMae: w * h > 0 ? sum / (w * h) : 0,
    p95Error: quantile(errors, 0.95),
    p99Error: quantile(errors, 0.99),
    worstTileMae,
    worstTileOrigin,
  };
}

function findFirstConvergedHoldOffset(within: readonly boolean[], hold: number): number | null {
  const minRun = Math.min(hold, within.length);
  for (let i = 0; i < within.length; i++) {
    const needed = Math.min(hold, within.length - i);
    if (needed < minRun || !within[i]) continue;
    let okRun = true;
    for (let k = 1; k < needed; k++) {
      if (!within[i + k]) okRun = false;
    }
    if (okRun) return i;
  }
  return null;
}

function evaluateSingleConvergenceWindow(
  startFrameObj: TemporalUpscalerTrajectoryFrameInput,
  trigger: TemporalUpscalerConvergenceTrigger,
  slice: readonly TemporalUpscalerTrajectoryFrameInput[],
  meanTol: number,
  p95Tol: number,
  tileTol: number,
  hold: number,
): TemporalUpscalerConvergenceEventMetrics {
  const stats = slice.map(frameConvergenceStats);
  const within = stats.map(
    (s) => s.meanMae <= meanTol && s.p95Error <= p95Tol && s.worstTileMae <= tileTol,
  );
  const firstOffset = findFirstConvergedHoldOffset(within, hold);
  const secondaryRegression =
    firstOffset !== null && within.slice(firstOffset + hold).some((okFlag) => !okFlag);
  const fallback = {
    meanMae: 0,
    p95Error: 0,
    p99Error: 0,
    worstTileMae: 0,
    worstTileOrigin: [0, 0] as const,
  };
  const initial = stats[0] ?? fallback;
  const last = stats.at(-1) ?? initial;
  return {
    trigger,
    startFrame: startFrameObj.submittedFrame,
    observedFrames: slice.length,
    converged: firstOffset !== null && !secondaryRegression,
    firstConvergedOffset: firstOffset,
    firstConvergedFrame: firstOffset === null ? null : startFrameObj.submittedFrame + firstOffset,
    convergenceMs:
      firstOffset === null
        ? null
        : Number((firstOffset * startFrameObj.deltaSeconds * 1000).toFixed(2)),
    secondaryRegression,
    initialMeanMae: initial.meanMae,
    settledMeanMae: last.meanMae,
    settledP95Error: last.p95Error,
    settledP99Error: last.p99Error,
    settledWorstTileMae: last.worstTileMae,
    settledWorstTileOrigin: last.worstTileOrigin,
  };
}

export function evaluateTemporalUpscalerConvergence(
  frames: readonly TemporalUpscalerTrajectoryFrameInput[],
  options: TemporalUpscalerTrajectoryEvaluationOptions = {},
): readonly TemporalUpscalerConvergenceEventMetrics[] {
  const meanTol = options.convergenceMeanTolerance ?? 0.045;
  const p95Tol = options.convergenceP95Tolerance ?? 0.14;
  const tileTol = options.convergenceWorstTileTolerance ?? 0.12;
  const hold = Math.max(1, options.convergenceHoldFrames ?? 3);
  const triggerIndices: number[] = [];
  for (let i = 0; i < frames.length; i++) {
    if (frames[i]?.convergenceTrigger !== undefined) triggerIndices.push(i);
  }
  const results: TemporalUpscalerConvergenceEventMetrics[] = [];
  for (let t = 0; t < triggerIndices.length; t++) {
    const startIdx = triggerIndices[t] ?? 0;
    const endIdx = triggerIndices[t + 1] ?? frames.length;
    const startFrameObj = frames[startIdx];
    if (startFrameObj?.convergenceTrigger === undefined) continue;
    results.push(
      evaluateSingleConvergenceWindow(
        startFrameObj,
        startFrameObj.convergenceTrigger,
        frames.slice(startIdx, endIdx),
        meanTol,
        p95Tol,
        tileTol,
        hold,
      ),
    );
  }
  return results;
}

function recordRegionHit(
  map: Map<string, TemporalUpscalerWorstRegionSummary> | undefined,
  frame: TemporalUpscalerTrajectoryFrameInput,
  x: number,
  y: number,
  score: number,
  metric: TemporalUpscalerWorstRegionSummary['metric'],
): void {
  if (map === undefined) return;
  const ox = Math.floor(x / TILE_SIZE) * TILE_SIZE;
  const oy = Math.floor(y / TILE_SIZE) * TILE_SIZE;
  const tw = Math.min(TILE_SIZE, frame.outputWidth - ox);
  const th = Math.min(TILE_SIZE, frame.outputHeight - oy);
  const key = `${metric}:${ox},${oy}`;
  const prev = map.get(key);
  if (prev === undefined) {
    map.set(key, {
      tileOrigin: [ox, oy],
      tileSize: [tw, th],
      peakPixel: [x, y],
      peakFrame: frame.submittedFrame,
      firstFrame: frame.submittedFrame,
      lastFrame: frame.submittedFrame,
      recoveryFrame: null,
      peakScore: score,
      metric,
    });
    return;
  }
  const better =
    score > prev.peakScore || (score === prev.peakScore && frame.submittedFrame < prev.peakFrame);
  map.set(key, {
    ...prev,
    peakPixel: better ? [x, y] : prev.peakPixel,
    peakFrame: better ? frame.submittedFrame : prev.peakFrame,
    firstFrame: Math.min(prev.firstFrame, frame.submittedFrame),
    lastFrame: Math.max(prev.lastFrame, frame.submittedFrame),
    peakScore: better ? score : prev.peakScore,
  });
}

export interface TemporalUpscalerDegradationClassificationOptions {
  readonly overshootPeakCeiling?: number;
}

function resolveGhostingRecoveryFrame(
  ghosting: TemporalUpscalerGhostingMetrics,
  totalFrames: number,
): number | null {
  return ghosting.recovered && ghosting.lastExceedFrame !== null
    ? Math.min(totalFrames - 1, ghosting.lastExceedFrame + 1)
    : null;
}

function classifyGhostingOrMotionDegradation(
  ghosting: TemporalUpscalerGhostingMetrics,
  sharpness: TemporalUpscalerSharpnessMetrics,
  totalFrames: number,
): TemporalUpscalerTrajectoryReport['degradation'] | null {
  if (!ghosting.recovered || ghosting.peakResidual > 0.45 || ghosting.maxConsecutiveFrames >= 3) {
    return {
      kind: 'stale-history',
      firstAnomalyFrame: ghosting.firstExceedFrame,
      peakFrame: ghosting.peakFrame,
      recoveryFrame: resolveGhostingRecoveryFrame(ghosting, totalFrames),
      summary: `Disocclusion stale-history residual peak=${ghosting.peakResidual.toFixed(3)} over ${ghosting.maxConsecutiveFrames} consecutive frame(s)`,
    };
  }
  if (ghosting.peakResidual > 0.18 && sharpness.referenceMae > 0.09) {
    return {
      kind: 'wrong-velocity',
      firstAnomalyFrame: ghosting.firstExceedFrame ?? sharpness.worstFrame,
      peakFrame: ghosting.peakFrame ?? sharpness.worstFrame,
      recoveryFrame: resolveGhostingRecoveryFrame(ghosting, totalFrames),
      summary: `Simultaneous motion-aligned error (${sharpness.referenceMae.toFixed(3)}) and disocclusion residual (${ghosting.peakResidual.toFixed(3)}) indicate wrong reprojection velocity`,
    };
  }
  return null;
}

export function classifyTemporalUpscalerTrajectoryDegradation(
  validation: TemporalUpscalerTrajectoryValidation,
  ghosting: TemporalUpscalerGhostingMetrics,
  sharpness: TemporalUpscalerSharpnessMetrics,
  flicker: TemporalUpscalerFlickerMetrics,
  convergence: readonly TemporalUpscalerConvergenceEventMetrics[],
  totalFrames: number,
  options: TemporalUpscalerDegradationClassificationOptions = {},
): TemporalUpscalerTrajectoryReport['degradation'] {
  if (!validation.valid) {
    return {
      kind: 'incomplete-or-mode-mismatch',
      firstAnomalyFrame: 0,
      peakFrame: 0,
      recoveryFrame: null,
      summary: `Trajectory validation failed: ${validation.failureReasons.join('; ')}`,
    };
  }
  const convFailed = convergence.some((c) => !c.converged);
  const overshootCeiling = options.overshootPeakCeiling ?? 0.55;
  if (sharpness.overshootPeak > overshootCeiling && sharpness.overshootRatio > 0.04) {
    return {
      kind: 'overshoot-sharpening',
      firstAnomalyFrame: sharpness.worstFrame,
      peakFrame: sharpness.worstFrame,
      recoveryFrame: null,
      summary: `Overshoot peak ${sharpness.overshootPeak.toFixed(3)} exceeds reference bounds`,
    };
  }
  const ghostOrMotion = classifyGhostingOrMotionDegradation(ghosting, sharpness, totalFrames);
  if (ghostOrMotion !== null) return ghostOrMotion;
  if (flicker.p95ErrorDelta > 0.08 && (convFailed || sharpness.thinLineBreakRate > 0.2)) {
    return {
      kind: 'rejected-all-history',
      firstAnomalyFrame: flicker.worstFrame,
      peakFrame: flicker.worstFrame,
      recoveryFrame: null,
      summary: `Persistent surface flicker p95=${flicker.p95ErrorDelta.toFixed(3)} with non-convergent history`,
    };
  }
  if (sharpness.edgeContrastRatio < 0.72 || sharpness.thinLineBreakRate > 0.35) {
    return {
      kind: 'extra-blur',
      firstAnomalyFrame: sharpness.worstFrame,
      peakFrame: sharpness.worstFrame,
      recoveryFrame: null,
      summary: `Motion edge contrast ratio dropped to ${sharpness.edgeContrastRatio.toFixed(3)} (thin-line break=${sharpness.thinLineBreakRate.toFixed(3)})`,
    };
  }
  return {
    kind: 'healthy',
    firstAnomalyFrame: null,
    peakFrame: null,
    recoveryFrame: null,
    summary: 'All motion ghosting, sharpness, flicker, and convergence readings within bounds',
  };
}

export function evaluateTemporalUpscalerTrajectory(
  frames: readonly TemporalUpscalerTrajectoryFrameInput[],
  options: TemporalUpscalerTrajectoryEvaluationOptions = {},
): TemporalUpscalerTrajectoryReport {
  const validation = validateTemporalUpscalerTrajectoryCompleteness(
    frames,
    options.expectedFrames ?? frames.length,
    options.requireTemporalUpscalerMode ?? true,
  );
  const regionMap = new Map<string, TemporalUpscalerWorstRegionSummary>();
  const ghosting = evaluateTemporalUpscalerGhosting(frames, options, regionMap);
  const sharpness = evaluateTemporalUpscalerSharpness(
    frames,
    options.overshootEpsilon ?? 0.015,
    regionMap,
  );
  const flicker = evaluateTemporalUpscalerFlicker(frames, regionMap);
  const convergence = evaluateTemporalUpscalerConvergence(frames, options);
  const lastSubmittedFrame = frames[frames.length - 1]?.submittedFrame ?? frames.length - 1;
  const finalizedRegions = [...regionMap.values()]
    .map((r) => ({
      ...r,
      recoveryFrame: r.lastFrame < lastSubmittedFrame ? r.lastFrame + 1 : null,
    }))
    .sort(
      (a, b) =>
        b.peakScore - a.peakScore ||
        a.firstFrame - b.firstFrame ||
        a.peakPixel[0] - b.peakPixel[0] ||
        a.peakPixel[1] - b.peakPixel[1],
    )
    .slice(0, options.maxWorstRegions ?? 5);

  const degradation = classifyTemporalUpscalerTrajectoryDegradation(
    validation,
    ghosting,
    sharpness,
    flicker,
    convergence,
    frames.length,
  );
  return {
    validation,
    ghosting,
    sharpness,
    flicker,
    convergence,
    worstRegions: finalizedRegions,
    degradation,
  };
}

function hasCompleteStructuredMetadata(lane: TemporalUpscalerCiLaneRecord): boolean {
  if (!lane.jobName || !lane.commitSha || !lane.deviceBackend || !lane.bindingSummary) {
    return false;
  }
  return Boolean(lane.shaderEntryPoints && lane.shaderEntryPoints.length > 0);
}

function validateTemporalUpscalerCiLaneSubmissions(
  lane: TemporalUpscalerCiLaneRecord,
  failures: string[],
): void {
  if (lane.status !== 'executed') return;
  if (lane.gpuSubmissions !== undefined && lane.gpuSubmissions <= 0) {
    failures.push(`zero-gpu-submissions:lane=${lane.id},submissions=${lane.gpuSubmissions}`);
  }
  if (lane.drawSubmissions !== undefined && lane.drawSubmissions <= 0) {
    failures.push(`zero-draw-submissions:lane=${lane.id},drawSubmissions=${lane.drawSubmissions}`);
  }
  if (
    lane.expectedDrawSubmissions !== undefined &&
    lane.drawSubmissions !== lane.expectedDrawSubmissions
  ) {
    failures.push(
      `draw-submission-mismatch:lane=${lane.id},expected=${lane.expectedDrawSubmissions},observed=${lane.drawSubmissions ?? 0}`,
    );
  }
  if (
    lane.expectedReadbacks !== undefined &&
    (lane.completedReadbacks ?? 0) < lane.expectedReadbacks
  ) {
    failures.push(
      `missing-readbacks:lane=${lane.id},expected=${lane.expectedReadbacks},completed=${lane.completedReadbacks ?? 0}`,
    );
  }
}

function validateTemporalUpscalerCiLaneEntryPoints(
  lane: TemporalUpscalerCiLaneRecord,
  failures: string[],
): void {
  if (lane.status !== 'executed') return;
  const expected = lane.expectedEntryPoints;
  if (!expected || expected.length === 0) return;
  const observed = new Set(lane.shaderEntryPoints ?? []);
  for (const ep of expected) {
    if (!observed.has(ep)) {
      failures.push(`missing-expected-entry-point:lane=${lane.id},expected=${ep}`);
    }
  }
}

function validateTemporalUpscalerCiLaneExecution(
  lane: TemporalUpscalerCiLaneRecord,
  failures: string[],
): void {
  if (lane.status !== 'executed' && (!lane.reason || lane.reason.trim().length === 0)) {
    failures.push(`missing-reason:lane=${lane.id},status=${lane.status}`);
  }
  if (lane.antialiasMode === 'taa' || lane.antialiasMode === 'taau') {
    failures.push(`unexpected-taa-fallback:lane=${lane.id},mode=${lane.antialiasMode}`);
  }
  validateTemporalUpscalerCiLaneSubmissions(lane, failures);
  validateTemporalUpscalerCiLaneEntryPoints(lane, failures);
  if (lane.requireStructuredMetadata && !hasCompleteStructuredMetadata(lane)) {
    failures.push(`missing-structured-metadata:lane=${lane.id}`);
  }
}

function validateRequiredTemporalUpscalerCiLane(
  lane: TemporalUpscalerCiLaneRecord,
  failures: string[],
): void {
  if (lane.status !== 'executed') {
    failures.push(
      `required-lane-not-executed:lane=${lane.id},status=${lane.status},reason=${lane.reason ?? 'none'}`,
    );
  }
  if (lane.antialiasMode !== 'temporal-upscaler') {
    failures.push(`required-lane-mode-mismatch:lane=${lane.id},mode=${lane.antialiasMode}`);
  }
  if (lane.completedFrames !== lane.expectedFrames || lane.expectedFrames <= 0) {
    failures.push(
      `required-lane-frame-mismatch:lane=${lane.id},expected=${lane.expectedFrames},completed=${lane.completedFrames}`,
    );
  }
}

export function evaluateTemporalUpscalerCiExecutionLedger(
  lanes: readonly TemporalUpscalerCiLaneRecord[],
): TemporalUpscalerCiExecutionLedgerReport {
  const failures: string[] = [];
  let executedCount = 0;
  let skippedCount = 0;
  let fallbackCount = 0;
  if (lanes.length === 0) failures.push('empty-execution-ledger');
  for (const lane of lanes) {
    if (lane.status === 'executed') executedCount += 1;
    else if (lane.status === 'skipped') skippedCount += 1;
    else fallbackCount += 1;

    validateTemporalUpscalerCiLaneExecution(lane, failures);
    if (lane.required) validateRequiredTemporalUpscalerCiLane(lane, failures);
  }
  return {
    passed: failures.length === 0,
    executedCount,
    skippedCount,
    fallbackCount,
    failures,
    lanes,
  };
}
