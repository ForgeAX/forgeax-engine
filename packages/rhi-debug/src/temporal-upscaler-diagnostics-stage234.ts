// Stage 23.4 diagnostics: actual history ratio r, sample quota (N, h), velocity clamping,
// rejection factor (0.875 across r=1 and r=2), s vs r separation, kernel pattern & selection,
// HDR-normalized current color share, and unweighted 8-bit upward-quantized validity.

import type {
  TemporalUpscalerDecodedParams,
  TemporalUpscalerValueProvenance,
} from './temporal-upscaler-diagnostics';

export type TemporalUpscalerDiagUpdateQuality = 'low' | 'medium' | 'high' | 'epic';

export interface TemporalUpscalerDiagHistoryUpdateQuota {
  readonly actualHistoryRatio: number;
  readonly maxSampleCount: number;
  readonly sampleQuotaN: number;
  readonly hysteresisH: number;
  readonly velocityClampAmplitude: number;
  readonly invVelocityThreshold: number;
  readonly rejectionFactor: number;
}

export interface TemporalUpscalerPixelStage234Trace {
  readonly actualHistoryRatio: number;
  readonly inputResolutionFraction: number;
  readonly maxSampleCount: number;
  readonly sampleQuotaN: number;
  readonly hysteresisH: number;
  readonly velocityClampAmplitude: number;
  readonly invVelocityThreshold: number;
  readonly rejectionFactor: number;
  readonly theoricRejectionBlend: number;
  readonly updateQuality: TemporalUpscalerDiagUpdateQuality;
  readonly samplePattern: 'plus-5tap' | 'plus-move-far';
  readonly spatialAaQuality: 0 | 1 | 2;
  readonly spatialAaIterations: 0 | 3 | 8;
  readonly selectedKernelType: 'coarse' | 'blended' | 'ideal-fine';
  readonly kernelLerpFactor: number;
  readonly hdrNormalizedCurrentShare: number | null;
  readonly colorShareProvenance: TemporalUpscalerValueProvenance;
  readonly unweightedValiditySum: number | null;
  readonly quantized8BitValidityByte: number | null;
  readonly quantized8BitValidity: number | null;
  readonly validityProvenance: TemporalUpscalerValueProvenance;
}

export function decodePackedSecondaryQualityWord(word: number): {
  readonly hasSecondary: boolean;
  readonly updateQuality: TemporalUpscalerDiagUpdateQuality;
  readonly spatialAaQuality: 0 | 1 | 2;
  readonly spatialAaIterations: 0 | 3 | 8;
  readonly maxSampleCount: number;
} {
  const u = word >>> 0;
  const hasSecondary = (u & 1) !== 0;
  const qCode = 3 - ((u >>> 1) & 3);
  const updateQuality: TemporalUpscalerDiagUpdateQuality =
    qCode <= 0 ? 'low' : qCode === 1 ? 'medium' : qCode === 2 ? 'high' : 'epic';
  const spCode = (u >>> 3) & 3;
  const rawSpatial: 0 | 1 | 2 = spCode === 1 ? 0 : spCode === 2 ? 1 : 2;
  const spatialAaQuality: 0 | 1 | 2 = updateQuality === 'low' ? 0 : rawSpatial;
  const spatialAaIterations: 0 | 3 | 8 =
    spatialAaQuality === 0 ? 0 : spatialAaQuality === 1 ? 3 : 8;
  const rawSamples = (u >>> 8) & 0xff;
  const maxSampleCount = rawSamples > 0 ? Math.max(8, Math.min(32, rawSamples)) : 16;
  return {
    hasSecondary,
    updateQuality,
    spatialAaQuality,
    spatialAaIterations,
    maxSampleCount,
  };
}

export function computeDiagHistoryUpdateQuota(
  actualHistoryWidth: number,
  outputWidth: number,
  maxSampleCount = 16,
): TemporalUpscalerDiagHistoryUpdateQuota {
  const r = Math.max(1, actualHistoryWidth) / Math.max(1, outputWidth);
  const r2 = Math.max(r * r, 1e-6);
  const clampedMax = Math.max(8, Math.min(32, Math.round(maxSampleCount)));
  const sampleQuotaN = clampedMax / r2;
  const hysteresisH = 1 / sampleQuotaN;
  const velocityClampAmplitude = Math.max(0, Math.min(1, 1 - 4 * hysteresisH));
  const invVelocityThreshold = 1 / r;
  const rejectionFactor = 1 - (2 / r2) * hysteresisH;
  return {
    actualHistoryRatio: r,
    maxSampleCount: clampedMax,
    sampleQuotaN,
    hysteresisH,
    velocityClampAmplitude,
    invVelocityThreshold,
    rejectionFactor,
  };
}

function resolveDiagQualityMeta(params: TemporalUpscalerDecodedParams) {
  const updateQuality: TemporalUpscalerDiagUpdateQuality = params.updateQuality ?? 'epic';
  const samplePattern: 'plus-5tap' | 'plus-move-far' =
    updateQuality === 'low' || updateQuality === 'medium' ? 'plus-5tap' : 'plus-move-far';
  const rawSpatial: 0 | 1 | 2 = params.spatialAaQuality ?? 2;
  const spatialAaQuality: 0 | 1 | 2 = updateQuality === 'low' ? 0 : rawSpatial;
  const spatialAaIterations: 0 | 3 | 8 =
    spatialAaQuality === 0 ? 0 : spatialAaQuality === 1 ? 3 : 8;
  const maxSampleCount = params.maxSampleCount ?? 16;
  return { updateQuality, samplePattern, spatialAaQuality, spatialAaIterations, maxSampleCount };
}

function classifySelectedKernelType(kernelLerp: number): 'coarse' | 'blended' | 'ideal-fine' {
  if (kernelLerp <= 1e-4) return 'coarse';
  if (kernelLerp >= 1 - 1e-4) return 'ideal-fine';
  return 'blended';
}

export function buildPixelStage234Trace(args: {
  readonly params: TemporalUpscalerDecodedParams;
  readonly inW: number;
  readonly outW: number;
  readonly histW: number;
  readonly historyUnseeded: boolean;
  readonly kernelLerpFactor: number;
  readonly hdrNormalizedCurrentShare: number | null;
  readonly colorShareProvenance: TemporalUpscalerValueProvenance;
  readonly unweightedValiditySum: number | null;
  readonly measuredValidityR: number | null;
}): TemporalUpscalerPixelStage234Trace {
  const qMeta = resolveDiagQualityMeta(args.params);
  const quota = computeDiagHistoryUpdateQuota(args.histW, args.outW, qMeta.maxSampleCount);
  const s = Math.max(1, args.inW) / Math.max(1, args.outW);
  const theoricRejectionBlend = 1 / (1 + quota.maxSampleCount / Math.max(s * s, 1e-6));

  if (args.historyUnseeded) {
    return {
      ...quota,
      inputResolutionFraction: s,
      theoricRejectionBlend,
      updateQuality: qMeta.updateQuality,
      samplePattern: qMeta.samplePattern,
      spatialAaQuality: qMeta.spatialAaQuality,
      spatialAaIterations: qMeta.spatialAaIterations,
      selectedKernelType: 'coarse',
      kernelLerpFactor: 0,
      hdrNormalizedCurrentShare: null,
      colorShareProvenance: 'missing',
      unweightedValiditySum: null,
      quantized8BitValidityByte: null,
      quantized8BitValidity: null,
      validityProvenance: 'missing',
    };
  }

  const hasMeasuredValidity = args.measuredValidityR !== null;
  const validityProvenance: TemporalUpscalerValueProvenance = hasMeasuredValidity
    ? 'measured'
    : 'missing';
  const quantizedByte = hasMeasuredValidity
    ? Math.max(0, Math.min(255, Math.round((args.measuredValidityR as number) * 255)))
    : null;
  const quantizedVal = quantizedByte !== null ? quantizedByte / 255 : null;

  return {
    ...quota,
    inputResolutionFraction: s,
    theoricRejectionBlend,
    updateQuality: qMeta.updateQuality,
    samplePattern: qMeta.samplePattern,
    spatialAaQuality: qMeta.spatialAaQuality,
    spatialAaIterations: qMeta.spatialAaIterations,
    selectedKernelType: classifySelectedKernelType(args.kernelLerpFactor),
    kernelLerpFactor: args.kernelLerpFactor,
    hdrNormalizedCurrentShare: args.hdrNormalizedCurrentShare,
    colorShareProvenance: args.colorShareProvenance,
    unweightedValiditySum: args.unweightedValiditySum,
    quantized8BitValidityByte: quantizedByte,
    quantized8BitValidity: quantizedVal,
    validityProvenance,
  };
}
