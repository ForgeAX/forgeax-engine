import type { KernelPipelineTargets } from '../kernel-interfaces.js';

// Prefer the same aligned extent as depth and velocity. Custom graphs may only specify a scale.
export function temporalUpscalerInputSize(targets: KernelPipelineTargets) {
  return targets.sceneExtent ?? { scale: targets.sceneScale ?? 1 };
}

// The last flag marks raster MRT peers of output-sized moire and guide histories.
// Compute writes only the active input rectangle and has no attachment-size constraint.
export const TEMPORAL_UPSCALER_ANALYSIS_TARGETS = [
  ['dilateEdge', 'temporal-upscaler-dilate-edge', 'rgba8unorm'],
  ['decimate', 'temporal-upscaler-decimate', 'rgba8unorm'],
  ['analyzeInputGcs', 'temporal-upscaler-analyze-input-gcs', 'rgba16float'],
  ['composedSceneColor', 'temporal-upscaler-composed-scene', 'rgba16float'],
  ['inputGcs', 'temporal-upscaler-input-gcs', 'rgba16float'],
  ['historyGcs', 'temporal-upscaler-reprojected-gcs', 'rgba16float'],
  ['resurrected', 'temporal-upscaler-resurrected', 'rgba16float'],
  ['reprojectedMoire', 'temporal-upscaler-reprojected-moire', 'rgba16float'],
  ['clampedInput', 'temporal-upscaler-clamped-input', 'rgba16float'],
  ['clampedHistory', 'temporal-upscaler-clamped-history', 'rgba16float'],
  ['clampEnergy', 'temporal-upscaler-clamp-energy', 'rgba16float'],
  ['clampDelta', 'temporal-upscaler-clamp-delta', 'rgba16float'],
  ['resClampedInput', 'temporal-upscaler-resurrected-clamped-input', 'rgba16float'],
  ['resClampedHistory', 'temporal-upscaler-resurrected-clamped-history', 'rgba16float'],
  ['resClampEnergy', 'temporal-upscaler-resurrected-clamp-energy', 'rgba16float'],
  ['resClampDelta', 'temporal-upscaler-resurrected-clamp-delta', 'rgba16float'],
  ['decision', 'temporal-upscaler-rejection', 'rgba8unorm', true],
] as const;

export const TEMPORAL_UPSCALER_MOIRE_TARGETS = [
  ['moireField', 'temporal-upscaler-flicker-field', 'rgba16float'],
  ['moireRaw', 'temporal-upscaler-flicker-raw', 'rgba16float'],
  ['moireUpdate', 'temporal-upscaler-flicker-update', 'rgba16float'],
  ['moireError', 'temporal-upscaler-flicker-error', 'rgba16float', true],
] as const;

function analysisBytesPerPixel(
  targets: typeof TEMPORAL_UPSCALER_ANALYSIS_TARGETS | typeof TEMPORAL_UPSCALER_MOIRE_TARGETS,
  rasterHistoryPeer: boolean,
): number {
  let bytes = 0;
  for (const [, , format, peer] of targets) {
    if (Boolean(peer) === rasterHistoryPeer) bytes += format === 'rgba16float' ? 8 : 4;
  }
  return bytes;
}

export const TEMPORAL_UPSCALER_INPUT_BYTES_PER_PIXEL = analysisBytesPerPixel(
  TEMPORAL_UPSCALER_ANALYSIS_TARGETS,
  false,
);
export const TEMPORAL_UPSCALER_HISTORY_PEER_BYTES_PER_PIXEL = analysisBytesPerPixel(
  TEMPORAL_UPSCALER_ANALYSIS_TARGETS,
  true,
);
export const TEMPORAL_UPSCALER_MOIRE_INPUT_BYTES_PER_PIXEL = analysisBytesPerPixel(
  TEMPORAL_UPSCALER_MOIRE_TARGETS,
  false,
);
export const TEMPORAL_UPSCALER_MOIRE_PEER_BYTES_PER_PIXEL = analysisBytesPerPixel(
  TEMPORAL_UPSCALER_MOIRE_TARGETS,
  true,
);

export function temporalUpscalerHistoryDescriptors(
  targets: KernelPipelineTargets,
  hdrFormat: GPUTextureFormat,
  installedHistoryScale: 1 | 2,
  leanTemporal: boolean,
  resurrection: boolean,
) {
  // Imported textures default to surface size in graph inspection. Describe the same
  // domains as acquireFrameHistorySlots, including a budget-downgraded history.
  const surface = targets.surfaceExtent;
  const historyExtent = surface && {
    width: surface.width * installedHistoryScale,
    height: surface.height * installedHistoryScale,
  };
  const historyColor = { format: hdrFormat, ...historyExtent };
  const historyMetadata = { format: 'rgba8unorm' as const, ...historyExtent };
  // The guide uses normalized Catmull-Rom sampling. Keep its original texture grid.
  const guideHistory = { format: 'rgba16float' as const };
  const input = { ...guideHistory, ...targets.sceneExtent };
  const moireHistory = leanTemporal ? input : guideHistory;
  const dilatedHistory = leanTemporal ? input : { ...guideHistory, ...historyExtent };
  const snapshotGuide = resurrection ? input : guideHistory;
  return {
    historyColor,
    historyMetadata,
    guideHistory,
    moireHistory,
    dilatedHistory,
    snapshotGuide,
  };
}
