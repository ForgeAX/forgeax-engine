import {
  type TemporalUpscalerTrajectoryFrameInput,
  validateTemporalUpscalerTrajectoryCompleteness,
} from '@forgeax/engine-rhi-debug';

function mustEntry<T>(v: T | undefined, label = 'entry'): T {
  if (v === undefined) throw new Error(`Expected ${label}`);
  return v;
}

// Both tests index RGBA readbacks. A gap or invalid readback invalidates the
// observation itself, regardless of whether the remaining error values pass.
function requireQualityWindow(
  samples: readonly TemporalUpscalerTrajectoryFrameInput[],
  start: number,
  count: number,
): void {
  const validation = validateTemporalUpscalerTrajectoryCompleteness(samples, count);
  if (!validation.valid) throw new Error(validation.failureReasons.join(', '));
  if (samples[0]?.submittedFrame !== start) throw new Error(`Missing trigger frame ${start}`);
  for (const sample of samples) {
    const { submittedFrame, outputWidth, outputHeight, outputLinear, referenceLinear } = sample;
    if ((sample.channels ?? 4) !== 4 || outputWidth < 1 || outputHeight < 1) {
      throw new Error(`Expected RGBA readback at frame ${submittedFrame}`);
    }
    if (!outputLinear.every(Number.isFinite) || !referenceLinear.every(Number.isFinite)) {
      throw new Error(`non-finite readback at frame ${submittedFrame}`);
    }
  }
}

export interface VisibleRoiBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

export interface VisibleRoiSensitivityThresholds {
  readonly maxFrameRoiMae?: number;
  readonly minFrameEdgeContrastRatio?: number;
  readonly maxFrameLineBreakRate?: number;
  readonly maxConsecutiveExceedanceFrames?: number;
}

export interface VisibleRoiFrameReading {
  readonly submittedFrame: number;
  readonly fullFrameMae: number;
  readonly roiLocalMae: number;
  readonly roiEdgeContrastRatio: number;
  readonly roiThinLineBreakRate: number;
  readonly exceeded: boolean;
}

export interface VisibleRoiSensitivityReport {
  readonly passed: boolean;
  readonly legacyFullFrameConstantVelocityMae: number;
  readonly legacyFullFramePassed: boolean;
  readonly meanRoiLocalMae: number;
  readonly minRoiEdgeContrastRatio: number;
  readonly maxRoiThinLineBreakRate: number;
  readonly maxConsecutiveExceedanceFrames: number;
  readonly frameReadings: readonly VisibleRoiFrameReading[];
}

export interface StripeDetailBucketSample {
  readonly submittedFrame: number;
  readonly x: number;
  readonly y: number;
  readonly stripeIndex: number;
  readonly inputX: number | null;
  readonly inputY: number | null;
  readonly referenceLuma: number;
  readonly observedLuma: number;
  readonly currentInputSampled: boolean;
  readonly currentNeighborhoodSampled: boolean;
  readonly priorHistorySampled: boolean;
  readonly immediateHistoryVisible: boolean;
  readonly previouslyVisibleInOutput: boolean;
  readonly bucket:
    | 'sampling-limit'
    | 'erroneous-erasure'
    | 'previously-sampled'
    | 'insufficient-evidence';
  readonly reason: string;
}

export interface SamplingLimitVsErasureReport {
  readonly gatePassed: boolean;
  readonly evaluatedVisibleStripePixels: number;
  readonly currentInputStripeSampleCount: number;
  readonly preservedCount: number;
  readonly preservedCoords: readonly (readonly [number, number])[];
  readonly samplingLimitBucket: readonly StripeDetailBucketSample[];
  readonly erroneousErasureBucket: readonly StripeDetailBucketSample[];
  readonly previouslySampledBucket: readonly StripeDetailBucketSample[];
  readonly insufficientEvidenceBucket: readonly StripeDetailBucketSample[];
}

export interface RecoveryUnrecoveredSample {
  readonly x: number;
  readonly y: number;
  readonly residualL1: number;
}

export type ExtendedRecoveryWindowStatus =
  | 'sustained-recovered'
  | 'relapsed'
  | 'unrecovered'
  | 'unverified-insufficient-window';

export interface ExtendedRecoveryWindowReport {
  readonly trigger: 'motion-stop' | 'camera-cut' | 'resolution-jump';
  readonly status: ExtendedRecoveryWindowStatus;
  readonly shortWindowPassed: boolean;
  readonly extendedWindowPassed: boolean;
  readonly relapsedAfterShortWindow: boolean;
  readonly relapsedAfterRecovery: boolean;
  readonly requiredSustainedWindowFrames: number;
  readonly observedExtendedTailFrames: number;
  readonly trailingPassingFrames: number;
  readonly firstRecoveredFrame: number | null;
  readonly sustainedRecoveredFrame: number | null;
  readonly finalFrameMae: number;
  readonly unrecoveredSamples: readonly RecoveryUnrecoveredSample[];
}

const BG_LINEAR: readonly [number, number, number] = [0.08, 0.09, 0.11];
const BG_LUMA = 0.2126 * 0.08 + 0.7152 * 0.09 + 0.0722 * 0.11;

function lumaAt(buf: Float32Array | readonly number[], idx4: number): number {
  return 0.2126 * (buf[idx4] ?? 0) + 0.7152 * (buf[idx4 + 1] ?? 0) + 0.0722 * (buf[idx4 + 2] ?? 0);
}

function pixelMaeAt(
  a: Float32Array | readonly number[],
  b: Float32Array | readonly number[],
  idx4: number,
): number {
  return (
    (Math.abs((a[idx4] ?? 0) - (b[idx4] ?? 0)) +
      Math.abs((a[idx4 + 1] ?? 0) - (b[idx4 + 1] ?? 0)) +
      Math.abs((a[idx4 + 2] ?? 0) - (b[idx4 + 2] ?? 0))) /
    3
  );
}

export function computeFullFrameRgbMae(
  out: Float32Array | readonly number[],
  ref: Float32Array | readonly number[],
  pixelCount: number,
): number {
  let sum = 0;
  for (let i = 0; i < pixelCount; i++) {
    sum += pixelMaeAt(out, ref, i * 4);
  }
  return sum / Math.max(1, pixelCount);
}

/**
 * Reproduces the Stage 23.6 sensitivity counterexample:
 * replaces `x = 1..20, y = 8..55` on constant-velocity frames `14..21` with linear background `(0.08, 0.09, 0.11)`.
 */
export function injectConstantVelocityRoiErasure(
  samples: readonly TemporalUpscalerTrajectoryFrameInput[],
  roi: VisibleRoiBounds = { minX: 1, maxX: 20, minY: 8, maxY: 55 },
  startFrame = 14,
  endFrame = 21,
): TemporalUpscalerTrajectoryFrameInput[] {
  return samples.map((s) => {
    if (s.submittedFrame < startFrame || s.submittedFrame > endFrame) {
      return s;
    }
    const cloned = Float32Array.from(s.outputLinear);
    for (let y = roi.minY; y <= roi.maxY; y++) {
      for (let x = roi.minX; x <= roi.maxX; x++) {
        const base = (y * s.outputWidth + x) * 4;
        cloned[base] = BG_LINEAR[0];
        cloned[base + 1] = BG_LINEAR[1];
        cloned[base + 2] = BG_LINEAR[2];
        cloned[base + 3] = 1;
      }
    }
    return { ...s, outputLinear: cloned };
  });
}

function evaluateSingleRoiFrame(
  sample: TemporalUpscalerTrajectoryFrameInput,
  roi: VisibleRoiBounds,
  maxFrameRoiMae: number,
  minEdgeRatio: number,
  maxBreakRate: number,
): VisibleRoiFrameReading {
  const w = sample.outputWidth;
  const h = sample.outputHeight;
  const fullFrameMae = computeFullFrameRgbMae(sample.outputLinear, sample.referenceLinear, w * h);

  let roiErrSum = 0;
  let roiCount = 0;
  let refEdgeSum = 0;
  let outEdgeSum = 0;
  let refStripeCount = 0;
  let brokenStripeCount = 0;

  for (let y = roi.minY; y <= roi.maxY; y++) {
    for (let x = roi.minX; x <= roi.maxX; x++) {
      const idx = (y * w + x) * 4;
      // Exclude red foreground occluder pixels (R > 0.7 && G < 0.3) so ROI evaluates continuously visible background detail
      const refR = sample.referenceLinear[idx] ?? 0;
      const refG = sample.referenceLinear[idx + 1] ?? 0;
      if (refR > 0.7 && refG < 0.3) continue;

      roiErrSum += pixelMaeAt(sample.outputLinear, sample.referenceLinear, idx);
      roiCount += 1;

      const refL = lumaAt(sample.referenceLinear, idx);
      const outL = lumaAt(sample.outputLinear, idx);
      const refContrast = Math.max(0, refL - BG_LUMA);
      const outContrast = Math.max(0, outL - BG_LUMA);
      if (refContrast > 0.16) {
        refStripeCount += 1;
        if (outContrast < refContrast * 0.25) {
          brokenStripeCount += 1;
        }
      }

      if (x < roi.maxX) {
        const rightIdx = (y * w + (x + 1)) * 4;
        const rightRefR = sample.referenceLinear[rightIdx] ?? 0;
        const rightRefG = sample.referenceLinear[rightIdx + 1] ?? 0;
        if (!(rightRefR > 0.7 && rightRefG < 0.3)) {
          refEdgeSum += Math.abs(lumaAt(sample.referenceLinear, rightIdx) - refL);
          outEdgeSum += Math.abs(lumaAt(sample.outputLinear, rightIdx) - outL);
        }
      }
    }
  }

  const roiLocalMae = roiErrSum / Math.max(1, roiCount);
  const roiEdgeContrastRatio = refEdgeSum > 1e-5 ? outEdgeSum / refEdgeSum : 1;
  const roiThinLineBreakRate = refStripeCount > 0 ? brokenStripeCount / refStripeCount : 0;
  const exceeded =
    roiLocalMae > maxFrameRoiMae ||
    roiEdgeContrastRatio < minEdgeRatio ||
    roiThinLineBreakRate > maxBreakRate;

  return {
    submittedFrame: sample.submittedFrame,
    fullFrameMae,
    roiLocalMae,
    roiEdgeContrastRatio,
    roiThinLineBreakRate,
    exceeded,
  };
}

export function evaluateVisibleRoiSensitivityGate(
  samples: readonly TemporalUpscalerTrajectoryFrameInput[],
  roi: VisibleRoiBounds = { minX: 1, maxX: 20, minY: 8, maxY: 55 },
  frameWindow: readonly [number, number] = [14, 21],
  legacyFullFrameMaeBound = 0.105,
  thresholds: VisibleRoiSensitivityThresholds = {},
): VisibleRoiSensitivityReport {
  const maxFrameRoiMae = thresholds.maxFrameRoiMae ?? 0.115;
  const minEdgeRatio = thresholds.minFrameEdgeContrastRatio ?? 0.42;
  const maxBreakRate = thresholds.maxFrameLineBreakRate ?? 0.45;
  const maxConsecAllowed = thresholds.maxConsecutiveExceedanceFrames ?? 2;

  const selected = samples.filter(
    (s) => s.submittedFrame >= frameWindow[0] && s.submittedFrame <= frameWindow[1],
  );
  requireQualityWindow(selected, frameWindow[0], frameWindow[1] - frameWindow[0] + 1);
  const readings = selected.map((s) =>
    evaluateSingleRoiFrame(s, roi, maxFrameRoiMae, minEdgeRatio, maxBreakRate),
  );

  const legacyFullFrameConstantVelocityMae =
    readings.reduce((a, r) => a + r.fullFrameMae, 0) / Math.max(1, readings.length);
  const meanRoiLocalMae =
    readings.reduce((a, r) => a + r.roiLocalMae, 0) / Math.max(1, readings.length);
  const minRoiEdgeContrastRatio = readings.reduce((m, r) => Math.min(m, r.roiEdgeContrastRatio), 1);
  const maxRoiThinLineBreakRate = readings.reduce((m, r) => Math.max(m, r.roiThinLineBreakRate), 0);

  let consec = 0;
  let maxConsec = 0;
  for (const r of readings) {
    consec = r.exceeded ? consec + 1 : 0;
    if (consec > maxConsec) maxConsec = consec;
  }

  return {
    passed: maxConsec <= maxConsecAllowed,
    legacyFullFrameConstantVelocityMae,
    legacyFullFramePassed: legacyFullFrameConstantVelocityMae < legacyFullFrameMaeBound,
    meanRoiLocalMae,
    minRoiEdgeContrastRatio,
    maxRoiThinLineBreakRate,
    maxConsecutiveExceedanceFrames: maxConsec,
    frameReadings: readings,
  };
}

function hasValidSubmittedJitter(
  sample: TemporalUpscalerTrajectoryFrameInput | undefined,
): boolean {
  if (sample === undefined) return false;
  const jp = sample.jitterPixels;
  return (
    jp !== undefined &&
    jp.length >= 2 &&
    Number.isFinite(jp[0]) &&
    Number.isFinite(jp[1]) &&
    sample.inputWidth > 0 &&
    sample.inputHeight > 0
  );
}

/**
 * Evaluates whether the submitted input ray at column `ix` (with exact camera projection jitter sign `-jxPx`,
 * matching `applyJitterToClipMat4`: `ndc' = ndc + (jxPx * 2) / inputExtent`, hence `worldX = camX - 2 + 4 * (ix + 0.5 - jxPx) / inputExtent`)
 * intersects `stripeIndex` without occlusion. Never unions +/- jitter.
 */
function inputPixelRayHitsStripe(
  ix: number,
  jxPx: number,
  camX: number,
  occluderX: number,
  inputExtent: number,
  stripeIndex: number,
  worldY: number,
): boolean {
  if (ix < 0 || ix >= inputExtent) return false;
  const stripeCenter = stripeIndex * 0.24;
  if (Math.abs(stripeCenter - occluderX) <= 0.55 && Math.abs(worldY) <= 0.8) {
    return false;
  }
  const wx = camX - 2.0 + (4.0 * (ix + 0.5 - jxPx)) / inputExtent;
  return Math.abs(wx - stripeCenter) <= 0.0325;
}

function didFrameInputRaySampleStripeExact(
  sample: TemporalUpscalerTrajectoryFrameInput,
  camX: number,
  occluderX: number,
  stripeIndex: number,
  worldY: number,
): boolean {
  const jxPx = sample.jitterPixels?.[0] ?? 0;
  for (let ix = 0; ix < sample.inputWidth; ix++) {
    if (
      inputPixelRayHitsStripe(ix, jxPx, camX, occluderX, sample.inputWidth, stripeIndex, worldY)
    ) {
      return true;
    }
  }
  return false;
}

function didInputNeighborhoodSampleAnyStripe(
  sample: TemporalUpscalerTrajectoryFrameInput,
  centerIx: number,
  camX: number,
  occluderX: number,
  worldY: number,
): boolean {
  const jxPx = sample.jitterPixels?.[0] ?? 0;
  for (let dx = -1; dx <= 1; dx++) {
    const ix = centerIx + dx;
    if (ix < 0 || ix >= sample.inputWidth) continue;
    const wx = camX - 2.0 + (4.0 * (ix + 0.5 - jxPx)) / sample.inputWidth;
    const nearestStripe = Math.round(wx / 0.24);
    if (
      inputPixelRayHitsStripe(ix, jxPx, camX, occluderX, sample.inputWidth, nearestStripe, worldY)
    ) {
      return true;
    }
  }
  return false;
}

function countInputStripeSamplesInOutputRoi(
  sample: TemporalUpscalerTrajectoryFrameInput,
  pose: { readonly camX: number; readonly occluderX: number },
  roi: VisibleRoiBounds,
): number {
  if (!hasValidSubmittedJitter(sample)) return 0;
  const jxPx = sample.jitterPixels?.[0] ?? 0;
  const worldY = 2.0 - (4.0 * ((roi.minY + roi.maxY) * 0.5 + 0.5)) / sample.outputHeight;
  const minInX = Math.max(0, Math.floor((roi.minX * sample.inputWidth) / sample.outputWidth));
  const maxInX = Math.min(
    sample.inputWidth - 1,
    Math.floor((roi.maxX * sample.inputWidth) / sample.outputWidth),
  );
  let hits = 0;
  for (let ix = minInX; ix <= maxInX; ix++) {
    const wx = pose.camX - 2.0 + (4.0 * (ix + 0.5 - jxPx)) / sample.inputWidth;
    const si = Math.round(wx / 0.24);
    if (
      inputPixelRayHitsStripe(ix, jxPx, pose.camX, pose.occluderX, sample.inputWidth, si, worldY)
    ) {
      hits += 1;
    }
  }
  return hits;
}

function hasMissingPriorJitterEvidence(
  sampleByFrame: ReadonlyMap<number, TemporalUpscalerTrajectoryFrameInput>,
  historyResetFrame: number,
  targetFrame: number,
): boolean {
  for (let k = Math.max(0, historyResetFrame); k < targetFrame; k++) {
    if (!hasValidSubmittedJitter(sampleByFrame.get(k))) return true;
  }
  return false;
}

function inspectPriorStripeHistory(
  sampleByFrame: ReadonlyMap<number, TemporalUpscalerTrajectoryFrameInput>,
  poseAt: (frame: number) => { readonly camX: number; readonly occluderX: number },
  historyResetFrame: number,
  targetFrame: number,
  stripeIndex: number,
  worldY: number,
  y: number,
  outputWidth: number,
) {
  let priorHistorySampled = false;
  let previouslyVisibleInOutput = false;
  let immediateHistoryVisible = false;
  for (let k = Math.max(0, historyResetFrame); k < targetFrame; k++) {
    const prevSample = mustEntry(sampleByFrame.get(k), `prior sample ${k}`);
    const pk = poseAt(k);
    if (didFrameInputRaySampleStripeExact(prevSample, pk.camX, pk.occluderX, stripeIndex, worldY)) {
      priorHistorySampled = true;
    }
    const prevScreenX = Math.round(
      ((stripeIndex * 0.24 - (pk.camX - 2.0)) / 4.0) * outputWidth - 0.5,
    );
    const inViewAndUnoccluded =
      prevScreenX >= 0 &&
      prevScreenX < outputWidth &&
      Math.abs(stripeIndex * 0.24 - pk.occluderX) > 0.58;
    if (!inViewAndUnoccluded) continue;
    const pIdx = (y * outputWidth + prevScreenX) * 4;
    if (lumaAt(prevSample.outputLinear, pIdx) - BG_LUMA >= 0.12) {
      previouslyVisibleInOutput = true;
      if (k === targetFrame - 1) immediateHistoryVisible = true;
    }
  }
  return { priorHistorySampled, previouslyVisibleInOutput, immediateHistoryVisible };
}

function buildMissingStripeBucketSample(
  base: Omit<StripeDetailBucketSample, 'bucket' | 'reason'>,
): StripeDetailBucketSample {
  if (!base.currentInputSampled && !base.priorHistorySampled && !base.previouslyVisibleInOutput) {
    return {
      ...base,
      bucket: 'sampling-limit',
      reason: 'Stripe was never sampled by current input or any valid prior history frame',
    };
  }
  if (
    base.currentInputSampled ||
    (base.immediateHistoryVisible && base.currentNeighborhoodSampled)
  ) {
    return {
      ...base,
      bucket: 'erroneous-erasure',
      reason: base.currentInputSampled
        ? 'Current submitted input ray sampled stripe but output erased it'
        : 'Stripe was visible in immediate history and supported by current input neighborhood but output erased it',
    };
  }
  return {
    ...base,
    bucket: 'previously-sampled',
    reason: base.immediateHistoryVisible
      ? 'Visible in previous output, absent from the current input neighborhood. Check GPU history rejection.'
      : 'Earlier stripe evidence exists, but the current ray and previous output lack the detail',
  };
}

// temporalUpscalerReconstructionInput samples the jittered output pixel center. Projecting
// a scene ray into world space above uses the opposite sign.
function inputPixel(pixel: number, size: number, extent: number, jitter: number): number {
  return Math.min(extent - 1, Math.max(0, Math.floor(((pixel + 0.5) * extent) / size + jitter)));
}

export function classifySamplingLimitVsErroneousErasure(
  samples: readonly TemporalUpscalerTrajectoryFrameInput[],
  poseAt: (frame: number) => { readonly camX: number; readonly occluderX: number },
  targetFrame: number,
  roi: VisibleRoiBounds,
  historyResetFrame = 0,
): SamplingLimitVsErasureReport {
  const sampleByFrame = new Map<number, TemporalUpscalerTrajectoryFrameInput>();
  for (const s of samples) sampleByFrame.set(s.submittedFrame, s);
  const target = sampleByFrame.get(targetFrame);
  if (!target) {
    throw new Error(`Missing target frame ${targetFrame}`);
  }
  const w = target.outputWidth;
  const h = target.outputHeight;
  const pose = poseAt(targetFrame);
  const targetHasEvidence = hasValidSubmittedJitter(target);
  const missingPriorEvidence = hasMissingPriorJitterEvidence(
    sampleByFrame,
    historyResetFrame,
    targetFrame,
  );
  const currentInputStripeSampleCount = countInputStripeSamplesInOutputRoi(target, pose, roi);

  const preservedCoords: (readonly [number, number])[] = [];
  const samplingLimitBucket: StripeDetailBucketSample[] = [];
  const erroneousErasureBucket: StripeDetailBucketSample[] = [];
  const previouslySampledBucket: StripeDetailBucketSample[] = [];
  const insufficientEvidenceBucket: StripeDetailBucketSample[] = [];
  let evaluatedVisibleStripePixels = 0;
  let preservedCount = 0;

  const [jx, jy] = targetHasEvidence ? target.jitterPixels : ([0, 0] as const);
  for (let y = roi.minY; y <= roi.maxY; y++) {
    const worldY = 2.0 - (4.0 * (y + 0.5)) / h;
    const inputY = inputPixel(y, h, target.inputHeight, jy);
    for (let x = roi.minX; x <= roi.maxX; x++) {
      const idx = (y * w + x) * 4;
      const refR = target.referenceLinear[idx] ?? 0;
      const refG = target.referenceLinear[idx + 1] ?? 0;
      if (refR > 0.7 && refG < 0.3) continue;

      const refL = lumaAt(target.referenceLinear, idx);
      if (refL - BG_LUMA <= 0.16) continue;
      evaluatedVisibleStripePixels += 1;

      const outL = lumaAt(target.outputLinear, idx);
      if (outL - BG_LUMA >= 0.07) {
        preservedCount += 1;
        preservedCoords.push([x, y]);
        continue;
      }

      const inputX = inputPixel(x, w, target.inputWidth, jx);
      const worldX = pose.camX - 2.0 + (4.0 * (x + 0.5)) / w;
      const stripeIndex = Math.round(worldX / 0.24);

      if (!targetHasEvidence || missingPriorEvidence) {
        insufficientEvidenceBucket.push({
          submittedFrame: targetFrame,
          x,
          y,
          stripeIndex,
          inputX: targetHasEvidence ? inputX : null,
          inputY: targetHasEvidence ? inputY : null,
          referenceLuma: refL,
          observedLuma: outL,
          currentInputSampled: false,
          currentNeighborhoodSampled: false,
          priorHistorySampled: false,
          immediateHistoryVisible: false,
          previouslyVisibleInOutput: false,
          bucket: 'insufficient-evidence',
          reason: !targetHasEvidence
            ? 'Target frame missing submitted jitterPixels/input extent provenance'
            : 'One or more valid prior history frames missing submitted jitterPixels/input extent',
        });
        continue;
      }

      const currentInputSampled = didFrameInputRaySampleStripeExact(
        target,
        pose.camX,
        pose.occluderX,
        stripeIndex,
        worldY,
      );
      const currentNeighborhoodSampled = didInputNeighborhoodSampleAnyStripe(
        target,
        inputX,
        pose.camX,
        pose.occluderX,
        worldY,
      );
      const prior = inspectPriorStripeHistory(
        sampleByFrame,
        poseAt,
        historyResetFrame,
        targetFrame,
        stripeIndex,
        worldY,
        y,
        w,
      );
      const classified = buildMissingStripeBucketSample({
        submittedFrame: targetFrame,
        x,
        y,
        stripeIndex,
        inputX,
        inputY,
        referenceLuma: refL,
        observedLuma: outL,
        currentInputSampled,
        currentNeighborhoodSampled,
        ...prior,
      });
      if (classified.bucket === 'sampling-limit') samplingLimitBucket.push(classified);
      else if (classified.bucket === 'erroneous-erasure') erroneousErasureBucket.push(classified);
      else previouslySampledBucket.push(classified);
    }
  }

  return {
    gatePassed: erroneousErasureBucket.length === 0 && insufficientEvidenceBucket.length === 0,
    evaluatedVisibleStripePixels,
    currentInputStripeSampleCount,
    preservedCount,
    preservedCoords,
    samplingLimitBucket,
    erroneousErasureBucket,
    previouslySampledBucket,
    insufficientEvidenceBucket,
  };
}

function collectUnrecoveredSamples(
  finalEntry: TemporalUpscalerTrajectoryFrameInput,
  pixelResidualThreshold: number,
): RecoveryUnrecoveredSample[] {
  const unrecoveredSamples: RecoveryUnrecoveredSample[] = [];
  for (let y = 0; y < finalEntry.outputHeight; y++) {
    for (let x = 0; x < finalEntry.outputWidth; x++) {
      const idx = (y * finalEntry.outputWidth + x) * 4;
      const res = pixelMaeAt(finalEntry.outputLinear, finalEntry.referenceLinear, idx);
      if (res > pixelResidualThreshold) {
        unrecoveredSamples.push({ x, y, residualL1: res });
      }
    }
  }
  return unrecoveredSamples;
}

function resolveRecoveryWindowStatus(
  extendedWindowPassed: boolean,
  relapsedAfterShortWindow: boolean,
  relapsedAfterRecovery: boolean,
  firstRecoveredFrame: number | null,
): ExtendedRecoveryWindowStatus {
  if (extendedWindowPassed) return 'sustained-recovered';
  if (relapsedAfterShortWindow || relapsedAfterRecovery) return 'relapsed';
  return firstRecoveredFrame === null ? 'unrecovered' : 'unverified-insufficient-window';
}

function countTrailingPassingFrames(
  perFrameMae: readonly { readonly frame: number; readonly mae: number }[],
  maeThreshold: number,
): number {
  let trailingPassingFrames = 0;
  for (let i = perFrameMae.length - 1; i >= 0; i--) {
    if (mustEntry(perFrameMae[i]).mae > maeThreshold) break;
    trailingPassingFrames += 1;
  }
  return trailingPassingFrames;
}

export function evaluateExtendedRecoveryWindow(
  trigger: ExtendedRecoveryWindowReport['trigger'],
  samples: readonly TemporalUpscalerTrajectoryFrameInput[],
  window: readonly [triggerFrame: number, lastFrame: number],
  shortWindowLength: number,
  maeThreshold: number,
  pixelResidualThreshold = 0.22,
  minSustainedWindowFrames?: number,
): ExtendedRecoveryWindowReport {
  const [start, end] = window;
  const postFrames = samples.filter((s) => s.submittedFrame >= start && s.submittedFrame <= end);
  requireQualityWindow(postFrames, start, end - start + 1);
  const perFrameMae = postFrames.map((s) => ({
    frame: s.submittedFrame,
    mae: computeFullFrameRgbMae(s.outputLinear, s.referenceLinear, s.outputWidth * s.outputHeight),
  }));

  const safeShortLen = Math.max(1, shortWindowLength);
  const shortSlice = perFrameMae.slice(0, safeShortLen);
  const shortLast = mustEntry(shortSlice[shortSlice.length - 1]);
  const shortWindowPassed = shortSlice.length >= safeShortLen && shortLast.mae <= maeThreshold;

  const requiredSustainedWindowFrames = Math.max(
    4,
    minSustainedWindowFrames ?? Math.max(6, Math.min(safeShortLen, 8)),
  );
  const tailAfterShort = perFrameMae.slice(safeShortLen);
  const observedExtendedTailFrames = tailAfterShort.length;
  const firstRecoveredFrame = perFrameMae.find((f) => f.mae <= maeThreshold)?.frame ?? null;
  const trailingPassingFrames = countTrailingPassingFrames(perFrameMae, maeThreshold);

  const hasCompleteExtendedObservation =
    observedExtendedTailFrames >= requiredSustainedWindowFrames;
  const sustainedRecoveredFrame =
    hasCompleteExtendedObservation && trailingPassingFrames >= requiredSustainedWindowFrames
      ? mustEntry(perFrameMae[perFrameMae.length - trailingPassingFrames]).frame
      : null;

  const relapsedAfterRecovery =
    firstRecoveredFrame !== null &&
    perFrameMae.some((x) => x.frame > firstRecoveredFrame && x.mae > maeThreshold);
  // Relapse detection cannot be bypassed when the short window's final frame fails:
  // any recovery within or by the end of the short window followed by a post-short exceedance is a relapse.
  const relapsedAfterShortWindow =
    firstRecoveredFrame !== null &&
    firstRecoveredFrame <= shortLast.frame &&
    tailAfterShort.some((x) => x.mae > maeThreshold);

  const finalEntry = mustEntry(postFrames[postFrames.length - 1]);
  const finalFrameMae = mustEntry(perFrameMae[perFrameMae.length - 1]).mae;
  const unrecoveredSamples = collectUnrecoveredSamples(finalEntry, pixelResidualThreshold);
  const extendedWindowPassed =
    sustainedRecoveredFrame !== null && !relapsedAfterShortWindow && !relapsedAfterRecovery;
  const status = resolveRecoveryWindowStatus(
    extendedWindowPassed,
    relapsedAfterShortWindow,
    relapsedAfterRecovery,
    firstRecoveredFrame,
  );

  return {
    trigger,
    status,
    shortWindowPassed,
    extendedWindowPassed,
    relapsedAfterShortWindow,
    relapsedAfterRecovery,
    requiredSustainedWindowFrames,
    observedExtendedTailFrames,
    trailingPassingFrames,
    firstRecoveredFrame,
    sustainedRecoveredFrame,
    finalFrameMae,
    unrecoveredSamples,
  };
}
