import type { KernelPipelineTargets } from '../kernel-interfaces.js';

// Prefer the same aligned extent as depth and velocity. Custom graphs may only specify a scale.
export function tsrInputSize(targets: KernelPipelineTargets) {
  return targets.sceneExtent ?? { scale: targets.sceneScale ?? 1 };
}

// The last flag marks raster MRT peers of output-sized moire and guide histories.
// Compute writes only the active input rectangle and has no attachment-size constraint.
export const TSR_ANALYSIS_TARGETS = [
  ['dilateEdge', 'tsr-dilate-edge', 'rgba8unorm'],
  ['decimate', 'tsr-decimate', 'rgba8unorm'],
  ['analyzeInputGcs', 'tsr-analyze-input-gcs', 'rgba16float'],
  ['composedSceneColor', 'tsr-composed-scene', 'rgba16float'],
  ['inputGcs', 'tsr-input-gcs', 'rgba16float'],
  ['historyGcs', 'tsr-reprojected-gcs', 'rgba16float'],
  ['resurrected', 'tsr-resurrected', 'rgba16float'],
  ['reprojectedMoire', 'tsr-reprojected-moire', 'rgba16float'],
  ['clampedInput', 'tsr-clamped-input', 'rgba16float'],
  ['clampedHistory', 'tsr-clamped-history', 'rgba16float'],
  ['clampEnergy', 'tsr-clamp-energy', 'rgba16float'],
  ['clampDelta', 'tsr-clamp-delta', 'rgba16float'],
  ['resClampedInput', 'tsr-resurrected-clamped-input', 'rgba16float'],
  ['resClampedHistory', 'tsr-resurrected-clamped-history', 'rgba16float'],
  ['resClampEnergy', 'tsr-resurrected-clamp-energy', 'rgba16float'],
  ['resClampDelta', 'tsr-resurrected-clamp-delta', 'rgba16float'],
  ['decision', 'tsr-rejection', 'rgba8unorm', true],
] as const;

export const TSR_MOIRE_TARGETS = [
  ['moireField', 'tsr-flicker-field', 'rgba16float'],
  ['moireRaw', 'tsr-flicker-raw', 'rgba16float'],
  ['moireUpdate', 'tsr-flicker-update', 'rgba16float'],
  ['moireError', 'tsr-flicker-error', 'rgba16float', true],
] as const;

function analysisBytesPerPixel(
  targets: typeof TSR_ANALYSIS_TARGETS | typeof TSR_MOIRE_TARGETS,
  rasterHistoryPeer: boolean,
): number {
  let bytes = 0;
  for (const [, , format, peer] of targets) {
    if (Boolean(peer) === rasterHistoryPeer) bytes += format === 'rgba16float' ? 8 : 4;
  }
  return bytes;
}

export const TSR_INPUT_BYTES_PER_PIXEL = analysisBytesPerPixel(TSR_ANALYSIS_TARGETS, false);
export const TSR_HISTORY_PEER_BYTES_PER_PIXEL = analysisBytesPerPixel(TSR_ANALYSIS_TARGETS, true);
export const TSR_MOIRE_INPUT_BYTES_PER_PIXEL = analysisBytesPerPixel(TSR_MOIRE_TARGETS, false);
export const TSR_MOIRE_PEER_BYTES_PER_PIXEL = analysisBytesPerPixel(TSR_MOIRE_TARGETS, true);

export function tsrHistoryDescriptors(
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
