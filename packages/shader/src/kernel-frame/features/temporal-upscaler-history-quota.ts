// Stage 23.4 TemporalUpscaler history resolution ratio r, sample quota (N, h), quality presets,
// pre-allocation dimension/memory budget checks, and packed uniform encoding helpers.

export type TemporalUpscalerQualityPreset = 'low' | 'medium' | 'high' | 'epic';
export type TemporalUpscalerHistoryUpdateQuality = 'low' | 'medium' | 'high' | 'epic';
export type TemporalUpscalerRejectionAntiAliasingQuality = 0 | 1 | 2;
export type TemporalUpscalerHistoryScaleDowngradeReason =
  | 'none'
  | 'max-texture-dimension-exceeded'
  | 'max-history-budget-exceeded'
  | 'max-single-resource-bytes-exceeded';

export const TEMPORAL_UPSCALER_DEFAULT_MAX_TEXTURE_DIMENSION_2D = 8192;
// 4 GiB - 64 KiB single committed resource allocation ceiling (4 slices * 2x history guard).
export const TEMPORAL_UPSCALER_DEFAULT_MAX_SINGLE_RESOURCE_BYTES =
  4 * 1024 * 1024 * 1024 - 64 * 1024;

export interface TemporalUpscalerComputedHistoryUpdateQuota {
  readonly actualHistoryRatio: number;
  readonly maxSampleCount: number;
  readonly sampleCountN: number;
  readonly hysteresisH: number;
  readonly velocityClampAmplitude: number;
  readonly invVelocityThreshold: number;
  readonly rejectionFactor: number;
}

export interface TemporalUpscalerResolvedQualitySettings {
  readonly historyScale: 1 | 2;
  readonly historyUpdateQuality: TemporalUpscalerHistoryUpdateQuality;
  readonly rejectionAntiAliasingQuality: TemporalUpscalerRejectionAntiAliasingQuality;
  readonly effectiveSpatialAaQuality: TemporalUpscalerRejectionAntiAliasingQuality;
  readonly spatialAaIterations: 0 | 3 | 8;
  readonly moveFarTapToCorner: boolean;
}

export interface TemporalUpscalerEffectiveHistoryScaleResolution {
  readonly requestedHistoryScale: 1 | 2;
  readonly effectiveHistoryScale: 1 | 2;
  readonly effectiveHistoryRatio: number;
  readonly historyWidth: number;
  readonly historyHeight: number;
  readonly downgraded: boolean;
  readonly downgradeReason: TemporalUpscalerHistoryScaleDowngradeReason;
}

export function clampTemporalUpscalerMaxHistorySamples(samples: number | undefined): number {
  if (samples === undefined || !Number.isFinite(samples)) return 16;
  return Math.max(8, Math.min(32, Math.round(samples)));
}

export function computeTemporalUpscalerHistoryUpdateQuota(
  actualHistoryWidth: number,
  outputWidth: number,
  configuredMaxSamples?: number,
): TemporalUpscalerComputedHistoryUpdateQuota {
  const safeHistW = Math.max(1, actualHistoryWidth);
  const safeOutW = Math.max(1, outputWidth);
  const r = safeHistW / safeOutW;
  const r2 = Math.max(r * r, 1e-6);
  const maxSampleCount = clampTemporalUpscalerMaxHistorySamples(configuredMaxSamples);
  const sampleCountN = maxSampleCount / r2;
  const hysteresisH = 1 / sampleCountN;
  const velocityClampAmplitude = Math.max(0, Math.min(1, 1 - 4 * hysteresisH));
  const invVelocityThreshold = 1 / r;
  const rejectionFactor = 1 - (2 / r2) * hysteresisH;
  return {
    actualHistoryRatio: r,
    maxSampleCount,
    sampleCountN,
    hysteresisH,
    velocityClampAmplitude,
    invVelocityThreshold,
    rejectionFactor,
  };
}

export function computeTemporalUpscalerTheoricRejectionBlend(
  inputWidth: number,
  outputWidth: number,
  configuredMaxSamples?: number,
): number {
  const s = Math.max(1, inputWidth) / Math.max(1, outputWidth);
  const maxSamples = clampTemporalUpscalerMaxHistorySamples(configuredMaxSamples);
  return 1 / (1 + maxSamples / Math.max(s * s, 1e-6));
}

export function historyUpdateQualityToCode(
  quality: TemporalUpscalerHistoryUpdateQuality,
): 0 | 1 | 2 | 3 {
  if (quality === 'low') return 0;
  if (quality === 'medium') return 1;
  if (quality === 'high') return 2;
  return 3;
}

export function codeToHistoryUpdateQuality(code: number): TemporalUpscalerHistoryUpdateQuality {
  if (code <= 0) return 'low';
  if (code === 1) return 'medium';
  if (code === 2) return 'high';
  return 'epic';
}

export function resolveTemporalUpscalerPresetDefaults(
  preset: TemporalUpscalerQualityPreset | undefined,
): {
  readonly historyScale: 1 | 2;
  readonly historyUpdateQuality: TemporalUpscalerHistoryUpdateQuality;
  readonly rejectionAntiAliasingQuality: TemporalUpscalerRejectionAntiAliasingQuality;
} {
  if (preset === 'low') {
    return { historyScale: 1, historyUpdateQuality: 'low', rejectionAntiAliasingQuality: 0 };
  }
  if (preset === 'medium') {
    return { historyScale: 1, historyUpdateQuality: 'medium', rejectionAntiAliasingQuality: 1 };
  }
  if (preset === 'high') {
    return { historyScale: 1, historyUpdateQuality: 'high', rejectionAntiAliasingQuality: 1 };
  }
  if (preset === 'epic') {
    return { historyScale: 2, historyUpdateQuality: 'epic', rejectionAntiAliasingQuality: 2 };
  }
  return { historyScale: 1, historyUpdateQuality: 'epic', rejectionAntiAliasingQuality: 2 };
}

export function resolveEffectiveSpatialAaQuality(
  updateQuality: TemporalUpscalerHistoryUpdateQuality,
  requestedSpatialAaQuality: TemporalUpscalerRejectionAntiAliasingQuality,
): TemporalUpscalerRejectionAntiAliasingQuality {
  if (updateQuality === 'low' || requestedSpatialAaQuality <= 0) return 0;
  return requestedSpatialAaQuality === 1 ? 1 : 2;
}

export function spatialAaQualityToIterations(
  quality: TemporalUpscalerRejectionAntiAliasingQuality,
): 0 | 3 | 8 {
  if (quality <= 0) return 0;
  return quality === 1 ? 3 : 8;
}

export function packTemporalUpscalerSecondaryAndQualityWord(
  hasSecondary: boolean,
  updateQuality: TemporalUpscalerHistoryUpdateQuality,
  requestedSpatialAaQuality: TemporalUpscalerRejectionAntiAliasingQuality,
  configuredMaxSamples?: number,
): number {
  const qCode = historyUpdateQualityToCode(updateQuality);
  const encUpdate = (3 - qCode) & 3;
  const effSpatial = resolveEffectiveSpatialAaQuality(updateQuality, requestedSpatialAaQuality);
  const encSpatial = effSpatial === 0 ? 1 : effSpatial === 1 ? 2 : 0;
  const clampedSamples = clampTemporalUpscalerMaxHistorySamples(configuredMaxSamples);
  const encSamples = clampedSamples === 16 ? 0 : clampedSamples & 0xff;
  return ((hasSecondary ? 1 : 0) | (encUpdate << 1) | (encSpatial << 3) | (encSamples << 8)) >>> 0;
}

export function unpackTemporalUpscalerSecondaryAndQualityWord(word: number): {
  readonly hasSecondary: boolean;
  readonly updateQuality: TemporalUpscalerHistoryUpdateQuality;
  readonly spatialAaQuality: TemporalUpscalerRejectionAntiAliasingQuality;
  readonly spatialAaIterations: 0 | 3 | 8;
  readonly maxSampleCount: number;
} {
  const u = word >>> 0;
  const hasSecondary = (u & 1) !== 0;
  const qCode = 3 - ((u >>> 1) & 3);
  const updateQuality = codeToHistoryUpdateQuality(qCode);
  const spCode = (u >>> 3) & 3;
  const rawSpatial: TemporalUpscalerRejectionAntiAliasingQuality =
    spCode === 1 ? 0 : spCode === 2 ? 1 : 2;
  const spatialAaQuality = resolveEffectiveSpatialAaQuality(updateQuality, rawSpatial);
  const rawSamples = (u >>> 8) & 0xff;
  const maxSampleCount = rawSamples > 0 ? clampTemporalUpscalerMaxHistorySamples(rawSamples) : 16;
  return {
    hasSecondary,
    updateQuality,
    spatialAaQuality,
    spatialAaIterations: spatialAaQualityToIterations(spatialAaQuality),
    maxSampleCount,
  };
}

export function computePersistentBytesForScale(params: {
  readonly outW: number;
  readonly outH: number;
  readonly inW: number;
  readonly inH: number;
  readonly scale: 1 | 2;
  readonly hdrBpp: number;
  readonly leanTemporal: boolean;
  readonly hasTranslucentResponse: boolean;
  readonly resurrection: boolean;
  readonly flickering?: boolean | undefined;
  readonly thinGeometryActive?: boolean | undefined;
}): {
  readonly histW: number;
  readonly histH: number;
  readonly colorHistoryBytes: number;
  readonly stabilityHistoryBytes: number;
  readonly dilatedHistoryBytes: number;
  readonly guideHistoryBytes: number;
  readonly moireHistoryBytes: number;
  readonly coverageHistoryBytes: number;
  readonly translucentResponseHistoryBytes: number;
  readonly resurrectionColorBytes: number;
  readonly resurrectionMetadataBytes: number;
  readonly resurrectionGuideBytes: number;
  readonly totalPersistentBytes: number;
  readonly largestSingleResourceGroupBytes: number;
} {
  const histW = params.outW * params.scale;
  const histH = params.outH * params.scale;
  const histPx = histW * histH;
  const outPx = params.outW * params.outH;
  const inPx = params.inW * params.inH;
  const colorHistoryBytes = 2 * histPx * params.hdrBpp;
  const stabilityHistoryBytes = 2 * histPx * 4;
  const dilatedHistoryBytes = 2 * (params.leanTemporal ? inPx : histPx) * 8;
  const guideHistoryBytes = 2 * outPx * 8;
  const moireHistoryBytes =
    params.flickering === false ? 0 : 2 * (params.leanTemporal ? inPx : outPx) * 8;
  const coverageHistoryBytes = params.thinGeometryActive === true ? 2 * outPx * 4 : 0;
  const translucentResponseHistoryBytes = 0;
  const resurrectionColorBytes = params.resurrection ? 2 * histPx * params.hdrBpp : 0;
  const resurrectionMetadataBytes = params.resurrection ? 2 * histPx * 4 : 0;
  const resurrectionGuideBytes = params.resurrection ? 2 * inPx * 8 : 0;
  const totalPersistentBytes =
    colorHistoryBytes +
    stabilityHistoryBytes +
    dilatedHistoryBytes +
    guideHistoryBytes +
    moireHistoryBytes +
    coverageHistoryBytes +
    translucentResponseHistoryBytes +
    resurrectionColorBytes +
    resurrectionMetadataBytes +
    resurrectionGuideBytes;
  const largestSingleResourceGroupBytes = colorHistoryBytes + resurrectionColorBytes;
  return {
    histW,
    histH,
    colorHistoryBytes,
    stabilityHistoryBytes,
    dilatedHistoryBytes,
    guideHistoryBytes,
    moireHistoryBytes,
    coverageHistoryBytes,
    translucentResponseHistoryBytes,
    resurrectionColorBytes,
    resurrectionMetadataBytes,
    resurrectionGuideBytes,
    totalPersistentBytes,
    largestSingleResourceGroupBytes,
  };
}

export function resolveTemporalUpscalerEffectiveHistoryScale(params: {
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly inputWidth: number;
  readonly inputHeight: number;
  readonly requestedHistoryScale: 1 | 2;
  readonly hdrBpp: number;
  readonly leanTemporal: boolean;
  readonly hasTranslucentResponse: boolean;
  readonly resurrection: boolean;
  readonly flickering?: boolean | undefined;
  readonly thinGeometryActive?: boolean | undefined;
  readonly maxTextureDimension2D?: number | undefined;
  readonly maxHistoryPersistentBytes?: number | undefined;
  readonly maxSingleResourceBytes?: number | undefined;
}): TemporalUpscalerEffectiveHistoryScaleResolution {
  const outW = Math.max(1, params.outputWidth | 0);
  const outH = Math.max(1, params.outputHeight | 0);
  if (params.requestedHistoryScale === 1) {
    return {
      requestedHistoryScale: 1,
      effectiveHistoryScale: 1,
      effectiveHistoryRatio: 1,
      historyWidth: outW,
      historyHeight: outH,
      downgraded: false,
      downgradeReason: 'none',
    };
  }
  const maxDim =
    params.maxTextureDimension2D !== undefined && params.maxTextureDimension2D > 0
      ? params.maxTextureDimension2D
      : TEMPORAL_UPSCALER_DEFAULT_MAX_TEXTURE_DIMENSION_2D;
  const candW = outW * 2;
  const candH = outH * 2;
  if (Math.max(candW, candH) > maxDim) {
    return {
      requestedHistoryScale: 2,
      effectiveHistoryScale: 1,
      effectiveHistoryRatio: 1,
      historyWidth: outW,
      historyHeight: outH,
      downgraded: true,
      downgradeReason: 'max-texture-dimension-exceeded',
    };
  }
  const candBytes = computePersistentBytesForScale({
    outW,
    outH,
    inW: params.inputWidth,
    inH: params.inputHeight,
    scale: 2,
    hdrBpp: params.hdrBpp,
    leanTemporal: params.leanTemporal,
    hasTranslucentResponse: params.hasTranslucentResponse,
    resurrection: params.resurrection,
    flickering: params.flickering,
    thinGeometryActive: params.thinGeometryActive,
  });
  const maxSingle =
    params.maxSingleResourceBytes !== undefined && params.maxSingleResourceBytes > 0
      ? params.maxSingleResourceBytes
      : TEMPORAL_UPSCALER_DEFAULT_MAX_SINGLE_RESOURCE_BYTES;
  if (candBytes.largestSingleResourceGroupBytes > maxSingle) {
    return {
      requestedHistoryScale: 2,
      effectiveHistoryScale: 1,
      effectiveHistoryRatio: 1,
      historyWidth: outW,
      historyHeight: outH,
      downgraded: true,
      downgradeReason: 'max-single-resource-bytes-exceeded',
    };
  }
  if (
    params.maxHistoryPersistentBytes !== undefined &&
    params.maxHistoryPersistentBytes > 0 &&
    candBytes.totalPersistentBytes > params.maxHistoryPersistentBytes
  ) {
    return {
      requestedHistoryScale: 2,
      effectiveHistoryScale: 1,
      effectiveHistoryRatio: 1,
      historyWidth: outW,
      historyHeight: outH,
      downgraded: true,
      downgradeReason: 'max-history-budget-exceeded',
    };
  }
  return {
    requestedHistoryScale: 2,
    effectiveHistoryScale: 2,
    effectiveHistoryRatio: candW / outW,
    historyWidth: candW,
    historyHeight: candH,
    downgraded: false,
    downgradeReason: 'none',
  };
}

export function buildTemporalUpscalerStructuralTopologyKey(params: {
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly inputWidth: number;
  readonly inputHeight: number;
  readonly hasTransparent: boolean;
  readonly requestedHistoryScale: 1 | 2;
  readonly useCompute: boolean;
  readonly hdrBpp: number;
  readonly resurrection: boolean;
  readonly flickering?: boolean | undefined;
  readonly spatialActive: boolean;
  readonly thinGeometryActive: boolean;
  readonly emitHalfOutput: boolean;
  readonly maxTextureDimension2D?: number | undefined;
  readonly maxHistoryPersistentBytes?: number | undefined;
  readonly maxSingleResourceBytes?: number | undefined;
}): string {
  const sLean = resolveTemporalUpscalerEffectiveHistoryScale({
    outputWidth: params.outputWidth,
    outputHeight: params.outputHeight,
    inputWidth: params.inputWidth,
    inputHeight: params.inputHeight,
    requestedHistoryScale: params.requestedHistoryScale,
    hdrBpp: params.hdrBpp,
    leanTemporal: params.useCompute,
    hasTranslucentResponse: params.hasTransparent,
    resurrection: params.resurrection,
    flickering: params.flickering,
    thinGeometryActive: params.thinGeometryActive,
    maxTextureDimension2D: params.maxTextureDimension2D,
    maxHistoryPersistentBytes: params.maxHistoryPersistentBytes,
    maxSingleResourceBytes: params.maxSingleResourceBytes,
  }).effectiveHistoryScale;
  const sFull = resolveTemporalUpscalerEffectiveHistoryScale({
    outputWidth: params.outputWidth,
    outputHeight: params.outputHeight,
    inputWidth: params.inputWidth,
    inputHeight: params.inputHeight,
    requestedHistoryScale: params.requestedHistoryScale,
    hdrBpp: params.hdrBpp,
    leanTemporal: false,
    hasTranslucentResponse: params.hasTransparent,
    resurrection: params.resurrection,
    flickering: params.flickering,
    thinGeometryActive: params.thinGeometryActive,
    maxTextureDimension2D: params.maxTextureDimension2D,
    maxHistoryPersistentBytes: params.maxHistoryPersistentBytes,
    maxSingleResourceBytes: params.maxSingleResourceBytes,
  }).effectiveHistoryScale;
  return `h${sLean}${sFull}:sp${Number(params.spatialActive)}:th${Number(params.thinGeometryActive)}:hf${Number(params.emitHalfOutput)}:fl${Number(params.flickering !== false)}:rs${Number(params.resurrection)}`;
}
